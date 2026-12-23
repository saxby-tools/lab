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
    super("Pool was cleared");
    this.name = "PoolClearedError";
  }
}

interface QueuedTask {
  fn: Task<any>;
  priority: number;
  signal?: AbortSignal;
  resolve: (value: any) => void;
  reject: (reason?: any) => void;
  onAbort: () => void;
}

export function createPool(options: PoolOptions): Pool {
  if (!Number.isInteger(options.concurrency) || options.concurrency < 1) {
    throw new RangeError("concurrency must be an integer of 1 or more");
  }

  const queue: QueuedTask[] = [];
  const idleResolvers: (() => void)[] = [];
  let runningCount = 0;
  let isPaused = false;

  const checkIdle = () => {
    if (runningCount === 0 && queue.length === 0) {
      while (idleResolvers.length > 0) {
        const resolve = idleResolvers.shift();
        resolve?.();
      }
    }
  };

  const runTasks = () => {
    if (isPaused) return;

    while (runningCount < options.concurrency && queue.length > 0) {
      // Priority: Highest number first. 
      // Stability: If priorities are equal, the one added first (lowest index) is picked.
      let highestPriorityIdx = 0;
      for (let i = 1; i < queue.length; i++) {
        if (queue[i].priority > queue[highestPriorityIdx].priority) {
          highestPriorityIdx = i;
        }
      }

      const task = queue.splice(highestPriorityIdx, 1)[0];
      
      // Remove the abort listener since the task is now running
      task.signal?.removeEventListener("abort", task.onAbort);

      runningCount++;

      // Execute the task. We wrap in a promise to handle both sync and async returns/throws.
      const execute = async () => {
        try {
          const result = await task.fn(task.signal);
          task.resolve(result);
        } catch (err) {
          task.reject(err);
        } finally {
          runningCount--;
          // The requirement states freed slots are refilled asynchronously 
          // through promise callbacks only.
          runTasks();
          checkIdle();
        }
      };

      execute().catch(() => {
        // This catch is a safety net to ensure no unhandled rejections 
        // leak from the pool logic itself.
      });
    }
  };

  return {
    get queued() {
      return queue.length;
    },
    get running() {
      return runningCount;
    },
    get paused() {
      return isPaused;
    },

    add<T>(fn: Task<T>, options: AddOptions = {}): Promise<T> {
      const { priority = 0, signal } = options;

      return new Promise<T>((resolve, reject) => {
        // 1. Immediate abort check
        if (signal?.aborted) {
          return reject(signal.reason);
        }

        const onAbort = () => {
          const idx = queue.findIndex((t) => t === taskInstance);
          if (idx !== -1) {
            queue.splice(idx, 1);
            reject(signal?.reason);
          }
        };

        // Create a reference for the task instance to be used in the closure
        const taskInstance: QueuedTask = {
          fn,
          priority,
          signal,
          resolve: (val) => resolve(val),
          reject: (err) => reject(err),
          onAbort,
        };

        // 2. Set up abort listener while queued
        signal?.addEventListener("abort", onAbort, { once: true });

        queue.push(taskInstance);

        // 3. Start tasks synchronously
        runTasks();
      });
    },

    pause(): void {
      isPaused = true;
    },

    resume(): void {
      if (isPaused) {
        isPaused = false;
        runTasks();
      }
    },

    clear(): void {
      const clearedError = new PoolClearedError();
      while (queue.length > 0) {
        const task = queue.shift();
        if (task) {
          task.signal?.removeEventListener("abort", task.onAbort);
          task.reject(clearedError);
        }
      }
      checkIdle();
    },

    onIdle(): Promise<void> {
      if (runningCount === 0 && queue.length === 0) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        idleResolvers.push(resolve);
      });
    },
  };
}
