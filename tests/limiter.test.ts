import { describe, expect, it } from "vitest";
import { Semaphore, SlidingWindowLimiter, TtlCache } from "../src/adsterra/limiter.js";

describe("SlidingWindowLimiter", () => {
  it("allows maxRequests inside the window, then waits until the oldest slot expires", async () => {
    let now = 0;
    const sleeps: number[] = [];
    const sleep = async (ms: number): Promise<void> => {
      sleeps.push(ms);
      now += ms;
    };
    const limiter = new SlidingWindowLimiter(2, 1000, () => now, sleep);

    await limiter.acquire();
    await limiter.acquire();
    await limiter.acquire();

    expect(sleeps).toEqual([1000]);
    expect(now).toBe(1000);
  });

  it("rejects invalid constructor arguments", () => {
    expect(() => new SlidingWindowLimiter(0, 1000)).toThrow(RangeError);
    expect(() => new SlidingWindowLimiter(1, 0)).toThrow(RangeError);
  });
});

describe("Semaphore", () => {
  it("never runs more than `limit` tasks concurrently", async () => {
    const semaphore = new Semaphore(5);
    let active = 0;
    let peak = 0;

    const task = (): Promise<void> =>
      semaphore.run(async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
      });

    await Promise.all(Array.from({ length: 12 }, () => task()));

    expect(peak).toBe(5);
    expect(semaphore.activeCount).toBe(0);
  });

  it("releases the slot when a task throws", async () => {
    const semaphore = new Semaphore(1);
    await expect(
      semaphore.run(async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    await expect(semaphore.run(async () => 42)).resolves.toBe(42);
    expect(semaphore.activeCount).toBe(0);
  });
});

describe("TtlCache", () => {
  it("returns values until the TTL expires", () => {
    let now = 0;
    const cache = new TtlCache<string>(60_000, () => now);
    cache.set("k", "v");

    now = 59_999;
    expect(cache.get("k")).toBe("v");
    now = 60_000;
    expect(cache.get("k")).toBeUndefined();
    expect(cache.size).toBe(0);
  });

  it("does not store anything when TTL is zero", () => {
    const cache = new TtlCache<string>(0);
    cache.set("k", "v");
    expect(cache.get("k")).toBeUndefined();
    expect(cache.size).toBe(0);
  });
});
