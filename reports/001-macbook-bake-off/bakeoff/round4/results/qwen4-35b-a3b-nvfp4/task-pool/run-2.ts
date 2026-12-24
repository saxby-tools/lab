/**
 * A bounded pool of async tasks with priorities, pause/resume, cancellation by
 * abort signal and idle notification.
 *
 * The pool never uses timers: queued work is picked up from `add`, `resume`
 * and from promise callbacks alone.
 *
 * @module
 */

/** Options for {@linkcode createPool}. */
export interface PoolOptions {
  /**
   * How many tasks may run at the same time. Must be an integer of 1 or more,
   * otherwise {@linkcode createPool} throws a `RangeError`.
   */
  concurrency: number;
}

/** Options for {@linkcode Pool.add}. */
export interface AddOptions {
  /**
   * How urgent the task is. The pool always starts the queued task with the
   * highest priority next and keeps tasks of equal priority in the order they
   * were added. Defaults to `0`.
   */
  priority?: number;
  /**
   * Cancels the task while it waits in the queue: aborting the signal drops the
   * task at once, without waiting for a free slot, and its promise rejects with
   * `signal.reason`. The same signal is handed to `fn`, so a task that already
   * started can react to the abort itself.
   */
  signal?: AbortSignal;
}

/** The work a task performs. */
export type Task<T> = (signal?: AbortSignal) => T | Promise<T>;

/** A pool that runs async tasks with a limit on how many run at once. */
export interface Pool {
  /**
   * Queues `fn` and returns a promise for its outcome. `add` itself never
   * throws; whatever `fn` throws or rejects with reaches the caller through the
   * returned promise.
   */
  add<T>(fn: Task<T>, options?: AddOptions): Promise<T>;
  /**
   * Stops the pool from starting tasks. Running tasks carry on and tasks added
   * from now on wait in the queue. Pausing a paused pool does nothing.
   */
  pause(): void;
  /**
   * Lifts the pause and, before returning, starts queued tasks for as long as
   * slots are free. Resuming a pool that is not paused does nothing.
   */
  resume(): void;
  /**
   * Drops every queued task. Each dropped promise rejects with a new
   * {@linkcode PoolClearedError} and its task is never called. Running tasks,
   * the paused state and the usability of the pool are unaffected.
   */
  clear(): void;
  /**
   * Returns a promise that fulfills once the pool has neither queued nor
   * running tasks. It never rejects.
   */
  onIdle(): Promise<void>;
  /** How many tasks wait for a slot. */
  readonly queued: number;
  /** How many tasks are running right now. */
  readonly running: number;
  /** Whether the pool currently refuses to start tasks. */
  readonly paused: boolean;
}

/** The reason every queued task dropped by {@linkcode Pool.clear} rejects with. */
export class PoolClearedError extends Error {
  constructor(message = "the pool was cleared") {
    super(message);
    this.name = "PoolClearedError";
  }
}

/** Life cycle of a task inside a pool. */
type EntryState = "queued" | "running" | "done";

/** A task the pool has accepted, while it is queued or on its way out. */
interface Entry {
  fn: (signal?: AbortSignal) => unknown;
  priority: number;
  /** Insertion counter, used to break priority ties in favour of older tasks. */
  order: number;
  state: EntryState;
  /** Position in the priority queue, or `-1` when the entry is not queued. */
  index: number;
  signal: AbortSignal | undefined;
  /** The listener registered on `signal`, if any. */
  onAbort: (() => void) | undefined;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  if (value === null) return false;
  const kind = typeof value;
  if (kind !== "object" && kind !== "function") return false;
  return typeof (value as PromiseLike<unknown>).then === "function";
}

class TaskPool implements Pool {
  #concurrency: number;
  /** Queued entries held in a heap; `#queue[0]` starts next. */
  #queue: Entry[] = [];
  #running = 0;
  #isPaused = false;
  /** Insertion counter used to break priority ties. */
  #order = 0;
  #idleWaiters: Array<() => void> = [];
  /** Whether a refill of a freed slot is already queued as a microtask. */
  #refillPending = false;
  /** Guards against a drain that is already running on this stack. */
  #draining = false;

  constructor(options: PoolOptions) {
    const { concurrency } = options;
    if (!Number.isInteger(concurrency) || concurrency < 1) {
      throw new RangeError(
        `concurrency must be an integer of 1 or more, received ${concurrency}`,
      );
    }
    this.#concurrency = concurrency;
  }

  get queued(): number {
    return this.#queue.length;
  }

  get running(): number {
    return this.#running;
  }

  get paused(): boolean {
    return this.#isPaused;
  }

  add<T>(fn: Task<T>, options?: AddOptions): Promise<T> {
    const priority = options?.priority ?? 0;
    const signal = options?.signal;
    if (signal?.aborted === true) {
      // Already cancelled: never queued, `fn` never called.
      return Promise.reject(signal.reason);
    }
    let resolve!: (value: unknown) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<unknown>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const entry: Entry = {
      fn,
      priority,
      order: this.#order++,
      state: "queued",
      index: -1,
      signal,
      onAbort: undefined,
      resolve,
      reject,
    };
    if (signal !== undefined) {
      const onAbort = (): void => this.#discard(entry, signal.reason);
      entry.onAbort = onAbort;
      signal.addEventListener("abort", onAbort);
    }
    this.#enqueue(entry);
    this.#drain();
    return promise as Promise<T>;
  }

  pause(): void {
    this.#isPaused = true;
  }

  resume(): void {
    if (!this.#isPaused) return;
    this.#isPaused = false;
    this.#drain();
  }

  clear(): void {
    const queue = this.#queue;
    this.#queue = [];
    if (queue.length === 0) return;
    for (const entry of queue) {
      entry.index = -1;
      entry.state = "done";
      this.#detach(entry);
      entry.reject(new PoolClearedError());
    }
    this.#notifyIdle();
  }

  onIdle(): Promise<void> {
    if (this.#queue.length === 0 && this.#running === 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.#idleWaiters.push(resolve);
    });
  }

  // ---------------------------------------------------------------- scheduling

  /**
   * Starts queued tasks while the pool runs, is unpaused and has a free slot.
   * Reentrant calls are skipped: the drain already on this stack keeps going
   * and picks up whatever was added to it.
   */
  #drain(): void {
    if (this.#isPaused || this.#draining) return;
    this.#draining = true;
    try {
      while (
        !this.#isPaused && this.#running < this.#concurrency &&
        this.#queue.length > 0
      ) {
        const entry = this.#dequeue();
        if (entry === undefined) break;
        this.#start(entry);
      }
    } finally {
      this.#draining = false;
    }
  }

  /** Queues a refill of the slots freed by a task that just settled. */
  #refill(): void {
    if (this.#refillPending) return;
    this.#refillPending = true;
    void Promise.resolve().then(() => {
      this.#refillPending = false;
      this.#drain();
    });
  }

  /** Calls `fn`; the entry now holds one of the pool's slots. */
  #start(entry: Entry): void {
    // From here on the pool ignores the signal: reacting to it is the task's
    // job, which is why `fn` receives it.
    this.#detach(entry);
    entry.state = "running";
    this.#running++;
    let value: unknown;
    try {
      value = entry.fn(entry.signal);
    } catch (error) {
      this.#finish(entry, false, error);
      return;
    }
    if (isPromiseLike(value)) {
      try {
        // Both callbacks are attached, so the pool never leaves a rejection
        // unhandled; only the caller may ignore the promise `add` returned.
        value.then(
          (settled) => {
            this.#finish(entry, true, settled);
          },
          (error) => {
            this.#finish(entry, false, error);
          },
        );
      } catch (error) {
        this.#finish(entry, false, error);
      }
      return;
    }
    // A value that is not a promise settles at once, so the slot is free again
    // right away.
    this.#finish(entry, true, value);
  }

  /** Ends a running task, frees its slot and settles the caller's promise. */
  #finish(entry: Entry, ok: boolean, value: unknown): void {
    if (entry.state !== "running") return;
    entry.state = "done";
    this.#detach(entry);
    this.#running--;
    if (ok) {
      entry.resolve(value);
    } else {
      entry.reject(value);
    }
    this.#notifyIdle();
    this.#refill();
  }

  /**
   * Takes a queued entry out of the queue and rejects it. Does nothing once the
   * entry started or settled.
   */
  #discard(entry: Entry, reason: unknown): void {
    if (entry.state !== "queued") return;
    entry.state = "done";
    this.#unqueue(entry);
    this.#detach(entry);
    entry.reject(reason);
    this.#notifyIdle();
  }

  /** Stops the entry from being cancelled any more. */
  #detach(entry: Entry): void {
    if (entry.onAbort === undefined) return;
    entry.signal?.removeEventListener("abort", entry.onAbort);
    entry.onAbort = undefined;
  }

  /** Fulfills every pending `onIdle()` promise when no work is left. */
  #notifyIdle(): void {
    if (this.#queue.length > 0 || this.#running > 0) return;
    const waiters = this.#idleWaiters;
    if (waiters.length === 0) return;
    this.#idleWaiters = [];
    for (const resolve of waiters) resolve();
  }

  // ------------------------------------------------------------- priority heap

  #enqueue(entry: Entry): void {
    entry.index = this.#queue.length;
    this.#queue.push(entry);
    this.#siftUp(entry.index);
  }

  /** Removes the most urgent queued entry, if there is one. */
  #dequeue(): Entry | undefined {
    if (this.#queue.length === 0) return undefined;
    return this.#removeAt(0);
  }

  /** Removes the entry at `index`, keeping the heap property. */
  #removeAt(index: number): Entry {
    const queue = this.#queue;
    const size = queue.length;
    const removed = queue[index];
    const last = queue[size - 1];
    queue.pop();
    if (removed === last) return removed;
    queue[index] = last;
    last.index = index;
    if (index > 0 && this.#comesBefore(last, queue[(index - 1) >> 1])) {
      this.#siftUp(index);
    } else {
      this.#siftDown(index);
    }
    return removed;
  }

  #unqueue(entry: Entry): void {
    if (entry.index < 0) return;
    this.#removeAt(entry.index);
    entry.index = -1;
  }

  /** Whether `a` starts before `b`: higher priority first, then the older one. */
  #comesBefore(a: Entry, b: Entry): boolean {
    if (a.priority !== b.priority) return a.priority > b.priority;
    return a.order < b.order;
  }

  #siftUp(index: number): void {
    const queue = this.#queue;
    const entry = queue[index];
    let child = index;
    while (child > 0) {
      const parent = (child - 1) >> 1;
      if (!this.#comesBefore(entry, queue[parent])) break;
      queue[child] = queue[parent];
      queue[child].index = parent;
      child = parent;
    }
    queue[child] = entry;
    entry.index = child;
  }

  #siftDown(index: number): void {
    const queue = this.#queue;
    const entry = queue[index];
    const size = queue.length;
    let parent = index;
    for (;;) {
      const left = parent * 2 + 1;
      if (left >= size) break;
      let child = left;
      const right = left + 1;
      if (right < size && this.#comesBefore(queue[right], queue[left])) {
        child = right;
      }
      if (!this.#comesBefore(queue[child], entry)) break;
      queue[parent] = queue[child];
      queue[child].index = parent;
      parent = child;
    }
    queue[parent] = entry;
    entry.index = parent;
  }
}

/**
 * Creates a pool that runs at most `options.concurrency` tasks at once.
 *
 * @throws {RangeError} if `concurrency` is not an integer of 1 or more.
 */
export function createPool(options: PoolOptions): Pool {
  return new TaskPool(options);
}
