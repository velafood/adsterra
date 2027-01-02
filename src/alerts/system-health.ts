import type { DatabaseSync } from "node:sqlite";
import {
  readBackupStatus,
  readDiskUsage,
  type BackupStatus,
  type DiskUsageStatus,
} from "../dashboard/ops.js";
import { listJobRuns } from "../db/repository.js";
import { todayUtc } from "../util/dates.js";
import type { Alert } from "./engine.js";

export interface SystemHealthOptions {
  now?: Date;
  /** Backup directory containing last-backup/last-verify/last-offsite JSON sidecars. */
  backupDir?: string | null;
  /** Filesystem path to inspect for disk usage. Default "/". */
  diskPath?: string;
  /** Test/override injection for disk usage. */
  diskUsage?: DiskUsageStatus | null;
  /** Test/override injection for backup status. */
  backupStatus?: BackupStatus | null;
  /** Include backup offsite (R2) missing/stale checks. Default true. */
  includeOffsite?: boolean;
  /** Stats sync interval used to compute stale threshold. Default 30. */
  statsSyncIntervalMinutes?: number;
  /** Override stale threshold; default max(90 min, 3 × stats interval). */
  staleSyncThresholdMinutes?: number;
  diskWarnPct?: number;
  diskWarnGb?: number;
  diskCriticalPct?: number;
  diskCriticalGb?: number;
}

/**
 * Evaluates proactive worker-side system health checks. Alerts are deduped
 * per issue per UTC day via the caller's dispatchAlerts/alerts_sent.
 */
export function evaluateSystemHealthAlerts(
  db: DatabaseSync,
  opts: SystemHealthOptions = {},
): Alert[] {
  const now = opts.now ?? new Date();
  const date = todayUtc(now);
  const alerts: Alert[] = [];

  const disk =
    opts.diskUsage !== undefined ? opts.diskUsage : readDiskUsage(opts.diskPath ?? "/");
  if (disk) {
    const freeGb = disk.freeBytes / 1024 ** 3;
    const warnPct = opts.diskWarnPct ?? 10;
    const warnGb = opts.diskWarnGb ?? 5;
    const criticalPct = opts.diskCriticalPct ?? 5;
    const criticalGb = opts.diskCriticalGb ?? 2;
    if (disk.freePct < criticalPct || freeGb < criticalGb) {
      alerts.push({
        key: `system_health:disk:${date}`,
        code: "system_health_disk_critical",
        severity: "critical",
        date,
        message: `Penyimpanan VPS hampir habis: sisa ${freeGb.toFixed(1)} GB (${disk.freePct.toFixed(1)}%) di ${disk.path}.`,
      });
    } else if (disk.freePct < warnPct || freeGb < warnGb) {
      alerts.push({
        key: `system_health:disk:${date}`,
        code: "system_health_disk_warning",
        severity: "warning",
        date,
        message: `Penyimpanan VPS menipis: sisa ${freeGb.toFixed(1)} GB (${disk.freePct.toFixed(1)}%) di ${disk.path}.`,
      });
    }
  }

  const backup =
    opts.backupStatus !== undefined
      ? opts.backupStatus
      : readBackupStatus(opts.backupDir ?? null, now);
  if (backup) {
    if (!backup.lastBackup) {
      alerts.push({
        key: `system_health:backup_missing:${date}`,
        code: "system_health_backup_missing",
        severity: "warning",
        date,
        message: `Belum ada catatan backup lokal di ${backup.directory}.`,
      });
    } else {
      if (backup.backupStale) {
        alerts.push({
          key: `system_health:backup_stale:${date}`,
          code: "system_health_backup_stale",
          severity: "warning",
          date,
          message: `Backup lokal terakhir ${backup.lastBackupAgeHours !== null ? Math.round(backup.lastBackupAgeHours) : "?"} jam lalu (ambang 26 jam).`,
        });
      }
      if (backup.lastVerify && !backup.lastVerify.ok) {
        alerts.push({
          key: `system_health:backup_verify_failed:${date}`,
          code: "system_health_backup_verify_failed",
          severity: "critical",
          date,
          message: `Verifikasi backup terakhir gagal (${backup.lastVerify.file || "file tidak diketahui"}).`,
        });
      } else if (!backup.lastVerify) {
        alerts.push({
          key: `system_health:backup_verify_missing:${date}`,
          code: "system_health_backup_verify_missing",
          severity: "warning",
          date,
          message: "Backup lokal belum pernah diverifikasi (jalankan deploy/verify-backup.sh).",
        });
      } else if (backup.verifyStale) {
        alerts.push({
          key: `system_health:backup_verify_stale:${date}`,
          code: "system_health_backup_verify_stale",
          severity: "warning",
          date,
          message: "Verifikasi backup terakhir lebih dari 8 hari lalu.",
        });
      }
    }
    if (opts.includeOffsite !== false) {
      if (!backup.lastOffsite) {
        alerts.push({
          key: `system_health:backup_offsite_missing:${date}`,
          code: "system_health_backup_offsite_missing",
          severity: "warning",
          date,
          message: "Belum ada upload backup offsite (R2) tercatat.",
        });
      } else if (backup.offsiteStale) {
        alerts.push({
          key: `system_health:backup_offsite_stale:${date}`,
          code: "system_health_backup_offsite_stale",
          severity: "warning",
          date,
          message: "Upload backup offsite terakhir lebih dari 26 jam lalu.",
        });
      }
    }
  }

  const jobs = listJobRuns(db);
  for (const job of jobs) {
    if (job.lastStatus === "error") {
      alerts.push({
        key: `system_health:job_error:${job.jobName}:${date}`,
        code: "system_health_job_error",
        severity: "critical",
        date,
        message: `Job worker ${job.jobName} gagal: ${job.lastError ?? "error tidak diketahui"}.`,
      });
    }
  }
  const syncJob = jobs.find((job) => job.jobName === "sync-stats");
  if (syncJob?.lastStatus !== "error" && syncJob?.lastRunAt) {
    const intervalMinutes = opts.statsSyncIntervalMinutes ?? 30;
    const thresholdMinutes =
      opts.staleSyncThresholdMinutes ?? Math.max(90, intervalMinutes * 3);
    const ageMinutes = (now.getTime() - Date.parse(syncJob.lastRunAt)) / 60_000;
    if (Number.isFinite(ageMinutes) && ageMinutes > thresholdMinutes) {
      alerts.push({
        key: `system_health:sync_stale:${date}`,
        code: "system_health_sync_stale",
        severity: "warning",
        date,
        message: `Sync stats terakhir ${Math.round(ageMinutes)} menit lalu (ambang ${thresholdMinutes} menit).`,
      });
    }
  }

  return alerts;
}
