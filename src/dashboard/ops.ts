import { existsSync, readFileSync, statfsSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { AppConfig } from "../config.js";
import { getTokenExpiryStatus, type TokenExpiryStatus } from "../alerts/engine.js";
import {
  countAuthFailuresSince,
  countRows,
  getApiCallSummary,
  getLatestDeployment,
  getKv,
  getRangeTotals,
  getStatsFreshness,
  listActiveDashboardSessions,
  listAlertsSent,
  listApiCallLog,
  listAuthEvents,
  listDomains,
  listInventoryChanges,
  listJobLocks,
  listJobRuns,
  type AlertSentRecord,
  type ApiCallLogRow,
  type ApiCallSummary,
  type AuthEventRecord,
  type InventoryChangeRow,
  type JobLockRow,
  type JobRunRow,
  type StatsFreshness,
} from "../db/repository.js";
import {
  ALLOWED_SLOTS,
  validateAllSites,
  type SiteConfig,
  type SiteValidationIssue,
} from "../site/config.js";
import { loadContent } from "../site/content.js";
import { isValidSnippet, readSnippet } from "../site/registry.js";
import { todayUtc } from "../util/dates.js";

export const MONTHLY_REVENUE_TARGET_KV_KEY = "monthly_revenue_target_usd";

export const EXPECTED_WORKER_JOBS = [
  "sync-stats",
  "system-health",
  "daily-report",
  "sync-inventory",
  "weekly-report",
  "token-check",
  "prune",
  "verify-sites",
] as const;

export interface JobStatusRow {
  jobName: string;
  lastStatus: "success" | "error" | "never";
  lastRunAt: string | null;
  lastError: string | null;
  lastDurationMs: number | null;
  updatedAt: string | null;
}

export interface RevenueTargetStatus {
  configuredTargetUsd: number | null;
  monthStart: string;
  monthToDateRevenue: number;
  progressPct: number | null;
  remainingUsd: number | null;
  daysInMonth: number;
  daysElapsed: number;
  projectedMonthEndRevenue: number;
  projectedVsTargetUsd: number | null;
  onTrack: boolean | null;
}

export interface BackupLastRecord {
  file: string;
  completedAt: string;
  bytes: number;
}

export interface BackupVerifyRecord {
  ok: boolean;
  verifiedAt: string;
  file: string;
  integrity: string;
  counts: string;
}

export interface BackupOffsiteRecord {
  file: string;
  bucket: string;
  key: string;
  uploadedAt: string;
  bytes: number;
}

export interface BackupStatus {
  directory: string;
  lastBackup: BackupLastRecord | null;
  lastVerify: BackupVerifyRecord | null;
  lastOffsite: BackupOffsiteRecord | null;
  lastBackupAgeHours: number | null;
  backupStale: boolean;
  verifyStale: boolean;
  offsiteStale: boolean;
}

export interface DiskUsageStatus {
  path: string;
  totalBytes: number;
  freeBytes: number;
  usedBytes: number;
  usedPct: number;
  freePct: number;
  lowSpace: boolean;
}

/** Non-secret runtime configuration exposed read-only by the dashboard. */
export interface DashboardRuntimeInfo {
  transport?: "live" | "fixture";
  baseUrl?: string;
  apiKeyConfigured?: boolean;
  telegramConfigured?: boolean;
  alertQuietHours?: string | null;
  alertUtcOffsetMinutes?: number;
  verifyConcurrency?: number;
  statsSyncIntervalMinutes?: number;
  workerRetryDelayMs?: number;
  usdIdrRate?: number | null;
  mfaEnabled?: boolean;
}

export type HealthSeverity = "ok" | "warning" | "critical";

export interface HealthCheck {
  key: string;
  severity: Exclude<HealthSeverity, "ok">;
  message: string;
}

export interface HealthSummary {
  status: HealthSeverity;
  checks: HealthCheck[];
}

export interface OperationsStatusSnapshot {
  generatedAt: string;
  jobs: JobStatusRow[];
  jobSummary: { total: number; ok: number; error: number; never: number };
  locks: JobLockRow[];
  tokenExpiry: TokenExpiryStatus | null;
  apiSummary24h: ApiCallSummary;
  recentApiCalls: ApiCallLogRow[];
  recentAlerts: AlertSentRecord[];
  recentChanges: InventoryChangeRow[];
  statsFreshness: StatsFreshness;
  counts: {
    domains: number;
    placements: number;
    smartlinks: number;
    statsRows: number;
    apiCalls: number;
    alertsSent: number;
    inventoryChanges: number;
    deployments: number;
    adCodeRegistry: number;
  };
  revenueTarget: RevenueTargetStatus;
  runtime: DashboardRuntimeInfo | null;
  backup: BackupStatus | null;
  disk: DiskUsageStatus | null;
  activeSessions: Array<{ username: string; createdAt: string; expiresAt: string }>;
  authEvents: AuthEventRecord[];
  health: HealthSummary;
}

export function runtimeInfoFromConfig(config: AppConfig): DashboardRuntimeInfo {
  return {
    transport: config.transport,
    baseUrl: config.baseUrl,
    apiKeyConfigured: Boolean(config.apiKey),
    telegramConfigured: Boolean(config.telegramBotToken && config.telegramChatId),
    alertQuietHours: config.alertQuietHours ?? null,
    alertUtcOffsetMinutes: config.alertUtcOffsetMinutes,
    verifyConcurrency: config.verifyConcurrency,
    statsSyncIntervalMinutes: config.statsSyncIntervalMinutes,
    workerRetryDelayMs: config.workerRetryDelayMs,
    usdIdrRate: config.usdIdrRate ?? null,
    mfaEnabled: Boolean(config.dashboardTotpSecrets),
  };
}

/** Reads filesystem usage for the dashboard disk-health panel (best-effort). */
export function readDiskUsage(path = "/"): DiskUsageStatus | null {
  try {
    const stats = statfsSync(path);
    const totalBytes = Number(stats.blocks) * Number(stats.bsize);
    const freeBytes = Number(stats.bavail) * Number(stats.bsize);
    if (!Number.isFinite(totalBytes) || totalBytes <= 0) return null;
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    const usedPct = (usedBytes / totalBytes) * 100;
    const freePct = (freeBytes / totalBytes) * 100;
    return {
      path,
      totalBytes,
      freeBytes,
      usedBytes,
      usedPct,
      freePct,
      lowSpace: freePct < 10 || freeBytes < 5 * 1024 * 1024 * 1024,
    };
  } catch {
    return null;
  }
}

function readJsonObject(filePath: string): Record<string, unknown> | null {
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function ageHoursSince(iso: string | undefined, now: Date): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return (now.getTime() - ms) / 3_600_000;
}

/** Reads backup/verify/offsite sidecar JSON files written by deploy scripts (read-only). */
export function readBackupStatus(
  backupDir: string | null | undefined,
  now: Date = new Date(),
): BackupStatus | null {
  if (!backupDir) return null;
  const backupRaw = readJsonObject(path.join(backupDir, "last-backup.json"));
  const verifyRaw = readJsonObject(path.join(backupDir, "last-verify.json"));
  const offsiteRaw = readJsonObject(path.join(backupDir, "last-offsite.json"));

  let lastBackup: BackupLastRecord | null = null;
  if (backupRaw) {
    const file = asString(backupRaw.file);
    const completedAt = asString(backupRaw.completedAt);
    const bytes = asNumber(backupRaw.bytes);
    if (file && completedAt && bytes !== null) lastBackup = { file, completedAt, bytes };
  }
  let lastVerify: BackupVerifyRecord | null = null;
  if (verifyRaw) {
    const verifiedAt = asString(verifyRaw.verifiedAt);
    if (verifiedAt && typeof verifyRaw.ok === "boolean") {
      lastVerify = {
        ok: verifyRaw.ok,
        verifiedAt,
        file: asString(verifyRaw.file) ?? "",
        integrity: asString(verifyRaw.integrity) ?? "",
        counts: asString(verifyRaw.counts) ?? "",
      };
    }
  }
  let lastOffsite: BackupOffsiteRecord | null = null;
  if (offsiteRaw) {
    const file = asString(offsiteRaw.file);
    const bucket = asString(offsiteRaw.bucket);
    const key = asString(offsiteRaw.key);
    const uploadedAt = asString(offsiteRaw.uploadedAt);
    const bytes = asNumber(offsiteRaw.bytes);
    if (file && bucket && key && uploadedAt && bytes !== null) {
      lastOffsite = { file, bucket, key, uploadedAt, bytes };
    }
  }
  const lastBackupAgeHours = lastBackup ? ageHoursSince(lastBackup.completedAt, now) : null;
  const verifyAgeHours = lastVerify ? ageHoursSince(lastVerify.verifiedAt, now) : null;
  const offsiteAgeHours = lastOffsite ? ageHoursSince(lastOffsite.uploadedAt, now) : null;
  return {
    directory: backupDir,
    lastBackup,
    lastVerify,
    lastOffsite,
    lastBackupAgeHours,
    backupStale: lastBackup ? (lastBackupAgeHours ?? Infinity) > 26 : true,
    verifyStale: lastVerify ? (verifyAgeHours ?? Infinity) > 8 * 24 : true,
    offsiteStale: lastOffsite ? (offsiteAgeHours ?? Infinity) > 26 : true,
  };
}

function mergeJobRuns(rows: JobRunRow[]): JobStatusRow[] {
  const byName = new Map(rows.map((row) => [row.jobName, row]));
  const names: string[] = [...EXPECTED_WORKER_JOBS];
  for (const row of rows) {
    if (!names.includes(row.jobName)) {
      names.push(row.jobName);
    }
  }
  return names.sort().map((jobName) => {
    const row = byName.get(jobName);
    const lastStatus: JobStatusRow["lastStatus"] =
      row?.lastStatus === "success" ? "success" : row?.lastStatus ? "error" : "never";
    return {
      jobName,
      lastStatus,
      lastRunAt: row?.lastRunAt ?? null,
      lastError: row?.lastError ?? null,
      lastDurationMs: row?.lastDurationMs ?? null,
      updatedAt: row?.updatedAt ?? null,
    };
  });
}

function parseRevenueTarget(raw: string | undefined): number | null {
  if (!raw) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : null;
}

/** Monthly target progress + simple run-rate month-end projection. */
export function buildRevenueTargetStatus(
  db: DatabaseSync,
  now: Date = new Date(),
): RevenueTargetStatus {
  const today = todayUtc(now);
  const monthStart = `${today.slice(0, 7)}-01`;
  const target = parseRevenueTarget(getKv(db, MONTHLY_REVENUE_TARGET_KV_KEY));
  const monthToDateRevenue = getRangeTotals(db, monthStart, today).revenue;
  const [yearRaw, monthRaw] = today.split("-");
  const year = Number(yearRaw);
  const month = Number(monthRaw);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const daysElapsed = Number(today.slice(8, 10));
  const projectedMonthEndRevenue =
    daysElapsed > 0 ? (monthToDateRevenue / daysElapsed) * daysInMonth : 0;
  return {
    configuredTargetUsd: target,
    monthStart,
    monthToDateRevenue,
    progressPct: target !== null ? (monthToDateRevenue / target) * 100 : null,
    remainingUsd: target !== null ? Math.max(0, target - monthToDateRevenue) : null,
    daysInMonth,
    daysElapsed,
    projectedMonthEndRevenue,
    projectedVsTargetUsd: target !== null ? projectedMonthEndRevenue - target : null,
    onTrack: target !== null ? projectedMonthEndRevenue >= target : null,
  };
}

function buildHealthSummary(input: {
  now: Date;
  jobs: JobStatusRow[];
  tokenExpiry: TokenExpiryStatus | null;
  apiSummary: ApiCallSummary;
  counts: OperationsStatusSnapshot["counts"];
  runtime: DashboardRuntimeInfo | null;
  backup: BackupStatus | null;
  disk: DiskUsageStatus | null;
  authFailures24h: number;
}): HealthSummary {
  const { now, jobs, tokenExpiry, apiSummary, counts, runtime, backup, disk, authFailures24h } =
    input;
  const checks: HealthCheck[] = [];

  const failedJobs = jobs.filter((job) => job.lastStatus === "error");
  if (failedJobs.length > 0) {
    checks.push({
      key: "job_error",
      severity: "critical",
      message: `Job worker gagal: ${failedJobs.map((job) => job.jobName).join(", ")}.`,
    });
  }

  const syncJob = jobs.find((job) => job.jobName === "sync-stats");
  if (syncJob?.lastStatus !== "error") {
    const intervalMinutes = runtime?.statsSyncIntervalMinutes ?? 30;
    const staleThresholdMinutes = Math.max(90, intervalMinutes * 3);
    if (!syncJob || syncJob.lastStatus === "never" || !syncJob.lastRunAt) {
      checks.push({
        key: "sync_never",
        severity: "warning",
        message: "Job sync-stats belum pernah berjalan.",
      });
    } else {
      const ageMinutes = (now.getTime() - Date.parse(syncJob.lastRunAt)) / 60_000;
      if (Number.isFinite(ageMinutes) && ageMinutes > staleThresholdMinutes) {
        checks.push({
          key: "sync_stale",
          severity: "warning",
          message: `Sync stats terakhir ${Math.round(ageMinutes)} menit lalu (ambang ${staleThresholdMinutes} menit).`,
        });
      }
    }
  }

  if (!tokenExpiry) {
    checks.push({
      key: "token_unset",
      severity: "warning",
      message: "Setting api_token_expires_at belum diatur.",
    });
  } else if (tokenExpiry.level === "expired" || tokenExpiry.level === "critical") {
    checks.push({
      key: "token_expiry",
      severity: "critical",
      message:
        tokenExpiry.level === "expired"
          ? `Token API sudah kedaluwarsa sejak ${tokenExpiry.expiresOn}.`
          : `Token API kedaluwarsa dalam ${tokenExpiry.daysLeft} hari (${tokenExpiry.expiresOn}).`,
    });
  } else if (tokenExpiry.level === "warning") {
    checks.push({
      key: "token_expiry",
      severity: "warning",
      message: `Token API akan kedaluwarsa dalam ${tokenExpiry.daysLeft} hari (${tokenExpiry.expiresOn}).`,
    });
  }

  const authErrors = apiSummary.statusCounts.filter(
    (entry) => entry.status === 401 || entry.status === 403,
  );
  if (authErrors.length > 0) {
    checks.push({
      key: "api_auth_error",
      severity: "critical",
      message: `Panggilan API ditolak dalam 24 jam terakhir: ${authErrors
        .map((entry) => `HTTP ${entry.status} x${entry.count}`)
        .join(", ")}.`,
    });
  } else if (apiSummary.errors > 0) {
    checks.push({
      key: "api_errors",
      severity: "warning",
      message: `${apiSummary.errors} panggilan API gagal dalam 24 jam terakhir.`,
    });
  }

  if (counts.domains === 0) {
    checks.push({
      key: "no_domains",
      severity: "warning",
      message:
        "Belum ada domain tersinkron dari Adsterra (akun mungkin belum punya domain approved).",
    });
  }

  if (
    runtime?.transport === "live" &&
    runtime.apiKeyConfigured === false
  ) {
    checks.push({
      key: "api_key_missing",
      severity: "critical",
      message: "Mode live tetapi ADSTERRA_API_KEY tidak terkonfigurasi.",
    });
  }

  if (disk?.lowSpace) {
    checks.push({
      key: "disk_low_space",
      severity: "warning",
      message: `Ruang disk ${disk.path} tinggal ${(disk.freeBytes / (1024 ** 3)).toFixed(1)} GB (${disk.freePct.toFixed(1)}%).`,
    });
  }

  if (authFailures24h >= 10) {
    checks.push({
      key: "auth_failures",
      severity: "warning",
      message: `${authFailures24h} percobaan login dashboard gagal dalam 24 jam terakhir.`,
    });
  }

  if (backup) {
    if (!backup.lastBackup) {
      checks.push({
        key: "backup_missing",
        severity: "warning",
        message: `Belum ada catatan backup lokal di ${backup.directory}.`,
      });
    } else if (backup.backupStale) {
      checks.push({
        key: "backup_stale",
        severity: "warning",
        message: `Backup lokal terakhir ${backup.lastBackupAgeHours !== null ? Math.round(backup.lastBackupAgeHours) : "?"} jam lalu (ambang 26 jam).`,
      });
    }
    if (backup.lastVerify && !backup.lastVerify.ok) {
      checks.push({
        key: "backup_verify_failed",
        severity: "critical",
        message: `Verifikasi backup terakhir gagal (${backup.lastVerify.file || "file tidak diketahui"}).`,
      });
    } else if (!backup.lastVerify) {
      checks.push({
        key: "backup_verify_missing",
        severity: "warning",
        message: "Backup belum pernah diverifikasi (jalankan deploy/verify-backup.sh).",
      });
    } else if (backup.verifyStale) {
      checks.push({
        key: "backup_verify_stale",
        severity: "warning",
        message: "Verifikasi backup terakhir lebih dari 8 hari lalu.",
      });
    }
    if (!backup.lastOffsite) {
      checks.push({
        key: "backup_offsite_missing",
        severity: "warning",
        message: "Belum ada upload backup offsite (R2) tercatat.",
      });
    } else if (backup.offsiteStale) {
      checks.push({
        key: "backup_offsite_stale",
        severity: "warning",
        message: "Upload backup offsite terakhir lebih dari 26 jam lalu.",
      });
    }
  }

  const status: HealthSeverity = checks.some((check) => check.severity === "critical")
    ? "critical"
    : checks.some((check) => check.severity === "warning")
      ? "warning"
      : "ok";
  return { status, checks };
}

/** Read-only operational snapshot used by `/status` and `/api/status`. */
export function buildStatusSnapshot(
  db: DatabaseSync,
  now: Date = new Date(),
  runtime: DashboardRuntimeInfo | null = null,
  backup: BackupStatus | null = null,
  disk: DiskUsageStatus | null = readDiskUsage("/"),
): OperationsStatusSnapshot {
  const jobs = mergeJobRuns(listJobRuns(db));
  const jobSummary = {
    total: jobs.length,
    ok: jobs.filter((job) => job.lastStatus === "success").length,
    error: jobs.filter((job) => job.lastStatus === "error").length,
    never: jobs.filter((job) => job.lastStatus === "never").length,
  };
  const since24h = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
  const authFailures24h = countAuthFailuresSince(db, since24h);
  const revenueTarget = buildRevenueTargetStatus(db, now);
  const tokenExpiry = getTokenExpiryStatus(db, now);
  const apiSummary24h = getApiCallSummary(db, since24h);
  const counts = {
    domains: countRows(db, "domains"),
    placements: countRows(db, "placements"),
    smartlinks: countRows(db, "smartlinks"),
    statsRows: countRows(db, "stats_daily"),
    apiCalls: countRows(db, "api_call_log"),
    alertsSent: countRows(db, "alerts_sent"),
    inventoryChanges: countRows(db, "inventory_changes"),
    deployments: countRows(db, "deployments"),
    adCodeRegistry: countRows(db, "ad_code_registry"),
  };
  const health = buildHealthSummary({
    now,
    jobs,
    tokenExpiry,
    apiSummary: apiSummary24h,
    counts,
    runtime,
    backup,
    disk,
    authFailures24h,
  });

  return {
    generatedAt: now.toISOString(),
    jobs,
    jobSummary,
    locks: listJobLocks(db),
    tokenExpiry,
    apiSummary24h,
    recentApiCalls: listApiCallLog(db, { limit: 10 }),
    recentAlerts: listAlertsSent(db, 5),
    recentChanges: listInventoryChanges(db, 5),
    statsFreshness: getStatsFreshness(db),
    counts,
    revenueTarget,
    runtime,
    backup,
    disk,
    activeSessions: listActiveDashboardSessions(db, now.toISOString()),
    authEvents: listAuthEvents(db, 15),
    health,
  };
}

export type SnippetReadiness = "ready" | "missing" | "invalid" | "unset";

export interface SlotReadiness {
  slot: string;
  placementId: number | null;
  snippet: SnippetReadiness;
}

export interface ReadinessCheck {
  key: string;
  label: string;
  ok: boolean | null;
  detail: string;
}

export interface SiteBuildStatus {
  manifestPath: string;
  available: boolean;
  valid: boolean;
  builtAt?: string;
  pageCount?: number;
  status?: string;
}

export interface SiteReadinessRow {
  domain: string;
  dirName: string;
  status: string;
  demo: boolean;
  domainId: number | null;
  deployUrl: string | null;
  knownInAccount: boolean;
  enabledSlots: SlotReadiness[];
  publishedPosts: number;
  draftPosts: number;
  contentErrors: number;
  errors: SiteValidationIssue[];
  warnings: SiteValidationIssue[];
  checks: ReadinessCheck[];
  nextAction: string;
  build: SiteBuildStatus | null;
  lastDeploymentAt?: string;
  lastDeploymentOk?: boolean;
}

function snippetReadiness(registryDir: string, placementId: number | null): SnippetReadiness {
  if (placementId === null) return "unset";
  try {
    const html = readSnippet(registryDir, placementId);
    if (html === null) return "missing";
    return isValidSnippet(html) ? "ready" : "invalid";
  } catch {
    return "invalid";
  }
}

function nextActionFor(input: {
  config: SiteConfig | null;
  errors: SiteValidationIssue[];
  slots: SlotReadiness[];
  publishedPosts: number;
  deployUrl: string | null;
  deploymentOk?: boolean;
}): string {
  const { config, errors, slots, publishedPosts, deployUrl, deploymentOk } = input;
  if (!config) return "Perbaiki site.config.json sampai valid (jalankan `site validate`).";
  if (errors.length > 0) {
    return `Perbaiki ${errors.length} error validasi (jalankan \`site validate\` untuk detail).`;
  }
  const missingPlacement = slots.filter((slot) => slot.placementId === null);
  const missingSnippet = slots.filter(
    (slot) => slot.placementId !== null && slot.snippet !== "ready",
  );
  if (config.status === "paused") {
    return "Situs paused (nol iklan). Jalankan `site activate <domain> --domain-id ... --placement ...` untuk mengaktifkan kembali.";
  }
  if (config.status === "pending_approval") {
    if (publishedPosts === 0) return "Tulis minimal 1 artikel non-draft di content/posts/.";
    if (slots.length === 0) return "Aktifkan minimal satu slot iklan di site.config.json.";
    if (config.adsterra.domainId === null || missingPlacement.length > 0) {
      return "Daftarkan domain di dashboard Adsterra, tunggu approval, buat placement, salin snippet ke ads/registry/adsterra/<placementId>.html, lalu jalankan `site activate`.";
    }
    if (missingSnippet.length > 0) {
      return "Salin snippet asli dari dashboard Adsterra ke ads/registry/adsterra/<placementId>.html, lalu jalankan `site activate`.";
    }
    return "Semua syarat siap: jalankan `site activate`, `site build`, deploy, lalu `site verify --site <domain>`.";
  }
  if (publishedPosts === 0) return "Tambah minimal 1 artikel non-draft di content/posts/.";
  if (missingPlacement.length > 0 || missingSnippet.length > 0) {
    return "Lengkapi placementId dan snippet registry untuk semua slot yang di-enable.";
  }
  if (!deployUrl) {
    return "Isi deployUrl di site.config.json agar verifikasi remote dan job verify-sites berjalan.";
  }
  if (deploymentOk === undefined) {
    return "Jalankan `site build`, deploy, lalu `site verify --site <domain>`.";
  }
  if (!deploymentOk) return "Verifikasi deploy terakhir gagal — cek daftar issues lalu perbaiki build/deploy.";
  return "Tidak ada aksi wajib; lanjutkan monitor performa dan verifikasi harian.";
}

/** Site factory readiness checklist derived from site.config.json, content, registry, and deployments. */
function readSiteBuildStatus(siteDistDir: string, domain: string): SiteBuildStatus {
  const manifestPath = path.join(siteDistDir, domain, "manifest.json");
  if (!existsSync(manifestPath)) {
    return { manifestPath, available: false, valid: false };
  }
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { manifestPath, available: true, valid: false };
    }
    const obj = parsed as Record<string, unknown>;
    const builtAt = asString(obj.builtAt);
    const status = asString(obj.status);
    const pageCount = Array.isArray(obj.pages) ? obj.pages.length : null;
    if (!builtAt || !status || pageCount === null) {
      return { manifestPath, available: true, valid: false };
    }
    return { manifestPath, available: true, valid: true, builtAt, pageCount, status };
  } catch {
    return { manifestPath, available: true, valid: false };
  }
}

export function buildReadinessRows(
  db: DatabaseSync,
  sitesDir: string | undefined,
  registryDir: string,
  opts: { hideDemo?: boolean; siteDistDir?: string } = {},
): SiteReadinessRow[] {
  if (!sitesDir) return [];
  const summary = validateAllSites(sitesDir, { registryDir, checkContent: true });
  const domainsInAccount = listDomains(db);
  const entries = opts.hideDemo
    ? summary.sites.filter((entry) => entry.config?.demo !== true)
    : summary.sites;
  return entries
    .map((entry): SiteReadinessRow => {
      const config = entry.config;
      const domain = config?.domain ?? entry.dirName;
      const enabledSlotNames = config
        ? ALLOWED_SLOTS.filter((slot) => config.slots[slot]?.enabled === true)
        : [];
      const slots: SlotReadiness[] = enabledSlotNames.map((slot) => {
        const placementId = config?.adsterra.placements[slot]?.placementId ?? null;
        return {
          slot,
          placementId,
          snippet: snippetReadiness(registryDir, placementId),
        };
      });
      const content = loadContent(entry.dir);
      const publishedPosts = content.posts.filter((post) => !post.frontmatter.draft).length;
      const draftPosts = content.posts.length - publishedPosts;
      const errors = entry.issues.filter((issue) => issue.severity === "error");
      const warnings = entry.issues.filter((issue) => issue.severity === "warning");
      const deployment = getLatestDeployment(db, domain);
      const build = opts.siteDistDir ? readSiteBuildStatus(opts.siteDistDir, domain) : null;
      const domainId = config?.adsterra.domainId ?? null;
      const deployUrl = config?.deployUrl ?? null;
      const knownInAccount = domainsInAccount.some(
        (accountDomain) =>
          accountDomain.title.toLowerCase() === domain.toLowerCase() ||
          (domainId !== null && accountDomain.id === domainId),
      );
      const readySlots = slots.filter((slot) => slot.snippet === "ready").length;
      const checks: ReadinessCheck[] = [
        {
          key: "config",
          label: "Config valid",
          ok: config !== null && errors.length === 0,
          detail: config ? (errors.length === 0 ? "valid" : `${errors.length} error`) : "invalid",
        },
        {
          key: "domain_id",
          label: "Domain ID Adsterra",
          ok: domainId !== null,
          detail: domainId !== null ? String(domainId) : "belum diisi",
        },
        {
          key: "placements",
          label: "Placement & snippet",
          ok: slots.length > 0 && readySlots === slots.length,
          detail: slots.length === 0 ? "belum ada slot enabled" : `${readySlots}/${slots.length} siap`,
        },
        {
          key: "content",
          label: "Konten",
          ok: publishedPosts > 0 && content.errors.length === 0,
          detail: `${publishedPosts} artikel${draftPosts > 0 ? ` + ${draftPosts} draft` : ""}${content.errors.length > 0 ? ` · ${content.errors.length} error` : ""}`,
        },
        {
          key: "deploy_url",
          label: "deployUrl",
          ok: deployUrl !== null,
          detail: deployUrl ?? "belum diisi",
        },
        {
          key: "verification",
          label: "Verifikasi deploy",
          ok: deployment ? deployment.ok : null,
          detail: deployment
            ? `${deployment.ok ? "passed" : "failed"} · ${deployment.checkedAt}`
            : "belum ada verifikasi",
        },
      ];
      if (build) {
        checks.push({
          key: "build",
          label: "Build terakhir",
          ok: build.available && build.valid,
          detail: !build.available
            ? "belum ada manifest"
            : !build.valid
              ? "manifest tidak valid"
              : `${build.builtAt ?? ""} · ${build.pageCount ?? 0} halaman · status ${build.status ?? "-"}`,
        });
      }
      return {
        domain,
        dirName: entry.dirName,
        status: config?.status ?? "invalid",
        demo: config?.demo === true,
        domainId,
        deployUrl,
        knownInAccount,
        enabledSlots: slots,
        publishedPosts,
        draftPosts,
        contentErrors: content.errors.length,
        errors,
        warnings,
        checks,
        build,
        nextAction: nextActionFor({
          config,
          errors,
          slots,
          publishedPosts,
          deployUrl,
          ...(deployment ? { deploymentOk: deployment.ok } : {}),
        }),
        ...(deployment
          ? {
              lastDeploymentAt: deployment.checkedAt,
              lastDeploymentOk: deployment.ok,
            }
          : {}),
      };
    })
    .sort((a, b) => a.domain.localeCompare(b.domain));
}
