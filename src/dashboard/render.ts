import type { DeploymentRecord } from "../db/repository.js";
import type { PortfolioReport, DailyPoint, Period } from "../analytics/portfolio.js";
import type { Recommendation, RecommendationPriority } from "../analytics/recommendations.js";
import { pctChange } from "../report/daily.js";
import { escapeHtml as esc } from "../site/html.js";

const DASHBOARD_CSS = `
:root { color-scheme: light dark; --bg:#f6f8fb; --card:#ffffff; --fg:#17202a; --muted:#5b6774; --border:#e1e7ee; --accent:#0f6fff; --good:#0a8a4a; --bad:#d23c3c; --warn:#b26a00; --chip:#eef3f9; }
@media (prefers-color-scheme: dark) { :root { --bg:#0d1117; --card:#161b22; --fg:#e6edf3; --muted:#93a1b1; --border:#26303a; --accent:#5aa2ff; --good:#3fb950; --bad:#f85149; --warn:#d29922; --chip:#1f2730; } }
* { box-sizing: border-box; }
body { margin:0; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; background:var(--bg); color:var(--fg); line-height:1.5; }
a { color:var(--accent); text-decoration:none; }
a:hover { text-decoration:underline; }
.topbar { display:flex; flex-wrap:wrap; align-items:center; gap:1rem; padding:.8rem 1.25rem; background:var(--card); border-bottom:1px solid var(--border); }
.topbar .brand { font-weight:700; color:var(--fg); }
.topbar nav { display:flex; gap:.9rem; flex-wrap:wrap; }
.topbar nav a { padding:.25rem .55rem; border-radius:6px; color:var(--muted); }
.topbar nav a.active { background:var(--chip); color:var(--fg); font-weight:600; }
main { max-width:1180px; margin:0 auto; padding:1.25rem; }
h1 { margin:.2rem 0 .35rem; font-size:1.5rem; }
h2 { margin:1.6rem 0 .6rem; font-size:1.1rem; }
.page-head { display:flex; flex-wrap:wrap; justify-content:space-between; align-items:flex-end; gap:.75rem; margin-bottom:1rem; }
.period { color:var(--muted); font-size:.9rem; }
.range-links { display:flex; flex-wrap:wrap; gap:.4rem; align-items:center; font-size:.85rem; color:var(--muted); }
.range-links a { padding:.2rem .55rem; border:1px solid var(--border); border-radius:999px; color:var(--muted); }
.range-links a.active { background:var(--accent); border-color:var(--accent); color:#fff; }
.kpis { display:grid; grid-template-columns:repeat(auto-fit, minmax(160px, 1fr)); gap:.75rem; margin:1rem 0 1.25rem; }
.kpi { background:var(--card); border:1px solid var(--border); border-radius:10px; padding:.85rem 1rem; }
.kpi-label { color:var(--muted); font-size:.8rem; text-transform:uppercase; letter-spacing:.03em; }
.kpi-value { font-size:1.45rem; font-weight:700; margin:.15rem 0; }
.kpi-change { font-size:.82rem; color:var(--muted); }
.kpi-change.good { color:var(--good); } .kpi-change.bad { color:var(--bad); }
.panel { background:var(--card); border:1px solid var(--border); border-radius:10px; padding:1rem; margin-bottom:1rem; }
.chart { margin:0; } .chart figcaption { font-weight:600; margin-bottom:.4rem; }
.chart svg { width:100%; height:auto; display:block; }
.chart .bar { fill:var(--accent); } .chart .grid { stroke:var(--border); stroke-width:1; }
.chart text { fill:var(--muted); font-size:10px; }
.table-wrap { overflow-x:auto; }
table { width:100%; border-collapse:collapse; font-size:.9rem; }
th, td { text-align:left; padding:.45rem .5rem; border-bottom:1px solid var(--border); white-space:nowrap; }
th { color:var(--muted); font-weight:600; font-size:.8rem; text-transform:uppercase; letter-spacing:.02em; }
td.num, th.num { text-align:right; font-variant-numeric:tabular-nums; }
tr:last-child td { border-bottom:none; }
.badge { display:inline-block; padding:.05rem .5rem; border-radius:999px; font-size:.75rem; font-weight:600; background:var(--chip); color:var(--muted); }
.badge-active, .badge-passed { color:var(--good); } .badge-pending_approval, .badge-warning, .badge-medium { color:var(--warn); }
.badge-failed, .badge-critical, .badge-high { color:var(--bad); } .badge-low, .badge-info { color:var(--muted); }
.recs { list-style:none; padding:0; margin:0; display:grid; gap:.6rem; }
.rec { border:1px solid var(--border); border-left:4px solid var(--muted); border-radius:8px; padding:.65rem .8rem; }
.rec-high { border-left-color:var(--bad); } .rec-medium { border-left-color:var(--warn); } .rec-low { border-left-color:var(--muted); }
.rec h3 { margin:.3rem 0 .15rem; font-size:.98rem; } .rec p { margin:.1rem 0 0; color:var(--muted); font-size:.88rem; }
.rec-head { display:flex; gap:.45rem; align-items:center; }
.rec-cat { font-size:.75rem; color:var(--muted); text-transform:uppercase; letter-spacing:.03em; }
.grid-2 { display:grid; grid-template-columns:repeat(auto-fit, minmax(340px, 1fr)); gap:1rem; }
.empty, .notice { color:var(--muted); font-size:.9rem; }
.notice { background:var(--chip); padding:.7rem .9rem; border-radius:8px; }
.footer { color:var(--muted); font-size:.8rem; margin:2rem 0 1rem; text-align:center; }
.change-good { color:var(--good); } .change-bad { color:var(--bad); } .change-flat { color:var(--muted); }
`;

export type DashboardNav = "overview" | "sites" | "deployments";

export function dashboardLayout(opts: {
  title: string;
  active: DashboardNav;
  body: string;
  generatedAt?: string;
}): string {
  const navItem = (key: DashboardNav, href: string, label: string): string =>
    `<a class="${opts.active === key ? "active" : ""}" href="${href}">${label}</a>`;
  return `<!doctype html>
<html lang="id">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(opts.title)} · Adsterra Dashboard</title>
  <style>${DASHBOARD_CSS}</style>
</head>
<body>
  <header class="topbar">
    <a class="brand" href="/">📊 Adsterra Publisher</a>
    <nav>
      ${navItem("overview", "/", "Overview")}
      ${navItem("sites", "/sites", "Sites")}
      ${navItem("deployments", "/deployments", "Deployments")}
    </nav>
  </header>
  <main>
${opts.body}
    <p class="footer">Data UTC · ${esc(opts.generatedAt ?? new Date().toISOString())}</p>
  </main>
</body>
</html>
`;
}

export function rangeLinks(days: number | undefined, basePath = "/"): string {
  const options = [7, 14, 30, 90];
  const links = options
    .map(
      (option) =>
        `<a class="${days === option ? "active" : ""}" href="${esc(basePath)}?days=${option}">${option} hari</a>`,
    )
    .join("");
  return `<div class="range-links">Rentang: ${links}</div>`;
}

export function periodLabel(period: Period): string {
  return `${period.startDate} s/d ${period.endDate} (UTC) · ${period.days} hari`;
}

function fmtUsd(value: number): string {
  return `$${value.toFixed(2)}`;
}

function fmtInt(value: number): string {
  return Math.round(value).toLocaleString("en-US");
}

function fmtPct(value: number): string {
  return `${value.toFixed(2)}%`;
}

function changeCell(pct: number | null): string {
  if (pct === null) return `<span class="change-flat">—</span>`;
  const cls = pct > 0.05 ? "change-good" : pct < -0.05 ? "change-bad" : "change-flat";
  const arrow = pct > 0.05 ? "▲" : pct < -0.05 ? "▼" : "▬";
  return `<span class="${cls}">${arrow} ${Math.abs(pct).toFixed(1)}%</span>`;
}

function statusBadge(status: string | undefined | null, fallback = "—"): string {
  if (!status) return `<span class="badge">${esc(fallback)}</span>`;
  return `<span class="badge badge-${esc(status)}">${esc(status)}</span>`;
}

function kpiCard(label: string, value: string, changePct: number | null): string {
  const cls =
    changePct === null ? "" : changePct > 0.05 ? "good" : changePct < -0.05 ? "bad" : "";
  const change =
    changePct === null
      ? "— vs periode sebelumnya"
      : `${changePct > 0.05 ? "▲" : changePct < -0.05 ? "▼" : "▬"} ${Math.abs(changePct).toFixed(1)}% vs periode sebelumnya`;
  return `<div class="kpi"><div class="kpi-label">${esc(label)}</div><div class="kpi-value">${esc(value)}</div><div class="kpi-change ${cls}">${esc(change)}</div></div>`;
}

export function renderKpis(report: PortfolioReport): string {
  const { totals, previousTotals } = report;
  const ctrPct = previousTotals ? pctChange(totals.ctr, previousTotals.ctr) : null;
  return `<section class="kpis" aria-label="Ringkasan metrik">
    ${kpiCard("Revenue", fmtUsd(totals.revenue), report.changes.revenuePct)}
    ${kpiCard("Impressions", fmtInt(totals.impressions), report.changes.impressionsPct)}
    ${kpiCard("Clicks", fmtInt(totals.clicks), report.changes.clicksPct)}
    ${kpiCard("CTR", fmtPct(totals.ctr), ctrPct)}
    ${kpiCard("CPM", fmtUsd(totals.cpm), report.changes.cpmPct)}
  </section>`;
}

/** Inline SVG bar chart for daily revenue (no client-side JS). */
export function renderTrendChart(daily: DailyPoint[]): string {
  const heading = `<figcaption>Revenue harian (USD)</figcaption>`;
  if (daily.length === 0) {
    return `<figure class="chart">${heading}<p class="empty">Belum ada data.</p></figure>`;
  }
  const max = Math.max(...daily.map((point) => point.revenue), 0);
  if (max <= 0) {
    return `<figure class="chart">${heading}<p class="empty">Belum ada revenue pada rentang ini.</p></figure>`;
  }
  const width = 760;
  const height = 220;
  const padLeft = 52;
  const padRight = 12;
  const padTop = 14;
  const padBottom = 28;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;
  const slotW = plotW / daily.length;
  const gap = daily.length > 60 ? 0.5 : 2;
  const barW = Math.max(1, slotW - gap);

  const bars = daily
    .map((point, index) => {
      const barHeight = (point.revenue / max) * plotH;
      const x = padLeft + index * slotW + gap / 2;
      const y = padTop + plotH - barHeight;
      return `<rect class="bar" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${barHeight.toFixed(1)}" rx="1.5"><title>${esc(point.date)}: ${fmtUsd(point.revenue)} (${fmtInt(point.impressions)} imp)</title></rect>`;
    })
    .join("");

  const gridLines = [0, 0.5, 1]
    .map((fraction) => {
      const y = padTop + plotH - fraction * plotH;
      return `<line class="grid" x1="${padLeft}" y1="${y.toFixed(1)}" x2="${width - padRight}" y2="${y.toFixed(1)}"></line><text x="${padLeft - 6}" y="${(y + 3).toFixed(1)}" text-anchor="end">${fmtUsd(max * fraction)}</text>`;
    })
    .join("");

  const labelIndexes = new Set<number>([0, Math.floor((daily.length - 1) / 2), daily.length - 1]);
  const xLabels = [...labelIndexes]
    .sort((a, b) => a - b)
    .map((index) => {
      const point = daily[index]!;
      const x = padLeft + index * slotW + slotW / 2;
      return `<text x="${x.toFixed(1)}" y="${height - 8}" text-anchor="middle">${esc(point.date.slice(5))}</text>`;
    })
    .join("");

  return `<figure class="chart">${heading}<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Grafik revenue harian">${gridLines}${bars}${xLabels}</svg></figure>`;
}

export function renderRecommendations(recommendations: Recommendation[]): string {
  if (recommendations.length === 0) {
    return `<p class="empty">Tidak ada rekomendasi untuk rentang ini.</p>`;
  }
  const priorityLabel: Record<RecommendationPriority, string> = {
    high: "PRIORITAS TINGGI",
    medium: "PRIORITAS SEDANG",
    low: "INFO",
  };
  const items = recommendations
    .map(
      (rec) => `<li class="rec rec-${esc(rec.priority)}">
        <div class="rec-head"><span class="badge badge-${esc(rec.priority)}">${priorityLabel[rec.priority]}</span><span class="rec-cat">${esc(rec.category)}</span></div>
        <h3>${esc(rec.title)}</h3>
        <p>${esc(rec.detail)}</p>
      </li>`,
    )
    .join("");
  return `<ul class="recs">${items}</ul>`;
}

export function renderSiteTable(sites: PortfolioReport["sites"]): string {
  if (sites.length === 0) return `<p class="empty">Belum ada data situs pada rentang ini.</p>`;
  const rows = sites
    .map(
      (site) => `<tr>
        <td><a href="/sites/${encodeURIComponent(site.domain)}">${esc(site.domain)}</a></td>
        <td>${statusBadge(site.siteStatus, "-")}</td>
        <td class="num">${fmtUsd(site.revenue)}</td>
        <td class="num">${changeCell(site.revenueChangePct)}</td>
        <td class="num">${fmtInt(site.impressions)}</td>
        <td class="num">${fmtUsd(site.cpm)}</td>
        <td class="num">${fmtPct(site.ctr)}</td>
      </tr>`,
    )
    .join("");
  return `<div class="table-wrap"><table>
    <thead><tr><th>Domain</th><th>Status</th><th class="num">Revenue</th><th class="num">Δ Revenue</th><th class="num">Impressions</th><th class="num">CPM</th><th class="num">CTR</th></tr></thead>
    <tbody>${rows}</tbody>
  </table></div>`;
}

export function renderPlacementTable(
  placements: PortfolioReport["placements"],
  opts: { showDomain?: boolean } = {},
): string {
  if (placements.length === 0) return `<p class="empty">Belum ada data placement pada rentang ini.</p>`;
  const showDomain = opts.showDomain !== false;
  const rows = placements
    .map(
      (placement) => `<tr>
        <td>${esc(placement.placementTitle)}</td>
        ${showDomain ? `<td>${esc(placement.domain)}</td>` : ""}
        <td>${esc(placement.slot ?? "-")}</td>
        <td class="num">${fmtUsd(placement.revenue)}</td>
        <td class="num">${changeCell(placement.revenueChangePct)}</td>
        <td class="num">${fmtInt(placement.impressions)}</td>
        <td class="num">${fmtUsd(placement.cpm)}</td>
        <td class="num">${fmtPct(placement.ctr)}</td>
      </tr>`,
    )
    .join("");
  return `<div class="table-wrap"><table>
    <thead><tr><th>Placement</th>${showDomain ? "<th>Domain</th>" : ""}<th>Slot</th><th class="num">Revenue</th><th class="num">Δ Revenue</th><th class="num">Impressions</th><th class="num">CPM</th><th class="num">CTR</th></tr></thead>
    <tbody>${rows}</tbody>
  </table></div>`;
}

export function renderCountryTable(countries: PortfolioReport["countries"]): string {
  if (countries.length === 0) return `<p class="empty">Belum ada data negara pada rentang ini.</p>`;
  const rows = countries
    .map(
      (country) => `<tr>
        <td>${esc(country.country)}</td>
        <td class="num">${fmtUsd(country.revenue)}</td>
        <td class="num">${country.revenueSharePct.toFixed(1)}%</td>
        <td class="num">${fmtInt(country.impressions)}</td>
        <td class="num">${fmtUsd(country.cpm)}</td>
        <td class="num">${fmtPct(country.ctr)}</td>
      </tr>`,
    )
    .join("");
  return `<div class="table-wrap"><table>
    <thead><tr><th>Negara</th><th class="num">Revenue</th><th class="num">Share</th><th class="num">Impressions</th><th class="num">CPM</th><th class="num">CTR</th></tr></thead>
    <tbody>${rows}</tbody>
  </table></div>`;
}

export function renderSubIdTable(subIds: PortfolioReport["subIds"]): string {
  if (subIds.length === 0) {
    return `<p class="empty">Belum ada data placement_sub_id. Jalankan <code>sync subids</code> setelah traffic SmartLink memakai parameter <code>placement_sub_id</code>.</p>`;
  }
  const rows = subIds
    .map(
      (sub) => `<tr>
        <td>${esc(sub.subId)}</td>
        <td>${esc(sub.placementTitle)}</td>
        <td>${esc(sub.domain)}</td>
        <td class="num">${fmtUsd(sub.revenue)}</td>
        <td class="num">${fmtInt(sub.impressions)}</td>
        <td class="num">${fmtUsd(sub.cpm)}</td>
        <td class="num">${fmtPct(sub.ctr)}</td>
      </tr>`,
    )
    .join("");
  return `<div class="table-wrap"><table>
    <thead><tr><th>placement_sub_id</th><th>Placement</th><th>Domain</th><th class="num">Revenue</th><th class="num">Impressions</th><th class="num">CPM</th><th class="num">CTR</th></tr></thead>
    <tbody>${rows}</tbody>
  </table></div>`;
}

export function renderOverviewPage(
  report: PortfolioReport,
  opts: { days?: number; generatedAt?: string } = {},
): string {
  const body = `
    <div class="page-head">
      <div>
        <h1>Portfolio Overview</h1>
        <div class="period">${esc(periodLabel(report.period))} · pembanding: ${esc(report.previousPeriod.startDate)} s/d ${esc(report.previousPeriod.endDate)}</div>
      </div>
      ${rangeLinks(opts.days)}
    </div>
    ${report.hasData ? "" : `<p class="notice">Belum ada data statistik pada rentang ini. Jalankan <code>sync stats</code> terlebih dahulu.</p>`}
    ${renderKpis(report)}
    <div class="panel">
      ${renderTrendChart(report.daily)}
    </div>
    <h2>Rekomendasi Optimasi</h2>
    <div class="panel">${renderRecommendations(report.recommendations)}</div>
    <h2>Situs</h2>
    <div class="panel">${renderSiteTable(report.sites)}</div>
    <div class="grid-2">
      <div>
        <h2>Negara Teratas</h2>
        <div class="panel">${renderCountryTable(report.countries.slice(0, 10))}</div>
      </div>
      <div>
        <h2>Placement Teratas</h2>
        <div class="panel">${renderPlacementTable(report.placements.slice(0, 10))}</div>
      </div>
    </div>
    <h2>Placement Sub ID</h2>
    <div class="panel">${renderSubIdTable(report.subIds.slice(0, 10))}</div>
  `;
  return dashboardLayout({
    title: "Portfolio Overview",
    active: "overview",
    body,
    ...(opts.generatedAt !== undefined ? { generatedAt: opts.generatedAt } : {}),
  });
}

export interface SiteListRow {
  domain: string;
  domainId: number | null;
  siteStatus?: string;
  revenue: number;
  impressions: number;
  cpm: number;
  ctr: number;
  revenueChangePct: number | null;
  lastDeploymentAt?: string;
  lastDeploymentOk?: boolean;
}

export function renderSitesPage(
  report: PortfolioReport,
  rows: SiteListRow[],
  opts: { days?: number; generatedAt?: string } = {},
): string {
  const tableRows = rows
    .map((row) => {
      const deployment =
        row.lastDeploymentAt === undefined
          ? `<span class="change-flat">—</span>`
          : `<span class="badge badge-${row.lastDeploymentOk ? "passed" : "failed"}">${row.lastDeploymentOk ? "✅ passed" : "❌ failed"}</span> <span class="empty">${esc(row.lastDeploymentAt.slice(0, 16).replace("T", " "))}</span>`;
      return `<tr>
        <td><a href="/sites/${encodeURIComponent(row.domain)}">${esc(row.domain)}</a></td>
        <td>${statusBadge(row.siteStatus, "-")}</td>
        <td class="num">${row.domainId ?? "-"}</td>
        <td class="num">${fmtUsd(row.revenue)}</td>
        <td class="num">${changeCell(row.revenueChangePct)}</td>
        <td class="num">${fmtInt(row.impressions)}</td>
        <td class="num">${fmtUsd(row.cpm)}</td>
        <td>${deployment}</td>
      </tr>`;
    })
    .join("");
  const body = `
    <div class="page-head">
      <div>
        <h1>Sites</h1>
        <div class="period">${esc(periodLabel(report.period))} · semua situs di akun + folder <code>sites/</code></div>
      </div>
      ${rangeLinks(opts.days)}
    </div>
    <div class="panel">
      ${
        rows.length === 0
          ? `<p class="empty">Belum ada situs.</p>`
          : `<div class="table-wrap"><table>
              <thead><tr><th>Domain</th><th>Status</th><th class="num">Domain ID</th><th class="num">Revenue</th><th class="num">Δ Revenue</th><th class="num">Impressions</th><th class="num">CPM</th><th>Verifikasi Deploy Terakhir</th></tr></thead>
              <tbody>${tableRows}</tbody>
            </table></div>`
      }
    </div>
  `;
  return dashboardLayout({
    title: "Sites",
    active: "sites",
    body,
    ...(opts.generatedAt !== undefined ? { generatedAt: opts.generatedAt } : {}),
  });
}

export function renderSiteDetailPage(opts: {
  domain: string;
  report: PortfolioReport;
  deployment?: DeploymentRecord | null;
  siteStatus?: string;
  days?: number;
  generatedAt?: string;
}): string {
  const { report, deployment } = opts;
  const deploymentBlock = deployment
    ? `<div class="panel">
        <span class="badge badge-${deployment.ok ? "passed" : "failed"}">${deployment.ok ? "✅ passed" : "❌ failed"}</span>
        <span class="empty"> ${esc(deployment.checkedAt)} · ${deployment.pagesChecked} halaman · ${deployment.placementsFound}/${deployment.placementsExpected} placement · ${esc(deployment.targetUrl)}</span>
        ${
          deployment.issues.length > 0
            ? `<ul>${deployment.issues.slice(0, 8).map((issue) => `<li>${esc(issue)}</li>`).join("")}</ul>`
            : ""
        }
      </div>`
    : `<p class="empty">Belum ada riwayat verifikasi deploy untuk domain ini.</p>`;
  const body = `
    <div class="page-head">
      <div>
        <p class="period"><a href="/sites">← Semua situs</a></p>
        <h1>${esc(opts.domain)} ${statusBadge(opts.siteStatus ?? report.sites[0]?.siteStatus, "-")}</h1>
        <div class="period">${esc(periodLabel(report.period))} · pembanding: ${esc(report.previousPeriod.startDate)} s/d ${esc(report.previousPeriod.endDate)}</div>
      </div>
      ${rangeLinks(opts.days, `/sites/${encodeURIComponent(opts.domain)}`)}
    </div>
    ${renderKpis(report)}
    <div class="panel">${renderTrendChart(report.daily)}</div>
    <h2>Rekomendasi</h2>
    <div class="panel">${renderRecommendations(report.recommendations)}</div>
    <h2>Placements</h2>
    <div class="panel">${renderPlacementTable(report.placements, { showDomain: false })}</div>
    <div class="grid-2">
      <div>
        <h2>Negara</h2>
        <div class="panel">${renderCountryTable(report.countries.slice(0, 10))}</div>
      </div>
      <div>
        <h2>Placement Sub ID</h2>
        <div class="panel">${renderSubIdTable(report.subIds.slice(0, 10))}</div>
      </div>
    </div>
    <h2>Verifikasi Deploy Terakhir</h2>
    ${deploymentBlock}
  `;
  return dashboardLayout({
    title: opts.domain,
    active: "sites",
    body,
    ...(opts.generatedAt !== undefined ? { generatedAt: opts.generatedAt } : {}),
  });
}

export function renderDeploymentsPage(
  rows: DeploymentRecord[],
  opts: { generatedAt?: string } = {},
): string {
  const tableRows = rows
    .map(
      (row) => `<tr>
        <td>${esc(row.checkedAt.slice(0, 19).replace("T", " "))}</td>
        <td><a href="/sites/${encodeURIComponent(row.siteDomain)}">${esc(row.siteDomain)}</a></td>
        <td><span class="badge badge-${row.ok ? "passed" : "failed"}">${row.ok ? "✅ passed" : "❌ failed"}</span></td>
        <td class="num">${row.pagesChecked}</td>
        <td class="num">${row.placementsFound}/${row.placementsExpected}</td>
        <td class="empty">${esc(row.targetUrl)}</td>
        <td class="empty">${esc(row.issues.slice(0, 2).join("; "))}</td>
      </tr>`,
    )
    .join("");
  const body = `
    <h1>Deployments</h1>
    <p class="period">Riwayat verifikasi deploy (tabel <code>deployments</code>), terbaru di atas.</p>
    <div class="panel">
      ${
        rows.length === 0
          ? `<p class="empty">Belum ada riwayat verifikasi. Jalankan <code>site verify --local</code> atau tunggu job <code>verify-sites</code>.</p>`
          : `<div class="table-wrap"><table>
              <thead><tr><th>Waktu (UTC)</th><th>Domain</th><th>Status</th><th class="num">Halaman</th><th class="num">Placement</th><th>Target</th><th>Issues</th></tr></thead>
              <tbody>${tableRows}</tbody>
            </table></div>`
      }
    </div>
  `;
  return dashboardLayout({
    title: "Deployments",
    active: "deployments",
    body,
    ...(opts.generatedAt !== undefined ? { generatedAt: opts.generatedAt } : {}),
  });
}

export function renderMessagePage(title: string, message: string): string {
  return dashboardLayout({
    title,
    active: "overview",
    body: `<h1>${esc(title)}</h1><p class="notice">${esc(message)}</p><p><a href="/">← Kembali ke overview</a></p>`,
  });
}
