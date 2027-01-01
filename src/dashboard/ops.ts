import type { DatabaseSync } from "node:sqlite";
import { getTokenExpiryStatus, type TokenExpiryStatus } from "../alerts/engine.js";
import {
  countRows,
  getApiCallSummary,
  getLatestDeployment,
  getKv,
  getRangeTotals,
  getStatsFreshness,
  listAlertsSent,
  listApiCallLog,
  listDomains,
  listInventoryChanges,
  listJobLocks,
  listJobRuns,
  type AlertSentRecord,
  type ApiCallLogRow,
  type ApiCallSummary,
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

/** Read-only operational snapshot used by `/status` and `/api/status`. */
export function buildStatusSnapshot(
  db: DatabaseSync,
  now: Date = new Date(),
): OperationsStatusSnapshot {
  const jobs = mergeJobRuns(listJobRuns(db));
  const jobSummary = {
    total: jobs.length,
    ok: jobs.filter((job) => job.lastStatus === "success").length,
    error: jobs.filter((job) => job.lastStatus === "error").length,
    never: jobs.filter((job) => job.lastStatus === "never").length,
  };
  const since24h = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
  const monthStart = `${todayUtc(now).slice(0, 7)}-01`;
  const target = parseRevenueTarget(getKv(db, MONTHLY_REVENUE_TARGET_KV_KEY));
  const mtdRevenue = getRangeTotals(db, monthStart, todayUtc(now)).revenue;

  return {
    generatedAt: now.toISOString(),
    jobs,
    jobSummary,
    locks: listJobLocks(db),
    tokenExpiry: getTokenExpiryStatus(db, now),
    apiSummary24h: getApiCallSummary(db, since24h),
    recentApiCalls: listApiCallLog(db, { limit: 10 }),
    recentAlerts: listAlertsSent(db, 5),
    recentChanges: listInventoryChanges(db, 5),
    statsFreshness: getStatsFreshness(db),
    counts: {
      domains: countRows(db, "domains"),
      placements: countRows(db, "placements"),
      smartlinks: countRows(db, "smartlinks"),
      statsRows: countRows(db, "stats_daily"),
      apiCalls: countRows(db, "api_call_log"),
      alertsSent: countRows(db, "alerts_sent"),
      inventoryChanges: countRows(db, "inventory_changes"),
      deployments: countRows(db, "deployments"),
      adCodeRegistry: countRows(db, "ad_code_registry"),
    },
    revenueTarget: {
      configuredTargetUsd: target,
      monthStart,
      monthToDateRevenue: mtdRevenue,
      progressPct: target !== null ? (mtdRevenue / target) * 100 : null,
      remainingUsd: target !== null ? Math.max(0, target - mtdRevenue) : null,
    },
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

export interface SiteReadinessRow {
  domain: string;
  dirName: string;
  status: string;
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
export function buildReadinessRows(
  db: DatabaseSync,
  sitesDir: string | undefined,
  registryDir: string,
): SiteReadinessRow[] {
  if (!sitesDir) return [];
  const summary = validateAllSites(sitesDir, { registryDir, checkContent: true });
  const domainsInAccount = listDomains(db);
  return summary.sites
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
      return {
        domain,
        dirName: entry.dirName,
        status: config?.status ?? "invalid",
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
