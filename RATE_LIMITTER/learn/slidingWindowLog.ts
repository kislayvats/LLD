export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => performance.now() };

export interface RateLimiter {
  allow(key: string): boolean;
}

export class SlidingWindowLogLimiter implements RateLimiter {
  private readonly logs = new Map<string, number[]>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly clock: Clock = systemClock,
  ) {}

  allow(key: string): boolean {
    const now = this.clock.now();

    let log = this.logs.get(key);
    if (!log) {
      log = [];
      this.logs.set(key, log);
    }

    // Oldest is first: remove timestamps that left the window
    while (log.length > 0 && now - log[0] >= this.windowMs) {
      log.shift();
    }

    if (log.length >= this.limit) return false;
    log.push(now);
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
const limiter = new SlidingWindowLogLimiter(3, 1000, clock); // 3 per second
const hit = () => limiter.allow("asha");

clock.advance(900);
console.log(hit(), hit(), hit(), hit()); // true true true false
clock.advance(100); // t=1000: no boundary burst
console.log(hit()); // false
clock.advance(900); // t=1900: the entries from t=900 expire
console.log(hit()); // true
