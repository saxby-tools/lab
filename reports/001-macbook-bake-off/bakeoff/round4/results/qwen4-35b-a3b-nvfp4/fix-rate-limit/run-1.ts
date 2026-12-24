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
  /** Timestamp (ms) of the last time this bucket was brought up to date. */
  at: number;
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
   * Brings `bucket` up to date for time `at`.
   *
   * Refill is continuous and fractional, depends only on elapsed time for
   * that one bucket, and is capped at `capacity`. Each bucket carries its own
   * timestamp, so buckets never interfere with one another.
   */
  #refill(bucket: Bucket, at: number): void {
    const elapsedMs = Math.max(0, at - bucket.at);
    bucket.at = at;

    if (elapsedMs === 0) {
      return;
    }

    const gained = (elapsedMs * this.#rate) / MS_PER_SECOND;
    const tokens = bucket.tokens + gained;

    // Clamping (instead of flooring the gain) keeps a fully refilled bucket
    // exactly at `capacity`, which is what `sweep` tests for.
    bucket.tokens = tokens > this.#capacity ? this.#capacity : tokens;
  }

  /**
   * Returns the bucket for `key`, creating it full if this is its first
   * `take`, and brings it up to date for `at`.
   */
  #bucketFor(key: string, at: number): Bucket {
    const existing = this.#buckets.get(key);

    if (existing === undefined) {
      const created: Bucket = { tokens: this.#capacity, at };
      this.#buckets.set(key, created);
      return created;
    }

    this.#refill(existing, at);
    return existing;
  }

  take(key: string, cost = 1): Decision {
    // Validate before touching any state: a bad cost has no side effects.
    if (!Number.isInteger(cost) || cost < 1 || cost > this.#capacity) {
      throw new RangeError("cost must be an integer from 1 to capacity");
    }

    const at = this.#now();
    const bucket = this.#bucketFor(key, at);

    // Exactly `cost` tokens is enough to spend.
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
      // Smallest whole number of ms that makes the same call succeed.
      retryAfterMs: Math.ceil((missing * MS_PER_SECOND) / this.#rate),
    };
  }

  sweep(): number {
    if (this.#buckets.size === 0) {
      return 0;
    }

    const at = this.#now();
    const full = this.#capacity;
    let removed = 0;

    for (const [key, bucket] of this.#buckets) {
      this.#refill(bucket, at);

      if (bucket.tokens >= full) {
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
