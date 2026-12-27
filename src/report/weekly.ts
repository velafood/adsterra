import type { DatabaseSync } from "node:sqlite";
import {
  getCountryBreakdownRange,
  getPlacementBreakdownRange,
  getRangeTotals,
} from "../db/repository.js";
import { addDays, todayUtc } from "../util/dates.js";
import { computeMetrics, pctChange, type Metrics } from "./daily.js";

export interface WeeklyReportOptions {
  /** Last day of the 7-day window (UTC). Defaults to yesterday (UTC). */
  endDate?: string;
  alertThresholdPct?: number;
  topPlacements?: number;
  worstPlacements?: number;
  topCountries?: number;
  now?: Date;
}

export interface WeeklyPlacement {
  placementId: number;
  title: string;
  domainTitle: string;
  impressions: number;
  clicks: number;
  ctr: number;
  cpm: number;
  revenue: number;
}

export interface WeeklyCountry {
  country: string;
  impressions: number;
  clicks: number;
  ctr: number;
  cpm: number;
  revenue: number;
}

export interface WeeklyReport {
  startDate: string;
  endDate: string;
  hasData: boolean;
  totals: Metrics;
  previousWeek: { startDate: string; endDate: string; totals: Metrics } | null;
  changes: {
    revenueWowPct: number | null;
    impressionsWowPct: number | null;
  };
  alerts: string[];
  topPlacements: WeeklyPlacement[];
  worstPlacements: WeeklyPlacement[];
  topCountries: WeeklyCountry[];
}

/**
 * 7-day window ending at `endDate` (default yesterday UTC, i.e. Monday's run
 * covers the previous Monday..Sunday) compared with the 7 days before it.
 */
export function buildWeeklyReport(
  db: DatabaseSync,
  opts: WeeklyReportOptions = {},
): WeeklyReport {
  const now = opts.now ?? new Date();
  const endDate = opts.endDate ?? addDays(todayUtc(now), -1);
  const startDate = addDays(endDate, -6);
  const alertThresholdPct = opts.alertThresholdPct ?? 30;
  const topPlacementsN = opts.topPlacements ?? 5;
  const worstPlacementsN = opts.worstPlacements ?? 3;
  const topCountriesN = opts.topCountries ?? 5;

  const raw = getRangeTotals(db, startDate, endDate);
  const totals = computeMetrics(raw);
  const hasData = raw.impressions > 0 || raw.clicks > 0 || raw.revenue > 0;

  const prevStart = addDays(endDate, -13);
  const prevEnd = addDays(endDate, -7);
  const prevRaw = getRangeTotals(db, prevStart, prevEnd);
  const prevHasData = prevRaw.impressions > 0 || prevRaw.clicks > 0 || prevRaw.revenue > 0;
  const previousWeek = prevHasData
    ? { startDate: prevStart, endDate: prevEnd, totals: computeMetrics(prevRaw) }
    : null;

  const changes = {
    revenueWowPct: previousWeek
      ? pctChange(totals.revenue, previousWeek.totals.revenue)
      : null,
    impressionsWowPct: previousWeek
      ? pctChange(totals.impressions, previousWeek.totals.impressions)
      : null,
  };

  const alerts: string[] = [];
  if (!hasData) {
    alerts.push(`Tidak ada data statistik untuk ${startDate} s/d ${endDate} (UTC).`);
  } else if (previousWeek) {
    const check = (label: string, cur: number, base: number, pct: number | null, fmt: (n: number) => string): void => {
      if (pct === null || Math.abs(pct) < alertThresholdPct) return;
      const direction = pct > 0 ? "naik" : "turun";
      alerts.push(
        `${label} ${direction} ${Math.abs(pct).toFixed(1)}% dibanding minggu sebelumnya (${fmt(base)} → ${fmt(cur)})`,
      );
    };
    check("Revenue", totals.revenue, previousWeek.totals.revenue, changes.revenueWowPct, fmtUsd);
    check(
      "Impressions",
      totals.impressions,
      previousWeek.totals.impressions,
      changes.impressionsWowPct,
      fmtInt,
    );
  }

  const placements = getPlacementBreakdownRange(db, startDate, endDate).map((row) => {
    const m = computeMetrics(row);
    return {
      placementId: row.placementId,
      title: row.title,
      domainTitle: row.domainTitle,
      impressions: m.impressions,
      clicks: m.clicks,
      ctr: m.ctr,
      cpm: m.cpm,
      revenue: m.revenue,
    };
  });

  const topPlacements = placements.slice(0, Math.max(0, topPlacementsN));
  const worstPlacements = placements
    .filter((p) => p.impressions > 0)
    .slice()
    .sort((a, b) => a.revenue - b.revenue || a.placementId - b.placementId)
    .slice(0, Math.max(0, worstPlacementsN));

  const topCountries = getCountryBreakdownRange(db, startDate, endDate, Math.max(0, topCountriesN)).map(
    (row) => {
      const m = computeMetrics(row);
      return {
        country: row.country,
        impressions: m.impressions,
        clicks: m.clicks,
        ctr: m.ctr,
        cpm: m.cpm,
        revenue: m.revenue,
      };
    },
  );

  return {
    startDate,
    endDate,
    hasData,
    totals,
    previousWeek,
    changes,
    alerts,
    topPlacements,
    worstPlacements,
    topCountries,
  };
}

export function formatWeeklyReport(report: WeeklyReport): string {
  const lines: string[] = [];
  const { totals, changes, previousWeek } = report;

  lines.push(
    `📈 Laporan Mingguan Adsterra — ${report.startDate} s/d ${report.endDate} (UTC)`,
  );
  lines.push("");
  lines.push(
    `Revenue     : ${fmtUsd(totals.revenue)}  (${arrowPct(changes.revenueWowPct)} vs minggu sebelumnya)`,
  );
  lines.push(
    `Impressions : ${fmtInt(totals.impressions)}  (${arrowPct(changes.impressionsWowPct)} vs minggu sebelumnya)`,
  );
  lines.push(`Clicks      : ${fmtInt(totals.clicks)}  (CTR ${totals.ctr.toFixed(2)}%)`);
  lines.push(`CPM         : ${fmtUsd(totals.cpm)}`);

  if (previousWeek) {
    lines.push("");
    lines.push(
      `Minggu sebelumnya (${previousWeek.startDate} s/d ${previousWeek.endDate}): ${fmtUsd(previousWeek.totals.revenue)} | ${fmtInt(previousWeek.totals.impressions)} imp | CPM ${fmtUsd(previousWeek.totals.cpm)}`,
    );
  }

  lines.push("");
  if (report.alerts.length === 0) {
    lines.push("✅ Tidak ada anomali mingguan.");
  } else {
    lines.push("⚠️ Anomali:");
    for (const alert of report.alerts) lines.push(`- ${alert}`);
  }

  if (report.topPlacements.length > 0) {
    lines.push("");
    lines.push("🏆 Top placements (by revenue):");
    report.topPlacements.forEach((p, index) => {
      const domain = p.domainTitle ? ` (${p.domainTitle})` : "";
      lines.push(
        `${index + 1}. ${p.title}${domain} — ${fmtUsd(p.revenue)} | ${fmtInt(p.impressions)} imp | CTR ${p.ctr.toFixed(2)}% | CPM ${fmtUsd(p.cpm)}`,
      );
    });
  }

  if (report.worstPlacements.length > 0) {
    lines.push("");
    lines.push("🔻 Placement dengan revenue terendah:");
    report.worstPlacements.forEach((p, index) => {
      const domain = p.domainTitle ? ` (${p.domainTitle})` : "";
      lines.push(
        `${index + 1}. ${p.title}${domain} — ${fmtUsd(p.revenue)} | ${fmtInt(p.impressions)} imp | CPM ${fmtUsd(p.cpm)}`,
      );
    });
  }

  if (report.topCountries.length > 0) {
    lines.push("");
    lines.push("🌍 Top countries (by revenue):");
    report.topCountries.forEach((c, index) => {
      lines.push(
        `${index + 1}. ${c.country} — ${fmtUsd(c.revenue)} | ${fmtInt(c.impressions)} imp | CPM ${fmtUsd(c.cpm)}`,
      );
    });
  }

  return lines.join("\n");
}

function fmtUsd(value: number): string {
  return `$${value.toFixed(2)}`;
}

function fmtInt(value: number): string {
  return Math.round(value).toLocaleString("en-US");
}

function arrowPct(pct: number | null): string {
  if (pct === null) return "—";
  const rounded = pct.toFixed(1);
  if (pct > 0.05) return `▲ ${rounded}%`;
  if (pct < -0.05) return `▼ ${Math.abs(pct).toFixed(1)}%`;
  return "▬ 0.0%";
}
