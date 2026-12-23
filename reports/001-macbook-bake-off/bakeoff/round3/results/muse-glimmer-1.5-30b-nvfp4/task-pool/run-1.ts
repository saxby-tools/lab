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
  onAbort: (() => void) | undefined;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  if (
    (typeof value !== "object" || value === null) &&
    typeof value !== "function"
  ) {
    return false;
  }
  return typeof (value as { then?: unknown }).then === "function";
}

class PoolImpl implements Pool {
  private readonly concurrency: number;
  private queue: QueuedEntry[] = [];
  private runningCount = 0;
  private isPaused = false;
  private nextSeq = 0;
  private idleWaiters: Array<() => void> = [];

  constructor(options: PoolOptions) {
    const concurrency = (options as PoolOptions | undefined)?.concurrency;
    if (
      typeof concurrency !== "number" ||
      !Number.isInteger(concurrency) ||
      concurrency < 1
    ) {
      throw new RangeError(
        "concurrency must be an integer greater than or equal to 1",
      );
    }
    this.concurrency = concurrency;
  }

  get queued(): number {
    return this.queue.length;
  }

  get running(): number {
    return this.runningCount;
  }

  get paused(): boolean {
    return this.isPaused;
  }

  add<T>(fn: Task<T>, options?: AddOptions): Promise<T> {
    const signal = options?.signal;

    if (signal?.aborted) {
      const rejected = Promise.reject<T>(signal.reason);
      void rejected.catch(() => {});
      return rejected;
    }

    let resolvePromise!: (value: T | PromiseLike<T>) => void;
    let rejectPromise!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });
    void promise.catch(() => {});

    const entry: QueuedEntry = {
      seq: this.nextSeq++,
      priority: options?.priority ?? 0,
      fn: fn as unknown as Task<unknown>,
      signal,
      resolve: resolvePromise as unknown as (value: unknown) => void,
      reject: rejectPromise as unknown as (reason: unknown) => void,
      onAbort: undefined,
    };

    this.queue.push(entry);

    if (signal) {
      const onAbort = (): void => {
        const index = this.queue.indexOf(entry);
        if (index === -1) return;
        this.queue.splice(index, 1);
        signal.removeEventListener("abort", onAbort);
        entry.onAbort = undefined;
        entry.reject(signal.reason);
        this.notifyIdle();
      };
      entry.onAbort = onAbort;
      signal.addEventListener("abort", onAbort, { once: true });
    }

    this.pump();
    return promise;
  }

  pause(): void {
    if (this.isPaused) return;
    this.isPaused = true;
  }

  resume(): void {
    if (!this.isPaused) return;
    this.isPaused = false;
    this.pump();
  }

  clear(): void {
    if (this.queue.length === 0) return;
    const entries = this.queue;
    this.queue = [];
    for (const entry of entries) {
      if (entry.signal && entry.onAbort) {
        entry.signal.removeEventListener("abort", entry.onAbort);
        entry.onAbort = undefined;
      }
      entry.reject(new PoolClearedError());
    }
    this.notifyIdle();
  }

  onIdle(): Promise<void> {
    if (this.queue.length === 0 && this.runningCount === 0) {
      return Promise.resolve(undefined);
    }
    return new Promise<void>((resolve) => {
      this.idleWaiters.push(() => resolve(undefined));
    });
  }

  private pump(): void {
    if (this.isPaused) {
      this.notifyIdle();
      return;
    }

    while (this.runningCount < this.concurrency && this.queue.length > 0) {
      let bestIndex = 0;
      for (let i = 1; i < this.queue.length; i++) {
        const candidate = this.queue[i];
        const currentBest = this.queue[bestIndex];
        if (
          candidate.priority > currentBest.priority ||
          (candidate.priority === currentBest.priority &&
            candidate.seq < currentBest.seq)
        ) {
          bestIndex = i;
        }
      }

      const entry = this.queue.splice(bestIndex, 1)[0]!;
      if (entry.signal && entry.onAbort) {
        entry.signal.removeEventListener("abort", entry.onAbort);
        entry.onAbort = undefined;
      }

      this.runningCount++;
      this.start(entry);
    }

    this.notifyIdle();
  }

  private start(entry: QueuedEntry): void {
    let result: unknown;
    try {
      result = entry.fn(entry.signal);
    } catch (error) {
      this.runningCount--;
      entry.reject(error);
      return;
    }

    if (!isThenable(result)) {
      this.runningCount--;
      entry.resolve(result);
      return;
    }

    let settled = false;
    const onFulfilled = (value: unknown): void => {
      if (settled) return;
      settled = true;
      this.runningCount--;
      entry.resolve(value);
      this.pump();
    };
    const onRejected = (reason: unknown): void => {
      if (settled) return;
      settled = true;
      this.runningCount--;
      entry.reject(reason);
      this.pump();
    };

    try {
      result.then(onFulfilled, onRejected);
    } catch (error) {
      if (!settled) {
        settled = true;
        this.runningCount--;
        entry.reject(error);
      }
    }
  }

  private notifyIdle(): void {
    if (this.queue.length !== 0 || this.runningCount !== 0) return;
    if (this.idleWaiters.length === 0) return;
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const waiter of waiters) {
      waiter();
    }
  }
}

export function createPool(options: PoolOptions): Pool {
  return new PoolImpl(options);
}
