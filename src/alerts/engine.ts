import type { DatabaseSync } from "node:sqlite";
import { AdsterraApiError } from "../adsterra/errors.js";
import {
  getDailyTotals,
  getKv,
  getPlacementBreakdown,
  getPlacementBreakdownRange,
  listPlacementsBasic,
  type PlacementBreakdownRow,
} from "../db/repository.js";
import { computeMetrics, pctChange, type Metrics } from "../report/daily.js";
import type { InventoryChanges } from "../sync/inventory.js";
import { addDays } from "../util/dates.js";

export type AlertSeverity = "info" | "warning" | "critical";

export interface Alert {
  /** Stable dedupe key, e.g. "revenue_vs_previous:2026-12-26". */
  key: string;
  severity: AlertSeverity;
  code: string;
  message: string;
  date?: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export const TOKEN_EXPIRY_KV_KEY = "api_token_expires_at";

/** Alert codes that are already rendered in the daily report body as "Anomali". */
export const REPORT_COVERED_CODES: ReadonlySet<string> = new Set([
  "revenue_vs_previous",
  "revenue_vs_average",
  "impressions_vs_previous",
  "impressions_vs_average",
]);

export interface DailyAlertOptions {
  /** Percentage move vs previous day / trailing average that triggers an alert. Default 30. */
  alertThresholdPct?: number;
  /** Days used for the trailing baselines. Default 7. */
  trailingDays?: number;
  /** CTR >= ratio × trailing CTR triggers a spike warning. Default 3. */
  ctrSpikeRatio?: number;
  /** Minimum impressions for total CTR spike detection. Default 1000. */
  ctrSpikeMinImpressions?: number;
  /** Minimum impressions for per-placement CTR spike detection. Default 500. */
  ctrSpikeMinImpressionsPerPlacement?: number;
}

/**
 * Evaluates all rules for one completed UTC day:
 * - revenue/impressions drop or spike vs previous day and vs trailing average
 * - CTR spike (total and per placement) — possible invalid traffic / bad placement setup
 * - placements with traffic in the trailing window that suddenly show 0 impressions
 */
export function evaluateDailyAlerts(
  db: DatabaseSync,
  date: string,
  opts: DailyAlertOptions = {},
): Alert[] {
  const threshold = opts.alertThresholdPct ?? 30;
  const trailingDays = opts.trailingDays ?? 7;
  const ctrSpikeRatio = opts.ctrSpikeRatio ?? 3;
  const minImpTotal = opts.ctrSpikeMinImpressions ?? 1000;
  const minImpPlacement = opts.ctrSpikeMinImpressionsPerPlacement ?? 500;

  const todayRaw = getDailyTotals(db, date);
  const hasData = todayRaw.impressions > 0 || todayRaw.clicks > 0 || todayRaw.revenue > 0;
  if (!hasData) return [];
  const totals = computeMetrics(todayRaw);

  const prevRaw = getDailyTotals(db, addDays(date, -1));
  const prevHasData = prevRaw.impressions > 0 || prevRaw.clicks > 0 || prevRaw.revenue > 0;
  const previousDay = prevHasData ? computeMetrics(prevRaw) : null;

  // Trailing window: the `trailingDays` days before `date`.
  const trailingStart = addDays(date, -trailingDays);
  const trailingEnd = addDays(date, -1);
  let trailingImp = 0;
  let trailingClicks = 0;
  let trailingRevenue = 0;
  for (let i = 1; i <= trailingDays; i += 1) {
    const d = getDailyTotals(db, addDays(date, -i));
    trailingImp += d.impressions;
    trailingClicks += d.clicks;
    trailingRevenue += d.revenue;
  }
  const trailingAverage: Metrics | null =
    trailingImp > 0 || trailingClicks > 0 || trailingRevenue > 0
      ? computeMetrics({
          impressions: trailingImp / trailingDays,
          clicks: trailingClicks / trailingDays,
          revenue: trailingRevenue / trailingDays,
        })
      : null;
  const trailingCtr = trailingImp > 0 ? (trailingClicks / trailingImp) * 100 : 0;

  const alerts: Alert[] = [];

  const pushMove = (
    code: "revenue_vs_previous" | "revenue_vs_average" | "impressions_vs_previous" | "impressions_vs_average",
    label: string,
    current: number,
    baseline: number,
    pct: number | null,
    baselineLabel: string,
    fmt: (n: number) => string,
  ): void => {
    if (pct === null || Math.abs(pct) < threshold) return;
    const direction = pct > 0 ? "naik" : "turun";
    alerts.push({
      key: `${code}:${date}`,
      code,
      severity: "warning",
      date,
      message: `${label} ${direction} ${Math.abs(pct).toFixed(1)}% ${baselineLabel} (${fmt(baseline)} → ${fmt(current)})`,
    });
  };

  if (previousDay) {
    pushMove(
      "revenue_vs_previous",
      "Revenue",
      totals.revenue,
      previousDay.revenue,
      pctChange(totals.revenue, previousDay.revenue),
      "dibanding kemarin",
      fmtUsd,
    );
    pushMove(
      "impressions_vs_previous",
      "Impressions",
      totals.impressions,
      previousDay.impressions,
      pctChange(totals.impressions, previousDay.impressions),
      "dibanding kemarin",
      fmtInt,
    );
  }
  if (trailingAverage) {
    pushMove(
      "revenue_vs_average",
      "Revenue",
      totals.revenue,
      trailingAverage.revenue,
      pctChange(totals.revenue, trailingAverage.revenue),
      `dibanding rata-rata ${trailingDays} hari`,
      fmtUsd,
    );
    pushMove(
      "impressions_vs_average",
      "Impressions",
      totals.impressions,
      trailingAverage.impressions,
      pctChange(totals.impressions, trailingAverage.impressions),
      `dibanding rata-rata ${trailingDays} hari`,
      fmtInt,
    );
  }

  // --- CTR spike (total) ---------------------------------------------------
  if (
    totals.impressions >= minImpTotal &&
    trailingCtr > 0 &&
    totals.ctr >= trailingCtr * ctrSpikeRatio
  ) {
    alerts.push({
      key: `ctr_spike:${date}`,
      code: "ctr_spike",
      severity: "warning",
      date,
      message: `CTR melonjak ke ${totals.ctr.toFixed(2)}% (${(totals.ctr / trailingCtr).toFixed(1)}× rata-rata ${trailingDays} hari ${trailingCtr.toFixed(2)}%) — waspadai traffic tidak valid atau salah pasang unit iklan.`,
    });
  }

  // --- Per-placement breakdown --------------------------------------------
  const todayPlacements = getPlacementBreakdown(db, date);
  const todayByPlacement = new Map<number, PlacementBreakdownRow>(
    todayPlacements.map((p) => [p.placementId, p]),
  );
  const trailingByPlacement = new Map<number, PlacementBreakdownRow>(
    getPlacementBreakdownRange(db, trailingStart, trailingEnd).map((p) => [p.placementId, p]),
  );

  // Per-placement CTR spike
  for (const row of todayPlacements) {
    if (row.impressions < minImpPlacement) continue;
    const base = trailingByPlacement.get(row.placementId);
    if (!base || base.impressions <= 0) continue;
    const baseCtr = (base.clicks / base.impressions) * 100;
    const curCtr = (row.clicks / row.impressions) * 100;
    if (baseCtr > 0 && curCtr >= baseCtr * ctrSpikeRatio) {
      alerts.push({
        key: `ctr_spike_placement:${date}:${row.placementId}`,
        code: "ctr_spike_placement",
        severity: "warning",
        date,
        message: `CTR placement ${row.title} melonjak ke ${curCtr.toFixed(2)}% (${(curCtr / baseCtr).toFixed(1)}× rata-rata ${trailingDays} hari ${baseCtr.toFixed(2)}%) — periksa penempatan iklan/traffic.`,
      });
    }
  }

  // Placements that had traffic recently but 0 impressions on `date`.
  for (const placement of listPlacementsBasic(db)) {
    const todayRow = todayByPlacement.get(placement.id);
    if (todayRow && todayRow.impressions > 0) continue;
    const base = trailingByPlacement.get(placement.id);
    if (!base || base.impressions <= 0) continue;
    const avgPerDay = base.impressions / trailingDays;
    alerts.push({
      key: `placement_zero_impressions:${date}:${placement.id}`,
      code: "placement_zero_impressions",
      severity: "warning",
      date,
      message: `Placement ${placement.title} (domain id ${placement.domainId}) tidak punya impressions pada ${date} (rata-rata ${fmtInt(avgPerDay)} imp/hari dalam ${trailingDays} hari sebelumnya) — cek kode iklan atau status situs.`,
    });
  }

  return alerts;
}

// ---------------------------------------------------------------------------
// Token expiry
// ---------------------------------------------------------------------------

export interface TokenExpiryStatus {
  raw: string;
  expiresOn: string;
  expiresAtMs: number;
  daysLeft: number;
  level: "ok" | "warning" | "critical" | "expired";
}

export interface TokenExpiryOptions {
  warnDays?: number;
  criticalDays?: number;
}

/**
 * Accepts YYYY-MM-DD (treated as the end of that day UTC) or a full ISO
 * timestamp. Returns null when the value cannot be parsed.
 */
export function parseExpiryToUtcMs(value: string): number | null {
  const trimmed = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const ms = Date.parse(`${trimmed}T23:59:59.999Z`);
    if (!Number.isFinite(ms)) return null;
    // Reject impossible dates like 2026-02-30 (JS Date rolls them over).
    const iso = new Date(ms).toISOString().slice(0, 10);
    return iso === trimmed ? ms : null;
  }
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

export function getTokenExpiryStatus(
  db: DatabaseSync,
  now: Date = new Date(),
): TokenExpiryStatus | null {
  const raw = getKv(db, TOKEN_EXPIRY_KV_KEY);
  if (!raw) return null;
  const expiresAtMs = parseExpiryToUtcMs(raw);
  if (expiresAtMs === null) return null;
  const nowMs = now.getTime();
  const daysLeft = Math.ceil((expiresAtMs - nowMs) / DAY_MS);
  let level: TokenExpiryStatus["level"];
  if (expiresAtMs <= nowMs) level = "expired";
  else if (daysLeft <= 7) level = "critical";
  else if (daysLeft <= 30) level = "warning";
  else level = "ok";
  return {
    raw,
    expiresOn: new Date(expiresAtMs).toISOString().slice(0, 10),
    expiresAtMs,
    daysLeft,
    level,
  };
}

export function evaluateTokenExpiry(
  db: DatabaseSync,
  now: Date = new Date(),
  opts: TokenExpiryOptions = {},
): Alert[] {
  const warnDays = opts.warnDays ?? 30;
  const criticalDays = opts.criticalDays ?? 7;
  const status = getTokenExpiryStatus(db, now);
  if (!status || status.level === "ok") return [];

  if (status.level === "expired") {
    return [
      {
        key: `token_expiry:${status.expiresOn}:expired`,
        code: "token_expiry",
        severity: "critical",
        message: `Token API Adsterra sudah kedaluwarsa sejak ${status.expiresOn}. Generate token baru di dashboard (Settings → API), perbarui ADSTERRA_API_KEY, lalu perbarui setting api_token_expires_at.`,
      },
    ];
  }
  const daysLeft = Math.ceil((status.expiresAtMs - now.getTime()) / DAY_MS);
  if (daysLeft <= criticalDays) {
    return [
      {
        key: `token_expiry:${status.expiresOn}:critical`,
        code: "token_expiry",
        severity: "critical",
        message: `Token API Adsterra kedaluwarsa dalam ${daysLeft} hari (${status.expiresOn}). Segera generate token baru di dashboard (Settings → API) dan perbarui ADSTERRA_API_KEY.`,
      },
    ];
  }
  if (daysLeft <= warnDays) {
    return [
      {
        key: `token_expiry:${status.expiresOn}:warning`,
        code: "token_expiry",
        severity: "warning",
        message: `Token API Adsterra akan kedaluwarsa dalam ${daysLeft} hari (${status.expiresOn}). Siapkan rotasi token di dashboard (Settings → API).`,
      },
    ];
  }
  return [];
}

// ---------------------------------------------------------------------------
// Inventory changes & job failures
// ---------------------------------------------------------------------------

export function alertsFromInventoryChanges(changes: InventoryChanges): Alert[] {
  if (changes.baseline) return [];
  const alerts: Alert[] = [];
  for (const d of changes.newDomains) {
    alerts.push({
      key: `inventory:new_domain:${d.id}`,
      code: "new_domain",
      severity: "info",
      message: `Domain baru terdeteksi di akun Adsterra: ${d.title} (id ${d.id}).`,
    });
  }
  for (const p of changes.newPlacements) {
    alerts.push({
      key: `inventory:new_placement:${p.id}`,
      code: "new_placement",
      severity: "info",
      message: `Placement baru: ${p.title} (id ${p.id}, domain id ${p.domainId}).`,
    });
  }
  for (const p of changes.removedPlacements) {
    alerts.push({
      key: `inventory:removed_placement:${p.id}`,
      code: "removed_placement",
      severity: "warning",
      message: `Placement tidak lagi muncul di API: ${p.title} (id ${p.id}, domain id ${p.domainId}) — cek dashboard Adsterra.`,
    });
  }
  for (const s of changes.newSmartLinks) {
    alerts.push({
      key: `inventory:new_smartlink:${s.id}`,
      code: "new_smartlink",
      severity: "info",
      message: `SmartLink baru: ${s.title} (id ${s.id}).`,
    });
  }
  return alerts;
}

export interface DeploymentAlertInput {
  domain: string;
  ok: boolean;
  pagesChecked: number;
  placementsExpected: number;
  placementsFound: number;
  issues: string[];
}

/**
 * Failed deployment verifications become one critical alert per site per day
 * (dedupe key includes the UTC date so a recurrence on a later day alerts again).
 */
export function alertsFromDeploymentResults(
  results: DeploymentAlertInput[],
  date: string,
): Alert[] {
  return results
    .filter((result) => !result.ok)
    .map((result) => {
      const summary =
        result.issues.length > 0
          ? `${result.issues.slice(0, 3).join("; ")}${result.issues.length > 3 ? ` (+${result.issues.length - 3} lainnya)` : ""}`
          : "slot iklan yang diharapkan tidak ditemukan";
      return {
        key: `deploy_verification_failed:${result.domain}:${date}`,
        code: "deploy_verification_failed",
        severity: "critical" as const,
        date,
        message: `Verifikasi deploy gagal untuk ${result.domain} (${result.placementsFound}/${result.placementsExpected} placement, ${result.pagesChecked} halaman): ${summary}. Jalankan "site verify --site ${result.domain}" untuk detail.`,
      };
    });
}

export function alertForJobFailure(jobName: string, err: unknown, now: Date = new Date()): Alert {
  const hourKey = now.toISOString().slice(0, 13); // YYYY-MM-DDTHH (UTC hour bucket)
  if (err instanceof AdsterraApiError && (err.status === 401 || err.status === 403)) {
    return {
      key: `job_auth_error:${jobName}:${err.status}:${hourKey}`,
      code: "api_auth_error",
      severity: "critical",
      message: `Auth API gagal pada job ${jobName} (HTTP ${err.status}: ${err.message}). Periksa atau rotasi ADSTERRA_API_KEY di dashboard (Settings → API).`,
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    key: `job_failure:${jobName}:${hourKey}`,
    code: "job_failure",
    severity: "critical",
    message: `Job ${jobName} gagal: ${message}`,
  };
}

function fmtUsd(value: number): string {
  return `$${value.toFixed(2)}`;
}

function fmtInt(value: number): string {
  return Math.round(value).toLocaleString("en-US");
}
