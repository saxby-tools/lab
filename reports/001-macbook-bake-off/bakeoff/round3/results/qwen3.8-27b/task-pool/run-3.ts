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
  constructor() {
    super("Pool cleared");
    this.name = "PoolClearedError";
  }
}

interface QueuedTask {
  id: number;
  priority: number;
  fn: Task<unknown>;
  signal: AbortSignal | undefined;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  abortHandler: (() => void) | undefined;
}

export function createPool(options: PoolOptions): Pool {
  const { concurrency } = options;
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new RangeError("concurrency must be an integer >= 1");
  }

  let paused = false;
  let runningCount = 0;
  let nextId = 0;
  const queue: QueuedTask[] = [];
  const idleResolvers: Array<() => void> = [];

  function checkIdle(): void {
    if (runningCount === 0 && queue.length === 0) {
      if (idleResolvers.length > 0) {
        const batch = idleResolvers.splice(0);
        for (const resolve of batch) {
          resolve();
        }
      }
    }
  }

  function drainQueue(): void {
    while (!paused && runningCount < concurrency && queue.length > 0) {
      // Select highest-priority task; break ties by insertion order (lowest id).
      let bestIdx = 0;
      for (let i = 1; i < queue.length; i++) {
        const a = queue[i]!;
        const b = queue[bestIdx]!;
        if (a.priority > b.priority || (a.priority === b.priority && a.id < b.id)) {
          bestIdx = i;
        }
      }
      const task = queue.splice(bestIdx, 1)[0]!;
      startTask(task);
    }
    checkIdle();
  }

  function startTask(task: QueuedTask): void {
    // Task is leaving the queue – detach the abort listener.
    if (task.abortHandler && task.signal) {
      task.signal.removeEventListener("abort", task.abortHandler);
      task.abortHandler = undefined;
    }

    runningCount++;

    let result: unknown;
    try {
      result = task.fn(task.signal);
    } catch (err) {
      runningCount--;
      task.reject(err);
      // Schedule an async refill in case the sync loop cannot continue.
      Promise.resolve().then(drainQueue).catch(() => {});
      return;
    }

    if (result instanceof Promise) {
      const p = result as Promise<unknown>;
      p.then(
        (val) => {
          runningCount--;
          task.resolve(val);
          drainQueue();
        },
        (err) => {
          runningCount--;
          task.reject(err);
          drainQueue();
        },
      ).catch(() => {});
    } else {
      // A non-promise value settles at once.
      runningCount--;
      task.resolve(result);
      // The caller (drainQueue's while-loop) will see the freed slot and
      // continue synchronously.  checkIdle runs at the end of that loop.
    }
  }

  return {
    add<T>(fn: Task<T>, opts?: AddOptions): Promise<T> {
      const priority = opts?.priority ?? 0;
      const signal = opts?.signal;

      let resolve!: (value: T) => void;
      let reject!: (reason: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });

      // Already aborted → never queued, fn never called.
      if (signal?.aborted) {
        reject(signal.reason);
        return promise;
      }

      const entry: QueuedTask = {
        id: nextId++,
        priority,
        fn: fn as Task<unknown>,
        signal,
        resolve: resolve as (value: unknown) => void,
        reject,
        abortHandler: undefined,
      };

      // Wire up abort-while-queued.
      if (signal) {
        const sig = signal;
        const handler = () => {
          if (entry.abortHandler) {
            sig.removeEventListener("abort", entry.abortHandler!);
            entry.abortHandler = undefined;
          }
          const idx = queue.indexOf(entry);
          if (idx !== -1) {
            queue.splice(idx, 1);
            reject(sig.reason);
            checkIdle();
          }
        };
        entry.abortHandler = handler;
        sig.addEventListener("abort", handler, { once: true });
      }

      queue.push(entry);
      drainQueue();
      return promise;
    },

    pause(): void {
      paused = true;
    },

    resume(): void {
      if (!paused) return;
      paused = false;
      drainQueue();
    },

    clear(): void {
      while (queue.length > 0) {
        const task = queue.pop()!;
        if (task.abortHandler && task.signal) {
          task.signal.removeEventListener("abort", task.abortHandler);
          task.abortHandler = undefined;
        }
        task.reject(new PoolClearedError());
      }
      checkIdle();
    },

    onIdle(): Promise<void> {
      if (runningCount === 0 && queue.length === 0) {
        return Promise.resolve(undefined);
      }
      return new Promise<void>((resolve) => {
        idleResolvers.push(() => resolve(undefined));
      });
    },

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
