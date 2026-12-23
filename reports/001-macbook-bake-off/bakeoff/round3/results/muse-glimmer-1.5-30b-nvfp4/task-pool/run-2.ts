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
  constructor(message: string = "Pool was cleared") {
    super(message);
    this.name = "PoolClearedError";
    Object.setPrototypeOf(this, PoolClearedError.prototype);
  }
}

interface QueuedTask {
  fn: Task<unknown>;
  priority: number;
  signal: AbortSignal | undefined;
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
  abortHandler: (() => void) | null;
  sequence: number;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

export function createPool(options: PoolOptions): Pool {
  const concurrency = options?.concurrency;
  if (
    typeof concurrency !== "number" ||
    !Number.isInteger(concurrency) ||
    concurrency < 1
  ) {
    throw new RangeError("concurrency must be an integer of 1 or more");
  }

  let pausedState = false;
  let runningCount = 0;
  let sequence = 0;
  const queue: QueuedTask[] = [];
  const idleWaiters: Array<() => void> = [];

  function checkIdle(): void {
    if (queue.length === 0 && runningCount === 0 && idleWaiters.length > 0) {
      const waiters = idleWaiters.splice(0, idleWaiters.length);
      for (const resolve of waiters) {
        resolve();
      }
    }
  }

  function dequeueNext(): QueuedTask {
    let bestIndex = 0;
    for (let i = 1; i < queue.length; i++) {
      const candidate = queue[i]!;
      const best = queue[bestIndex]!;
      if (
        candidate.priority > best.priority ||
        (candidate.priority === best.priority &&
          candidate.sequence < best.sequence)
      ) {
        bestIndex = i;
      }
    }
    return queue.splice(bestIndex, 1)[0]!;
  }

  function pump(): void {
    while (!pausedState && runningCount < concurrency && queue.length > 0) {
      const entry = dequeueNext();
      runningCount++;

      if (entry.signal !== undefined && entry.abortHandler !== null) {
        entry.signal.removeEventListener("abort", entry.abortHandler);
        entry.abortHandler = null;
      }

      let result: unknown;
      try {
        result = entry.fn(entry.signal);
      } catch (reason) {
        runningCount--;
        entry.reject(reason);
        continue;
      }

      let thenable = false;
      try {
        thenable = isThenable(result);
      } catch (reason) {
        runningCount--;
        entry.reject(reason);
        continue;
      }

      if (thenable) {
        Promise.resolve(result).then(
          (value: unknown) => {
            runningCount--;
            entry.resolve(value);
            pump();
            checkIdle();
          },
          (reason: unknown) => {
            runningCount--;
            entry.reject(reason);
            pump();
            checkIdle();
          },
        );
      } else {
        runningCount--;
        entry.resolve(result);
      }
    }
    checkIdle();
  }

  function add<T>(fn: Task<T>, options?: AddOptions): Promise<T> {
    const signal = options?.signal;

    if (signal !== undefined && signal.aborted) {
      return Promise.reject(signal.reason);
    }

    let resolveTask!: (value: T | PromiseLike<T>) => void;
    let rejectTask!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolve, reject) => {
      resolveTask = resolve;
      rejectTask = reject;
    });

    const entry: QueuedTask = {
      fn: fn as unknown as Task<unknown>,
      priority: options?.priority ?? 0,
      signal,
      resolve: resolveTask as unknown as (value: unknown) => void,
      reject: rejectTask,
      abortHandler: null,
      sequence: sequence++,
    };

    if (signal !== undefined) {
      const abortHandler = (): void => {
        const index = queue.indexOf(entry);
        if (index === -1) {
          return;
        }
        queue.splice(index, 1);
        entry.abortHandler = null;
        entry.reject(signal.reason);
        checkIdle();
      };
      entry.abortHandler = abortHandler;
      signal.addEventListener("abort", abortHandler, { once: true });
    }

    queue.push(entry);
    pump();
    return promise;
  }

  function pause(): void {
    pausedState = true;
  }

  function resume(): void {
    if (!pausedState) {
      return;
    }
    pausedState = false;
    pump();
  }

  function clear(): void {
    if (queue.length === 0) {
      checkIdle();
      return;
    }
    const entries = queue.splice(0, queue.length);
    for (const entry of entries) {
      if (entry.signal !== undefined && entry.abortHandler !== null) {
        entry.signal.removeEventListener("abort", entry.abortHandler);
        entry.abortHandler = null;
      }
      entry.reject(new PoolClearedError());
    }
    checkIdle();
  }

  function onIdle(): Promise<void> {
    if (queue.length === 0 && runningCount === 0) {
      return Promise.resolve(undefined);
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
      return pausedState;
    },
  };
}
