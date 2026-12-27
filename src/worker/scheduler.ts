import type { DatabaseSync } from "node:sqlite";
import {
  acquireJobLease,
  getJobRun,
  recordJobFailure,
  recordJobSuccess,
  releaseJobLease,
} from "../db/repository.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;

export type JobSchedule =
  | { kind: "interval"; everyMs: number }
  | { kind: "daily"; timeUtc: string }
  | { kind: "weekly"; weekdayUtc: number; timeUtc: string };

export interface ScheduledJob {
  name: string;
  schedule: JobSchedule;
  run: () => Promise<void>;
}

export interface SchedulerOptions {
  owner: string;
  now?: () => Date;
  /** Delay before retrying a failed job. Default 5 minutes. */
  retryDelayMs?: number;
  /** Lease TTL protecting against two worker processes running the same job. Default 15 minutes. */
  lockTtlMs?: number;
  onJobStart?: (job: ScheduledJob, at: Date) => void;
  onJobSuccess?: (job: ScheduledJob, info: { durationMs: number; at: Date }) => void;
  onJobError?: (job: ScheduledJob, err: unknown, at: Date) => void | Promise<void>;
}

export interface TickResult {
  job: string;
  status: "ran" | "failed" | "skipped_busy" | "skipped_locked" | "not_due";
  durationMs?: number;
  error?: string;
}

/** Parses "HH:MM" (24h UTC) into hours/minutes. Throws on invalid input. */
export function parseUtcTime(timeUtc: string): { hours: number; minutes: number } {
  const match = /^(\d{2}):(\d{2})$/.exec(timeUtc);
  if (!match) throw new RangeError(`Invalid UTC time (expected HH:MM): ${timeUtc}`);
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) throw new RangeError(`Invalid UTC time (expected HH:MM): ${timeUtc}`);
  return { hours, minutes };
}

/** Epoch ms of the most recent scheduled occurrence at or before `now`. */
export function mostRecentScheduledOccurrenceMs(
  schedule: Exclude<JobSchedule, { kind: "interval" }>,
  now: Date,
): number {
  const { hours, minutes } = parseUtcTime(schedule.timeUtc);
  const nowMs = now.getTime();
  if (schedule.kind === "daily") {
    let candidate = Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      hours,
      minutes,
      0,
      0,
    );
    if (candidate > nowMs) candidate -= DAY_MS;
    return candidate;
  }
  if (!Number.isInteger(schedule.weekdayUtc) || schedule.weekdayUtc < 0 || schedule.weekdayUtc > 6) {
    throw new RangeError(`weekdayUtc must be 0 (Sunday) .. 6 (Saturday), got ${schedule.weekdayUtc}`);
  }
  const daysSince = (now.getUTCDay() - schedule.weekdayUtc + 7) % 7;
  let candidate = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() - daysSince,
    hours,
    minutes,
    0,
    0,
  );
  if (candidate > nowMs) candidate -= WEEK_MS;
  return candidate;
}

export function isJobDue(
  schedule: JobSchedule,
  lastRunAtIso: string | null,
  now: Date,
): boolean {
  const lastMs = lastRunAtIso === null ? null : Date.parse(lastRunAtIso);
  const hasLast = lastMs !== null && Number.isFinite(lastMs);
  if (schedule.kind === "interval") {
    if (!hasLast) return true;
    return now.getTime() - lastMs >= schedule.everyMs;
  }
  const scheduled = mostRecentScheduledOccurrenceMs(schedule, now);
  return !hasLast || lastMs < scheduled;
}

/**
 * Small persistent scheduler:
 * - interval / daily UTC / weekly UTC jobs
 * - catch-up: a missed scheduled run executes on the next tick
 * - persistent last-run state in `job_runs`
 * - DB lease in `job_locks` so two workers never run the same job at once
 * - failed jobs retry after `retryDelayMs` without marking them as run
 */
export class Scheduler {
  private readonly db: DatabaseSync;
  private readonly jobs: ScheduledJob[];
  private readonly owner: string;
  private readonly now: () => Date;
  private readonly retryDelayMs: number;
  private readonly lockTtlMs: number;
  private readonly onJobStart?: SchedulerOptions["onJobStart"];
  private readonly onJobSuccess?: SchedulerOptions["onJobSuccess"];
  private readonly onJobError?: SchedulerOptions["onJobError"];
  private readonly inFlight = new Map<string, Promise<TickResult>>();
  private readonly retryAt = new Map<string, number>();

  constructor(db: DatabaseSync, jobs: ScheduledJob[], options: SchedulerOptions) {
    this.db = db;
    this.jobs = jobs;
    this.owner = options.owner;
    this.now = options.now ?? (() => new Date());
    this.retryDelayMs = options.retryDelayMs ?? 5 * 60_000;
    this.lockTtlMs = options.lockTtlMs ?? 15 * 60_000;
    this.onJobStart = options.onJobStart;
    this.onJobSuccess = options.onJobSuccess;
    this.onJobError = options.onJobError;

    const names = new Set<string>();
    for (const job of jobs) {
      if (names.has(job.name)) throw new Error(`Duplicate job name: ${job.name}`);
      names.add(job.name);
      if (job.schedule.kind === "interval" && !(job.schedule.everyMs > 0)) {
        throw new RangeError(`Job ${job.name}: everyMs must be > 0`);
      }
      if (job.schedule.kind === "weekly") {
        const weekday = job.schedule.weekdayUtc;
        if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) {
          throw new RangeError(
            `Job ${job.name}: weekdayUtc must be 0 (Sunday) .. 6 (Saturday), got ${weekday}`,
          );
        }
      }
      if (job.schedule.kind !== "interval") parseUtcTime(job.schedule.timeUtc);
    }
  }

  /** Number of jobs currently executing. */
  get activeCount(): number {
    return this.inFlight.size;
  }

  /** Resolves when all currently running jobs have finished. */
  async idle(): Promise<void> {
    await Promise.allSettled([...this.inFlight.values()]);
  }

  /**
   * Runs every job that is due at this moment (sequentially decided, launched
   * together) and resolves when the launched jobs finish.
   */
  async tick(): Promise<TickResult[]> {
    const now = this.now();
    const pending: Array<Promise<TickResult>> = [];

    for (const job of this.jobs) {
      const running = this.inFlight.get(job.name);
      if (running) {
        pending.push(Promise.resolve({ job: job.name, status: "skipped_busy" }));
        continue;
      }

      const retryAt = this.retryAt.get(job.name);
      const lastRunAt = getJobRun(this.db, job.name)?.lastRunAt ?? null;
      const due =
        retryAt !== undefined ? now.getTime() >= retryAt : isJobDue(job.schedule, lastRunAt, now);
      if (!due) {
        pending.push(Promise.resolve({ job: job.name, status: "not_due" }));
        continue;
      }

      const nowIso = now.toISOString();
      const lease = acquireJobLease(this.db, {
        jobName: job.name,
        owner: this.owner,
        nowIso,
        expiresAtIso: new Date(now.getTime() + this.lockTtlMs).toISOString(),
      });
      if (!lease) {
        pending.push(Promise.resolve({ job: job.name, status: "skipped_locked" }));
        continue;
      }
      pending.push(this.launch(job, now));
    }

    return Promise.all(pending);
  }

  private launch(job: ScheduledJob, startedAt: Date): Promise<TickResult> {
    const promise = (async (): Promise<TickResult> => {
      const startedMs = this.now().getTime();
      try {
        this.onJobStart?.(job, startedAt);
        await job.run();
        const finished = this.now();
        const durationMs = Math.max(0, finished.getTime() - startedMs);
        recordJobSuccess(this.db, {
          jobName: job.name,
          runAt: finished.toISOString(),
          durationMs,
        });
        this.retryAt.delete(job.name);
        this.onJobSuccess?.(job, { durationMs, at: finished });
        return { job: job.name, status: "ran", durationMs };
      } catch (err) {
        const finished = this.now();
        const message = err instanceof Error ? err.message : String(err);
        recordJobFailure(this.db, {
          jobName: job.name,
          error: message,
          updatedAt: finished.toISOString(),
        });
        this.retryAt.set(job.name, finished.getTime() + this.retryDelayMs);
        try {
          await this.onJobError?.(job, err, finished);
        } catch (callbackErr) {
          console.error(
            `[scheduler] onJobError callback failed for ${job.name}: ${callbackErr instanceof Error ? callbackErr.message : String(callbackErr)}`,
          );
        }
        return { job: job.name, status: "failed", error: message };
      } finally {
        releaseJobLease(this.db, job.name, this.owner);
        this.inFlight.delete(job.name);
      }
    })();

    this.inFlight.set(job.name, promise);
    return promise;
  }
}
