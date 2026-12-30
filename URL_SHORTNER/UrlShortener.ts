/**
 * URL SHORTENER: LOW-LEVEL DESIGN (TypeScript)
 * Run: npx tsx urlShortener.ts
 *
 * Labels:  WHY = reason for the choice    SAY = worth saying aloud
 *
 * STEP 0. CLARIFY (first 5 minutes)
 *   Custom alias allowed?            yes            -> user input can collide
 *   Do links expire?                 optional TTL   -> need a Clock
 *   Same long URL twice, same code?  no, new code   -> no reverse index needed
 *   Click counts?                    a simple total -> atomic increment
 *   Out of scope: login, dashboards, spam detection.
 *
 * STEP 1. WHAT IS LIKELY TO CHANGE? Put an interface around each.
 *   how codes are made -> CodeGenerator   (random, counter)
 *   where links live   -> LinkStore       (Map, Postgres)
 *   what time it is    -> Clock           (real, fake in tests)
 */
function randomInt(max: number): number {
  return Math.floor(Math.random() * max);
}

// ---------------------------------------------------------------- plain data
interface Link {
  readonly code: string;
  readonly longUrl: string;
  readonly expiresAt: number | null; // null = never expires
  clicks: number;
}

// WHY separate errors: the HTTP layer maps each one to its own status code.
class InvalidInputError extends Error {} // 400
class AliasTakenError extends Error {} //   409
class NotFoundError extends Error {} //     404
class ExpiredError extends Error {} //      410

// ---------------------------------------------------------------- interfaces
interface Clock {
  now(): number;
}
const systemClock: Clock = { now: () => Date.now() };

interface CodeGenerator {
  next(): string;
}

/**
 * WHY saveIfAbsent and not exists() + save():
 *   Two requests can both see exists() = false, and the second save()
 *   then overwrites the first person's link. Checking and saving must be
 *   ONE step.
 * SAY: "In Postgres this is a unique constraint on code, with
 *       INSERT ... ON CONFLICT DO NOTHING."
 */
interface LinkStore {
  saveIfAbsent(link: Link): Promise<boolean>; // false = code already taken
  find(code: string): Promise<Link | null>;
  incrementClicks(code: string): Promise<void>;
}

// ----------------------------------------------------------- code generators
// 62 characters that are safe in a URL. 62^7 is about 3.5 trillion codes.
const BASE62 = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";

/** Default. No shared state, hard to guess, but CAN collide, so we retry. */
class RandomCodeGenerator implements CodeGenerator {
  constructor(private readonly length = 7) {}

  next(): string {
    let code = "";
    for (let i = 0; i < this.length; i++) code += BASE62[randomInt(62)];
    return code;
  }
}

/**
 * Alternative. Never repeats itself, but codes are guessable (abc, abd...)
 * and many servers would need one shared counter.
 */
class CounterCodeGenerator implements CodeGenerator {
  constructor(private counter = 1) {}

  next(): string {
    return toBase62(this.counter++);
  }
}

/** Same idea as decimal to binary: take the remainder, divide, repeat. */
function toBase62(n: number): string {
  if (n === 0) return "0";
  let out = "";
  while (n > 0) {
    out = BASE62[n % 62] + out; // remainders arrive last digit first
    n = Math.floor(n / 62);
  }
  return out;
}

// --------------------------------------------------------------------- store
class InMemoryLinkStore implements LinkStore {
  private readonly links = new Map<string, Link>();

  // WHY safe: there is no await between has() and set(), so no other
  // request can run in between inside one Node process.
  async saveIfAbsent(link: Link): Promise<boolean> {
    if (this.links.has(link.code)) return false;
    this.links.set(link.code, link);
    return true;
  }

  async find(code: string): Promise<Link | null> {
    return this.links.get(code) ?? null;
  }

  // SQL version: UPDATE links SET clicks = clicks + 1 WHERE code = $1
  async incrementClicks(code: string): Promise<void> {
    const link = this.links.get(code);
    if (link) link.clicks++;
  }
}

// ------------------------------------------------------------------- service
interface ShortenOptions {
  alias?: string;
  ttlMs?: number;
}

class UrlShortener {
  private static readonly MAX_ATTEMPTS = 5;

  constructor(
    private readonly store: LinkStore,
    private readonly generator: CodeGenerator = new RandomCodeGenerator(),
    private readonly clock: Clock = systemClock,
  ) {}

  async shorten(
    longUrl: string,
    options: ShortenOptions = {},
  ): Promise<string> {
    const { alias, ttlMs } = options;
    this.validateUrl(longUrl);
    if (ttlMs !== undefined && !(ttlMs > 0)) {
      throw new InvalidInputError("ttlMs must be positive");
    }
    const expiresAt = ttlMs === undefined ? null : this.clock.now() + ttlMs;

    // Alias: the user wants THIS code, so a clash is an error, not a retry.
    if (alias !== undefined) {
      if (!/^[A-Za-z0-9_-]{3,30}$/.test(alias)) {
        throw new InvalidInputError(
          "alias must be 3-30 letters, digits, _ or -",
        );
      }
      const saved = await this.store.saveIfAbsent({
        code: alias,
        longUrl,
        expiresAt,
        clicks: 0,
      });
      if (!saved) throw new AliasTakenError(alias);
      return alias;
    }

    // Generated: any free code will do, so a clash just means try again.
    // WHY a limit: a broken generator must fail loudly, not loop forever.
    for (let i = 0; i < UrlShortener.MAX_ATTEMPTS; i++) {
      const code = this.generator.next();
      if (
        await this.store.saveIfAbsent({ code, longUrl, expiresAt, clicks: 0 })
      )
        return code;
    }
    throw new Error("could not find a free code");
  }

  /** Called on every visit. Returns the URL to redirect to. */
  async resolve(code: string): Promise<string> {
    const link = await this.store.find(code);
    if (!link) throw new NotFoundError(code);
    // WHY check on read: correct at once, with no cleanup job needed.
    if (link.expiresAt !== null && this.clock.now() >= link.expiresAt) {
      throw new ExpiredError(code);
    }
    await this.store.incrementClicks(code);
    return link.longUrl;
  }

  async clicks(code: string): Promise<number> {
    const link = await this.store.find(code);
    if (!link) throw new NotFoundError(code);
    return link.clicks;
  }

  // WHY only http(s): "javascript:..." is a valid URL and an attack.
  private validateUrl(raw: string): void {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new InvalidInputError("not a valid URL");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new InvalidInputError("only http and https are allowed");
    }
  }
}

// -------------------------------------------------------------------- checks
let failed = 0;
function check(name: string, ok: boolean): void {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
  if (!ok) failed++;
}
async function throws(
  p: Promise<unknown>,
  type: new (m?: string) => Error,
): Promise<boolean> {
  return p.then(
    () => false,
    (e) => e instanceof type,
  );
}

async function main(): Promise<void> {
  let time = 0;
  const clock: Clock = { now: () => time };
  const app = new UrlShortener(
    new InMemoryLinkStore(),
    new RandomCodeGenerator(),
    clock,
  );
  const URL_A = "https://example.com/a";
  const URL_B = "https://example.com/b";

  const code = await app.shorten(URL_A);
  check("random code has 7 characters", code.length === 7);
  check("resolve returns the long URL", (await app.resolve(code)) === URL_A);
  await Promise.all([app.resolve(code), app.resolve(code)]);
  check("clicks are counted", (await app.clicks(code)) === 3);
  check("unknown code", await throws(app.resolve("nope"), NotFoundError));

  await app.shorten(URL_A, { ttlMs: 1000, alias: "sale" });
  time = 999;
  check("works just before expiry", (await app.resolve("sale")) === URL_A);
  time = 1000;
  check(
    "expired exactly at the TTL",
    await throws(app.resolve("sale"), ExpiredError),
  );

  // The race: two people ask for the same alias at the same moment.
  const race = await Promise.allSettled([
    app.shorten(URL_A, { alias: "diwali" }),
    app.shorten(URL_B, { alias: "diwali" }),
  ]);
  check(
    "alias race has one winner",
    race.filter((r) => r.status === "fulfilled").length === 1,
  );
  check(
    "winner's link is not overwritten",
    (await app.resolve("diwali")) === URL_A,
  );

  check(
    "rejects javascript: URL",
    await throws(app.shorten("javascript:alert(1)"), InvalidInputError),
  );
  check(
    "base62 of 61, 62, 125",
    [61, 62, 125].map(toBase62).join() === "Z,10,21",
  );

  // 3844 is "100" in base62, and a user already owns "100" as an alias.
  const counterApp = new UrlShortener(
    new InMemoryLinkStore(),
    new CounterCodeGenerator(3844),
    clock,
  );
  await counterApp.shorten(URL_A, { alias: "100" });
  check(
    "generated code skips a taken alias",
    (await counterApp.shorten(URL_B)) === "101",
  );

  const stuck: CodeGenerator = { next: () => "same" };
  const stuckApp = new UrlShortener(new InMemoryLinkStore(), stuck, clock);
  await stuckApp.shorten(URL_A);
  check(
    "gives up after 5 clashes",
    await throws(stuckApp.shorten(URL_B), Error),
  );

  console.log(failed === 0 ? "\nAll checks passed" : `\n${failed} failed`);
  if (failed) process.exitCode = 1;
}
main();
