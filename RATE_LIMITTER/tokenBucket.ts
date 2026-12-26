interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => performance.now() };

interface RateLimiter {
  allow(key: string): boolean;
}

interface Bucket {
  tokens: number; // remaining tokens
  lastRefillMs: number;
}

export class TokenBucketRateLimiter implements RateLimiter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(
    private readonly capacity: number,
    private readonly refillPerSecond: number,
    private readonly clock: Clock = systemClock,
  ) {}

  allow(key: string): boolean {
    const now = this.clock.now();
    let bucket = this.buckets.get(key);

    if (!bucket) {
      bucket = { tokens: this.capacity, lastRefillMs: now };
      this.buckets.set(key, bucket);
    }

    // Lazy refil

    return false;
  }
}
