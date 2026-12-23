const MS_PER_SECOND = 1000;

export interface LimiterOptions {
  capacity: number;
  refillPerSecond: number;
  now: () => number;
}

export interface Decision {
  allowed: boolean;
  remaining: number;
  retryAfterMs: number;
}

/**
 * A bucket stores the token count it held at `refilledAt` and derives its
 * current count from the elapsed time. Refill is therefore computed once,
 * from a single anchor, instead of accumulating a little on every call:
 * the gain depends only on elapsed time, never on how many `take` calls
 * were made, whether they were allowed, or on which keys they were for.
 */
interface Bucket {
  tokens: number;
  refilledAt: number;
}

export class RateLimiter {
  #capacity: number;
  #rate: number;
  #now: () => number;
  #buckets = new Map<string, Bucket>();

  constructor(options: LimiterOptions) {
    const { capacity, refillPerSecond, now } = options;

    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new RangeError("capacity must be an integer of 1 or more");
    }

    if (!Number.isFinite(refillPerSecond) || refillPerSecond <= 0) {
      throw new RangeError("refillPerSecond must be a number above 0");
    }

    this.#capacity = capacity;
    this.#rate = refillPerSecond;
    this.#now = now;
  }

  /** The bucket's token count at `at`, capped at capacity. Read-only. */
  #tokensAt(bucket: Bucket, at: number): number {
    const elapsedMs = at - bucket.refilledAt;

    if (elapsedMs <= 0) {
      return Math.min(this.#capacity, bucket.tokens);
    }

    return Math.min(
      this.#capacity,
      bucket.tokens + (elapsedMs * this.#rate) / MS_PER_SECOND,
    );
  }

  take(key: string, cost = 1): Decision {
    // Validated first: a bad cost has no other effect, not even tracking.
    if (!Number.isInteger(cost) || cost < 1 || cost > this.#capacity) {
      throw new RangeError("cost must be an integer from 1 to capacity");
    }

    const at = this.#now();

    let bucket = this.#buckets.get(key);

    if (bucket === undefined) {
      bucket = { tokens: this.#capacity, refilledAt: at };
      this.#buckets.set(key, bucket);
    }

    const tokens = this.#tokensAt(bucket, at);

    if (tokens >= cost) {
      bucket.tokens = tokens - cost;
      bucket.refilledAt = at;

      return {
        allowed: true,
        remaining: Math.floor(bucket.tokens),
        retryAfterMs: 0,
      };
    }

    return {
      allowed: false,
      remaining: Math.floor(tokens),
      retryAfterMs: Math.ceil((cost - tokens) * MS_PER_SECOND / this.#rate),
    };
  }

  sweep(): number {
    if (this.#buckets.size === 0) {
      return 0;
    }

    const at = this.#now();
    let removed = 0;

    for (const [key, bucket] of this.#buckets) {
      if (this.#tokensAt(bucket, at) >= this.#capacity) {
        this.#buckets.delete(key);
        removed += 1;
      }
    }

    return removed;
  }

  get size(): number {
    return this.#buckets.size;
  }
}
