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
  constructor(message: string = "Pool cleared") {
    super(message);
    this.name = "PoolClearedError";
    Object.setPrototypeOf(this, PoolClearedError.prototype);
  }
}

type QueuedEntry = {
  fn: Task<any>;
  priority: number;
  seq: number;
  signal?: AbortSignal;
  resolve: (value: any) => void;
  reject: (reason: any) => void;
  abortHandler?: () => void;
};

export function createPool(options: PoolOptions): Pool {
  if (
    options == null ||
    typeof (options as PoolOptions).concurrency !== "number" ||
    !Number.isInteger(options.concurrency) ||
    options.concurrency < 1
  ) {
    throw new RangeError("concurrency must be an integer of 1 or more");
  }

  const concurrency = options.concurrency;
  let isPaused = false;
  let runningCount = 0;
  let nextSeq = 0;
  const queue: QueuedEntry[] = [];
  let idleResolvers: Array<() => void> = [];

  function notifyIdle(): void {
    if (queue.length === 0 && runningCount === 0 && idleResolvers.length > 0) {
      const resolvers = idleResolvers;
      idleResolvers = [];
      for (const resolve of resolvers) {
        resolve();
      }
    }
  }

  function removeFromQueue(entry: QueuedEntry): boolean {
    const index = queue.indexOf(entry);
    if (index === -1) return false;
    queue.splice(index, 1);
    return true;
  }

  function detachAbort(entry: QueuedEntry): void {
    if (entry.signal && entry.abortHandler) {
      try {
        entry.signal.removeEventListener("abort", entry.abortHandler);
      } catch {
        // Ignore removal errors; the task state is already advancing.
      }
      entry.abortHandler = undefined;
    }
  }

  function pump(): void {
    while (!isPaused && runningCount < concurrency && queue.length > 0) {
      let bestIndex = 0;
      for (let i = 1; i < queue.length; i++) {
        const candidate = queue[i];
        const best = queue[bestIndex];
        if (
          candidate.priority > best.priority ||
          (candidate.priority === best.priority && candidate.seq < best.seq)
        ) {
          bestIndex = i;
        }
      }
      const entry = queue.splice(bestIndex, 1)[0];
      if (!entry) break;
      start(entry);
    }
    notifyIdle();
  }

  function start(entry: QueuedEntry): void {
    detachAbort(entry);
    runningCount++;

    let result: unknown;
    try {
      result = entry.fn(entry.signal);
    } catch (reason) {
      runningCount--;
      entry.reject(reason);
      return;
    }

    let isThenable = false;
    try {
      if (
        result !== null &&
        (typeof result === "object" || typeof result === "function")
      ) {
        isThenable = typeof (result as { then?: unknown }).then === "function";
      }
    } catch (reason) {
      runningCount--;
      entry.reject(reason);
      return;
    }

    if (!isThenable) {
      runningCount--;
      entry.resolve(result);
      return;
    }

    try {
      Promise.resolve(result as Promise<unknown>).then(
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
    } catch (reason) {
      runningCount--;
      entry.reject(reason);
    }
  }

  function add<T>(fn: Task<T>, options?: AddOptions): Promise<T> {
    const signal: AbortSignal | undefined = options?.signal;

    if (signal?.aborted) {
      return Promise.reject(signal.reason);
    }

    const priority = options?.priority ?? 0;

    let resolveFn!: (value: any) => void;
    let rejectFn!: (reason: any) => void;
    const promise = new Promise<T>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });

    const entry: QueuedEntry = {
      fn,
      priority,
      seq: nextSeq++,
      signal,
      resolve: resolveFn,
      reject: rejectFn,
    };

    if (signal) {
      const onAbort = () => {
        if (removeFromQueue(entry)) {
          entry.abortHandler = undefined;
          entry.reject(signal.reason);
          pump();
        }
      };
      entry.abortHandler = onAbort;
      try {
        signal.addEventListener("abort", onAbort, { once: true });
      } catch {
        // If listener registration fails, still queue the task.
        entry.abortHandler = undefined;
      }
    }

    queue.push(entry);
    pump();
    return promise;
  }

  function pause(): void {
    if (isPaused) return;
    isPaused = true;
  }

  function resume(): void {
    if (!isPaused) return;
    isPaused = false;
    pump();
  }

  function clear(): void {
    if (queue.length === 0) return;
    const entries = queue.splice(0, queue.length);
    for (const entry of entries) {
      detachAbort(entry);
      entry.reject(new PoolClearedError());
    }
    notifyIdle();
  }

  function onIdle(): Promise<void> {
    if (queue.length === 0 && runningCount === 0) {
      return Promise.resolve(undefined);
    }
    return new Promise<void>((resolve) => {
      idleResolvers.push(resolve);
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
