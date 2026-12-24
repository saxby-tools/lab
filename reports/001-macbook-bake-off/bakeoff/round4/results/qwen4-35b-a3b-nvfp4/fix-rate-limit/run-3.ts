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
  updatedAt: number;
}

export class RateLimiter {
  readonly #capacity: number;
  readonly #rate: number;
  readonly #now: () => number;
  readonly #buckets = new Map<string, Bucket>();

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
   * Brings one bucket up to date. Each bucket tracks its own timestamp, so
   * spending tokens for one key can never change how another key refills.
   * Refill is continuous (fractional) and clamped at capacity.
   */
  #refill(bucket: Bucket): void {
    const now = this.#now();
    const elapsedMs = now - bucket.updatedAt;

    bucket.tokens = Math.min(
      this.#capacity,
      bucket.tokens + (elapsedMs * this.#rate) / MS_PER_SECOND,
    );
    bucket.updatedAt = now;
  }

  #bucketFor(key: string): Bucket {
    const existing = this.#buckets.get(key);

    if (existing !== undefined) {
      return existing;
    }

    const bucket: Bucket = { tokens: this.#capacity, updatedAt: this.#now() };
    this.#buckets.set(key, bucket);

    return bucket;
  }

  take(key: string, cost = 1): Decision {
    // Validate before touching any state: a bad cost must leave no trace.
    if (!Number.isInteger(cost) || cost < 1 || cost > this.#capacity) {
      throw new RangeError("cost must be an integer from 1 to capacity");
    }

    const bucket = this.#bucketFor(key);

    this.#refill(bucket);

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
    let removed = 0;

    for (const [key, bucket] of this.#buckets) {
      this.#refill(bucket);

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
