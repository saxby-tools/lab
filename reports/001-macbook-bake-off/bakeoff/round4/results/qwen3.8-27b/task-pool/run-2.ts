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

export function createPool(options: PoolOptions): Pool {
  const concurrency = options.concurrency;
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new RangeError("concurrency must be an integer >= 1");
  }

  let paused = false;
  let runningCount = 0;
  let orderCounter = 0;

  interface Item {
    fn: Task<any>;
    priority: number;
    order: number;
    signal: AbortSignal | undefined;
    resolve: (v: any) => void;
    reject: (r: any) => void;
    onAbort: (() => void) | null;
    dropped: boolean;
  }

  const queue: Item[] = [];
  const idleWaiters: Array<() => void> = [];

  // ── idle notification ──────────────────────────────────────────────

  function checkIdle(): void {
    if (queue.length === 0 && runningCount === 0) {
      const waiters = idleWaiters.splice(0);
      for (const w of waiters) {
        w();
      }
    }
  }

  // ── priority-queue helpers ─────────────────────────────────────────

  function extractBest(): Item {
    let best = 0;
    for (let i = 1; i < queue.length; i++) {
      const cur = queue[i];
      const b = queue[best];
      if (
        cur.priority > b.priority ||
        (cur.priority === b.priority && cur.order < b.order)
      ) {
        best = i;
      }
    }
    return queue.splice(best, 1)[0];
  }

  // ── core drain loop ────────────────────────────────────────────────

  function drain(): void {
    while (!paused && runningCount < concurrency && queue.length > 0) {
      const item = extractBest();

      // The task is about to run – detach the queued-abort listener.
      if (item.signal && item.onAbort) {
        item.signal.removeEventListener("abort", item.onAbort);
        item.onAbort = null;
      }

      runningCount++;

      let settled = false;
      const markSettled = (): void => {
        if (settled) return;
        settled = true;
        runningCount--;
      };

      try {
        const result = item.fn(item.signal);

        if (result != null && typeof (result as any).then === "function") {
          // Async / thenable task – slot stays occupied until it settles.
          const p = result as Promise<any>;
          p.then(
            (v) => {
              item.resolve(v);
              markSettled();
              drain();
            },
            (r) => {
              item.reject(r);
              markSettled();
              drain();
            },
          );
        } else {
          // Synchronous task – slot is freed immediately so the while
          // loop can pick up the next queued task in the same tick.
          item.resolve(result);
          markSettled();
        }
      } catch (e) {
        item.reject(e);
        markSettled();
      }
    }
    checkIdle();
  }

  // ── public API ─────────────────────────────────────────────────────

  function add<T>(fn: Task<T>, opts?: AddOptions): Promise<T> {
    const priority = opts?.priority ?? 0;
    const signal = opts?.signal;

    // Signal already aborted – never queue, never call fn.
    if (signal?.aborted) {
      return Promise.reject<T>(signal.reason);
    }

    let resolveFn!: (v: T | PromiseLike<T>) => void;
    let rejectFn!: (r?: any) => void;
    const promise = new Promise<T>((res, rej) => {
      resolveFn = res;
      rejectFn = rej;
    });

    const item: Item = {
      fn: fn as Task<any>,
      priority,
      order: orderCounter++,
      signal,
      resolve: resolveFn as (v: any) => void,
      reject: rejectFn,
      onAbort: null,
      dropped: false,
    };

    // Register an abort listener so a queued task can be dropped early.
    if (signal) {
      const handler = (): void => {
        if (item.dropped) return;
        item.dropped = true;
        const idx = queue.indexOf(item);
        if (idx !== -1) {
          queue.splice(idx, 1);
          item.reject(signal.reason);
          checkIdle();
        }
      };
      item.onAbort = handler;
      signal.addEventListener("abort", handler, { once: true });
    }

    queue.push(item);
    drain();
    return promise;
  }

  function pause(): void {
    paused = true;
  }

  function resume(): void {
    if (!paused) return;
    paused = false;
    drain();
  }

  function clear(): void {
    const items = queue.splice(0);
    for (const item of items) {
      item.dropped = true;
      if (item.signal && item.onAbort) {
        item.signal.removeEventListener("abort", item.onAbort);
        item.onAbort = null;
      }
      item.reject(new PoolClearedError());
    }
    checkIdle();
  }

  function onIdle(): Promise<void> {
    if (queue.length === 0 && runningCount === 0) {
      return Promise.resolve(undefined);
    }
    return new Promise<void>((res) => {
      idleWaiters.push(() => res());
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
      return paused;
    },
  };
}
