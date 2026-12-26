export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => performance.now() };

export interface RateLimiter {
  allow(key: string): boolean;
}

interface Window {
  start: number;
  count: number;
}

export class FixedWindowLimiter implements RateLimiter {
  private readonly windows = new Map<string, Window>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly clock: Clock = systemClock,
  ) {}

  allow(key: string): boolean {
    const now = this.clock.now();
    const start = Math.floor(now / this.windowMs) * this.windowMs;

    let window = this.windows.get(key);
    if (!window || window.start !== start) {
      // New user or new window: count from 0
      window = { start, count: 0 };
      this.windows.set(key, window);
    }

    if (window.count >= this.limit) return false;
    window.count += 1;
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
const limiter = new FixedWindowLimiter(3, 1000, clock); // 3 per second
const hit = () => limiter.allow("asha");

clock.advance(900);
console.log(hit(), hit(), hit(), hit()); // true true true false
clock.advance(100); // t=1000, new window: 3 more pass, 6 in 100 ms (the flaw)
console.log(hit(), hit(), hit(), hit()); // true true true false
