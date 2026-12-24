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

// ---------------------------------------------------------------------------
// Internal bookkeeping
// ---------------------------------------------------------------------------

interface QueuedTask {
  seq: number;
  priority: number;
  fn: Task<any>;
  signal: AbortSignal | undefined;
  resolve: (value: any) => void;
  reject: (reason: any) => void;
  onAbort: () => void;
  active: boolean;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createPool(options: PoolOptions): Pool {
  const { concurrency } = options;

  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new RangeError("concurrency must be an integer >= 1");
  }

  let isPaused = false;
  let runningCount = 0;
  let seq = 0;
  const queue: QueuedTask[] = [];
  let idleWaiters: Array<() => void> = [];

  // -----------------------------------------------------------------------
  // Idle bookkeeping
  // -----------------------------------------------------------------------

  function checkIdle(): void {
    if (queue.length === 0 && runningCount === 0) {
      const waiters = idleWaiters;
      idleWaiters = [];
      for (let i = 0; i < waiters.length; i++) waiters[i]();
    }
  }

  // -----------------------------------------------------------------------
  // Scheduling
  // -----------------------------------------------------------------------

  /**
   * Start queued tasks synchronously for as long as the pool is not paused
   * and a free slot exists.  Called synchronously from `add` and `resume`,
   * and asynchronously (via a microtask) after every task settlement.
   */
  function drain(): void {
    while (!isPaused && runningCount < concurrency && queue.length > 0) {
      // Pick highest priority; ties broken by lowest seq (FIFO).
      let best = 0;
      for (let i = 1; i < queue.length; i++) {
        const b = queue[i];
        const a = queue[best];
        if (
          b.priority > a.priority ||
          (b.priority === a.priority && b.seq < a.seq)
        ) {
          best = i;
        }
      }
      const task = queue.splice(best, 1)[0];
      task.active = false;
      startTask(task);
    }
    checkIdle();
  }

  /** Schedule the next drain as a microtask (no timers). */
  function scheduleDrain(): void {
    Promise.resolve().then(drain);
  }

  // -----------------------------------------------------------------------
  // Task lifecycle
  // -----------------------------------------------------------------------

  function startTask(task: QueuedTask): void {
    runningCount++;

    // The task is now running – the abort signal no longer affects the pool.
    if (task.signal) {
      task.signal.removeEventListener("abort", task.onAbort);
    }

    let result: any;
    try {
      result = task.fn(task.signal);
    } catch (e) {
      runningCount--;
      task.reject(e);
      scheduleDrain();
      return;
    }

    if (
      result !== null &&
      result !== undefined &&
      typeof result.then === "function"
    ) {
      // Thenable / Promise – wait for it to settle.
      result.then(
        (val: any) => {
          runningCount--;
          task.resolve(val);
          scheduleDrain();
        },
        (err: any) => {
          runningCount--;
          task.reject(err);
          scheduleDrain();
        },
      );
    } else {
      // Non-promise value settles immediately.
      runningCount--;
      task.resolve(result);
      scheduleDrain();
    }
  }

  // -----------------------------------------------------------------------
  // Pool interface
  // -----------------------------------------------------------------------

  const pool: Pool = {
    add<T>(fn: Task<T>, addOptions?: AddOptions): Promise<T> {
      const priority = addOptions?.priority ?? 0;
      const signal = addOptions?.signal;

      // Already-aborted signal: never queue, never call fn.
      if (signal?.aborted) {
        return Promise.reject<T>(signal.reason);
      }

      let resolve!: (value: T) => void;
      let reject!: (reason: any) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });

      const task: QueuedTask = {
        seq: seq++,
        priority,
        fn: fn as Task<any>,
        signal,
        resolve: resolve as (value: any) => void,
        reject,
        onAbort: () => {},
        active: true,
      };

      // Register abort handler while the task is in the queue.
      if (signal) {
        task.onAbort = () => {
          if (task.active) {
            task.active = false;
            const idx = queue.indexOf(task);
            if (idx !== -1) queue.splice(idx, 1);
            task.reject(signal.reason);
            checkIdle();
          }
        };
        signal.addEventListener("abort", task.onAbort, { once: true });
      }

      queue.push(task);

      // Start tasks synchronously before returning (spec § "add starts
      // tasks synchronously").
      drain();

      return promise;
    },

    pause(): void {
      isPaused = true;
    },

    resume(): void {
      if (!isPaused) return;
      isPaused = false;
      drain();
    },

    clear(): void {
      const dropped = queue.splice(0);
      for (const task of dropped) {
        task.active = false;
        if (task.signal) {
          task.signal.removeEventListener("abort", task.onAbort);
        }
        task.reject(new PoolClearedError());
      }
      checkIdle();
    },

    onIdle(): Promise<void> {
      if (queue.length === 0 && runningCount === 0) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        idleWaiters.push(resolve);
      });
    },

    get queued(): number {
      return queue.length;
    },

    get running(): number {
      return runningCount;
    },

    get paused(): boolean {
      return isPaused;
    },
  };

  return pool;
}
