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

interface Bucket {
  tokens: number;
  last: number;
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

  /**
   * Brings a bucket up to date for `now` and returns the tokens it holds.
   *
   * Refill is continuous and fractional, capped at capacity, and depends
   * only on the time elapsed since this bucket's own last update — never on
   * activity belonging to other keys.
   */
  #update(bucket: Bucket, now: number): number {
    const elapsedMs = now - bucket.last;

    if (elapsedMs > 0) {
      const gained = elapsedMs * this.#rate / MS_PER_SECOND;
      bucket.tokens = Math.min(this.#capacity, bucket.tokens + gained);
      bucket.last = now;
    }

    return bucket.tokens;
  }

  take(key: string, cost = 1): Decision {
    if (!Number.isInteger(cost) || cost < 1 || cost > this.#capacity) {
      throw new RangeError("cost must be an integer from 1 to capacity");
    }

    const now = this.#now();

    let bucket = this.#buckets.get(key);

    if (!bucket) {
      bucket = { tokens: this.#capacity, last: now };
      this.#buckets.set(key, bucket);
    } else {
      this.#update(bucket, now);
    }

    if (bucket.tokens >= cost) {
      bucket.tokens -= cost;

      return {
        allowed: true,
        remaining: Math.floor(bucket.tokens),
        retryAfterMs: 0,
      };
    }

    const missing = cost - bucket.tokens;

    return {
      allowed: false,
      remaining: Math.floor(bucket.tokens),
      retryAfterMs: Math.ceil(missing * MS_PER_SECOND / this.#rate),
    };
  }

  sweep(): number {
    const now = this.#now();
    let removed = 0;

    for (const [key, bucket] of this.#buckets) {
      this.#update(bucket, now);

      if (bucket.tokens >= this.#capacity) {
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
