import type { DatabaseSync } from "node:sqlite";
import { getDailyTotals, getPlacementBreakdown, getSubIdBreakdown } from "../db/repository.js";
import { addDays } from "../util/dates.js";

export interface Metrics {
  impressions: number;
  clicks: number;
  ctr: number;
  cpm: number;
  revenue: number;
}

export interface PlacementReport {
  placementId: number;
  title: string;
  domainTitle: string;
  impressions: number;
  clicks: number;
  ctr: number;
  cpm: number;
  revenue: number;
}

export interface SubIdReport {
  subId: string;
  placementId: number;
  placementTitle: string;
  impressions: number;
  clicks: number;
  ctr: number;
  cpm: number;
  revenue: number;
}

export interface DailyReport {
  date: string;
  hasData: boolean;
  totals: Metrics;
  previousDay: Metrics | null;
  trailingDays: number;
  trailingAverage: Metrics | null;
  changes: {
    revenueVsPreviousPct: number | null;
    revenueVsAveragePct: number | null;
    impressionsVsPreviousPct: number | null;
    impressionsVsAveragePct: number | null;
  };
  alerts: string[];
  topPlacements: PlacementReport[];
  topSubIds: SubIdReport[];
}

export interface BuildDailyReportOptions {
  /** Percentage move (vs previous day and vs trailing average) that triggers an alert. Default 30. */
  alertThresholdPct?: number;
  /** Number of top placements to include. Default 5. */
  topN?: number;
  /** Days used for the trailing average (days before `date`). Default 7. */
  trailingDays?: number;
}

export function computeMetrics(input: {
  impressions: number;
  clicks: number;
  revenue: number;
}): Metrics {
  const { impressions, clicks, revenue } = input;
  return {
    impressions,
    clicks,
    revenue,
    ctr: impressions > 0 ? (clicks / impressions) * 100 : 0,
    cpm: impressions > 0 ? (revenue / impressions) * 1000 : 0,
  };
}

/** Percent change from previous -> current. Returns null when previous is 0 or negative. */
export function pctChange(current: number, previous: number): number | null {
  if (!(previous > 0)) return null;
  return ((current - previous) / previous) * 100;
}

export function buildDailyReport(
  db: DatabaseSync,
  date: string,
  opts: BuildDailyReportOptions = {},
): DailyReport {
  const alertThresholdPct = opts.alertThresholdPct ?? 30;
  const topN = opts.topN ?? 5;
  const trailingDays = opts.trailingDays ?? 7;

  const today = getDailyTotals(db, date);
  const totals = computeMetrics(today);
  const hasData = today.impressions > 0 || today.clicks > 0 || today.revenue > 0;

  const prevRaw = getDailyTotals(db, addDays(date, -1));
  const previousDay =
    prevRaw.impressions > 0 || prevRaw.clicks > 0 || prevRaw.revenue > 0
      ? computeMetrics(prevRaw)
      : null;

  let trailingAverage: Metrics | null = null;
  if (trailingDays > 0) {
    let impressions = 0;
    let clicks = 0;
    let revenue = 0;
    for (let i = 1; i <= trailingDays; i += 1) {
      const day = getDailyTotals(db, addDays(date, -i));
      impressions += day.impressions;
      clicks += day.clicks;
      revenue += day.revenue;
    }
    if (impressions > 0 || clicks > 0 || revenue > 0) {
      trailingAverage = computeMetrics({
        impressions: impressions / trailingDays,
        clicks: clicks / trailingDays,
        revenue: revenue / trailingDays,
      });
    }
  }

  const changes = {
    revenueVsPreviousPct: previousDay ? pctChange(totals.revenue, previousDay.revenue) : null,
    revenueVsAveragePct: trailingAverage
      ? pctChange(totals.revenue, trailingAverage.revenue)
      : null,
    impressionsVsPreviousPct: previousDay
      ? pctChange(totals.impressions, previousDay.impressions)
      : null,
    impressionsVsAveragePct: trailingAverage
      ? pctChange(totals.impressions, trailingAverage.impressions)
      : null,
  };

  const alerts: string[] = [];
  if (!hasData) {
    alerts.push(`Tidak ada data statistik untuk ${date} (UTC).`);
  } else {
    const pushMove = (
      label: string,
      current: number,
      baseline: number,
      pct: number | null,
      baselineLabel: string,
      format: (n: number) => string,
    ): void => {
      if (pct === null || Math.abs(pct) < alertThresholdPct) return;
      const direction = pct > 0 ? "naik" : "turun";
      alerts.push(
        `${label} ${direction} ${Math.abs(pct).toFixed(1)}% ${baselineLabel} (${format(baseline)} → ${format(current)})`,
      );
    };
    if (previousDay) {
      pushMove(
        "Revenue",
        totals.revenue,
        previousDay.revenue,
        changes.revenueVsPreviousPct,
        "dibanding kemarin",
        fmtUsd,
      );
      pushMove(
        "Impressions",
        totals.impressions,
        previousDay.impressions,
        changes.impressionsVsPreviousPct,
        "dibanding kemarin",
        fmtInt,
      );
    }
    if (trailingAverage) {
      pushMove(
        "Revenue",
        totals.revenue,
        trailingAverage.revenue,
        changes.revenueVsAveragePct,
        `dibanding rata-rata ${trailingDays} hari`,
        fmtUsd,
      );
      pushMove(
        "Impressions",
        totals.impressions,
        trailingAverage.impressions,
        changes.impressionsVsAveragePct,
        `dibanding rata-rata ${trailingDays} hari`,
        fmtInt,
      );
    }
  }

  const topPlacements = getPlacementBreakdown(db, date)
    .slice(0, Math.max(0, topN))
    .map((row) => {
      const metrics = computeMetrics(row);
      return {
        placementId: row.placementId,
        title: row.title,
        domainTitle: row.domainTitle,
        impressions: metrics.impressions,
        clicks: metrics.clicks,
        ctr: metrics.ctr,
        cpm: metrics.cpm,
        revenue: metrics.revenue,
      };
    });

  const topSubIds = getSubIdBreakdown(db, date, Math.max(0, topN)).map((row) => {
    const metrics = computeMetrics(row);
    return {
      subId: row.subId,
      placementId: row.placementId,
      placementTitle: row.placementTitle,
      impressions: metrics.impressions,
      clicks: metrics.clicks,
      ctr: metrics.ctr,
      cpm: metrics.cpm,
      revenue: metrics.revenue,
    };
  });

  return {
    date,
    hasData,
    totals,
    previousDay,
    trailingDays,
    trailingAverage,
    changes,
    alerts,
    topPlacements,
    topSubIds,
  };
}

export function formatDailyReport(report: DailyReport): string {
  const lines: string[] = [];
  const { totals, changes, previousDay } = report;

  lines.push(`📊 Laporan Harian Adsterra — ${report.date} (UTC)`);
  lines.push("");
  lines.push(`Revenue     : ${fmtUsd(totals.revenue)}  (${arrowPct(changes.revenueVsPreviousPct)} vs kemarin)`);
  lines.push(`Impressions : ${fmtInt(totals.impressions)}  (${arrowPct(changes.impressionsVsPreviousPct)} vs kemarin)`);
  lines.push(`Clicks      : ${fmtInt(totals.clicks)}  (CTR ${totals.ctr.toFixed(2)}%)`);
  lines.push(`CPM         : ${fmtUsd(totals.cpm)}`);

  if (previousDay) {
    lines.push("");
    lines.push(
      `Kemarin     : ${fmtUsd(previousDay.revenue)} | ${fmtInt(previousDay.impressions)} imp | CTR ${previousDay.ctr.toFixed(2)}% | CPM ${fmtUsd(previousDay.cpm)}`,
    );
  }
  if (report.trailingAverage) {
    const avg = report.trailingAverage;
    lines.push(
      `Rata-rata ${report.trailingDays} hari: ${fmtUsd(avg.revenue)}/hari | ${fmtInt(avg.impressions)} imp/hari`,
    );
  }

  lines.push("");
  if (report.alerts.length === 0) {
    lines.push("✅ Tidak ada anomali.");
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

  if (report.topSubIds.length > 0) {
    lines.push("");
    lines.push("🔖 Top placement_sub_id:");
    report.topSubIds.forEach((s, index) => {
      lines.push(
        `${index + 1}. ${s.subId} (${s.placementTitle}) — ${fmtUsd(s.revenue)} | ${fmtInt(s.impressions)} imp | CPM ${fmtUsd(s.cpm)}`,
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
