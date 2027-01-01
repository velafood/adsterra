import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { AdsterraConfigError } from "../adsterra/errors.js";
import {
  getCountryBreakdownRange,
  getDailySeries,
  getDomainBreakdownRange,
  getPlacementBreakdownRange,
  getRangeTotals,
  getSubIdBreakdownRange,
  listDomains,
} from "../db/repository.js";
import { computeMetrics, pctChange, type Metrics } from "../report/daily.js";
import { listSiteDirs } from "../site/config.js";
import { addDays, diffDays, isValidDateString, todayUtc } from "../util/dates.js";
import { buildRecommendations, type Recommendation } from "./recommendations.js";

export interface Period {
  startDate: string;
  endDate: string;
  days: number;
}

export interface SitePerformance extends Metrics {
  domainId: number | null;
  domain: string;
  siteStatus?: string;
  revenueChangePct: number | null;
  impressionsChangePct: number | null;
}

export interface PlacementPerformance extends Metrics {
  placementId: number;
  placementTitle: string;
  domainId: number | null;
  domain: string;
  slot?: string;
  revenueChangePct: number | null;
  impressionsChangePct: number | null;
}

export interface CountryPerformance extends Metrics {
  country: string;
  revenueSharePct: number;
  impressionsSharePct: number;
}

export interface SubIdPerformance extends Metrics {
  subId: string;
  placementId: number;
  placementTitle: string;
  domainId: number | null;
  domain: string;
}

export interface DailyPoint extends Metrics {
  date: string;
}

export interface PortfolioChanges {
  revenuePct: number | null;
  impressionsPct: number | null;
  clicksPct: number | null;
  cpmPct: number | null;
}

export interface PortfolioReport {
  period: Period;
  previousPeriod: Period;
  /** Set when the report is scoped to a single domain. */
  domainId?: number;
  /** Set when the report is scoped to a single placement. */
  placementId?: number;
  hasData: boolean;
  previousHasData: boolean;
  totals: Metrics;
  previousTotals: Metrics | null;
  changes: PortfolioChanges;
  daily: DailyPoint[];
  sites: SitePerformance[];
  placements: PlacementPerformance[];
  countries: CountryPerformance[];
  subIds: SubIdPerformance[];
  recommendations: Recommendation[];
}

export interface BuildPortfolioOptions {
  startDate?: string;
  endDate?: string;
  /** Window length ending at endDate (used when startDate is omitted). Default 14. */
  days?: number;
  now?: Date;
  /** Restrict every metric to one Adsterra domain id. */
  domainId?: number;
  /** Restrict every metric to one Adsterra placement id. */
  placementId?: number;
  /** Optional sites folder to enrich status + slot mapping from site.config.json. */
  sitesDir?: string;
  includeRecommendations?: boolean;
}

export function resolvePortfolioDates(opts: {
  startDate?: string;
  endDate?: string;
  days?: number;
  now?: Date;
}): Period {
  const now = opts.now ?? new Date();
  const endDate = opts.endDate ?? todayUtc(now);
  if (!isValidDateString(endDate)) {
    throw new AdsterraConfigError(`endDate harus YYYY-MM-DD, got: ${endDate}`);
  }
  let startDate: string;
  let days: number;
  if (opts.startDate !== undefined) {
    if (!isValidDateString(opts.startDate)) {
      throw new AdsterraConfigError(`startDate harus YYYY-MM-DD, got: ${opts.startDate}`);
    }
    if (opts.startDate > endDate) {
      throw new AdsterraConfigError(`startDate (${opts.startDate}) harus <= endDate (${endDate})`);
    }
    startDate = opts.startDate;
    days = diffDays(startDate, endDate) + 1;
  } else {
    days = opts.days ?? 14;
    if (!Number.isInteger(days) || days < 1) {
      throw new AdsterraConfigError(`days harus bilangan bulat positif, got: ${days}`);
    }
    startDate = addDays(endDate, -(days - 1));
  }
  if (days > 366) {
    throw new AdsterraConfigError("Rentang laporan analitik maksimal 366 hari");
  }
  return { startDate, endDate, days };
}

export interface RevenueForecast {
  basisDays: number;
  avgDailyRevenue: number;
  horizonDays: number;
  projectedRevenue: number;
}

/**
 * Simple deterministic moving-average projection: average revenue of the last
 * up to 7 days in the report period multiplied by the horizon (default 7 days).
 */
export function forecastRevenue(daily: DailyPoint[], horizonDays = 7): RevenueForecast {
  const horizon = Number.isFinite(horizonDays) ? Math.max(1, Math.floor(horizonDays)) : 7;
  const basis = daily.slice(-Math.min(7, daily.length));
  const avgDailyRevenue =
    basis.length > 0 ? basis.reduce((sum, point) => sum + point.revenue, 0) / basis.length : 0;
  return {
    basisDays: basis.length,
    avgDailyRevenue,
    horizonDays: horizon,
    projectedRevenue: avgDailyRevenue * horizon,
  };
}

function previousPeriodOf(period: Period): Period {
  const prevEnd = addDays(period.startDate, -1);
  const prevStart = addDays(prevEnd, -(period.days - 1));
  return { startDate: prevStart, endDate: prevEnd, days: period.days };
}

interface SiteHint {
  status?: string;
  slotsByPlacement: Map<number, string>;
}

/** Reads site.config.json files for status/slot hints without running full validation. */
function readSiteHints(sitesDir: string | undefined): Map<string, SiteHint> {
  const hints = new Map<string, SiteHint>();
  if (!sitesDir || !existsSync(sitesDir)) return hints;
  for (const dir of listSiteDirs(sitesDir)) {
    try {
      const raw = JSON.parse(readFileSync(path.join(dir, "site.config.json"), "utf8")) as unknown;
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
      const obj = raw as Record<string, unknown>;
      if (typeof obj.domain !== "string") continue;
      const hint: SiteHint = { slotsByPlacement: new Map() };
      if (typeof obj.status === "string") hint.status = obj.status;
      const adsterra = obj.adsterra;
      if (adsterra && typeof adsterra === "object" && !Array.isArray(adsterra)) {
        const placements = (adsterra as Record<string, unknown>).placements;
        if (placements && typeof placements === "object" && !Array.isArray(placements)) {
          for (const [slot, entry] of Object.entries(placements as Record<string, unknown>)) {
            if (entry && typeof entry === "object" && !Array.isArray(entry)) {
              const id = (entry as Record<string, unknown>).placementId;
              if (typeof id === "number" && Number.isInteger(id) && id > 0) {
                hint.slotsByPlacement.set(id, slot);
              }
            }
          }
        }
      }
      hints.set(obj.domain.toLowerCase(), hint);
    } catch {
      // ignore unreadable site configs for analytics hints
    }
  }
  return hints;
}

/**
 * Builds the multi-site analytics report for a date range:
 * portfolio totals + comparison with the previous period, zero-filled daily
 * series, per-site/placement/country/sub-id breakdowns and rule-based
 * recommendations.
 */
export function buildPortfolioReport(
  db: DatabaseSync,
  options: BuildPortfolioOptions = {},
): PortfolioReport {
  const period = resolvePortfolioDates(options);
  const previousPeriod = previousPeriodOf(period);
  const domainId = options.domainId;
  const placementId = options.placementId;
  const hints = readSiteHints(options.sitesDir);

  const curRaw = getRangeTotals(db, period.startDate, period.endDate, domainId, placementId);
  const totals = computeMetrics(curRaw);
  const hasData = curRaw.impressions > 0 || curRaw.clicks > 0 || curRaw.revenue > 0;

  const prevRaw = getRangeTotals(
    db,
    previousPeriod.startDate,
    previousPeriod.endDate,
    domainId,
    placementId,
  );
  const previousHasData = prevRaw.impressions > 0 || prevRaw.clicks > 0 || prevRaw.revenue > 0;
  const previousTotals = previousHasData ? computeMetrics(prevRaw) : null;
  const changes: PortfolioChanges = {
    revenuePct: previousTotals ? pctChange(totals.revenue, previousTotals.revenue) : null,
    impressionsPct: previousTotals ? pctChange(totals.impressions, previousTotals.impressions) : null,
    clicksPct: previousTotals ? pctChange(totals.clicks, previousTotals.clicks) : null,
    cpmPct: previousTotals ? pctChange(totals.cpm, previousTotals.cpm) : null,
  };

  // Daily series, zero-filled for every day in the period.
  const dailyRows = new Map(
    getDailySeries(db, period.startDate, period.endDate, domainId, placementId).map((row) => [
      row.date,
      row,
    ]),
  );
  const daily: DailyPoint[] = [];
  for (let date = period.startDate; date <= period.endDate; date = addDays(date, 1)) {
    const row = dailyRows.get(date);
    const metrics = computeMetrics(row ?? { impressions: 0, clicks: 0, revenue: 0 });
    daily.push({ date, ...metrics });
  }

  const prevSites = new Map(
    getDomainBreakdownRange(
      db,
      previousPeriod.startDate,
      previousPeriod.endDate,
      placementId,
    ).map((row) => [String(row.domainId ?? "null"), row]),
  );
  const sites: SitePerformance[] = getDomainBreakdownRange(
    db,
    period.startDate,
    period.endDate,
    placementId,
  )
    .filter((row) => domainId === undefined || row.domainId === domainId)
    .map((row) => {
      const metrics = computeMetrics(row);
      const prev = prevSites.get(String(row.domainId ?? "null"));
      const hint = hints.get(row.domainTitle.toLowerCase());
      return {
        domainId: row.domainId,
        domain: row.domainTitle,
        ...(hint?.status ? { siteStatus: hint.status } : {}),
        ...metrics,
        revenueChangePct: prev ? pctChange(metrics.revenue, prev.revenue) : null,
        impressionsChangePct: prev ? pctChange(metrics.impressions, prev.impressions) : null,
      };
    });

  const prevPlacements = new Map(
    getPlacementBreakdownRange(
      db,
      previousPeriod.startDate,
      previousPeriod.endDate,
      domainId,
      placementId,
    ).map((row) => [row.placementId, row]),
  );
  const placements: PlacementPerformance[] = getPlacementBreakdownRange(
    db,
    period.startDate,
    period.endDate,
    domainId,
    placementId,
  ).map((row) => {
    const metrics = computeMetrics(row);
    const prev = prevPlacements.get(row.placementId);
    const hint = hints.get(row.domainTitle.toLowerCase());
    const slot = hint?.slotsByPlacement.get(row.placementId);
    return {
      placementId: row.placementId,
      placementTitle: row.title,
      domainId: row.domainId,
      domain: row.domainTitle || "Tidak diketahui",
      ...(slot ? { slot } : {}),
      ...metrics,
      revenueChangePct: prev ? pctChange(metrics.revenue, prev.revenue) : null,
      impressionsChangePct: prev ? pctChange(metrics.impressions, prev.impressions) : null,
    };
  });

  const countries: CountryPerformance[] = getCountryBreakdownRange(
    db,
    period.startDate,
    period.endDate,
    200,
    domainId,
    placementId,
  ).map((row) => {
    const metrics = computeMetrics(row);
    return {
      country: row.country,
      ...metrics,
      revenueSharePct: totals.revenue > 0 ? (metrics.revenue / totals.revenue) * 100 : 0,
      impressionsSharePct:
        totals.impressions > 0 ? (metrics.impressions / totals.impressions) * 100 : 0,
    };
  });

  const domainNames = new Map(listDomains(db).map((d) => [d.id, d.title] as const));
  const subIds: SubIdPerformance[] = getSubIdBreakdownRange(
    db,
    period.startDate,
    period.endDate,
    domainId,
    placementId,
  ).map((row) => {
    const metrics = computeMetrics(row);
    const domain =
      row.domainId !== null ? (domainNames.get(row.domainId) ?? `Domain #${row.domainId}`) : "Tidak diketahui";
    return {
      subId: row.subId,
      placementId: row.placementId,
      placementTitle: row.placementTitle,
      domainId: row.domainId,
      domain,
      ...metrics,
    };
  });

  const report: PortfolioReport = {
    period,
    previousPeriod,
    ...(domainId !== undefined ? { domainId } : {}),
    ...(placementId !== undefined ? { placementId } : {}),
    hasData,
    previousHasData,
    totals,
    previousTotals,
    changes,
    daily,
    sites,
    placements,
    countries,
    subIds,
    recommendations: [],
  };
  if (options.includeRecommendations !== false) {
    report.recommendations = buildRecommendations(report);
  }
  return report;
}
