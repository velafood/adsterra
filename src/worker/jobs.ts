import type { DatabaseSync } from "node:sqlite";
import type { AdsterraClient } from "../adsterra/client.js";
import { dispatchAlerts, type NotifyFn } from "../alerts/dispatch.js";
import {
  alertForJobFailure,
  alertsFromDeploymentResults,
  alertsFromInventoryChanges,
  evaluateDailyAlerts,
  evaluateTokenExpiry,
  REPORT_COVERED_CODES,
} from "../alerts/engine.js";
import type { QuietHoursRule } from "../alerts/quiet-hours.js";
import { evaluateSystemHealthAlerts } from "../alerts/system-health.js";
import type { PageLoader } from "../site/loader.js";
import {
  markAlertsSent,
  pruneAlertsSent,
  pruneApiCallLog,
  pruneAuthEvents,
  pruneDashboardSessions,
} from "../db/repository.js";
import { buildDailyReport, formatDailyReport } from "../report/daily.js";
import { buildWeeklyReport, formatWeeklyReport } from "../report/weekly.js";
import { hasInventoryChanges, syncInventory } from "../sync/inventory.js";
import { syncStats, syncSubIdStats } from "../sync/stats.js";
import { addDays, todayUtc } from "../util/dates.js";
import type { JobSchedule, ScheduledJob } from "./scheduler.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Default UTC schedules (WIB = UTC+7). */
export const WORKER_SCHEDULES = {
  /** Daily report at 00:05 UTC = 07:05 WIB (covers yesterday UTC). */
  dailyReport: { kind: "daily", timeUtc: "00:05" } satisfies JobSchedule,
  /** Inventory diff at 00:10 UTC = 07:10 WIB. */
  syncInventory: { kind: "daily", timeUtc: "00:10" } satisfies JobSchedule,
  /** Weekly report every Monday 00:15 UTC = 07:15 WIB (covers Mon..Sun). */
  weeklyReport: { kind: "weekly", weekdayUtc: 1, timeUtc: "00:15" } satisfies JobSchedule,
  /** Token expiry check at 00:20 UTC = 07:20 WIB. */
  tokenCheck: { kind: "daily", timeUtc: "00:20" } satisfies JobSchedule,
  /** Housekeeping at 00:30 UTC = 07:30 WIB. */
  prune: { kind: "daily", timeUtc: "00:30" } satisfies JobSchedule,
  /** Deployment verification for sites with deployUrl at 00:45 UTC = 07:45 WIB. */
  verifySites: { kind: "daily", timeUtc: "00:45" } satisfies JobSchedule,
} as const;

export const DEFAULT_STATS_INTERVAL_MINUTES = 30;

export interface WorkerSystemHealthOptions {
  /** Directory containing last-backup/last-verify/last-offsite JSON sidecars. */
  backupDir?: string;
  /** Filesystem path for disk usage check. Default "/". */
  diskPath?: string;
  /** How often the system-health job runs. Default 60 minutes. */
  intervalMinutes?: number;
  /** Include backup offsite (R2) missing/stale checks. Default true. */
  includeOffsite?: boolean;
  /** Stats sync interval used for stale threshold. */
  statsSyncIntervalMinutes?: number;
  staleSyncThresholdMinutes?: number;
}

export interface WorkerJobContext {
  db: DatabaseSync;
  client: Pick<AdsterraClient, "getDomains" | "getPlacements" | "getSmartLinks" | "getStats">;
  notify: NotifyFn;
  now?: () => Date;
  /** Interval for the stats sync job. Default 30 minutes. */
  statsIntervalMinutes?: number;
  /** Phase 2 site factory paths (used by the verify-sites job). */
  sitesDir?: string;
  adsRegistryDir?: string;
  siteDistDir?: string;
  /** Optional loader factory override for tests (default: Playwright, created lazily). */
  createSiteLoader?: () => Promise<PageLoader>;
  /** Phase 3 quiet hours: non-critical alerts inside the window are deferred. */
  quietHours?: QuietHoursRule | null;
  /** Parallel pages checked per site by verify-sites. Default 3. */
  verifyConcurrency?: number;
  /** Enables the proactive system-health alert job when provided. */
  systemHealth?: WorkerSystemHealthOptions;
}

export interface WorkerJobDefinition extends ScheduledJob {
  description: string;
}

/**
 * Builds the Phase 1 worker jobs:
 * - sync-stats: every N minutes, trailing 7 days (canonical + placement_sub_id)
 * - sync-inventory: daily, raises alerts for new/removed domains/placements/smartlinks
 * - daily-report: daily, syncs yesterday + sends report & extra alerts
 * - weekly-report: Monday, 7-day summary with WoW comparison
 * - token-check: daily, warns before api_token_expires_at
 * - prune: daily, trims api_call_log & alerts_sent
 */
export function createWorkerJobs(input: WorkerJobContext): WorkerJobDefinition[] {
  const { db, client, notify } = input;
  const getNow = input.now ?? (() => new Date());
  const statsIntervalMinutes = input.statsIntervalMinutes ?? DEFAULT_STATS_INTERVAL_MINUTES;
  if (!Number.isInteger(statsIntervalMinutes) || statsIntervalMinutes < 1) {
    throw new RangeError(`statsIntervalMinutes must be a positive integer, got ${statsIntervalMinutes}`);
  }

  const jobs: WorkerJobDefinition[] = [
    {
      name: "sync-stats",
      description: `sync canonical + sub-id stats every ${statsIntervalMinutes} min (trailing 7 days)`,
      schedule: { kind: "interval", everyMs: statsIntervalMinutes * 60_000 },
      run: async () => {
        const at = getNow();
        await syncStats(client, db, { lookbackDays: 7, now: at });
        await syncSubIdStats(client, db, { lookbackDays: 7, now: at });
      },
    },
    {
      name: "sync-inventory",
      description: "sync domains/placements/SmartLinks and alert on inventory changes",
      schedule: WORKER_SCHEDULES.syncInventory,
      run: async () => {
        const now = getNow();
        const result = await syncInventory(client, db, { now });
        if (!result.changes.baseline && hasInventoryChanges(result.changes)) {
          await dispatchAlerts(db, alertsFromInventoryChanges(result.changes), {
            notify,
            now,
            title: "Inventory Adsterra",
            quietHours: input.quietHours ?? null,
          });
        }
      },
    },
    {
      name: "daily-report",
      description: "sync yesterday (UTC), send daily report + extra alerts",
      schedule: WORKER_SCHEDULES.dailyReport,
      run: async () => {
        const now = getNow();
        const date = addDays(todayUtc(now), -1);
        await syncStats(client, db, { startDate: date, finishDate: date, now });
        await syncSubIdStats(client, db, { startDate: date, finishDate: date, now });

        const report = buildDailyReport(db, date);
        const allAlerts = evaluateDailyAlerts(db, date);
        const extraAlerts = allAlerts.filter((alert) => !REPORT_COVERED_CODES.has(alert.code));

        const parts = [formatDailyReport(report)];
        if (extraAlerts.length > 0) {
          parts.push("");
          parts.push("🔔 Alert tambahan:");
          for (const alert of extraAlerts) parts.push(`- ${alert.message}`);
        }
        await notify(parts.join("\n"));
        // Daily report covers the revenue/impression alerts in its body; mark
        // every evaluated alert as sent so `alerts check` does not duplicate them.
        markAlertsSent(db, allAlerts, now.toISOString());
      },
    },
    {
      name: "weekly-report",
      description: "Monday weekly summary (7 days ending yesterday UTC) with WoW comparison",
      schedule: WORKER_SCHEDULES.weeklyReport,
      run: async () => {
        const now = getNow();
        const endDate = addDays(todayUtc(now), -1);
        const startDate = addDays(endDate, -6);
        await syncStats(client, db, { startDate, finishDate: endDate, now });
        await syncSubIdStats(client, db, { startDate, finishDate: endDate, now });
        const report = buildWeeklyReport(db, { endDate, now });
        await notify(formatWeeklyReport(report));
      },
    },
    {
      name: "token-check",
      description: "daily check of api_token_expires_at setting",
      schedule: WORKER_SCHEDULES.tokenCheck,
      run: async () => {
        const now = getNow();
        const alerts = evaluateTokenExpiry(db, now);
        await dispatchAlerts(db, alerts, {
          notify,
          now,
          title: "Token API Adsterra",
          quietHours: input.quietHours ?? null,
        });
      },
    },
    {
      name: "prune",
      description:
        "daily housekeeping of api_call_log (14d), alerts_sent/auth_events (180d), dashboard sessions",
      schedule: WORKER_SCHEDULES.prune,
      run: async () => {
        const now = getNow();
        pruneApiCallLog(db, new Date(now.getTime() - 14 * DAY_MS).toISOString());
        pruneAlertsSent(db, new Date(now.getTime() - 180 * DAY_MS).toISOString());
        pruneAuthEvents(db, new Date(now.getTime() - 180 * DAY_MS).toISOString());
        pruneDashboardSessions(db, now.toISOString());
      },
    },
    {
      name: "verify-sites",
      description: "verify active sites with deployUrl (Playwright) and alert on failures",
      schedule: WORKER_SCHEDULES.verifySites,
      run: async () => {
        const now = getNow();
        const { verifyDeployments } = await import("../site/verify-service.js");
        const outcome = await verifyDeployments({
          db,
          sitesDir: input.sitesDir ?? "sites",
          distDir: input.siteDistDir ?? "dist-sites",
          registryDir: input.adsRegistryDir ?? "ads/registry/adsterra",
          local: false,
          now,
          concurrency: input.verifyConcurrency ?? 3,
          ...(input.createSiteLoader !== undefined ? { createLoader: input.createSiteLoader } : {}),
        });
        const failed = outcome.results.filter((result) => !result.ok);
        if (failed.length > 0) {
          await dispatchAlerts(db, alertsFromDeploymentResults(failed, todayUtc(now)), {
            notify,
            now,
            title: "Verifikasi Deploy",
            quietHours: input.quietHours ?? null,
          });
        }
      },
    },
  ];

  if (input.systemHealth) {
    const health = input.systemHealth;
    const intervalMinutes = health.intervalMinutes ?? 60;
    if (!Number.isInteger(intervalMinutes) || intervalMinutes < 1) {
      throw new RangeError(
        `systemHealth.intervalMinutes must be a positive integer, got: ${intervalMinutes}`,
      );
    }
    jobs.push({
      name: "system-health",
      description: `disk/backup/sync health alerts every ${intervalMinutes} min`,
      schedule: { kind: "interval", everyMs: intervalMinutes * 60_000 },
      run: async () => {
        const now = getNow();
        const alerts = evaluateSystemHealthAlerts(db, { ...health, now });
        await dispatchAlerts(db, alerts, {
          notify,
          now,
          title: "Kesehatan Sistem Adsterra",
          quietHours: input.quietHours ?? null,
        });
      },
    });
  }

  return jobs;
}

/** Scheduler onJobError handler: sends an hourly-deduped failure alert. */
export async function dispatchJobFailureAlert(
  db: DatabaseSync,
  notify: NotifyFn,
  jobName: string,
  err: unknown,
  now: Date = new Date(),
): Promise<void> {
  const alert = alertForJobFailure(jobName, err, now);
  await dispatchAlerts(db, [alert], {
    notify,
    now,
    title: "Adsterra Job Failure",
  });
}
