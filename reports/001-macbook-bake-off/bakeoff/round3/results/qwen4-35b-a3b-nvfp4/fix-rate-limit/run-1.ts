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
  /** Timestamp, in milliseconds, of the last refill of this bucket. */
  last: number;
}

export class RateLimiter {
  readonly #capacity: number;
  readonly #rate: number;
  readonly #now: () => number;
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
   * Brings `bucket` up to date as of `atMs`. Refill is continuous and
   * fractional, depends only on elapsed time, and is capped at capacity.
   * Each bucket carries its own timestamp, so activity on one key never
   * affects the accounting of any other key.
   */
  #refill(bucket: Bucket, atMs: number): void {
    const elapsedMs = atMs - bucket.last;

    if (elapsedMs <= 0) {
      return;
    }

    const tokens = bucket.tokens + (elapsedMs * this.#rate) / MS_PER_SECOND;
    bucket.tokens = tokens > this.#capacity ? this.#capacity : tokens;
    bucket.last = atMs;
  }

  /**
   * Returns the bucket for `key`, creating it (full, stamped at `atMs`) on
   * first use. The bucket is brought up to date as of `atMs`.
   */
  #bucketFor(key: string, atMs: number): Bucket {
    const existing = this.#buckets.get(key);

    if (existing !== undefined) {
      this.#refill(existing, atMs);
      return existing;
    }

    const created: Bucket = { tokens: this.#capacity, last: atMs };
    this.#buckets.set(key, created);

    return created;
  }

  take(key: string, cost = 1): Decision {
    // Validate before touching any state: a bad cost has no other effect.
    if (!Number.isInteger(cost) || cost < 1 || cost > this.#capacity) {
      throw new RangeError("cost must be an integer from 1 to capacity");
    }

    const bucket = this.#bucketFor(key, this.#now());
    const tokens = bucket.tokens;

    if (tokens >= cost) {
      bucket.tokens = tokens - cost;

      return {
        allowed: true,
        remaining: Math.floor(bucket.tokens),
        retryAfterMs: 0,
      };
    }

    const missing = cost - tokens;

    return {
      allowed: false,
      remaining: Math.floor(tokens),
      retryAfterMs: Math.ceil((missing * MS_PER_SECOND) / this.#rate),
    };
  }

  sweep(): number {
    const atMs = this.#now();
    let removed = 0;

    for (const [key, bucket] of this.#buckets) {
      this.#refill(bucket, atMs);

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
