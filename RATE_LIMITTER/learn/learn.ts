/**
 * ============================================================================
 *  RATE LIMITER: LOW-LEVEL DESIGN (TypeScript)
 * ============================================================================
 *
 *  Run:         npx tsx rateLimiter.ts
 *  Type-check:  npx tsc --noEmit --strict --target ES2022 rateLimiter.ts
 *
 *  Comment labels used in this file:
 *    WHAT  = what this piece does
 *    WHY   = why it is designed this way, and what I rejected
 *    THINK = the question to ask yourself in the interview to arrive here
 *    SAY   = a line worth saying aloud to the interviewer
 *
 * ----------------------------------------------------------------------------
 *  STEP 0. CLARIFY BEFORE CODING (first 5 minutes)
 * ----------------------------------------------------------------------------
 *  THINK: "Which answers would change my classes?" Ask only those.
 *
 *   Question                          Assumed answer       What it changes
 *   --------------------------------  -------------------  ---------------------
 *   Limit per what?                   any string key       key is a parameter
 *   Are bursts allowed?               yes, up to a cap     picks the algorithm
 *   Reject or queue extra requests?   reject               return value, no queue
 *   One process or many servers?      one, then many       where state lives
 *   Different limits per route?       yes                  need a rules layer
 *   If the limiter itself breaks?     decided per route    fail-open/fail-closed
 *
 *  Out of scope (say it, so it is a decision and not a miss):
 *  DDoS protection (belongs at the CDN/edge), billing quotas, an admin UI.
 *
 * ----------------------------------------------------------------------------
 *  STEP 1. FIND THE CLASSES
 * ----------------------------------------------------------------------------
 *  THINK: "What is likely to CHANGE?" Put an interface around each such thing.
 *
 *    the algorithm changes        -> RateLimiter interface   (Strategy pattern)
 *    the storage changes          -> another RateLimiter implementation (Redis)
 *    time must be faked in tests  -> Clock interface         (Dependency Inj.)
 *    limits come from config      -> createRateLimiter()     (Factory)
 *    rules differ per route       -> RateLimitGuard          (Facade)
 *
 *        request
 *           |
 *           v
 *    RateLimitGuard ---- picks rule by route, builds key, handles failures
 *           |
 *           v
 *    RateLimiter (interface)
 *       ^            ^                 ^
 *       |            |                 |
 *   TokenBucket  SlidingWindowLog   RedisTokenBucket
 *       |            |                 |
 *       +-- IdleMap -+              Lua script (atomic, in Redis)
 *           + Clock
 *
 * ----------------------------------------------------------------------------
 *  STEP 2. CHOOSE THE ALGORITHM
 * ----------------------------------------------------------------------------
 *   Algorithm               Memory/key  Accuracy             Bursts
 *   ----------------------  ----------  -------------------  -----------------
 *   Fixed window counter    O(1)        poor: up to 2x at    accidental
 *                                       the window boundary
 *   Sliding window log      O(limit)    exact                up to limit
 *   Sliding window counter  O(1)        approximate, good    smoothed
 *   Token bucket            O(1)        exact for its rule   controlled by cap
 *   Leaky bucket (queue)    O(queue)    steady output        absorbed, delayed
 *
 *  The fixed-window flaw, since it is always asked. Limit = 100 per minute:
 *      100 requests at 0:59 (window 1) + 100 at 1:00 (window 2)
 *      = 200 requests in about one second, and both windows say "fine".
 *
 *  SAY: "I'll start with token bucket: O(1) memory per key, and it separates
 *        average rate from burst size. If you need a strict 'never more than N
 *        in any window', I'd use the sliding window log and pay O(N) memory."
 *
 *  Be precise here: token bucket can allow up to (capacity + rate * window)
 *  requests in one window, because a full bucket is spent WHILE it refills.
 */

// ============================================================================
// PART 1. CONTRACTS (write these first, before any algorithm)
// ============================================================================

/**
 * WHAT  Source of the current time, in milliseconds.
 * WHY   With Date.now() hard-coded, testing "wait 1 second" means really
 *       sleeping. Injecting the clock makes tests instant and repeatable.
 * THINK "What makes this class hard to test?" Time, randomness and network.
 *       Inject all three.
 */
export interface Clock {
  now(): number;
}

/**
 * WHY   performance.now() and not Date.now(): Date.now() is wall-clock time and
 *       can jump when the machine syncs its clock. We only need elapsed time,
 *       and performance.now() never goes backwards.
 */
export const systemClock: Clock = { now: () => performance.now() };

/**
 * WHAT  The answer to "can this request go through?"
 * WHY   Not a plain boolean: a rejected client must know WHEN to retry,
 *       otherwise it retries in a tight loop and adds load.
 * WHY   Not an exception: being limited is an expected outcome, not an error.
 */
export interface RateLimitDecision {
  readonly allowed: boolean;
  /** Maximum requests (the bucket capacity, for token bucket). */
  readonly limit: number;
  /** Whole requests still available right now. */
  readonly remaining: number;
  /** 0 when allowed, otherwise how long to wait before this can succeed. */
  readonly retryAfterMs: number;
}

/**
 * WHAT  The one interface every algorithm implements (Strategy).
 *
 * WHY   ONE method that checks AND consumes. Never split it into
 *       isAllowed() + consume(): two callers can both see "1 left" and both
 *       consume it. That is the check-then-act race. The API itself should
 *       make the bug impossible.
 *
 * WHY   Returns a Promise although the in-memory versions do not need it:
 *       Redis will. Changing sync to async later breaks every caller.
 *
 * WHY   `cost`: a heavy call (report export) can use 10 units, a light one 1.
 */
export interface RateLimiter {
  tryAcquire(key: string, cost?: number): Promise<RateLimitDecision>;
}

// ============================================================================
// PART 2. PER-KEY STATE THAT DOES NOT LEAK MEMORY
// ============================================================================

/**
 * WHAT  A Map that forgets keys nobody has used for `idleTtlMs`.
 *
 * THINK "One entry per user or IP. When does an entry get removed?" With a
 *       plain Map: never. An attacker rotating IPs could fill your memory.
 *       Most candidates miss this, so raise it yourself.
 *
 * HOW   Same idea as an LRU cache. A JS Map remembers insertion order, so
 *       delete + set moves a key to the END. The FRONT is therefore always the
 *       longest-idle key. On each access, remove from the front until we reach
 *       a key that is still fresh.
 *
 * WHY   Not setInterval with a full scan: a scan over 10 lakh keys blocks the
 *       event loop, and the timer needs its own start/stop handling. Here each
 *       key is added once and removed once, so cleanup is O(1) amortised.
 */
class IdleMap<V> {
  private readonly entries = new Map<
    string,
    { value: V; lastSeenMs: number }
  >();
  private readonly idleTtlMs: number;

  constructor(idleTtlMs: number) {
    this.idleTtlMs = idleTtlMs;
  }

  /** Returns the live value for `key`, creating it if new or expired. */
  getOrCreate(key: string, nowMs: number, create: () => V): V {
    this.evictIdle(nowMs);

    const existing = this.entries.get(key);
    const value = existing ? existing.value : create();

    // Move to the end = "most recently used".
    this.entries.delete(key);
    this.entries.set(key, { value, lastSeenMs: nowMs });
    return value;
  }

  get size(): number {
    return this.entries.size;
  }

  private evictIdle(nowMs: number): void {
    for (const [key, entry] of this.entries) {
      // Ordered by lastSeenMs, so the first fresh key means the rest are fresh.
      if (nowMs - entry.lastSeenMs < this.idleTtlMs) break;
      this.entries.delete(key); // deleting during Map iteration is safe in JS
    }
  }
}

// ============================================================================
// PART 3. ALGORITHM A: TOKEN BUCKET (the default; code this one first)
// ============================================================================

interface Bucket {
  tokens: number; // fractional on purpose: 0.5 means "halfway to one request"
  lastRefillMs: number;
}

/**
 * WHAT  Each key owns a bucket holding at most `capacity` tokens. Tokens drip
 *       in at `refillPerSecond`. A request takes `cost` tokens or is rejected.
 *
 *         capacity         = how big a burst may be
 *         refillPerSecond  = long-run average rate
 *
 * THINK "Do I need a timer per user to add tokens?" No. This is the key trick:
 *       LAZY REFILL. Store the last refill time, and on the next request work
 *       out how many tokens would have dripped in. No timers, no background
 *       work, and idle users cost no CPU.
 *
 * COST  O(1) time per request, O(1) memory per key.
 */
export class TokenBucketLimiter implements RateLimiter {
  private readonly capacity: number;
  private readonly refillPerMs: number;
  private readonly clock: Clock;
  private readonly buckets: IdleMap<Bucket>;

  constructor(
    capacity: number,
    refillPerSecond: number,
    clock: Clock = systemClock,
  ) {
    // Fail at startup on bad config, not at 2 AM on the first request.
    assertPositiveInteger("capacity", capacity);
    assertPositive("refillPerSecond", refillPerSecond);

    this.capacity = capacity;
    this.refillPerMs = refillPerSecond / 1000;
    this.clock = clock;

    // WHY this TTL: after capacity/refill time, ANY bucket is full again, and a
    // full bucket is identical to a brand-new one. So forgetting it can never
    // give a user extra requests. The TTL is derived, not guessed.
    this.buckets = new IdleMap<Bucket>(Math.ceil(capacity / this.refillPerMs));
  }

  /**
   * CONCURRENCY
   *   There is no `await` between reading and writing the bucket. Node runs
   *   this body to the end before any other request's code, so it is atomic
   *   without a lock.
   *
   *   SAY: "If I put an await between the read and the write, this breaks."
   *        (raceDemo at the bottom proves it.)
   *
   *   In Java or C++ with real threads this needs a lock PER KEY, not one
   *   global lock, so that user A never waits for user B.
   */
  async tryAcquire(key: string, cost = 1): Promise<RateLimitDecision> {
    assertCost(cost, this.capacity);
    const now = this.clock.now();

    // A new key starts FULL, so the first burst from a new user is allowed.
    const bucket = this.buckets.getOrCreate(key, now, () => ({
      tokens: this.capacity,
      lastRefillMs: now,
    }));

    // 1. Lazy refill. Math.min caps it: idle for a day must not earn a day's
    //    worth of tokens.
    const elapsedMs = now - bucket.lastRefillMs;
    bucket.tokens = Math.min(
      this.capacity,
      bucket.tokens + elapsedMs * this.refillPerMs,
    );
    bucket.lastRefillMs = now;

    // 2. Check and consume together.
    // EPSILON: repeated fraction maths can give 0.9999999999 instead of 1.
    // Without it, a client that waited exactly retryAfterMs may be rejected.
    const allowed = bucket.tokens + EPSILON >= cost;
    if (allowed) bucket.tokens = Math.max(0, bucket.tokens - cost);

    // 3. Explain the decision. Round the wait UP: too early = rejected again.
    return {
      allowed,
      limit: this.capacity,
      remaining: Math.floor(bucket.tokens + EPSILON),
      retryAfterMs: allowed
        ? 0
        : Math.ceil((cost - bucket.tokens) / this.refillPerMs),
    };
  }

  /** Exposed so that monitoring (and our checks) can watch memory growth. */
  get trackedKeys(): number {
    return this.buckets.size;
  }
}

// ============================================================================
// PART 4. ALGORITHM B: SLIDING WINDOW LOG (exact, but uses more memory)
// ============================================================================

/**
 * WHAT  Keep the timestamp of every accepted request. Drop those older than the
 *       window, then count what is left.
 *
 * WHEN  Small, strict limits: 5 OTP attempts per 10 minutes, login attempts.
 *       Avoid for 10,000 requests/minute: that is 10,000 timestamps per user.
 *
 * WHY   Rejected requests are NOT recorded. If they were, a client that keeps
 *       retrying would lock itself out forever. (For login abuse you might
 *       want exactly that. It is a product decision, so say so.)
 *
 * COST  O(limit) memory per key; at most O(limit) time per request.
 */
export class SlidingWindowLogLimiter implements RateLimiter {
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly clock: Clock;
  private readonly logs: IdleMap<number[]>;

  constructor(limit: number, windowMs: number, clock: Clock = systemClock) {
    assertPositiveInteger("limit", limit);
    assertPositive("windowMs", windowMs);
    this.limit = limit;
    this.windowMs = windowMs;
    this.clock = clock;
    // Idle for a full window = every timestamp has expired = same as new.
    this.logs = new IdleMap<number[]>(windowMs);
  }

  async tryAcquire(key: string, cost = 1): Promise<RateLimitDecision> {
    assertCost(cost, this.limit);
    const now = this.clock.now();
    const log = this.logs.getOrCreate(key, now, () => []);

    // 1. Drop expired timestamps. The array is sorted (time only moves
    //    forward), so expired entries are always at the front.
    let expired = 0;
    while (expired < log.length && now - log[expired] >= this.windowMs)
      expired++;
    log.splice(0, expired);

    // 2. Check and consume together. No await in between, as in Part 3.
    const allowed = log.length + cost <= this.limit;
    if (allowed) for (let i = 0; i < cost; i++) log.push(now);

    // 3. If rejected: how many old entries must expire before `cost` fits?
    //    Wait for the last of those.
    let retryAfterMs = 0;
    if (!allowed) {
      const mustExpire = log.length + cost - this.limit;
      retryAfterMs = Math.ceil(log[mustExpire - 1] + this.windowMs - now);
    }

    return {
      allowed,
      limit: this.limit,
      remaining: this.limit - log.length,
      retryAfterMs,
    };
  }
}

// ============================================================================
// PART 5. FACTORY: FROM CONFIG TO LIMITER
// ============================================================================

/**
 * WHAT  A discriminated union: `type` decides which other fields must exist.
 * WHY   One loose object { limit?, windowMs?, capacity? } would accept nonsense
 *       such as a token bucket without a capacity. Here it does not compile.
 */
export type RateLimitConfig =
  | { type: "token-bucket"; capacity: number; refillPerSecond: number }
  | { type: "sliding-window-log"; limit: number; windowMs: number };

export function createRateLimiter(
  config: RateLimitConfig,
  clock: Clock = systemClock,
): RateLimiter {
  switch (config.type) {
    case "token-bucket":
      return new TokenBucketLimiter(
        config.capacity,
        config.refillPerSecond,
        clock,
      );
    case "sliding-window-log":
      return new SlidingWindowLogLimiter(config.limit, config.windowMs, clock);
    default: {
      // Add a new type and forget its case: this line stops compiling.
      const unhandled: never = config;
      throw new Error(
        `Unknown rate limiter config: ${JSON.stringify(unhandled)}`,
      );
    }
  }
}

// ============================================================================
// PART 6. RULES LAYER: WHAT THE APPLICATION ACTUALLY CALLS
// ============================================================================

export interface RequestInfo {
  route: string;
  ip: string;
  userId?: string;
}

export interface RateLimitRule {
  limiter: RateLimiter;
  /** Who is being limited. A function, so each route can decide. */
  keyOf: (req: RequestInfo) => string;
  /** What to do if the limiter itself fails (for example, Redis is down). */
  onError: "allow" | "deny";
}

/**
 * WHAT  Finds the rule for a route, builds the key, handles limiter failure.
 *
 * WHY   Separate from the algorithms: a token bucket should know nothing about
 *       routes, users or HTTP (Single Responsibility).
 *
 * THINK "What happens when MY component fails?" Senior-level question.
 *         fail-open  ("allow"): product search. Better unlimited than down.
 *         fail-closed ("deny"): OTP or login. Better down than brute-forced.
 *       There is no single right answer, so make it a required field.
 */
export class RateLimitGuard {
  private readonly rules = new Map<string, RateLimitRule>();
  private readonly defaultRule: RateLimitRule;

  constructor(defaultRule: RateLimitRule) {
    this.defaultRule = defaultRule; // required, so no route is left unprotected
  }

  addRule(route: string, rule: RateLimitRule): this {
    this.rules.set(route, rule);
    return this;
  }

  async check(req: RequestInfo): Promise<RateLimitDecision> {
    const rule = this.rules.get(req.route) ?? this.defaultRule;
    try {
      return await rule.limiter.tryAcquire(rule.keyOf(req));
    } catch (err) {
      // Never hide this: a silent fail-open means you have no rate limiting
      // and do not know it. In production, raise a metric and an alert.
      console.error(
        `rate limiter failed on ${req.route}, policy=${rule.onError}`,
        err,
      );
      const allowed = rule.onError === "allow";
      return {
        allowed,
        limit: 0,
        remaining: 0,
        retryAfterMs: allowed ? 0 : 1000,
      };
    }
  }
}

// HTTP mapping (Express/NestJS), a thin adapter on top of the guard:
//   const d = await guard.check({ route, ip, userId });
//   if (!d.allowed) {
//     res.setHeader("Retry-After", Math.ceil(d.retryAfterMs / 1000)); // seconds
//     return res.status(429).json({ error: "Too many requests" });
//   }

// ============================================================================
// PART 7. FOLLOW-UP: "NOW RUN IT ON 10 SERVERS"
// ============================================================================

/**
 * THINK "What breaks?" Each server has its own Map, so a limit of 100 becomes
 *       up to 100 x 10 = 1000. The state must be shared, hence Redis.
 *
 * TRAP  GET, compute in Node, SET. Now there IS an await between read and
 *       write, so the race is back, and across machines this time.
 *
 * FIX   Send the logic to the data. Redis runs a Lua script atomically: no
 *       other command runs in the middle.
 *
 * WHY   Time comes from Redis (TIME), not from Node: 10 servers have 10
 *       slightly different clocks.
 * WHY   PEXPIRE: the same "a full bucket equals a new bucket" cleanup as Part 2.
 * NOTE  Lua numbers are cut to integers when returned, so we return integers.
 *       The fractional tokens are stored in the hash as a string.
 */
export const TOKEN_BUCKET_LUA = `
local capacity      = tonumber(ARGV[1])
local refill_per_ms = tonumber(ARGV[2])
local cost          = tonumber(ARGV[3])

local t   = redis.call('TIME')                      -- {seconds, microseconds}
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

local saved  = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(saved[1]) or capacity       -- new key starts full
local ts     = tonumber(saved[2]) or now

local elapsed = math.max(0, now - ts)               -- guard against clock steps
tokens = math.min(capacity, tokens + elapsed * refill_per_ms)

local allowed, retry = 0, 0
if tokens + 1e-9 >= cost then
  tokens  = math.max(0, tokens - cost)
  allowed = 1
else
  retry = math.ceil((cost - tokens) / refill_per_ms)
end

redis.call('HSET', KEYS[1], 'tokens', string.format('%.12f', tokens), 'ts', now)
redis.call('PEXPIRE', KEYS[1], math.ceil(capacity / refill_per_ms))
return { allowed, math.floor(tokens + 1e-9), retry }
`;

/**
 * WHY   Our own tiny interface instead of importing ioredis: we depend only on
 *       what we use, and tests can pass a fake (Dependency Inversion).
 *       With ioredis: { eval: (s, k, a) => redis.eval(s, 1, k, ...a) }
 */
export interface RedisScriptRunner {
  eval(script: string, key: string, args: string[]): Promise<unknown>;
}

export class RedisTokenBucketLimiter implements RateLimiter {
  private readonly redis: RedisScriptRunner;
  private readonly capacity: number;
  private readonly refillPerMs: number;
  private readonly prefix: string;

  /** `prefix` keeps rules apart: use a different one for each rule. */
  constructor(
    redis: RedisScriptRunner,
    capacity: number,
    refillPerSecond: number,
    prefix: string,
  ) {
    assertPositiveInteger("capacity", capacity);
    assertPositive("refillPerSecond", refillPerSecond);
    this.redis = redis;
    this.capacity = capacity;
    this.refillPerMs = refillPerSecond / 1000;
    this.prefix = prefix;
  }

  async tryAcquire(key: string, cost = 1): Promise<RateLimitDecision> {
    assertCost(cost, this.capacity);
    const reply = await this.redis.eval(
      TOKEN_BUCKET_LUA,
      `${this.prefix}:${key}`,
      [String(this.capacity), String(this.refillPerMs), String(cost)],
    );
    const [allowed, remaining, retryAfterMs] = reply as [
      number,
      number,
      number,
    ];
    return {
      allowed: allowed === 1,
      limit: this.capacity,
      remaining,
      retryAfterMs,
    };
  }
}

// ============================================================================
// SMALL HELPERS
// ============================================================================

const EPSILON = 1e-9;

function assertPositive(name: string, value: number): void {
  if (!Number.isFinite(value) || value <= 0)
    throw new RangeError(`${name} must be > 0, got ${value}`);
}

function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive integer, got ${value}`);
  }
}

/** cost > max can NEVER succeed. That is a caller bug, so throw, don't reject. */
function assertCost(cost: number, max: number): void {
  assertPositiveInteger("cost", cost);
  if (cost > max)
    throw new RangeError(`cost ${cost} can never fit in limit ${max}`);
}

// ============================================================================
// PART 8. PROVE IT WORKS (in the interview, write at least checks 1 and 2)
// ============================================================================

/** Time moves only when we say so. This is the payoff of injecting Clock. */
class FakeClock implements Clock {
  private t = 0;
  now(): number {
    return this.t;
  }
  advance(ms: number): void {
    this.t += ms;
  }
}

function check(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAILED: ${name}`);
  console.log(`  ok  ${name}`);
}

/** Fires n requests together and returns how many were allowed. */
async function burst(
  limiter: RateLimiter,
  key: string,
  n: number,
): Promise<number> {
  const results = await Promise.all(
    Array.from({ length: n }, () => limiter.tryAcquire(key)),
  );
  return results.filter((r) => r.allowed).length;
}

async function tokenBucketChecks(): Promise<void> {
  console.log("Token bucket (capacity 5, refill 2/second)");
  const clock = new FakeClock();
  const limiter = new TokenBucketLimiter(5, 2, clock);

  check(
    "1. burst of 8 allows exactly 5",
    (await burst(limiter, "asha", 8)) === 5,
  );

  const rejected = await limiter.tryAcquire("asha");
  check(
    "2. rejected, told to wait 500 ms",
    !rejected.allowed && rejected.retryAfterMs === 500,
  );

  clock.advance(499);
  check(
    "3. 1 ms too early is still rejected",
    !(await limiter.tryAcquire("asha")).allowed,
  );
  clock.advance(1);
  check(
    "4. exactly at retryAfterMs is allowed",
    (await limiter.tryAcquire("asha")).allowed,
  );

  check(
    "5. another key is unaffected",
    (await limiter.tryAcquire("ravi")).allowed,
  );

  clock.advance(60_000);
  check(
    "6. a long idle period never exceeds capacity",
    (await burst(limiter, "asha", 50)) === 5,
  );
  check("7. the idle key was removed from memory", limiter.trackedKeys === 1);
}

async function slidingWindowChecks(): Promise<void> {
  console.log("Sliding window log (3 per 1000 ms)");
  const clock = new FakeClock();
  const limiter = new SlidingWindowLogLimiter(3, 1000, clock);

  clock.advance(900); // late in what would be the first fixed window
  check(
    "1. three requests at t=900 pass",
    (await burst(limiter, "asha", 3)) === 3,
  );

  clock.advance(200); // t=1100: a fixed window would have reset and allowed 3 more
  const d = await limiter.tryAcquire("asha");
  check("2. no boundary burst at t=1100", !d.allowed && d.retryAfterMs === 800);

  clock.advance(800); // t=1900: the entries from t=900 are now exactly 1000 ms old
  check(
    "3. allowed once the old entries expire",
    (await burst(limiter, "asha", 9)) === 3,
  );
}

/**
 * The most important demo here. The logic looks correct, but it has an await
 * between read and write, as any GET-then-SET against Redis would.
 */
async function raceDemo(): Promise<void> {
  console.log("Race condition (limit 5, 100 simultaneous requests)");
  const db = new Map<string, number>();
  const networkHop = () =>
    new Promise<void>((resolve) => setTimeout(resolve, 1));

  const brokenTryAcquire = async (key: string): Promise<boolean> => {
    await networkHop();
    const used = db.get(key) ?? 0; //  everyone reads 0 ...
    await networkHop(); //             ... and pauses here ...
    if (used >= 5) return false; //    ... so everyone passes this check
    db.set(key, used + 1);
    return true;
  };

  const results = await Promise.all(
    Array.from({ length: 100 }, () => brokenTryAcquire("asha")),
  );
  check(
    "1. BROKEN version lets all 100 through",
    results.filter(Boolean).length === 100,
  );

  const safe = new TokenBucketLimiter(5, 1, new FakeClock());
  check(
    "2. our version lets exactly 5 through",
    (await burst(safe, "asha", 100)) === 5,
  );
}

async function guardChecks(): Promise<void> {
  console.log("Guard (rules and failure policy)");
  const clock = new FakeClock();
  const brokenLimiter: RateLimiter = {
    tryAcquire: async () => {
      throw new Error("redis down (simulated)");
    },
  };

  const guard = new RateLimitGuard({
    limiter: createRateLimiter(
      { type: "token-bucket", capacity: 100, refillPerSecond: 50 },
      clock,
    ),
    keyOf: (r) => r.userId ?? r.ip, // logged in: by user; otherwise by IP
    onError: "allow",
  })
    .addRule("POST /otp", {
      limiter: createRateLimiter(
        { type: "sliding-window-log", limit: 2, windowMs: 600_000 },
        clock,
      ),
      keyOf: (r) => r.ip,
      onError: "deny",
    })
    .addRule("GET /search", {
      limiter: brokenLimiter,
      keyOf: (r) => r.ip,
      onError: "allow",
    })
    .addRule("POST /login", {
      limiter: brokenLimiter,
      keyOf: (r) => r.ip,
      onError: "deny",
    });

  const ip = "203.0.113.7"; // reserved documentation address
  const otp = { route: "POST /otp", ip };
  await guard.check(otp);
  await guard.check(otp);
  check("1. third OTP request is blocked", !(await guard.check(otp)).allowed);
  check(
    "2. other routes are unaffected",
    (await guard.check({ route: "GET /home", ip })).allowed,
  );

  const realError = console.error;
  console.error = () => {}; // expected failures; keep the output readable
  check(
    "3. search fails open",
    (await guard.check({ route: "GET /search", ip })).allowed,
  );
  check(
    "4. login fails closed",
    !(await guard.check({ route: "POST /login", ip })).allowed,
  );
  console.error = realError;
}

async function main(): Promise<void> {
  await tokenBucketChecks();
  await slidingWindowChecks();
  await raceDemo();
  await guardChecks();
  console.log("All checks passed.");
}

void main();

/**
 * ============================================================================
 *  LIKELY FOLLOW-UP QUESTIONS
 * ============================================================================
 *  Q. Redis adds a network call to every request. Can we reduce it?
 *  A. Each server can take a batch of tokens (say 20) and spend them locally.
 *     Fewer calls, slightly less accurate. A trade-off, not a free win.
 *
 *  Q. One key is extremely hot?
 *  A. All its traffic lands on one Redis shard. Reject locally: once Redis says
 *     "retry after 400 ms", remember it and reject without asking until then.
 *
 *  Q. Redis is slow, not down?
 *  A. Put a short timeout on the call and treat a timeout as a failure, so
 *     onError applies. Otherwise the limiter slows down every request.
 *
 *  Q. Limit per user AND per IP together?
 *  A. Checking one after the other has a flaw: the first consumes a token even
 *     if the second rejects. Accept that, or check all buckets in one Lua
 *     script and consume only if all pass. (In Redis Cluster, those keys must
 *     be on the same slot.)
 *
 *  Q. How would you add an algorithm?
 *  A. One new class, one union member, one factory case. Guard and callers do
 *     not change (Open/Closed).
 *
 *  PRACTICE: add SlidingWindowCounterLimiter yourself. Keep two counters:
 *     estimate = current + previous * (part of previous window still in view)
 */
