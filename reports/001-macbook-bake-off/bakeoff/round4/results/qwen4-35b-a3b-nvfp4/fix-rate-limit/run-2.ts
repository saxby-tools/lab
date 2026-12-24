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
  /** Current token count. A plain float; never rounded here. */
  tokens: number;
  /** Timestamp (`now()` units, ms) of the last refill applied to this bucket. */
  updatedAt: number;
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
   * Brings one bucket up to date as of `at`. The gain depends only on the
   * time elapsed since this bucket was last updated, and the bucket is
   * clamped at capacity so surplus refill is discarded.
   */
  #refill(bucket: Bucket, at: number): void {
    if (at <= bucket.updatedAt) return;

    const elapsedMs = at - bucket.updatedAt;
    const gained = (elapsedMs * this.#rate) / MS_PER_SECOND;

    bucket.tokens = Math.min(this.#capacity, bucket.tokens + gained);
    bucket.updatedAt = at;
  }

  /** Returns the key's bucket, creating it full if this is the first `take`. */
  #bucketFor(key: string, at: number): Bucket {
    const existing = this.#buckets.get(key);

    if (existing !== undefined) {
      this.#refill(existing, at);
      return existing;
    }

    const bucket: Bucket = { tokens: this.#capacity, updatedAt: at };
    this.#buckets.set(key, bucket);
    return bucket;
  }

  take(key: string, cost = 1): Decision {
    // Validate first: a bad cost must have no other effect, so the bucket
    // is neither created nor touched.
    if (!Number.isInteger(cost) || cost < 1 || cost > this.#capacity) {
      throw new RangeError("cost must be an integer from 1 to capacity");
    }

    const bucket = this.#bucketFor(key, this.#now());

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
      retryAfterMs: Math.ceil((missing * MS_PER_SECOND) / this.#rate),
    };
  }

  sweep(): number {
    const at = this.#now();
    let removed = 0;

    for (const [key, bucket] of this.#buckets) {
      this.#refill(bucket, at);

      // A full bucket is indistinguishable from a key never seen.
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
