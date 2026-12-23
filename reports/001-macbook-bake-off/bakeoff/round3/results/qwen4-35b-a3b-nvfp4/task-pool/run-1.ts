 *
 * @module
 */

/** Options for {@linkcode createPool}. */
export interface PoolOptions {
  /**
   * How many tasks may run at the same time. Must be an integer of `1` or
   * more, otherwise `createPool` throws a `RangeError`.
   */
  concurrency: number;
}

/** Options for {@linkcode Pool.add}. */
export interface AddOptions {
  /**
   * How urgent the task is. A higher number starts sooner; among equal
   * priorities the task added first starts first. Defaults to `0`.
   */
  priority?: number;
  /**
   * Cancels the task while it is still queued. Once the pool has started the
   * task the signal is handed to `fn` and the pool no longer reacts to it.
   */
  signal?: AbortSignal;
}

/** The work a pool runs. */
export type Task<T> = (signal?: AbortSignal) => T | Promise<T>;

/** A pool of tasks. */
export interface Pool {
  /**
   * Queues `fn` and returns a promise for its outcome. The pool starts tasks
   * before `add` returns, for as long as it is not paused and a slot is free.
   */
  add<T>(fn: Task<T>, options?: AddOptions): Promise<T>;
  /** Stops the pool from starting queued tasks. Running tasks carry on. */
  pause(): void;
  /** Lifts a pause and starts queued tasks, if slots are free. */
  resume(): void;
  /**
   * Drops every queued task, rejecting each promise with a
   * {@linkcode PoolClearedError}. Running tasks are left alone.
   */
  clear(): void;
  /**
   * Resolves with `undefined` once nothing is queued and nothing is running.
   * Resolves right away when the pool already is idle.
   */
  onIdle(): Promise<void>;
  /** How many tasks are queued. */
  readonly queued: number;
  /** How many tasks are running. */
  readonly running: number;
  /** Whether the pool is paused. */
  readonly paused: boolean;
}

/** Rejected in place of every queued task when the pool is cleared. */
export class PoolClearedError extends Error {
  constructor(message: string = "The pool was cleared before the task started") {
    super(message);
    this.name = "PoolClearedError";
  }
}

/** Where a queued task currently is. `done` covers finished and dropped. */
type EntryState = "queued" | "running" | "done";

interface TaskEntry {
  /** Insertion counter, used to break priority ties. */
  readonly seq: number;
  readonly priority: number;
  readonly fn: Task<unknown>;
  readonly signal: AbortSignal | undefined;
  state: EntryState;
  /** The installed abort listener, so it can be removed again. */
  onAbort: (() => void) | undefined;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}

/** True when `a` starts before `b`. */
function sooner(a: TaskEntry, b: TaskEntry): boolean {
  if (a.priority !== b.priority) return a.priority > b.priority;
  return a.seq < b.seq;
}

/**
 * A binary heap of queued tasks: highest priority first, then insertion
 * order. Entries that no longer want to run are left in place and skipped when
 * they reach the top, which keeps removal cheap.
 */
class TaskQueue {
  #items: TaskEntry[] = [];

  /** Adds `entry` to the queue. */
  push(entry: TaskEntry): void {
    const items = this.#items;
    items.push(entry);
    let index = items.length - 1;
    while (index > 0) {
      const parent = (index - 1) >>> 1;
      if (!sooner(items[index]!, items[parent]!)) break;
      const held = items[index]!;
      items[index] = items[parent]!;
      items[parent] = held;
      index = parent;
    }
  }

  /** Removes and returns the entry to start, or `undefined` when empty. */
  next(): TaskEntry | undefined {
    const items = this.#items;
    while (items.length > 0 && items[0]!.state !== "queued") {
      this.#removeHead();
    }
    if (items.length === 0) return undefined;
    const entry = items[0]!;
    this.#removeHead();
    return entry;
  }

  /** Removes and returns every entry still in the queue. */
  drain(): TaskEntry[] {
    return this.#items.splice(0, this.#items.length);
  }

  #removeHead(): void {
    const items = this.#items;
    const last = items.pop()!;
    if (items.length === 0) return;
    items[0] = last;
    this.#siftDown(0);
  }

  #siftDown(start: number): void {
    const items = this.#items;
    const size = items.length;
    const value = items[start]!;
    let index = start;
    for (;;) {
      const left = index * 2 + 1;
      if (left >= size) break;
      let child = left;
      const right = left + 1;
      if (right < size && sooner(items[right]!, items[left]!)) child = right;
      if (!sooner(items[child]!, value)) break;
      items[index] = items[child]!;
      index = child;
    }
    items[index] = value;
  }
}

/**
 * Creates a pool that runs at most `concurrency` tasks at a time.
 *
 * @throws {RangeError} if `concurrency` is not an integer of `1` or more.
 */
export function createPool(options: PoolOptions): Pool {
  const { concurrency } = options;
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new RangeError(
      `concurrency must be an integer of 1 or more, received ${
        String(concurrency)
      }`,
    );
  }

  const queue = new TaskQueue();
  /** Resolvers of the pending `onIdle` promises. */
  const idle = Array<(value: undefined) => void>();
  let sequence = 0;
  let queuedCount = 0;
  let runningCount = 0;
  let pausedState = false;

  /** Stops listening for the entry's abort signal. */
  function detach(entry: TaskEntry): void {
    const listener = entry.onAbort;
    if (listener === undefined) return;
    entry.onAbort = undefined;
    entry.signal?.removeEventListener("abort", listener);
  }

  /** Gives up on a queued task without running it. */
  function drop(entry: TaskEntry, reason: unknown): void {
    if (entry.state !== "queued") return;
    entry.state = "done";
    detach(entry);
    queuedCount -= 1;
    entry.reject(reason);
    checkIdle();
  }

  /** Hands a queued task to `fn`, once. */
  function launch(entry: TaskEntry): void {
    detach(entry);
    entry.state = "running";
    queuedCount -= 1;
    runningCount += 1;

    let outcome: Promise<unknown>;
    try {
      const result = entry.signal === undefined
        ? entry.fn()
        : entry.fn(entry.signal);
      outcome = Promise.resolve(result);
    } catch (error) {
      // A synchronous throw counts as a rejection. The promise created here is
      // handled by the `then` below, so it never goes unhandled.
      outcome = Promise.reject(error);
    }
    outcome.then(
      (value) => finish(entry, value, true),
      (reason: unknown) => finish(entry, reason, false),
    );
  }

  /** Frees the slot a task held, settles its promise and carries on. */
  function finish(entry: TaskEntry, value: unknown, ok: boolean): void {
    entry.state = "done";
    runningCount -= 1;
    if (ok) {
      entry.resolve(value);
    } else {
      entry.reject(value);
    }
    pump();
    checkIdle();
  }

  /** Starts queued tasks while not paused and a slot is free. */
  function pump(): void {
    while (!pausedState && runningCount < concurrency) {
      const entry = queue.next();
      if (entry === undefined) return;
      launch(entry);
    }
  }

  /** Wakes every waiting `onIdle` promise once the pool is idle. */
  function checkIdle(): void {
    if (queuedCount > 0 || runningCount > 0 || idle.length === 0) return;
    const waiting = idle.splice(0, idle.length);
    for (const wake of waiting) wake(undefined);
  }

  function add<T>(fn: Task<T>, options?: AddOptions): Promise<T> {
    const signal = options?.signal;
    if (signal !== undefined && signal.aborted) {
      return Promise.reject(signal.reason);
    }

    const entry: TaskEntry = {
      seq: sequence++,
      priority: options?.priority ?? 0,
      fn,
      signal,
      state: "queued",
      onAbort: undefined,
      resolve: () => {},
      reject: () => {},
    };
    const promise = new Promise<unknown>((resolve, reject) => {
      entry.resolve = resolve;
      entry.reject = reject;
    }) as Promise<T>;

    queue.push(entry);
    queuedCount += 1;
    if (signal !== undefined) {
      // Installed before pumping, so a task started below cannot miss it.
      entry.onAbort = () => drop(entry, signal.reason);
      signal.addEventListener("abort", entry.onAbort, { once: true });
    }
    pump();
    return promise;
  }

  return {
    add,
    pause(): void {
      pausedState = true;
    },
    resume(): void {
      pausedState = false;
      pump();
    },
    clear(): void {
      const dropped = queue.drain();
      queuedCount = 0;
      for (const entry of dropped) {
        if (entry.state !== "queued") continue;
        entry.state = "done";
        detach(entry);
        entry.reject(new PoolClearedError());
      }
      checkIdle();
    },
    onIdle(): Promise<void> {
      if (queuedCount === 0 && runningCount === 0) return Promise.resolve();
      return new Promise<void>((resolve) => {
        idle.push(resolve);
      });
    },
    get queued(): number {
      return queuedCount;
    },
    get running(): number {
      return runningCount;
    },
    get paused(): boolean {
      return pausedState;
    },
  };
}
