export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => performance.now() };

export interface RateLimiter {
  allow(key: string): boolean;
}

interface Bucket {
  tokens: number;
  lastRefillMs: number;
}

export class TokenBucketLimiter implements RateLimiter {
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
    const elapsedSeconds = (now - bucket.lastRefillMs) / 1000;
    bucket.tokens = Math.min(
      this.capacity,
      bucket.tokens + elapsedSeconds * this.refillPerSecond,
    );
    bucket.lastRefillMs = now;

    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }
}

// ---------- Test ----------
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
const limiter = new TokenBucketLimiter(3, 1, clock); // burst 3, 1 token per second
const hit = () => limiter.allow("asha");

console.log(hit(), hit(), hit(), hit()); // true true true false
clock.advance(2000); // earns 2 tokens
console.log(hit(), hit(), hit()); // true true false
