interface Clock {
  now(): number;
}

const systemClock: Clock = { now: () => performance.now() };

interface Bucket {
  tokens: number;
  lastRefillMs: number;
}

interface RateLimiter {
  allow(key: string): boolean;
}

export class TokenBucketRateLimiter implements RateLimiter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(
    private readonly capacity: number,
    private readonly tokenRefillPerSecond: number,
    private readonly clock: Clock = systemClock,
  ) {}

  allow(key: string): boolean {
    let bucket: Bucket | undefined = this.buckets.get(key);
    const now: number = this.clock.now();

    if (!bucket) {
      bucket = { tokens: this.capacity, lastRefillMs: now };
      this.buckets.set(key, bucket);
    }
    const elapsedSeconds = (now - bucket.lastRefillMs) / 1000; // in seconds
    const tokens = Math.min(
      this.capacity,
      elapsedSeconds * this.tokenRefillPerSecond + bucket?.tokens,
    );

    bucket.tokens = tokens;
    bucket.lastRefillMs = now;

    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }
}
