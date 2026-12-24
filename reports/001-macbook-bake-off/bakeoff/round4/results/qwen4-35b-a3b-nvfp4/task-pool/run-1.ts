/**
 * A pool of async tasks.
 *
 * - At most `concurrency` tasks run at any moment.
 * - Queued tasks carry a priority; the most urgent one runs next and equal
 *   priorities run in insertion order.
 * - The pool can be paused and resumed.
 * - A queued task can be dropped through an `AbortSignal`.
 * - `onIdle()` fulfills once nothing is queued and nothing is running.
 *
 * Tasks are started in two places, both synchronously: `add` and `resume`.
 * A slot freed by a settled task is refilled by the pool itself, through
 * promise callbacks only (no timers), so nothing has to poke the pool again.
 */

export interface PoolOptions {
  /**
   * How many tasks may run at the same time.
   * Must be an integer of 1 or more.
   */
  concurrency: number;
}

export interface AddOptions {
  /**
   * How urgent the task is. A higher number is more urgent.
   * @default 0
   */
  priority?: number;
  /**
   * While the task is still queued, aborting this signal drops the task and
   * rejects the promise `add` returned with `signal.reason`. A task that is
   * already running is left alone, which is why `fn` receives the signal.
   */
  signal?: AbortSignal;
}

/** Work for the pool to do. */
export type Task<T> = (signal?: AbortSignal) => T | Promise<T>;

export interface Pool {
  /** Queues `fn` and returns a promise for its outcome. Never throws. */
  add<T>(fn: Task<T>, options?: AddOptions): Promise<T>;
  /** Stops the pool from starting tasks. Running tasks carry on. */
  pause(): void;
  /** Lifts a pause and starts tasks again. */
  resume(): void;
  /** Drops every queued task, leaving running tasks and the paused state alone. */
  clear(): void;
  /** Fulfills once the pool is idle, right away if it already is. */
  onIdle(): Promise<void>;
  /** How many tasks are queued. */
  readonly queued: number;
  /** How many tasks are running. */
  readonly running: number;
  /** Whether the pool is paused. */
  readonly paused: boolean;
}

/** Rejection of every queued task dropped by `clear`. */
export class PoolClearedError extends Error {
  constructor(message = "The task pool was cleared") {
    super(message);
    this.name = "PoolClearedError";
  }
}

/** Bookkeeping for one task handed to the pool. */
interface Entry {
  /** Insertion sequence, breaks priority ties in favour of the earlier task. */
  order: number;
  priority: number;
  state: "queued" | "running" | "done";
  signal: AbortSignal | undefined;
  /** The abort listener that was attached, so it can be detached again. */
  onAbort: (() => void) | undefined;
  fn: Task<unknown>;
  /** The promise handed back to the caller of `add`. */
  promise: Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}

/** How a task ended, as far as the pool is concerned. */
type Outcome =
  | { failed: false; value: unknown }
  | { failed: true; reason: unknown };

/** True for promises and for any other thenable. */
function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  if (value === null) return false;
  const kind = typeof value;
  if (kind !== "object" && kind !== "function") return false;
  return typeof (value as PromiseLike<unknown>).then === "function";
}

/** A promise whose settle functions are reachable from the outside. */
function deferred(): {
  promise: Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
} {
  let resolve!: (value: unknown) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<unknown>((fulfill, fail) => {
    resolve = fulfill as (value: unknown) => void;
    reject = fail as (reason: unknown) => void;
  });
  return { promise, resolve, reject };
}

export function createPool(options: PoolOptions): Pool {
  const concurrency = options.concurrency;
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new RangeError(
      `concurrency must be an integer of 1 or more, received ${String(concurrency)}`,
    );
  }

  /**
   * The queue of tasks that have not started yet, held as a binary max-heap
   * ordered by priority and then by insertion order. A task whose signal
   * aborted stays in the heap until it bubbles up to the top, so `queued` is
   * counted separately and stale entries are skipped in `dequeue`.
   */
  const heap: Entry[] = [];
  /** Settlers of the promises handed out by `onIdle`. */
  const idleWaiters: Array<() => void> = [];

  let sequence = 0;
  let queued = 0;
  let running = 0;
  let paused = false;
  let pumpScheduled = false;

  // ---------------------------------------------------------------- queue ---

  /** Whether `entry` is due before `other`. */
  function runsFirst(entry: Entry, other: Entry): boolean {
    if (entry.priority !== other.priority) return entry.priority > other.priority;
    return entry.order < other.order;
  }

  function swap(left: number, right: number): void {
    const held = heap[left]!;
    heap[left] = heap[right]!;
    heap[right] = held;
  }

  function siftUp(index: number): void {
    let child = index;
    while (child > 0) {
      const parent = (child - 1) >>> 1;
      if (!runsFirst(heap[child]!, heap[parent]!)) return;
      swap(child, parent);
      child = parent;
    }
  }

  function siftDown(index: number): void {
    let parent = index;
    for (;;) {
      let child = parent * 2 + 1;
      if (child >= heap.length) return;
      if (child + 1 < heap.length && runsFirst(heap[child + 1]!, heap[child]!)) {
        child += 1;
      }
      if (!runsFirst(heap[child]!, heap[parent]!)) return;
      swap(parent, child);
      parent = child;
    }
  }

  function enqueue(entry: Entry): void {
    heap.push(entry);
    siftUp(heap.length - 1);
    queued += 1;
  }

  /** Takes the most urgent queued task, skipping entries that were dropped. */
  function dequeue(): Entry | undefined {
    for (;;) {
      if (heap.length === 0) return undefined;
      const entry = heap[0]!;
      const last = heap.pop()!;
      if (heap.length > 0) {
        heap[0] = last;
        siftDown(0);
      }
      if (entry.state === "queued") return entry;
    }
  }

  // ---------------------------------------------------------------- abort ---

  function detachAbort(entry: Entry): void {
    const signal = entry.signal;
    const onAbort = entry.onAbort;
    if (signal === undefined || onAbort === undefined) return;
    signal.removeEventListener("abort", onAbort);
    entry.onAbort = undefined;
  }

  function watchAbort(entry: Entry): void {
    const signal = entry.signal;
    if (signal === undefined) return;
    const onAbort = (): void => {
      // Only a queued task can be dropped; a running task keeps its slot.
      if (entry.state !== "queued") return;
      entry.state = "done";
      queued -= 1;
      detachAbort(entry);
      entry.reject(signal.reason);
      notifyIdle();
    };
    entry.onAbort = onAbort;
    signal.addEventListener("abort", onAbort);
  }

  // ----------------------------------------------------------------- idle ---

  function notifyIdle(): void {
    if (queued !== 0 || running !== 0 || idleWaiters.length === 0) return;
    const waiting = idleWaiters.splice(0, idleWaiters.length);
    for (const resolve of waiting) resolve();
  }

  // ----------------------------------------------------------------- pump ---

  /** Refills free slots once the current call stack is done with them. */
  function schedulePump(): void {
    if (pumpScheduled) return;
    pumpScheduled = true;
    void Promise.resolve().then(() => {
      pumpScheduled = false;
      pump();
    });
  }

  function pump(): void {
    while (!paused && running < concurrency) {
      const entry = dequeue();
      if (entry === undefined) return;
      start(entry);
    }
  }

  // ---------------------------------------------------------------- start ---

  /** Ends a task: frees its slot, settles its promise, maybe refills. */
  function finish(entry: Entry, outcome: Outcome): void {
    if (entry.state !== "running") return;
    entry.state = "done";
    detachAbort(entry);
    running -= 1;
    if (outcome.failed) {
      entry.reject(outcome.reason);
    } else {
      entry.resolve(outcome.value);
    }
    notifyIdle();
    schedulePump();
  }

  function start(entry: Entry): void {
    entry.state = "running";
    // From here on an abort is the task's own business: `fn` got the signal.
    detachAbort(entry);
    running += 1;
    try {
      const outcome = entry.fn(entry.signal);
      if (isPromiseLike(outcome)) {
        void Promise.resolve(outcome).then(
          (value) => finish(entry, { failed: false, value }),
          (reason) => finish(entry, { failed: true, reason }),
        );
      } else {
        finish(entry, { failed: false, value: outcome });
      }
    } catch (error) {
      finish(entry, { failed: true, reason: error });
    }
  }

  // ------------------------------------------------------------- interface ---

  function add<T>(fn: Task<T>, options?: AddOptions): Promise<T> {
    const signal = options?.signal;
    if (signal !== undefined && signal.aborted) {
      return Promise.reject(signal.reason);
    }
    const { promise, resolve, reject } = deferred();
    const entry: Entry = {
      order: (sequence += 1),
      priority: options?.priority ?? 0,
      state: "queued",
      signal,
      onAbort: undefined,
      fn,
      promise,
      resolve,
      reject,
    };
    enqueue(entry);
    watchAbort(entry);
    pump();
    return promise as Promise<T>;
  }

  function pause(): void {
    paused = true;
  }

  function resume(): void {
    if (paused === false) return;
    paused = false;
    pump();
  }

  function clear(): void {
    const dropped = heap.splice(0, heap.length);
    queued = 0;
    for (const entry of dropped) {
      if (entry.state !== "queued") continue;
      entry.state = "done";
      detachAbort(entry);
      entry.reject(new PoolClearedError());
    }
    notifyIdle();
  }

  function onIdle(): Promise<void> {
    if (queued === 0 && running === 0) return Promise.resolve();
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
    get queued(): number {
      return queued;
    },
    get running(): number {
      return running;
    },
    get paused(): boolean {
      return paused;
    },
  };
}
