export class PoolClearedError extends Error {
  constructor() {
    super("Pool cleared");
    this.name = "PoolClearedError";
  }
}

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

interface QueueEntry {
  id: number;
  priority: number;
  task: Task<unknown>;
  signal: AbortSignal | undefined;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  settled: boolean;
  abortHandler: (() => void) | undefined;
}

export function createPool(options: PoolOptions): Pool {
  if (!Number.isInteger(options.concurrency) || options.concurrency < 1) {
    throw new RangeError("concurrency must be an integer >= 1");
  }

  const concurrency: number = options.concurrency;
  let paused = false;
  let queue: QueueEntry[] = [];
  let runningCount = 0;
  let idCounter = 0;
  let idleWaiters: Array<() => void> = [];

  function checkIdle(): void {
    if (queue.length === 0 && runningCount === 0) {
      if (idleWaiters.length > 0) {
        const waiters = idleWaiters;
        idleWaiters = [];
        for (const w of waiters) {
          w();
        }
      }
    }
  }

  function startNext(): void {
    while (!paused && runningCount < concurrency && queue.length > 0) {
      let bestIdx = 0;
      for (let i = 1; i < queue.length; i++) {
        if (
          queue[i].priority > queue[bestIdx].priority ||
          (queue[i].priority === queue[bestIdx].priority &&
            queue[i].id < queue[bestIdx].id)
        ) {
          bestIdx = i;
        }
      }

      const entry = queue.splice(bestIdx, 1)[0];
      runningCount++;

      // Task is now running – detach the queued-abort listener.
      if (entry.signal && entry.abortHandler) {
        entry.signal.removeEventListener("abort", entry.abortHandler);
        entry.abortHandler = undefined;
      }

      try {
        const result = entry.task(entry.signal);

        if (
          result instanceof Promise ||
          (result != null &&
            typeof (result as { then?: unknown }).then === "function")
        ) {
          Promise.resolve(result).then(
            (value: unknown) => {
              if (entry.settled) return;
              entry.settled = true;
              runningCount--;
              entry.resolve(value);
              scheduleDrain();
            },
            (reason: unknown) => {
              if (entry.settled) return;
              entry.settled = true;
              runningCount--;
              entry.reject(reason);
              scheduleDrain();
            },
          );
        } else {
          // Synchronous result – settle immediately and loop to fill the
          // freed slot without yielding.
          entry.settled = true;
          runningCount--;
          entry.resolve(result);
        }
      } catch (e) {
        entry.settled = true;
        runningCount--;
        entry.reject(e);
      }
    }
  }

  function scheduleDrain(): void {
    Promise.resolve().then(() => {
      startNext();
      checkIdle();
    });
  }

  function add<T>(fn: Task<T>, options?: AddOptions): Promise<T> {
    const priority = options?.priority ?? 0;
    const signal = options?.signal;

    // Already-aborted signal → never queue, never call fn.
    if (signal?.aborted) {
      return Promise.reject<T>(signal.reason);
    }

    let resolveFn!: (value: T) => void;
    let rejectFn!: (reason: unknown) => void;
    const promise = new Promise<T>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });

    const entry: QueueEntry = {
      id: idCounter++,
      priority,
      task: fn as Task<unknown>,
      signal,
      resolve: resolveFn as (v: unknown) => void,
      reject: rejectFn as (r: unknown) => void,
      settled: false,
      abortHandler: undefined,
    };

    if (signal) {
      entry.abortHandler = () => {
        if (entry.settled) return;
        entry.settled = true;
        const idx = queue.indexOf(entry);
        if (idx !== -1) {
          queue.splice(idx, 1);
        }
        entry.reject(signal.reason);
        checkIdle();
      };
      signal.addEventListener("abort", entry.abortHandler, { once: true });
    }

    queue.push(entry);

    // Draining is synchronous per the spec.
    startNext();
    checkIdle();

    return promise;
  }

  function pause(): void {
    paused = true;
  }

  function resume(): void {
    if (!paused) return;
    paused = false;
    startNext();
    checkIdle();
  }

  function clear(): void {
    const cleared = queue;
    queue = [];
    for (const entry of cleared) {
      if (entry.settled) continue;
      entry.settled = true;
      if (entry.signal && entry.abortHandler) {
        entry.signal.removeEventListener("abort", entry.abortHandler);
        entry.abortHandler = undefined;
      }
      entry.reject(new PoolClearedError());
    }
    checkIdle();
  }

  function onIdle(): Promise<void> {
    if (queue.length === 0 && runningCount === 0) {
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
    get queued(): number {
      return queue.length;
    },
    get running(): number {
      return runningCount;
    },
    get paused(): boolean {
      return paused;
    },
  };
}
