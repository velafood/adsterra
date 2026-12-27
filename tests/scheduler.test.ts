import { describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { openDatabase } from "../src/db/database.js";
import {
  acquireJobLease,
  getJobRun,
  recordJobSuccess,
  releaseJobLease,
} from "../src/db/repository.js";
import {
  isJobDue,
  mostRecentScheduledOccurrenceMs,
  parseUtcTime,
  Scheduler,
  type JobSchedule,
  type ScheduledJob,
  type SchedulerOptions,
} from "../src/worker/scheduler.js";

function deferred(): { promise: Promise<void>; resolve: () => void; reject: (err: Error) => void } {
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function seedLastRun(db: DatabaseSync, jobName: string, runAt: string): void {
  recordJobSuccess(db, { jobName, runAt, durationMs: 0 });
}

describe("schedule helpers", () => {
  it("parses HH:MM UTC times and rejects invalid values", () => {
    expect(parseUtcTime("00:05")).toEqual({ hours: 0, minutes: 5 });
    expect(parseUtcTime("23:59")).toEqual({ hours: 23, minutes: 59 });
    expect(() => parseUtcTime("24:00")).toThrow(RangeError);
    expect(() => parseUtcTime("7:00")).toThrow(RangeError);
    expect(() => parseUtcTime("noon")).toThrow(RangeError);
  });

  it("finds the most recent daily occurrence at or before now", () => {
    const daily: JobSchedule = { kind: "daily", timeUtc: "00:05" };
    expect(mostRecentScheduledOccurrenceMs(daily, new Date("2026-12-27T00:04:59Z"))).toBe(
      Date.UTC(2026, 11, 26, 0, 5, 0),
    );
    expect(mostRecentScheduledOccurrenceMs(daily, new Date("2026-12-27T00:05:00Z"))).toBe(
      Date.UTC(2026, 11, 27, 0, 5, 0),
    );
    expect(isJobDue(daily, "2026-12-26T00:05:00.000Z", new Date("2026-12-27T00:04:59Z"))).toBe(false);
    expect(isJobDue(daily, "2026-12-26T00:05:00.000Z", new Date("2026-12-27T00:05:00Z"))).toBe(true);
    // Never ran: due (catch-up).
    expect(isJobDue(daily, null, new Date("2026-12-27T12:00:00Z"))).toBe(true);
  });

  it("finds the most recent weekly occurrence (weekdayUtc 0=Sunday .. 6=Saturday)", () => {
    const weekly: JobSchedule = { kind: "weekly", weekdayUtc: 1, timeUtc: "00:15" };
    // 2026-12-27 is a Sunday; most recent Monday 00:15 was 2026-12-21.
    expect(mostRecentScheduledOccurrenceMs(weekly, new Date("2026-12-27T12:00:00Z"))).toBe(
      Date.UTC(2026, 11, 21, 0, 15, 0),
    );
    // Monday 2026-12-28 before/at 00:15.
    expect(mostRecentScheduledOccurrenceMs(weekly, new Date("2026-12-28T00:14:59Z"))).toBe(
      Date.UTC(2026, 11, 21, 0, 15, 0),
    );
    expect(mostRecentScheduledOccurrenceMs(weekly, new Date("2026-12-28T00:15:00Z"))).toBe(
      Date.UTC(2026, 11, 28, 0, 15, 0),
    );
    expect(isJobDue(weekly, "2026-12-21T00:15:00.000Z", new Date("2026-12-27T12:00:00Z"))).toBe(
      false,
    );
    expect(isJobDue(weekly, "2026-12-21T00:15:00.000Z", new Date("2026-12-28T00:15:00Z"))).toBe(
      true,
    );

    const sunday: JobSchedule = { kind: "weekly", weekdayUtc: 0, timeUtc: "10:00" };
    expect(mostRecentScheduledOccurrenceMs(sunday, new Date("2026-12-27T09:59:59Z"))).toBe(
      Date.UTC(2026, 11, 20, 10, 0, 0),
    );
    expect(mostRecentScheduledOccurrenceMs(sunday, new Date("2026-12-27T10:00:00Z"))).toBe(
      Date.UTC(2026, 11, 27, 10, 0, 0),
    );
  });
});

describe("Scheduler", () => {
  function setup(
    jobs: ScheduledJob[],
    opts: {
      now: () => Date;
      retryDelayMs?: number;
      lockTtlMs?: number;
      onJobError?: SchedulerOptions["onJobError"];
      onJobSuccess?: SchedulerOptions["onJobSuccess"];
    },
  ) {
    const db = openDatabase(":memory:");
    const scheduler = new Scheduler(db, jobs, {
      owner: "test-worker",
      now: opts.now,
      retryDelayMs: opts.retryDelayMs,
      lockTtlMs: opts.lockTtlMs,
      onJobError: opts.onJobError,
      onJobSuccess: opts.onJobSuccess,
    });
    return { db, scheduler };
  }

  it("runs interval jobs only after everyMs has elapsed", async () => {
    let nowMs = Date.UTC(2026, 11, 27, 0, 0, 0);
    let runs = 0;
    const { db, scheduler } = setup(
      [
        {
          name: "every-30m",
          schedule: { kind: "interval", everyMs: 30 * 60_000 },
          run: async () => {
            runs += 1;
          },
        },
      ],
      { now: () => new Date(nowMs) },
    );

    expect(await scheduler.tick()).toEqual([
      { job: "every-30m", status: "ran", durationMs: 0 },
    ]);
    expect(runs).toBe(1);
    expect(getJobRun(db, "every-30m")).toMatchObject({
      lastStatus: "success",
      lastRunAt: "2026-12-27T00:00:00.000Z",
    });

    nowMs += 30 * 60_000 - 1;
    expect((await scheduler.tick())[0]!.status).toBe("not_due");

    nowMs += 1;
    expect((await scheduler.tick())[0]!.status).toBe("ran");
    expect(runs).toBe(2);
    expect(getJobRun(db, "every-30m")!.lastRunAt).toBe("2026-12-27T00:30:00.000Z");
    db.close();
  });

  it("runs daily jobs once per day after the scheduled UTC time, with catch-up", async () => {
    let nowMs = Date.UTC(2026, 11, 27, 0, 0, 0);
    let runs = 0;
    const { db, scheduler } = setup(
      [
        {
          name: "daily",
          schedule: { kind: "daily", timeUtc: "00:05" },
          run: async () => {
            runs += 1;
          },
        },
      ],
      { now: () => new Date(nowMs) },
    );
    seedLastRun(db, "daily", "2026-12-26T00:05:00.000Z");

    nowMs = Date.UTC(2026, 11, 27, 0, 0, 0);
    expect((await scheduler.tick())[0]!.status).toBe("not_due");

    nowMs = Date.UTC(2026, 11, 27, 0, 4, 59);
    expect((await scheduler.tick())[0]!.status).toBe("not_due");

    nowMs = Date.UTC(2026, 11, 27, 0, 5, 0);
    expect((await scheduler.tick())[0]!.status).toBe("ran");
    expect(runs).toBe(1);

    nowMs = Date.UTC(2026, 11, 27, 23, 0, 0);
    expect((await scheduler.tick())[0]!.status).toBe("not_due");

    nowMs = Date.UTC(2026, 11, 28, 0, 4, 59);
    expect((await scheduler.tick())[0]!.status).toBe("not_due");

    nowMs = Date.UTC(2026, 11, 28, 0, 5, 0);
    expect((await scheduler.tick())[0]!.status).toBe("ran");
    expect(runs).toBe(2);

    // Catch-up: worker was down at 00:05 and starts at 09:00 -> runs once.
    const fresh = setup(
      [
        {
          name: "daily-catchup",
          schedule: { kind: "daily", timeUtc: "00:05" },
          run: async () => {
            runs += 1;
          },
        },
      ],
      { now: () => new Date(Date.UTC(2026, 11, 27, 9, 0, 0)) },
    );
    expect((await fresh.scheduler.tick())[0]!.status).toBe("ran");
    expect((await fresh.scheduler.tick())[0]!.status).toBe("not_due");
    expect(runs).toBe(3);
    db.close();
    fresh.db.close();
  });

  it("runs weekly jobs on the configured weekday with catch-up", async () => {
    let nowMs = Date.UTC(2026, 11, 27, 12, 0, 0); // Sunday
    let runs = 0;
    const { db, scheduler } = setup(
      [
        {
          name: "weekly",
          schedule: { kind: "weekly", weekdayUtc: 1, timeUtc: "00:15" },
          run: async () => {
            runs += 1;
          },
        },
      ],
      { now: () => new Date(nowMs) },
    );
    seedLastRun(db, "weekly", "2026-12-21T00:15:00.000Z");

    expect((await scheduler.tick())[0]!.status).toBe("not_due"); // Sunday

    nowMs = Date.UTC(2026, 11, 28, 0, 14, 59); // Monday before 00:15
    expect((await scheduler.tick())[0]!.status).toBe("not_due");

    nowMs = Date.UTC(2026, 11, 28, 0, 15, 0); // Monday 00:15
    expect((await scheduler.tick())[0]!.status).toBe("ran");
    expect(runs).toBe(1);

    nowMs = Date.UTC(2026, 11, 29, 10, 0, 0); // Tuesday
    expect((await scheduler.tick())[0]!.status).toBe("not_due");

    // Catch-up: missed Monday run executes on Tuesday, then not again.
    seedLastRun(db, "weekly", "2026-12-21T00:15:00.000Z");
    expect((await scheduler.tick())[0]!.status).toBe("ran");
    expect((await scheduler.tick())[0]!.status).toBe("not_due");
    expect(runs).toBe(2);
    db.close();
  });

  it("never overlaps the same job and reports skipped_busy", async () => {
    const gate = deferred();
    let runs = 0;
    const { db, scheduler } = setup(
      [
        {
          name: "slow",
          schedule: { kind: "interval", everyMs: 1000 },
          run: async () => {
            runs += 1;
            await gate.promise;
          },
        },
      ],
      { now: () => new Date(Date.UTC(2026, 11, 27, 0, 0, 0)) },
    );

    const firstTick = scheduler.tick();
    expect(scheduler.activeCount).toBe(1);
    expect(runs).toBe(1);

    const secondTick = await scheduler.tick();
    expect(secondTick).toEqual([{ job: "slow", status: "skipped_busy" }]);
    expect(runs).toBe(1);

    gate.resolve();
    expect(await firstTick).toEqual([{ job: "slow", status: "ran", durationMs: 0 }]);
    expect(scheduler.activeCount).toBe(0);
    await scheduler.idle();
    db.close();
  });

  it("retries failed jobs after retryDelayMs without marking them as run", async () => {
    let nowMs = Date.UTC(2026, 11, 27, 0, 0, 0);
    let attempts = 0;
    const errors: string[] = [];
    const successes: string[] = [];
    const { db, scheduler } = setup(
      [
        {
          name: "flaky",
          schedule: { kind: "interval", everyMs: 10_000 },
          run: async () => {
            attempts += 1;
            if (attempts === 1) throw new Error("boom");
          },
        },
      ],
      {
        now: () => new Date(nowMs),
        retryDelayMs: 1000,
        onJobError: async (job, err) => {
          await new Promise((resolve) => setTimeout(resolve, 1));
          errors.push(`${job.name}:${err instanceof Error ? err.message : String(err)}`);
        },
        onJobSuccess: (job) => {
          successes.push(job.name);
        },
      },
    );

    const failed = await scheduler.tick();
    expect(failed).toEqual([{ job: "flaky", status: "failed", error: "boom" }]);
    expect(errors).toEqual(["flaky:boom"]);
    expect(attempts).toBe(1);
    expect(getJobRun(db, "flaky")).toMatchObject({
      lastRunAt: null,
      lastStatus: "error",
      lastError: "boom",
    });

    nowMs += 999;
    expect((await scheduler.tick())[0]!.status).toBe("not_due");
    expect(attempts).toBe(1);

    nowMs += 1;
    expect((await scheduler.tick())[0]!.status).toBe("ran");
    expect(attempts).toBe(2);
    expect(successes).toEqual(["flaky"]);
    expect(getJobRun(db, "flaky")).toMatchObject({
      lastRunAt: "2026-12-27T00:00:01.000Z",
      lastStatus: "success",
      lastError: null,
    });

    // Next interval is 10s after the successful run (retry state cleared).
    nowMs = Date.UTC(2026, 11, 27, 0, 0, 10, 999);
    expect((await scheduler.tick())[0]!.status).toBe("not_due");
    nowMs = Date.UTC(2026, 11, 27, 0, 0, 11, 0);
    expect((await scheduler.tick())[0]!.status).toBe("ran");
    expect(attempts).toBe(3);
    db.close();
  });

  it("skips jobs locked by another owner and takes over once the lease expires", async () => {
    const t0 = Date.UTC(2026, 11, 27, 0, 0, 0);
    let nowMs = t0;
    let runs = 0;
    const { db, scheduler } = setup(
      [
        {
          name: "locked",
          schedule: { kind: "interval", everyMs: 1000 },
          run: async () => {
            runs += 1;
          },
        },
      ],
      { now: () => new Date(nowMs), lockTtlMs: 60_000 },
    );

    expect(
      acquireJobLease(db, {
        jobName: "locked",
        owner: "other-worker",
        nowIso: new Date(t0).toISOString(),
        expiresAtIso: new Date(t0 + 5000).toISOString(),
      }),
    ).toBe(true);

    expect((await scheduler.tick())[0]!.status).toBe("skipped_locked");
    expect(runs).toBe(0);

    nowMs = t0 + 5000;
    expect((await scheduler.tick())[0]!.status).toBe("ran");
    expect(runs).toBe(1);
    db.close();
  });

  it("implements lease acquire/release rules in the database", () => {
    const db = openDatabase(":memory:");
    const t0 = Date.UTC(2026, 11, 27, 0, 0, 0);
    const nowIso = new Date(t0).toISOString();
    const exp = new Date(t0 + 60_000).toISOString();

    expect(acquireJobLease(db, { jobName: "j", owner: "a", nowIso, expiresAtIso: exp })).toBe(true);
    // Same owner can re-acquire (renew).
    expect(acquireJobLease(db, { jobName: "j", owner: "a", nowIso, expiresAtIso: exp })).toBe(true);
    // Another owner is blocked while the lease is valid.
    expect(
      acquireJobLease(db, {
        jobName: "j",
        owner: "b",
        nowIso: new Date(t0 + 30_000).toISOString(),
        expiresAtIso: new Date(t0 + 90_000).toISOString(),
      }),
    ).toBe(false);
    // After expiry another owner can take over; the old owner can no longer release it.
    expect(
      acquireJobLease(db, {
        jobName: "j",
        owner: "b",
        nowIso: new Date(t0 + 60_000).toISOString(),
        expiresAtIso: new Date(t0 + 120_000).toISOString(),
      }),
    ).toBe(true);
    releaseJobLease(db, "j", "a");
    expect(
      acquireJobLease(db, {
        jobName: "j",
        owner: "c",
        nowIso: new Date(t0 + 61_000).toISOString(),
        expiresAtIso: new Date(t0 + 200_000).toISOString(),
      }),
    ).toBe(false);
    releaseJobLease(db, "j", "b");
    expect(
      acquireJobLease(db, {
        jobName: "j",
        owner: "c",
        nowIso: new Date(t0 + 61_000).toISOString(),
        expiresAtIso: new Date(t0 + 200_000).toISOString(),
      }),
    ).toBe(true);
    db.close();
  });

  it("validates job definitions in the constructor", () => {
    const db = openDatabase(":memory:");
    const noop = async (): Promise<void> => {};
    expect(
      () =>
        new Scheduler(
          db,
          [
            { name: "dup", schedule: { kind: "interval", everyMs: 1000 }, run: noop },
            { name: "dup", schedule: { kind: "interval", everyMs: 1000 }, run: noop },
          ],
          { owner: "o" },
        ),
    ).toThrow(/Duplicate job name/);
    expect(
      () =>
        new Scheduler(db, [{ name: "bad", schedule: { kind: "interval", everyMs: 0 }, run: noop }], {
          owner: "o",
        }),
    ).toThrow(RangeError);
    expect(
      () =>
        new Scheduler(
          db,
          [{ name: "bad-time", schedule: { kind: "daily", timeUtc: "25:00" }, run: noop }],
          { owner: "o" },
        ),
    ).toThrow(RangeError);
    expect(
      () =>
        new Scheduler(
          db,
          [{ name: "bad-day", schedule: { kind: "weekly", weekdayUtc: 7, timeUtc: "00:00" }, run: noop }],
          { owner: "o" },
        ),
    ).toThrow(RangeError);
    db.close();
  });
});
