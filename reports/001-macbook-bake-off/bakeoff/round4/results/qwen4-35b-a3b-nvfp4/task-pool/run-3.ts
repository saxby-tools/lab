/**
 * A pool that runs asynchronous tasks with a limit on how many of them run at
 * once.
 *
 * The pool picks queued tasks by priority, can be paused and resumed, drops
 * queued tasks whose abort signal fires, and reports when it has no work left.
 *
 * @module
 */

/** Options for {@linkcode createPool}. */
export interface PoolOptions {
  /**
   * How many tasks may run at the same time.
   *
   * Must be an integer of 1 or more; anything else makes
   * {@linkcode createPool} throw a `RangeError`.
   */
  concurrency: number;
}

/** Per task options accepted by {@linkcode Pool.add}. */
export interface AddOptions {
  /**
   * How urgent the task is. Higher numbers are more urgent, and tasks with the
   * same priority run in the order they were added. Defaults to `0`.
   */
  priority?: number;
  /**
   * Cancels the task while it is still queued: the task leaves the queue at
   * once and its promise rejects with `signal.reason`. Once the pool has
   * started the task the signal is handed to `fn` and the pool no longer
   * reacts to it.
   */
  signal?: AbortSignal;
}

/** The work a pool runs. */
export type Task<T> = (signal?: AbortSignal) => T | Promise<T>;

/** A pool of tasks. */
export interface Pool {
  /**
   * Queues `fn` and returns a promise for its outcome. `add` never throws: a
   * task that throws rejects the returned promise instead.
   */
  add<T>(fn: Task<T>, options?: AddOptions): Promise<T>;
  /** Stops the pool from starting tasks. Running tasks carry on. */
  pause(): void;
  /** Lifts a pause and starts queued tasks again. */
  resume(): void;
  /**
   * Drops every queued task, rejecting each of their promises with a new
   * {@linkcode PoolClearedError}. Running tasks are left alone and the paused
   * state is kept.
   */
  clear(): void;
  /**
   * Returns a promise that fulfills once the pool is idle, that is once it has
   * neither queued nor running tasks. It never rejects.
   */
  onIdle(): Promise<void>;
  /** The number of tasks waiting for a slot. */
  readonly queued: number;
  /** The number of tasks currently running. */
  readonly running: number;
  /** Whether the pool is paused. */
  readonly paused: boolean;
}

/** The rejection {@linkcode Pool.clear} gives to the tasks it drops. */
export class PoolClearedError extends Error {
  constructor(message = "The task pool was cleared before the task could run") {
    super(message);
    this.name = "PoolClearedError";
    // Keeps `instanceof` working even if the class is transpiled down.
    Object.setPrototypeOf(this, PoolClearedError.prototype);
  }
}

/**
 * Creates an empty pool that is not paused.
 *
 * @param options The pool options. `concurrency` must be an integer of 1 or
 * more.
 * @throws RangeError If `concurrency` is not such an integer.
 */
export function createPool(options: PoolOptions): Pool {
  const concurrency = options.concurrency;
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new RangeError(
      `concurrency must be an integer of 1 or more, received ${String(concurrency)}`,
    );
  }

  const queue = new TaskQueue();
  const idleWaiters: Array<() => void> = [];

  let sequence = 0;
  let runningCount = 0;
  let paused = false;
  let refillScheduled = false;

  /**
   * Starts queued tasks for as long as the pool runs and a free slot exists.
   * Called synchronously by `add` and `resume`, and from a microtask when a
   * slot is freed.
   */
  function pump(): void {
    while (!paused && runningCount < concurrency) {
      const record = queue.pop();
      if (record === undefined) {
        return;
      }
      start(record);
    }
  }

  /**
   * Refills freed slots through a promise callback only. A microtask always
   * runs before the next macrotask, so nothing is left undone by then.
   */
  function scheduleRefill(): void {
    if (refillScheduled) {
      return;
    }
    refillScheduled = true;
    void Promise.resolve().then(() => {
      refillScheduled = false;
      pump();
    });
  }

  /** Calls `fn` for a queued task and keeps the books while it runs. */
  function start(record: TaskRecord): void {
    record.state = "running";
    // From here on the pool ignores the signal; reacting to it is the task's
    // job, which is why `fn` receives it.
    detach(record);
    const fn = record.fn as Task<unknown>;
    record.fn = undefined;
    runningCount += 1;

    let value: unknown;
    try {
      value = fn(record.signal);
    } catch (error) {
      finish(record, true, error);
      return;
    }

    if (isThenable(value)) {
      // `Promise.resolve` adopts foreign thenables, so the handlers below run
      // exactly once however odd `then` behaves.
      void Promise.resolve(value).then(
        (resolved) => finish(record, false, resolved),
        (reason) => finish(record, true, reason),
      );
      return;
    }

    finish(record, false, value);
  }

  /** Frees the slot the task held and settles the promise `add` returned. */
  function finish(record: TaskRecord, failed: boolean, value: unknown): void {
    record.state = "done";
    record.fn = undefined;
    runningCount -= 1;
    if (failed) {
      record.reject(value);
    } else {
      record.resolve(value);
    }
    scheduleRefill();
    notifyIdle();
  }

  /** Drops a queued task without ever calling it. */
  function drop(record: TaskRecord, reason: unknown): void {
    if (record.state !== "queued") {
      return;
    }
    record.state = "done";
    record.fn = undefined;
    queue.remove(record);
    detach(record);
    record.reject(reason);
    notifyIdle();
  }

  /** Stops listening to the task's abort signal, if it has one. */
  function detach(record: TaskRecord): void {
    const { signal, onAbort } = record;
    if (signal !== undefined && onAbort !== undefined) {
      signal.removeEventListener("abort", onAbort);
    }
    record.onAbort = undefined;
  }

  /** Wakes everyone waiting on idle, if the pool is idle. */
  function notifyIdle(): void {
    if (runningCount !== 0 || queue.size !== 0 || idleWaiters.length === 0) {
      return;
    }
    const waiters = idleWaiters.splice(0, idleWaiters.length);
    for (const wake of waiters) {
      wake();
    }
  }

  function add<T>(fn: Task<T>, options?: AddOptions): Promise<T> {
    const signal = options?.signal;
    if (signal !== undefined && signal.aborted) {
      // Never queued, never called: the outcome is already known.
      return Promise.reject(signal.reason);
    }

    const { promise, resolve, reject } = createDeferred<unknown>();
    const record: TaskRecord = {
      priority: priorityOf(options?.priority),
      seq: sequence++,
      signal,
      state: "queued",
      fn,
      resolve,
      reject,
      onAbort: undefined,
    };
    queue.push(record);

    if (signal !== undefined) {
      const onAbort = () => {
        drop(record, signal.reason);
      };
      record.onAbort = onAbort;
      signal.addEventListener("abort", onAbort);
    }

    pump();
    return promise as Promise<T>;
  }

  function pause(): void {
    paused = true;
  }

  function resume(): void {
    if (!paused) {
      return;
    }
    paused = false;
    pump();
  }

  function clear(): void {
    for (const record of queue.takeAll()) {
      record.state = "done";
      record.fn = undefined;
      detach(record);
      record.reject(new PoolClearedError());
    }
    notifyIdle();
  }

  function onIdle(): Promise<void> {
    if (runningCount === 0 && queue.size === 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      idleWaiters.push(resolve);
    });
  }

  return {
    add,
    pause,
    resume,
    clear,
    onIdle,
    get queued() {
      return queue.size;
    },
    get running() {
      return runningCount;
    },
    get paused() {
      return paused;
    },
  };
}

type TaskState = "queued" | "running" | "done";

/** One task, from the moment `add` takes it until it leaves the pool. */
interface TaskRecord {
  /** Higher is more urgent. */
  readonly priority: number;
  /** Order of arrival; breaks ties between equal priorities. */
  readonly seq: number;
  readonly signal: AbortSignal | undefined;
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason?: unknown) => void;
  state: TaskState;
  /** The work itself, held only while the task has not started yet. */
  fn: Task<unknown> | undefined;
  /** The abort listener, held only while it is attached. */
  onAbort: (() => void) | undefined;
}

/**
 * A binary heap of queued tasks: highest priority first, and among equal
 * priorities the one added first.
 *
 * Positions are kept in a map so an arbitrary task can be removed in O(log n),
 * which an abort signal or `clear()` needs to do.
 */
class TaskQueue {
  private readonly items: TaskRecord[] = [];
  private readonly positions = new Map<TaskRecord, number>();

  /** The number of queued tasks. */
  get size(): number {
    return this.items.length;
  }

  /** Adds a task at the end of the heap. */
  push(record: TaskRecord): void {
    this.items.push(record);
    this.positions.set(record, this.items.length - 1);
    this.siftUp(this.items.length - 1);
  }

  /** Takes the most urgent task, if any. */
  pop(): TaskRecord | undefined {
    const last = this.items.length - 1;
    if (last < 0) {
      return undefined;
    }
    const top = this.items[0];
    this.positions.delete(top);
    if (last > 0) {
      const moved = this.items[last];
      this.items[0] = moved;
      this.positions.set(moved, 0);
    }
    this.items.length = last;
    if (last > 0) {
      this.siftDown(0);
    }
    return top;
  }

  /**
   * Takes one task out of the heap wherever it sits. Returns whether the task
   * was there.
   */
  remove(record: TaskRecord): boolean {
    const index = this.positions.get(record);
    if (index === undefined) {
      return false;
    }
    this.positions.delete(record);
    const last = this.items.length - 1;
    if (index !== last) {
      const moved = this.items[last];
      this.items[index] = moved;
      this.positions.set(moved, index);
    }
    this.items.length = last;
    if (index !== last) {
      this.siftUp(index);
      this.siftDown(index);
    }
    return true;
  }

  /** Takes every queued task out and empties the heap. */
  takeAll(): TaskRecord[] {
    const taken = this.items.splice(0, this.items.length);
    this.positions.clear();
    return taken;
  }

  private siftUp(start: number): void {
    const { items, positions } = this;
    let child = start;
    while (child > 0) {
      const parent = (child - 1) >> 1;
      const up = items[child];
      const down = items[parent];
      if (!this.higherFirst(up, down)) {
        return;
      }
      items[parent] = up;
      items[child] = down;
      positions.set(up, parent);
      positions.set(down, child);
      child = parent;
    }
  }

  private siftDown(start: number): void {
    const { items, positions } = this;
    const size = items.length;
    let parent = start;
    while (true) {
      const left = parent * 2 + 1;
      if (left >= size) {
        return;
      }
      let child = left;
      const right = left + 1;
      if (right < size && this.higherFirst(items[right], items[left])) {
        child = right;
      }
      const best = items[child];
      const node = items[parent];
      if (!this.higherFirst(best, node)) {
        return;
      }
      items[parent] = best;
      items[child] = node;
      positions.set(best, parent);
      positions.set(node, child);
      parent = child;
    }
  }

  private higherFirst(a: TaskRecord, b: TaskRecord): boolean {
    if (a.priority !== b.priority) {
      return a.priority > b.priority;
    }
    return a.seq < b.seq;
  }
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

/** Missing, unusable or absent priorities are all treated as `0`. */
function priorityOf(priority: number | undefined): number {
  return typeof priority === "number" && !Number.isNaN(priority)
    ? priority
    : 0;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  if (value === null) {
    return false;
  }
  const kind = typeof value;
  if (kind !== "object" && kind !== "function") {
    return false;
  }
  return typeof (value as PromiseLike<unknown>).then === "function";
}
