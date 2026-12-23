export interface PoolOptions {
  concurrency: number;
}

export interface AddOptions {
  priority?: number;
  signal?: AbortSignal;
}

export type Task<T> = (signal?: AbortSignal) => T | Promise<T>;

export interface Pool {
  add<T>(fn: Task<T>, options?: AddOptions): Promise<T>;
  pause(): void;
  resume(): void;
  clear(): void;
  onIdle(): Promise<void>;
  readonly queued: number;
  readonly running: number;
  readonly paused: boolean;
}

export class PoolClearedError extends Error {
  constructor(message = "Pool cleared") {
    super(message);
    this.name = "PoolClearedError";
    Object.setPrototypeOf(this, PoolClearedError.prototype);
  }
}

interface QueuedEntry {
  seq: number;
  priority: number;
  fn: Task<unknown>;
  signal: AbortSignal | undefined;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  onAbort: (() => void) | null;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) {
    return false;
  }
  return typeof (value as { then?: unknown }).then === "function";
}

export function createPool(options: PoolOptions): Pool {
  if (
    !options ||
    typeof options !== "object" ||
    !Number.isInteger(options.concurrency) ||
    options.concurrency < 1
  ) {
    throw new RangeError("concurrency must be an integer of 1 or more");
  }

  const concurrency = options.concurrency;

  const queue: QueuedEntry[] = [];
  let idleWaiters: Array<() => void> = [];
  let runningCount = 0;
  let pausedFlag = false;
  let nextSeq = 0;

  function notifyIdleIfIdle(): void {
    if (queue.length === 0 && runningCount === 0 && idleWaiters.length > 0) {
      const waiters = idleWaiters;
      idleWaiters = [];
      for (const resolve of waiters) {
        resolve();
      }
    }
  }

  function pump(): void {
    while (!pausedFlag && runningCount < concurrency && queue.length > 0) {
      let bestIndex = 0;
      for (let i = 1; i < queue.length; i++) {
        const candidate = queue[i];
        const best = queue[bestIndex];
        if (!candidate || !best) continue;
        if (
          candidate.priority > best.priority ||
          (candidate.priority === best.priority && candidate.seq < best.seq)
        ) {
          bestIndex = i;
        }
      }
      const removed = queue.splice(bestIndex, 1);
      const entry = removed[0];
      if (!entry) break;
      startEntry(entry);
    }
    notifyIdleIfIdle();
  }

  function startEntry(entry: QueuedEntry): void {
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener("abort", entry.onAbort);
      entry.onAbort = null;
    }

    runningCount++;

    let result: unknown;
    try {
      result = entry.fn(entry.signal);
    } catch (error) {
      runningCount--;
      entry.reject(error);
      return;
    }

    let thenable: boolean;
    try {
      thenable = isThenable(result);
    } catch (error) {
      runningCount--;
      entry.reject(error);
      return;
    }

    if (thenable) {
      try {
        void Promise.resolve(result).then(
          (value) => {
            runningCount--;
            entry.resolve(value);
            pump();
          },
          (reason) => {
            runningCount--;
            entry.reject(reason);
            pump();
          },
        );
      } catch (error) {
        runningCount--;
        entry.reject(error);
      }
      return;
    }

    runningCount--;
    entry.resolve(result);
  }

  function add<T>(fn: Task<T>, options?: AddOptions): Promise<T> {
    const signal = options?.signal;
    if (signal?.aborted) {
      return Promise.reject<T>(signal.reason);
    }

    const priority = options?.priority ?? 0;

    let resolvePromise!: (value: T | PromiseLike<T>) => void;
    let rejectPromise!: (reason: unknown) => void;
    const promise = new Promise<T>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });

    const entry: QueuedEntry = {
      seq: nextSeq++,
      priority,
      fn: fn as Task<unknown>,
      signal,
      resolve: resolvePromise as (value: unknown) => void,
      reject: rejectPromise,
      onAbort: null,
    };

    if (signal) {
      const onAbort = (): void => {
        const index = queue.indexOf(entry);
        if (index === -1) return;
        queue.splice(index, 1);
        entry.onAbort = null;
        rejectPromise(signal.reason);
        notifyIdleIfIdle();
      };
      entry.onAbort = onAbort;
      signal.addEventListener("abort", onAbort, { once: true });
    }

    queue.push(entry);
    pump();
    return promise;
  }

  function pause(): void {
    if (pausedFlag) return;
    pausedFlag = true;
  }

  function resume(): void {
    if (!pausedFlag) return;
    pausedFlag = false;
    pump();
  }

  function clear(): void {
    if (queue.length === 0) {
      notifyIdleIfIdle();
      return;
    }
    const dropped = queue.splice(0, queue.length);
    for (const entry of dropped) {
      if (entry.signal && entry.onAbort) {
        entry.signal.removeEventListener("abort", entry.onAbort);
        entry.onAbort = null;
      }
    }
    for (const entry of dropped) {
      entry.reject(new PoolClearedError());
    }
    notifyIdleIfIdle();
  }

  function onIdle(): Promise<void> {
    if (queue.length === 0 && runningCount === 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      idleWaiters.push(() => {
        resolve();
      });
    });
  }

  return {
    add,
    pause,
    resume,
    clear,
    onIdle,
    get queued(): number {
      return queue.length;
    },
    get running(): number {
      return runningCount;
    },
    get paused(): boolean {
      return pausedFlag;
    },
  };
}
