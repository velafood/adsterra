import type { PortfolioReport } from "./portfolio.js";

function fmtInt(value: number): string {
  return Math.round(value).toLocaleString("en-US");
}

function fmtChange(pct: number | null): string {
  if (pct === null) return "—";
  const arrow = pct > 0.05 ? "▲" : pct < -0.05 ? "▼" : "▬";
  return `${arrow} ${Math.abs(pct).toFixed(1)}%`;
}

/** Plain-text portfolio report (CLI output, Telegram-ready). */
export function formatPortfolioReport(
  report: PortfolioReport,
  opts: { topN?: number } = {},
): string {
  const topN = opts.topN ?? 5;
  const lines: string[] = [];
  lines.push(
    `📊 Laporan Portofolio Adsterra — ${report.period.startDate} s/d ${report.period.endDate} (UTC)`,
  );
  lines.push(
    `Pembanding: ${report.previousPeriod.startDate} s/d ${report.previousPeriod.endDate}`,
  );
  if (!report.hasData) {
    lines.push("", "Belum ada data statistik pada rentang ini.");
    return lines.join("\n");
  }
  const { totals, changes } = report;
  lines.push("");
  lines.push(
    `Revenue     : $${totals.revenue.toFixed(2)}  (${fmtChange(changes.revenuePct)} vs periode sebelumnya)`,
  );
  lines.push(`Impressions : ${fmtInt(totals.impressions)}  (${fmtChange(changes.impressionsPct)})`);
  lines.push(`Clicks      : ${fmtInt(totals.clicks)}  (CTR ${totals.ctr.toFixed(2)}%)`);
  lines.push(`CPM         : $${totals.cpm.toFixed(2)}  (${fmtChange(changes.cpmPct)})`);

  if (report.sites.length > 0) {
    lines.push("", "🏠 Situs:");
    for (const site of report.sites.slice(0, topN)) {
      lines.push(
        `  - ${site.domain}${site.siteStatus ? ` [${site.siteStatus}]` : ""}: $${site.revenue.toFixed(2)} | ${fmtInt(site.impressions)} imp | CPM $${site.cpm.toFixed(2)} | ${fmtChange(site.revenueChangePct)}`,
      );
    }
  }
  if (report.countries.length > 0) {
    lines.push("", "🌍 Negara (by revenue):");
    for (const country of report.countries.slice(0, topN)) {
      lines.push(
        `  - ${country.country}: $${country.revenue.toFixed(2)} (${country.revenueSharePct.toFixed(1)}%) | ${fmtInt(country.impressions)} imp | CPM $${country.cpm.toFixed(2)} | share imp ${country.impressionsSharePct.toFixed(1)}%`,
      );
    }
  }
  if (report.placements.length > 0) {
    lines.push("", "🏆 Placement (by revenue):");
    for (const placement of report.placements.slice(0, topN)) {
      lines.push(
        `  - ${placement.placementTitle} (${placement.domain}${placement.slot ? `, ${placement.slot}` : ""}): $${placement.revenue.toFixed(2)} | ${fmtInt(placement.impressions)} imp | CPM $${placement.cpm.toFixed(2)} | CTR ${placement.ctr.toFixed(2)}% | ${fmtChange(placement.revenueChangePct)}`,
      );
    }
  }
  if (report.subIds.length > 0) {
    lines.push("", "🔖 Top placement_sub_id:");
    for (const sub of report.subIds.slice(0, topN)) {
      lines.push(
        `  - ${sub.subId} @ ${sub.placementTitle} (${sub.domain}): $${sub.revenue.toFixed(2)} | ${fmtInt(sub.impressions)} imp | CPM $${sub.cpm.toFixed(2)}`,
      );
    }
  }

  lines.push("", `💡 Rekomendasi (${report.recommendations.length}):`);
  if (report.recommendations.length === 0) {
    lines.push("  Tidak ada rekomendasi.");
  } else {
    report.recommendations.forEach((rec, index) => {
      lines.push(`  ${index + 1}. [${rec.priority.toUpperCase()}] ${rec.title} — ${rec.detail}`);
    });
  }
  return lines.join("\n");
}
