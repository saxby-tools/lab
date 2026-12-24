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

export function createPool(options: PoolOptions): Pool {
  if (!Number.isInteger(options.concurrency) || options.concurrency < 1) {
    throw new RangeError("concurrency must be an integer of 1 or more");
  }

  const concurrency = options.concurrency;
  let runningCount = 0;
  let queuedCount = 0;
  let paused = false;
  let seq = 0;
  let drainScheduled = false;

  // ── priority-queue entry ──────────────────────────────────────────

  interface Entry {
    fn: Task<unknown>;
    signal: AbortSignal | undefined;
    resolve: (v: unknown) => void;
    reject: (r: unknown) => void;
    priority: number;
    seq: number;
    state: "queued" | "running" | "dropped";
    abortHandler: (() => void) | undefined;
  }

  const heap: Entry[] = [];
  const idleWaiters: Array<() => void> = [];

  // ── binary min-heap (highest priority first, FIFO within same) ────

  function cmp(a: Entry, b: Entry): number {
    if (a.priority !== b.priority) return b.priority - a.priority;
    return a.seq - b.seq;
  }

  function swap(i: number, j: number): void {
    const t = heap[i];
    heap[i] = heap[j];
    heap[j] = t;
  }

  function siftUp(i: number): void {
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (cmp(heap[p], heap[i]) <= 0) break;
      swap(i, p);
      i = p;
    }
  }

  function siftDown(i: number): void {
    const n = heap.length;
    for (;;) {
      const l = 2 * i + 1;
      const r = 2 * i + 2;
      let best = i;
      if (l < n && cmp(heap[l], heap[best]) < 0) best = l;
      if (r < n && cmp(heap[r], heap[best]) < 0) best = r;
      if (best === i) break;
      swap(i, best);
      i = best;
    }
  }

  function heapPush(e: Entry): void {
    heap.push(e);
    siftUp(heap.length - 1);
  }

  function heapPop(): Entry | undefined {
    for (;;) {
      if (heap.length === 0) return undefined;
      const top = heap[0];
      if (heap.length === 1) {
        heap.pop();
      } else {
        heap[0] = heap[heap.length - 1];
        heap.pop();
        siftDown(0);
      }
      if (top.state === "queued") return top;
      // skip lazily-dropped entries
    }
  }

  // ── core helpers ───────────────────────────────────────────────────

  function checkIdle(): void {
    if (queuedCount === 0 && runningCount === 0) {
      const w = idleWaiters.splice(0);
      for (let i = 0; i < w.length; i++) w[i]();
    }
  }

  function scheduleDrain(): void {
    if (!drainScheduled) {
      drainScheduled = true;
      queueMicrotask(() => {
        drainScheduled = false;
        drain();
      });
    }
  }

  function startTask(e: Entry): void {
    e.state = "running";
    runningCount++;
    queuedCount--;

    // detach abort listener – task is now running, pool ignores it
    if (e.signal && e.abortHandler) {
      e.signal.removeEventListener("abort", e.abortHandler);
      e.abortHandler = undefined;
    }

    let result: unknown;
    try {
      result = e.fn(e.signal);
    } catch (err) {
      runningCount--;
      e.reject(err);
      return; // drain loop / checkIdle will handle the rest
    }

    if (result instanceof Promise) {
      result.then(
        (val) => {
          runningCount--;
          e.resolve(val);
          checkIdle();
          scheduleDrain();
        },
        (err) => {
          runningCount--;
          e.reject(err);
          checkIdle();
          scheduleDrain();
        },
      );
    } else {
      runningCount--;
      e.resolve(result);
      // sync settle – the enclosing drain() loop / checkIdle() handles refill
    }
  }

  function drain(): void {
    while (!paused && runningCount < concurrency && heap.length > 0) {
      const e = heapPop();
      if (e === undefined) break;
      startTask(e);
    }
    checkIdle();
  }

  // ── public surface ─────────────────────────────────────────────────

  return {
    add<T>(fn: Task<T>, opts?: AddOptions): Promise<T> {
      const signal = opts?.signal;
      const priority = opts?.priority ?? 0;

      // already-aborted: never queue, never call fn
      if (signal?.aborted) {
        return new Promise<T>((_, reject) => reject(signal.reason));
      }

      let res!: (v: T) => void;
      let rej!: (r: unknown) => void;
      const promise = new Promise<T>((resolve, reject) => {
        res = resolve;
        rej = reject;
      });

      const entry: Entry = {
        fn: fn as Task<unknown>,
        signal,
        resolve: res as (v: unknown) => void,
        reject: rej,
        priority,
        seq: seq++,
        state: "queued",
        abortHandler: undefined,
      };

      if (signal) {
        const handler = () => {
          if (entry.state === "queued") {
            entry.state = "dropped";
            queuedCount--;
            entry.reject(signal.reason);
            checkIdle();
          }
        };
        entry.abortHandler = handler;
        signal.addEventListener("abort", handler, { once: true });
      }

      heapPush(entry);
      queuedCount++;

      drain();

      return promise;
    },

    pause(): void {
      paused = true;
    },

    resume(): void {
      paused = false;
      drain();
    },

    clear(): void {
      for (let i = 0; i < heap.length; i++) {
        const e = heap[i];
        if (e.state === "queued") {
          e.state = "dropped";
          queuedCount--;
          e.reject(new PoolClearedError());
          if (e.signal && e.abortHandler) {
            e.signal.removeEventListener("abort", e.abortHandler);
            e.abortHandler = undefined;
          }
        }
      }
      heap.length = 0;
      checkIdle();
    },

    onIdle(): Promise<void> {
      if (queuedCount === 0 && runningCount === 0) {
        return Promise.resolve(undefined);
      }
      return new Promise<void>((resolve) => {
        idleWaiters.push(() => resolve(undefined));
      });
    },

    get queued(): number {
      return queuedCount;
    },
    get running(): number {
      return runningCount;
    },
    get paused(): boolean {
      return paused;
    },
  };
}
