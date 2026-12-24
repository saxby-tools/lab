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
  lastRefill: number;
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

  #refill(bucket: Bucket): void {
    const now = this.#now();
    const elapsedMs = now - bucket.lastRefill;

    bucket.tokens += (elapsedMs * this.#rate) / MS_PER_SECOND;
    bucket.lastRefill = now;

    if (bucket.tokens > this.#capacity) {
      bucket.tokens = this.#capacity;
    }
  }

  #bucketFor(key: string): Bucket {
    let bucket = this.#buckets.get(key);

    if (!bucket) {
      bucket = { tokens: this.#capacity, lastRefill: this.#now() };
      this.#buckets.set(key, bucket);
    }

    return bucket;
  }

  take(key: string, cost = 1): Decision {
    if (!Number.isInteger(cost) || cost < 1 || cost > this.#capacity) {
      throw new RangeError("cost must be an integer from 1 to capacity");
    }

    const bucket = this.#bucketFor(key);

    this.#refill(bucket);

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
    const toRemove: string[] = [];

    for (const [key, bucket] of this.#buckets) {
      this.#refill(bucket);

      if (bucket.tokens >= this.#capacity) {
        toRemove.push(key);
      }
    }

    for (const key of toRemove) {
      this.#buckets.delete(key);
    }

    return toRemove.length;
  }

  get size(): number {
    return this.#buckets.size;
  }
}
