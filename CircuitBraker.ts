type State = "CLOSED" | "OPEN" | "HALF_OPEN";

interface CircuitBrakerOptions {
  failureThreshold?: number;
  cooldownMs?: number;
}

export class OpenCircuitError extends Error {
  constructor() {
    super("Open Circuit Error: Failing Fast");
    this.name = "CircuitOpenError";
  }
}

export class CircuitBraker<TArgs extends unknown[], TResult> {
  private state: State = "CLOSED";
  private failures = 0;
  private openedAt = 0;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;

  constructor(
    private readonly fn: (...args: TArgs) => Promise<TResult>,
    { failureThreshold = 5, cooldownMs = 30000 }: CircuitBrakerOptions = {},
  ) {
    this.cooldownMs = cooldownMs;
    this.failureThreshold = failureThreshold;
  }
  async call(...args: TArgs) {
    if (this.state == "OPEN") {
      if (Date.now() - this.openedAt < this.cooldownMs) {
        throw new OpenCircuitError(); // do  not even try
      }
      this.state = "HALF_OPEN"; // cool off is over so attempt a try
    }

    try {
      const result = await this.fn(...args);
      this.failures = 0;
      this.state = "CLOSED";
      return result;
    } catch (err) {
      this.failures++;
      if (this.state == "HALF_OPEN" || this.failures >= this.failureThreshold) {
        this.state = "OPEN"; // trip
        this.openedAt = Date.now();
      }
      throw err;
    }
  }

  get getState(): State {
    return this.state;
  }
}

// calling circuit braker

interface Product {
  id: string;
  name: string;
  price: number;
}

function getProductFromDB(id: string) {
  return products.findOne({ id });
}

const productBreaker = new CircuitBraker(getProductFromDB);

async function getProduct(id: string): Promise<Product | null> {
  try {
    return await productBreaker.call(id);
  } catch (err) {
    if (err instanceof OpenCircuitError) {
      const stale = await redis.get(`stale:product:${id}`);
      if (stale) return JSON.parse(stale) as Product;
    }
    throw err;
  }
}
