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

    // Lazy refill: add the tokens earned since the last request
    const elapsedSeconds = (now - bucket.lastRefillMs) / 1000; // time in seconds
    bucket.tokens = Math.min(
      this.capacity,
      bucket.tokens + this.refillPerSecond * elapsedSeconds,
    );
    bucket.lastRefillMs = now;

    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }
}

// ------------- Test -------------
class FakeClock implements Clock {
  private time = 0;
  now(): number {
    return this.time;
  }
  advance(ms: number): void {
    this.time += ms;
  }
}

const clock = new FakeClock();
const limiter = new TokenBucketRateLimiter(3, 1, clock); // burst 3, 1 token/sec
const hit = () => limiter.allow("asha");

console.log(hit(), hit(), hit(), hit());
clock.advance(2000);
console.log(hit(), hit(), hit());
