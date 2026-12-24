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

export function createPool(options: PoolOptions): Pool {
  const concurrency = (options as PoolOptions | null | undefined)?.concurrency;
  if (
    typeof concurrency !== "number" ||
    !Number.isInteger(concurrency) ||
    concurrency < 1
  ) {
    throw new RangeError("concurrency must be an integer of 1 or more");
  }

  type Entry = {
    fn: (signal?: AbortSignal) => unknown;
    priority: number;
    seq: number;
    signal: AbortSignal | undefined;
    resolve: (value: any) => void;
    reject: (reason: any) => void;
    abortHandler: (() => void) | undefined;
  };

  const queue: Entry[] = [];
  const idleWaiters: Array<() => void> = [];
  let runningCount = 0;
  let isPaused = false;
  let nextSeq = 0;

  function checkIdle(): void {
    if (queue.length !== 0 || runningCount !== 0) {
      return;
    }
    if (idleWaiters.length === 0) {
      return;
    }
    const waiters = idleWaiters.splice(0, idleWaiters.length);
    for (const waiter of waiters) {
      waiter();
    }
  }

  function pump(): void {
    while (!isPaused && runningCount < concurrency && queue.length > 0) {
      let bestIndex = 0;
      for (let i = 1; i < queue.length; i++) {
        const candidate = queue[i];
        const currentBest = queue[bestIndex];
        if (candidate === undefined || currentBest === undefined) {
          continue;
        }
        if (
          candidate.priority > currentBest.priority ||
          (candidate.priority === currentBest.priority && candidate.seq < currentBest.seq)
        ) {
          bestIndex = i;
        }
      }
      const entry = queue.splice(bestIndex, 1)[0];
      if (entry === undefined) {
        break;
      }
      startTask(entry);
    }
    checkIdle();
  }

  function startTask(entry: Entry): void {
    if (entry.signal !== undefined && entry.abortHandler !== undefined) {
      entry.signal.removeEventListener("abort", entry.abortHandler);
      entry.abortHandler = undefined;
    }

    runningCount += 1;

    let result: unknown;
    try {
      result = entry.fn(entry.signal);
    } catch (error) {
      runningCount -= 1;
      entry.reject(error);
      return;
    }

    let isThenable = false;
    try {
      isThenable =
        result !== null &&
        (typeof result === "object" || typeof result === "function") &&
        typeof (result as { then?: unknown }).then === "function";
    } catch (error) {
      runningCount -= 1;
      entry.reject(error);
      return;
    }

    if (!isThenable) {
      runningCount -= 1;
      entry.resolve(result);
      return;
    }

    Promise.resolve(result as PromiseLike<unknown>).then(
      (value) => {
        runningCount -= 1;
        entry.resolve(value);
        pump();
      },
      (reason) => {
        runningCount -= 1;
        entry.reject(reason);
        pump();
      },
    );
  }

  function add<T>(fn: Task<T>, options?: AddOptions): Promise<T> {
    const signal = options?.signal;

    if (signal !== undefined && signal.aborted) {
      const promise = Promise.reject<T>(signal.reason);
      // Mark the rejection as handled by the pool so that a caller
      // that attaches its handler a tick later does not trigger an
      // unhandled rejection caused by the pool. The returned promise
      // still rejects for the caller.
      promise.catch(() => {});
      return promise;
    }

    const priority = options?.priority ?? 0;

    let resolvePromise!: (value: T | PromiseLike<T>) => void;
    let rejectPromise!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });
    promise.catch(() => {});

    const entry: Entry = {
      fn: fn as (signal?: AbortSignal) => unknown,
      priority,
      seq: nextSeq++,
      signal,
      resolve: resolvePromise as (value: any) => void,
      reject: rejectPromise as (reason: any) => void,
      abortHandler: undefined,
    };

    if (signal !== undefined) {
      const abortHandler = () => {
        const index = queue.indexOf(entry);
        if (index === -1) {
          return;
        }
        queue.splice(index, 1);
        entry.abortHandler = undefined;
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
    isPaused = true;
  }

  function resume(): void {
    if (!isPaused) {
      return;
    }
    isPaused = false;
    pump();
  }

  function clear(): void {
    if (queue.length === 0) {
      return;
    }
    const dropped = queue.splice(0, queue.length);
    for (const entry of dropped) {
      if (entry.signal !== undefined && entry.abortHandler !== undefined) {
        entry.signal.removeEventListener("abort", entry.abortHandler);
        entry.abortHandler = undefined;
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
      idleWaiters.push(() => resolve());
    });
  }

  return {
    add,
    pause,
    resume,
    clear,
    onIdle,
    get queued() {
      return queue.length;
    },
    get running() {
      return runningCount;
    },
    get paused() {
      return isPaused;
    },
  };
}
