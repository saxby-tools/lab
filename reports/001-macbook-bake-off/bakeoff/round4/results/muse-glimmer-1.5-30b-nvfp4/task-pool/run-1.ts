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
  fn: Task<any>;
  signal: AbortSignal | undefined;
  priority: number;
  seq: number;
  resolve: (value: any) => void;
  reject: (reason: any) => void;
  abortHandler: (() => void) | undefined;
}

export function createPool(options: PoolOptions): Pool {
  const concurrencyValue = (options as PoolOptions | undefined)?.concurrency;
  if (
    typeof concurrencyValue !== "number" ||
    !Number.isInteger(concurrencyValue) ||
    concurrencyValue < 1
  ) {
    throw new RangeError("concurrency must be an integer of 1 or more");
  }
  const concurrency: number = concurrencyValue;

  let isPaused = false;
  let runningCount = 0;
  let nextSeq = 0;
  const queue: QueuedEntry[] = [];
  const idleWaiters: Array<() => void> = [];

  function notifyIdleIfIdle(): void {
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

  function removeFromQueue(entry: QueuedEntry): boolean {
    const index = queue.indexOf(entry);
    if (index === -1) {
      return false;
    }
    queue.splice(index, 1);
    return true;
  }

  function dequeueNext(): QueuedEntry | undefined {
    if (queue.length === 0) {
      return undefined;
    }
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
    return queue.splice(bestIndex, 1)[0];
  }

  function pump(): void {
    while (!isPaused && runningCount < concurrency && queue.length > 0) {
      const entry = dequeueNext();
      if (entry === undefined) {
        break;
      }
      startEntry(entry);
    }
    notifyIdleIfIdle();
  }

  function startEntry(entry: QueuedEntry): void {
    if (entry.signal !== undefined && entry.abortHandler !== undefined) {
      entry.signal.removeEventListener("abort", entry.abortHandler);
      entry.abortHandler = undefined;
    }

    runningCount += 1;

    let result: unknown;
    try {
      result = entry.fn(entry.signal);
    } catch (reason) {
      runningCount -= 1;
      entry.reject(reason);
      return;
    }

    let isThenableValue = false;
    try {
      isThenableValue =
        result !== null &&
        (typeof result === "object" || typeof result === "function") &&
        typeof (result as { then?: unknown }).then === "function";
    } catch (reason) {
      runningCount -= 1;
      entry.reject(reason);
      return;
    }

    if (!isThenableValue) {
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
    const priority = options?.priority ?? 0;

    if (signal?.aborted) {
      return Promise.reject(signal.reason);
    }

    let resolveEntry!: (value: any) => void;
    let rejectEntry!: (reason: any) => void;
    const promise = new Promise<T>((resolve, reject) => {
      resolveEntry = resolve as (value: any) => void;
      rejectEntry = reject as (reason: any) => void;
    });

    const entry: QueuedEntry = {
      fn: fn as Task<any>,
      signal,
      priority,
      seq: nextSeq++,
      resolve: resolveEntry,
      reject: rejectEntry,
      abortHandler: undefined,
    };

    if (signal !== undefined) {
      const abortHandler = (): void => {
        if (!removeFromQueue(entry)) {
          return;
        }
        entry.abortHandler = undefined;
        entry.reject(signal.reason);
        notifyIdleIfIdle();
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
    notifyIdleIfIdle();
  }

  function onIdle(): Promise<void> {
    if (queue.length === 0 && runningCount === 0) {
      return Promise.resolve(undefined);
    }
    return new Promise<void>((resolve) => {
      idleWaiters.push(() => {
        resolve(undefined);
      });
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
