export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => performance.now() };

export interface RateLimiter {
  allow(key: string): boolean;
}

interface Counter {
  start: number;
  current: number;
  previous: number;
}

export class SlidingWindowCounterLimiter implements RateLimiter {
  private readonly counters = new Map<string, Counter>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly clock: Clock = systemClock,
  ) {}

  allow(key: string): boolean {
    const now = this.clock.now();
    const start = Math.floor(now / this.windowMs) * this.windowMs;

    let counter = this.counters.get(key);
    if (!counter) {
      counter = { start, current: 0, previous: 0 };
      this.counters.set(key, counter);
    }

    if (counter.start !== start) {
      // Moved one window: current becomes previous. Moved more: previous is 0
      const movedOne = start - counter.start === this.windowMs;
      counter.previous = movedOne ? counter.current : 0;
      counter.current = 0;
      counter.start = start;
    }

    // How much of the previous window the last windowMs still covers
    const previousWeight = 1 - (now - start) / this.windowMs;
    const estimate = counter.current + counter.previous * previousWeight;

    if (estimate + 1 > this.limit) return false;
    counter.current += 1;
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
const limiter = new SlidingWindowCounterLimiter(4, 1000, clock); // 4 per second
const hit = () => limiter.allow("asha");

console.log(hit(), hit(), hit(), hit(), hit()); // true true true true false
clock.advance(1500); // halfway into the next window: 4 * 0.5 = 2 still count
console.log(hit(), hit(), hit()); // true true false
