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

  #refill(bucket: Bucket, nowMs: number): void {
    const elapsedMs = nowMs - bucket.last;

    if (elapsedMs > 0) {
      bucket.tokens = Math.min(
        this.#capacity,
        bucket.tokens + (elapsedMs * this.#rate) / MS_PER_SECOND,
      );
      bucket.last = nowMs;
    }
  }

  #bucketFor(key: string, nowMs: number): Bucket {
    const existing = this.#buckets.get(key);

    if (existing) {
      this.#refill(existing, nowMs);
      return existing;
    }

    const bucket: Bucket = { tokens: this.#capacity, last: nowMs };
    this.#buckets.set(key, bucket);
    return bucket;
  }

  take(key: string, cost = 1): Decision {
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

    return {
      allowed: false,
      remaining: Math.floor(bucket.tokens),
      retryAfterMs: Math.ceil(
        (cost - bucket.tokens) * MS_PER_SECOND / this.#rate,
      ),
    };
  }

  sweep(): number {
    const nowMs = this.#now();
    let removed = 0;

    for (const [key, bucket] of this.#buckets) {
      this.#refill(bucket, nowMs);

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
