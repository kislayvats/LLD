// URL Shortener, 45-minute interview version. Run: npx tsx urlShortener.ts

interface Clock {
  now(): number;
}
const systemClock: Clock = { now: () => Date.now() };

interface Link {
  longUrl: string;
  expiresAt: number | null; // null = never expires
  clicks: number;
}

// Interface, because "how codes are made" is the part likely to change.
interface CodeGenerator {
  next(): string;
}
function randomInt(max: number): number {
  return Math.floor(Math.random() * max);
}

const BASE62 = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";

class RandomCodeGenerator implements CodeGenerator {
  next(): string {
    let code = "";
    for (let i = 0; i < 7; i++) code += BASE62[randomInt(62)]; // 62^7 = 3.5 trillion
    return code;
  }
}

class UrlShortener {
  private readonly links = new Map<string, Link>(); // code -> link

  constructor(
    private readonly generator: CodeGenerator = new RandomCodeGenerator(),
    private readonly clock: Clock = systemClock,
  ) {}

  shorten(longUrl: string, alias?: string, ttlMs?: number): string {
    if (!/^https?:\/\//i.test(longUrl)) throw new Error("Invalid URL");
    // User chose this exact code, so a clash is an error.
    if (alias !== undefined && this.links.has(alias))
      throw new Error("Alias taken");

    const code = alias ?? this.freeCode();
    const expiresAt = ttlMs === undefined ? null : this.clock.now() + ttlMs;
    this.links.set(code, { longUrl, expiresAt, clicks: 0 });
    return code;
  }

  resolve(code: string): string {
    const link = this.links.get(code);
    if (!link) throw new Error("Not found");
    if (link.expiresAt !== null && this.clock.now() >= link.expiresAt) {
      throw new Error("Expired");
    }
    link.clicks++;
    return link.longUrl;
  }

  clicks(code: string): number {
    const link = this.links.get(code);
    if (!link) throw new Error("Not found");
    return link.clicks;
  }

  // Any free code will do, so a clash just means try again.
  private freeCode(): string {
    for (let i = 0; i < 5; i++) {
      const code = this.generator.next();
      if (!this.links.has(code)) return code;
    }
    throw new Error("No free code found");
  }
}

// ---- Demo ----
function errorOf(fn: () => unknown): string {
  try {
    fn();
    return "no error";
  } catch (e) {
    return (e as Error).message;
  }
}

let time = 0;
const app = new UrlShortener(new RandomCodeGenerator(), { now: () => time });

const code = app.shorten("https://example.com/a");
console.log(app.resolve(code), app.clicks(code)); // https://example.com/a 1

app.shorten("https://example.com/b", "sale", 1000);
console.log(errorOf(() => app.shorten("https://example.com/c", "sale"))); // Alias taken

time = 999;
console.log(app.resolve("sale")); // https://example.com/b
time = 1000;
console.log(errorOf(() => app.resolve("sale"))); // Expired
console.log(errorOf(() => app.resolve("nope"))); // Not found
console.log(errorOf(() => app.shorten("javascript:alert(1)"))); // Invalid URL
