export type Sleep = (ms: number) => Promise<void>;
export type Now = () => number;

export const defaultSleep: Sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * Client-side sliding-window rate limiter.
 * Adsterra Publisher API allows 1200 requests per minute per user.
 */
export class SlidingWindowLimiter {
  private readonly timestamps: number[] = [];

  constructor(
    private readonly maxRequests: number,
    private readonly windowMs: number,
    private readonly now: Now = Date.now,
    private readonly sleep: Sleep = defaultSleep,
  ) {
    if (maxRequests < 1) throw new RangeError("maxRequests must be >= 1");
    if (windowMs < 1) throw new RangeError("windowMs must be >= 1");
  }

  async acquire(): Promise<void> {
    for (;;) {
      const current = this.now();
      const cutoff = current - this.windowMs;
      while (this.timestamps.length > 0 && this.timestamps[0]! <= cutoff) {
        this.timestamps.shift();
      }
      if (this.timestamps.length < this.maxRequests) {
        this.timestamps.push(current);
        return;
      }
      const waitMs = this.timestamps[0]! + this.windowMs - current;
      await this.sleep(Math.max(1, waitMs));
    }
  }
}

/**
 * Counting semaphore used to cap concurrent /stats requests.
 * Adsterra allows at most 5 statistics requests at the same time.
 */
export class Semaphore {
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly limit: number) {
    if (limit < 1) throw new RangeError("limit must be >= 1");
  }

  get activeCount(): number {
    return this.active;
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await task();
    } finally {
      this.release();
    }
  }

  private acquire(): Promise<void> {
    if (this.active < this.limit) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.queue.push(() => {
        this.active += 1;
        resolve();
      });
    });
  }

  private release(): void {
    this.active -= 1;
    const next = this.queue.shift();
    if (next) next();
  }
}

export class TtlCache<T> {
  private readonly store = new Map<string, { value: T; expiresAt: number }>();

  constructor(
    private readonly ttlMs: number,
    private readonly now: Now = Date.now,
  ) {}

  get(key: string): T | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.store.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: T): void {
    if (this.ttlMs <= 0) return;
    this.store.set(key, { value, expiresAt: this.now() + this.ttlMs });
  }

  clear(): void {
    this.store.clear();
  }

  get size(): number {
    return this.store.size;
  }
}
