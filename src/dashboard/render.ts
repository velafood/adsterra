import type {
  AlertSentRecord,
  ApiCallLogRow,
  DeploymentRecord,
  InventoryChangeRow,
} from "../db/repository.js";
import {
  forecastRevenue,
  type PortfolioReport,
  type DailyPoint,
  type Period,
} from "../analytics/portfolio.js";
import type { Recommendation, RecommendationPriority } from "../analytics/recommendations.js";
import { pctChange } from "../report/daily.js";
import { escapeHtml as esc } from "../site/html.js";
import type {
  BackupStatus,
  DashboardRuntimeInfo,
  OperationsStatusSnapshot,
  RevenueTargetStatus,
  SiteReadinessRow,
} from "./ops.js";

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
.range-controls { display:flex; flex-direction:column; align-items:flex-end; gap:.4rem; }
.range-form { display:flex; flex-wrap:wrap; gap:.4rem; align-items:center; font-size:.85rem; color:var(--muted); }
.range-form label { display:flex; align-items:center; gap:.25rem; }
.range-form input[type="date"] { background:var(--card); color:var(--fg); border:1px solid var(--border); border-radius:6px; padding:.2rem .4rem; font:inherit; }
.range-form button { background:var(--accent); color:#fff; border:1px solid var(--accent); border-radius:6px; padding:.22rem .65rem; font:inherit; cursor:pointer; }
.badge-ok, .badge-ready, .badge-success { color:var(--good); }
.badge-missing, .badge-invalid, .badge-unset, .badge-error, .badge-expired { color:var(--bad); }
.badge-never { color:var(--muted); }
.login-form { max-width:380px; display:grid; gap:.75rem; }
.login-form label { display:grid; gap:.25rem; font-size:.85rem; color:var(--muted); }
.login-form input { background:var(--card); color:var(--fg); border:1px solid var(--border); border-radius:6px; padding:.45rem .55rem; font:inherit; }
.login-form button { background:var(--accent); color:#fff; border:1px solid var(--accent); border-radius:6px; padding:.5rem .75rem; font:inherit; cursor:pointer; justify-self:start; }
.checks { list-style:none; padding:0; margin:.45rem 0; display:flex; flex-wrap:wrap; gap:.3rem; }
.check { font-size:.75rem; padding:.08rem .45rem; border-radius:999px; border:1px solid var(--border); }
.check-ok { color:var(--good); } .check-fail { color:var(--bad); } .check-na { color:var(--muted); }
.issue-list { margin:.35rem 0; padding-left:1.1rem; font-size:.82rem; white-space:normal; }
.issue-error { color:var(--bad); } .issue-warning { color:var(--warn); }
.next-action { white-space:normal; max-width:360px; font-size:.85rem; }
.wrap-cell { white-space:normal; word-break:break-word; max-width:520px; font-size:.82rem; }
.small { font-size:.84rem; }
.table-controls { margin-bottom:.5rem; display:flex; flex-wrap:wrap; gap:.4rem; align-items:center; }
.progress { height:10px; background:var(--chip); border-radius:999px; overflow:hidden; margin:.45rem 0 .25rem; }
.progress > span { display:block; height:100%; background:var(--accent); }
.mode-badge { font-size:.7rem; font-weight:700; letter-spacing:.04em; padding:.15rem .5rem; border-radius:999px; border:1px solid var(--border); }
.mode-live { color:var(--good); border-color:var(--good); }
.mode-demo { color:var(--warn); border-color:var(--warn); }
`;

export type DashboardNav =
  | "overview"
  | "sites"
  | "readiness"
  | "deployments"
  | "alerts"
  | "changes"
  | "status";

export function dashboardLayout(opts: {
  title: string;
  active: DashboardNav;
  body: string;
  generatedAt?: string;
  runtime?: DashboardRuntimeInfo | null;
}): string {
  const navItem = (key: DashboardNav, href: string, label: string): string =>
    `<a class="${opts.active === key ? "active" : ""}" href="${href}">${label}</a>`;
  const transport = opts.runtime?.transport;
  const modeBadge =
    transport === "live"
      ? `<span class="mode-badge mode-live" title="Data dari akun Adsterra live">LIVE</span>`
      : transport === "fixture"
        ? `<span class="mode-badge mode-demo" title="Data fixture/demo, bukan akun live">DEMO/FIXTURE</span>`
        : "";
  const demoNotice =
    transport === "fixture"
      ? `<p class="notice">Mode DEMO/FIXTURE — halaman ini memakai data fixture/demo, bukan data akun Adsterra live.</p>`
      : "";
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
    ${modeBadge}
    <nav>
      ${navItem("overview", "/", "Overview")}
      ${navItem("sites", "/sites", "Sites")}
      ${navItem("readiness", "/readiness", "Readiness")}
      ${navItem("deployments", "/deployments", "Deployments")}
      ${navItem("alerts", "/alerts", "Alerts")}
      ${navItem("changes", "/changes", "Changes")}
      ${navItem("status", "/status", "Status")}
      ${opts.runtime?.mfaEnabled ? `<a href="/logout">Logout</a>` : ""}
    </nav>
  </header>
  <main>
${demoNotice}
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

export function rangeForm(period: Period, basePath = "/"): string {
  return `<form class="range-form" method="get" action="${esc(basePath)}">
    <label>Dari <input type="date" name="start" value="${esc(period.startDate)}"></label>
    <label>Sampai <input type="date" name="end" value="${esc(period.endDate)}"></label>
    <button type="submit">Terapkan</button>
  </form>`;
}

export function renderCsvExportLinks(
  period: Period,
  filter: { domain?: string; placement?: number } = {},
): string {
  const datasets: Array<[string, string]> = [
    ["daily", "Harian"],
    ["sites", "Situs"],
    ["placements", "Placement"],
    ["countries", "Negara"],
    ["subids", "Sub ID"],
  ];
  const links = datasets
    .map(([dataset, label]) => {
      const params = new URLSearchParams({
        dataset,
        start: period.startDate,
        end: period.endDate,
      });
      if (filter.domain) params.set("domain", filter.domain);
      if (filter.placement !== undefined) params.set("placement", String(filter.placement));
      const href = `/export.csv?${params.toString()}`;
      return `<a href="${esc(href)}">${label}</a>`;
    })
    .join(" · ");
  return `<div class="small csv-export">Export CSV: ${links}</div>`;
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

function fmtIdrFromUsd(usd: number, rate: number): string {
  return `Rp ${Math.round(usd * rate).toLocaleString("id-ID")}`;
}

export function renderRevenueTargetBody(
  target: RevenueTargetStatus,
  usdIdrRate?: number | null,
): string {
  const configured = target.configuredTargetUsd !== null;
  const progress = configured
    ? `<div class="progress"><span style="width:${Math.max(0, Math.min(100, target.progressPct ?? 0)).toFixed(1)}%"></span></div>`
    : "";
  const projectionBadge = configured
    ? `<span class="badge badge-${target.onTrack ? "active" : "warning"}">${target.onTrack ? "on track" : "di bawah target"}</span>`
    : "";
  const vsTarget = configured
    ? target.projectedVsTargetUsd !== null && target.projectedVsTargetUsd >= 0
      ? `Proyeksi surplus <strong>${fmtUsd(target.projectedVsTargetUsd)}</strong> di atas target.`
      : `Proyeksi kurang <strong>${fmtUsd(Math.abs(target.projectedVsTargetUsd ?? 0))}</strong> dari target.`
    : `Belum ada target bulanan. Set dengan <code>npx tsx src/cli.ts settings set monthly_revenue_target_usd 500</code>.`;
  const idrLine =
    usdIdrRate !== undefined && usdIdrRate !== null && usdIdrRate > 0
      ? `<p class="empty">Estimasi kurs Rp ${usdIdrRate.toLocaleString("id-ID")}/USD: MTD <strong>${fmtIdrFromUsd(target.monthToDateRevenue, usdIdrRate)}</strong> · proyeksi akhir bulan <strong>${fmtIdrFromUsd(target.projectedMonthEndRevenue, usdIdrRate)}</strong> (display-only).</p>`
      : "";
  return `
    <p class="small">Bulan berjalan UTC mulai ${esc(target.monthStart)} · hari ke-${target.daysElapsed}/${target.daysInMonth}.</p>
    ${
      configured
        ? `<p class="small"><strong>${fmtUsd(target.monthToDateRevenue)}</strong> dari <strong>${fmtUsd(target.configuredTargetUsd ?? 0)}</strong> (${(target.progressPct ?? 0).toFixed(1)}%) · sisa ${fmtUsd(target.remainingUsd ?? 0)}</p>${progress}`
        : ""
    }
    <p class="small">Proyeksi akhir bulan (run-rate): <strong>${fmtUsd(target.projectedMonthEndRevenue)}</strong> ${projectionBadge}</p>
    <p class="empty">${vsTarget}</p>
    ${idrLine}`;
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

function infoCard(label: string, value: string, note: string): string {
  return `<div class="kpi"><div class="kpi-label">${esc(label)}</div><div class="kpi-value">${esc(value)}</div><div class="kpi-change">${esc(note)}</div></div>`;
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
  placements: PlacementDisplayRow[],
  opts: { showDomain?: boolean } = {},
): string {
  if (placements.length === 0) return `<p class="empty">Belum ada data placement pada rentang ini.</p>`;
  const showDomain = opts.showDomain !== false;
  const rows = placements
    .map((placement) => {
      const noTraffic =
        placement.impressions === 0 && placement.clicks === 0 && placement.revenue === 0;
      const ageText =
        placement.zeroTrafficDays === undefined || placement.zeroTrafficDays === null
          ? ""
          : placement.zeroTrafficDays <= 0
            ? " · baru terdaftar"
            : ` · terdaftar ${placement.zeroTrafficDays} hari`;
      return `<tr>
        <td><a href="/placements/${encodeURIComponent(String(placement.placementId))}">${esc(placement.placementTitle)}</a>${noTraffic ? ` <span class="badge badge-never">belum ada traffic${esc(ageText)}</span>` : ""}</td>
        ${showDomain ? `<td>${esc(placement.domain)}</td>` : ""}
        <td>${esc(placement.slot ?? "-")}</td>
        <td class="num">${fmtUsd(placement.revenue)}</td>
        <td class="num">${changeCell(placement.revenueChangePct)}</td>
        <td class="num">${fmtInt(placement.impressions)}</td>
        <td class="num">${fmtUsd(placement.cpm)}</td>
        <td class="num">${fmtPct(placement.ctr)}</td>
      </tr>`;
    })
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

export function renderForecastPanel(report: PortfolioReport): string {
  const forecast = forecastRevenue(report.daily, 7);
  if (!report.hasData || forecast.avgDailyRevenue <= 0) {
    return `<h2>Proyeksi 7 Hari</h2><div class="panel"><p class="empty">Belum ada data untuk proyeksi.</p></div>`;
  }
  return `<h2>Proyeksi 7 Hari</h2>
    <div class="panel">
      <p class="small">Rata-rata revenue harian ${forecast.basisDays} hari terakhir: <strong>${fmtUsd(forecast.avgDailyRevenue)}</strong> · proyeksi ${forecast.horizonDays} hari ke depan: <strong>${fmtUsd(forecast.projectedRevenue)}</strong></p>
      <p class="empty">Moving average sederhana dari data rentang ini; bukan jaminan.</p>
    </div>`;
}

export function renderOverviewPage(
  report: PortfolioReport,
  opts: {
    days?: number;
    generatedAt?: string;
    revenueTarget?: RevenueTargetStatus;
    usdIdrRate?: number | null;
    runtime?: DashboardRuntimeInfo | null;
    tableQuery?: TableQuery;
  } = {},
): string {
  const tableQuery = opts.tableQuery ?? DEFAULT_TABLE_QUERY;
  const placementRows = sortMetricRows(
    filterPlacementTraffic(report.placements, tableQuery.traffic),
    tableQuery,
  );
  const countryRows = sortMetricRows(report.countries, tableQuery);
  const targetBlock =
    opts.revenueTarget &&
    (opts.revenueTarget.configuredTargetUsd !== null ||
      (opts.usdIdrRate !== undefined && opts.usdIdrRate !== null))
      ? `<h2>Target Bulanan</h2><div class="panel">${renderRevenueTargetBody(opts.revenueTarget, opts.usdIdrRate)}</div>`
      : "";
  const body = `
    <div class="page-head">
      <div>
        <h1>Portfolio Overview</h1>
        <div class="period">${esc(periodLabel(report.period))} · pembanding: ${esc(report.previousPeriod.startDate)} s/d ${esc(report.previousPeriod.endDate)}</div>
      </div>
      <div class="range-controls">
        ${rangeLinks(opts.days)}
        ${rangeForm(report.period)}
        ${renderCsvExportLinks(report.period)}
      </div>
    </div>
    ${report.hasData ? "" : `<p class="notice">Belum ada data statistik pada rentang ini. Jalankan <code>sync stats</code> terlebih dahulu.</p>`}
    ${renderKpis(report)}
    <div class="panel">
      ${renderTrendChart(report.daily)}
    </div>
    ${renderForecastPanel(report)}
    ${targetBlock}
    <h2>Rekomendasi Optimasi</h2>
    <div class="panel">${renderRecommendations(report.recommendations)}</div>
    <h2>Situs</h2>
    <div class="panel">${renderSiteTable(report.sites)}</div>
    <div class="grid-2">
      <div>
        <h2>Negara Teratas</h2>
        <div class="panel">${tableControlsHtml(report.period, "/", tableQuery)}${renderCountryTable(countryRows.slice(0, 10))}</div>
      </div>
      <div>
        <h2>Placement Teratas</h2>
        <div class="panel">${tableControlsHtml(report.period, "/", tableQuery, { includeTraffic: true })}${renderPlacementTable(placementRows.slice(0, 10))}</div>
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
    ...(opts.runtime !== undefined ? { runtime: opts.runtime } : {}),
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
  placementsTotal?: number;
  placementsWithTraffic?: number;
  lastDeploymentAt?: string;
  lastDeploymentOk?: boolean;
}

export type PlacementDisplayRow = PortfolioReport["placements"][number] & {
  zeroTrafficDays?: number | null;
};

export type TableSortField = "revenue" | "impressions" | "cpm" | "ctr";

export interface TableQuery {
  sort: TableSortField;
  dir: "asc" | "desc";
  traffic: "all" | "has" | "none";
}

export const DEFAULT_TABLE_QUERY: TableQuery = {
  sort: "revenue",
  dir: "desc",
  traffic: "all",
};

type MetricSortRow = {
  revenue: number;
  impressions: number;
  clicks: number;
  cpm: number;
  ctr: number;
};

function sortMetricRows<T extends MetricSortRow>(rows: T[], query: TableQuery): T[] {
  const direction = query.dir === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    const key = query.sort;
    const diff = (a[key] - b[key]) * direction;
    return diff !== 0 ? diff : b.revenue - a.revenue;
  });
}

function filterPlacementTraffic(
  rows: PlacementDisplayRow[],
  traffic: TableQuery["traffic"],
): PlacementDisplayRow[] {
  if (traffic === "all") return rows;
  return rows.filter((row) => {
    const hasTraffic = row.impressions > 0 || row.clicks > 0 || row.revenue > 0;
    return traffic === "has" ? hasTraffic : !hasTraffic;
  });
}

function tableControlsHtml(
  period: Period,
  basePath: string,
  query: TableQuery,
  opts: { includeTraffic?: boolean } = {},
): string {
  const hrefFor = (override: Partial<TableQuery>): string => {
    const next = { ...query, ...override };
    const params = new URLSearchParams({
      start: period.startDate,
      end: period.endDate,
      sort: next.sort,
      dir: next.dir,
    });
    if (next.traffic !== "all") params.set("traffic", next.traffic);
    return esc(`${basePath}?${params.toString()}`);
  };
  const sortFields: Array<[TableSortField, string]> = [
    ["revenue", "Revenue"],
    ["impressions", "Impressions"],
    ["cpm", "CPM"],
    ["ctr", "CTR"],
  ];
  const sortLinks = sortFields
    .map(([field, label]) => {
      const active = query.sort === field;
      const nextDir = active && query.dir === "desc" ? "asc" : "desc";
      const arrow = active ? (query.dir === "desc" ? " ▼" : " ▲") : "";
      return `<a class="${active ? "active" : ""}" href="${hrefFor({ sort: field, dir: nextDir })}">${label}${arrow}</a>`;
    })
    .join(" ");
  const trafficLinks = opts.includeTraffic
    ? (
        [
          ["all", "Semua"],
          ["has", "Ada traffic"],
          ["none", "Belum ada traffic"],
        ] as Array<[TableQuery["traffic"], string]>
      )
        .map(
          ([mode, label]) =>
            `<a class="${query.traffic === mode ? "active" : ""}" href="${hrefFor({ traffic: mode })}">${label}</a>`,
        )
        .join(" ")
    : "";
  return `<div class="small table-controls"><span class="range-links">Urut: ${sortLinks}</span>${trafficLinks ? ` <span class="range-links">Traffic: ${trafficLinks}</span>` : ""}</div>`;
}

export function renderSitesPage(
  report: PortfolioReport,
  rows: SiteListRow[],
  opts: { days?: number; generatedAt?: string; runtime?: DashboardRuntimeInfo | null } = {},
): string {
  const tableRows = rows
    .map((row) => {
      const deployment =
        row.lastDeploymentAt === undefined
          ? `<span class="change-flat">—</span>`
          : `<span class="badge badge-${row.lastDeploymentOk ? "passed" : "failed"}">${row.lastDeploymentOk ? "✅ passed" : "❌ failed"}</span> <span class="empty">${esc(row.lastDeploymentAt.slice(0, 16).replace("T", " "))}</span>`;
      const coverage =
        row.placementsTotal !== undefined && row.placementsTotal > 0
          ? `<span class="badge badge-${row.placementsWithTraffic === row.placementsTotal ? "active" : "warning"}">${row.placementsWithTraffic ?? 0}/${row.placementsTotal} traffic</span>`
          : `<span class="change-flat">—</span>`;
      return `<tr>
        <td><a href="/sites/${encodeURIComponent(row.domain)}">${esc(row.domain)}</a></td>
        <td>${statusBadge(row.siteStatus, "-")}</td>
        <td class="num">${row.domainId ?? "-"}</td>
        <td>${coverage}</td>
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
      <div class="range-controls">
        ${rangeLinks(opts.days)}
        ${rangeForm(report.period, "/sites")}
        ${renderCsvExportLinks(report.period)}
      </div>
    </div>
    <div class="panel">
      ${
        rows.length === 0
          ? `<p class="empty">Belum ada situs.</p>`
          : `<div class="table-wrap"><table>
              <thead><tr><th>Domain</th><th>Status</th><th class="num">Domain ID</th><th>Placements</th><th class="num">Revenue</th><th class="num">Δ Revenue</th><th class="num">Impressions</th><th class="num">CPM</th><th>Verifikasi Deploy Terakhir</th></tr></thead>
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
    ...(opts.runtime !== undefined ? { runtime: opts.runtime } : {}),
  });
}

export function renderSiteDetailPage(opts: {
  domain: string;
  report: PortfolioReport;
  deployment?: DeploymentRecord | null;
  siteStatus?: string;
  days?: number;
  generatedAt?: string;
  runtime?: DashboardRuntimeInfo | null;
  tableQuery?: TableQuery;
  placementCoverage?: { total: number; withTraffic: number };
}): string {
  const { report, deployment } = opts;
  const tableQuery = opts.tableQuery ?? DEFAULT_TABLE_QUERY;
  const basePath = `/sites/${encodeURIComponent(opts.domain)}`;
  const placementRows = sortMetricRows(
    filterPlacementTraffic(report.placements, tableQuery.traffic),
    tableQuery,
  );
  const countryRows = sortMetricRows(report.countries, tableQuery);
  const coverageBadge = opts.placementCoverage
    ? `<span class="badge badge-${opts.placementCoverage.total > 0 && opts.placementCoverage.withTraffic === opts.placementCoverage.total ? "active" : "warning"}">${opts.placementCoverage.withTraffic}/${opts.placementCoverage.total} traffic</span> <span class="empty small">${opts.placementCoverage.total} placement · ${opts.placementCoverage.withTraffic} sudah traffic · ${opts.placementCoverage.total - opts.placementCoverage.withTraffic} belum</span>`
    : "";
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
      <div class="range-controls">
        ${rangeLinks(opts.days, `/sites/${encodeURIComponent(opts.domain)}`)}
        ${rangeForm(report.period, `/sites/${encodeURIComponent(opts.domain)}`)}
        ${renderCsvExportLinks(report.period, { domain: opts.domain })}
      </div>
    </div>
    ${renderKpis(report)}
    <div class="panel">${renderTrendChart(report.daily)}</div>
    <h2>Rekomendasi</h2>
    <div class="panel">${renderRecommendations(report.recommendations)}</div>
    <h2>Placements ${coverageBadge}</h2>
    <div class="panel">${tableControlsHtml(report.period, basePath, tableQuery, { includeTraffic: true })}${renderPlacementTable(placementRows, { showDomain: false })}</div>
    <div class="grid-2">
      <div>
        <h2>Negara</h2>
        <div class="panel">${tableControlsHtml(report.period, basePath, tableQuery)}${renderCountryTable(countryRows.slice(0, 10))}</div>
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
    ...(opts.runtime !== undefined ? { runtime: opts.runtime } : {}),
  });
}

export function renderDeploymentsPage(
  rows: DeploymentRecord[],
  opts: { generatedAt?: string; runtime?: DashboardRuntimeInfo | null } = {},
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
    ...(opts.runtime !== undefined ? { runtime: opts.runtime } : {}),
  });
}

function timestampShort(value: string | null | undefined): string {
  if (!value) return "—";
  return esc(value.slice(0, 19).replace("T", " "));
}

function fmtBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function baseName(file: string): string {
  const parts = file.split("/");
  return parts[parts.length - 1] ?? file;
}

export function renderBackupStatus(backup: BackupStatus | null): string {
  if (!backup) {
    return `<p class="empty">Status backup tidak tersedia (direktori backup tidak dikonfigurasi).</p>`;
  }
  const backupLine = backup.lastBackup
    ? `<p class="small">Backup lokal terakhir: <strong>${esc(baseName(backup.lastBackup.file))}</strong> · ${timestampShort(backup.lastBackup.completedAt)} · ${fmtBytes(backup.lastBackup.bytes)}${backup.lastBackupAgeHours !== null ? ` · ${backup.lastBackupAgeHours.toFixed(1)} jam lalu` : ""}${backup.backupStale ? ` <span class="badge badge-warning">stale</span>` : ""}</p>`
    : `<p class="empty">Belum ada catatan backup lokal.</p>`;
  const verifyLine = backup.lastVerify
    ? `<p class="small">Verifikasi backup terakhir: <span class="badge badge-${backup.lastVerify.ok ? "passed" : "failed"}">${backup.lastVerify.ok ? "ok" : "gagal"}</span> · ${timestampShort(backup.lastVerify.verifiedAt)}${backup.lastVerify.integrity ? ` · integrity ${esc(backup.lastVerify.integrity)}` : ""}${backup.lastVerify.counts ? ` · ${esc(backup.lastVerify.counts)}` : ""}${backup.verifyStale ? ` <span class="badge badge-warning">stale</span>` : ""}</p>`
    : `<p class="empty">Backup belum pernah diverifikasi (jalankan <code>deploy/verify-backup.sh</code>).</p>`;
  const offsiteLine = backup.lastOffsite
    ? `<p class="small">Backup offsite terakhir: <strong>${esc(backup.lastOffsite.bucket)}/${esc(backup.lastOffsite.key)}</strong> · ${timestampShort(backup.lastOffsite.uploadedAt)} · ${fmtBytes(backup.lastOffsite.bytes)}${backup.offsiteStale ? ` <span class="badge badge-warning">stale</span>` : ""}</p>`
    : `<p class="empty">Belum ada upload backup offsite (R2) tercatat. Set <code>R2_*</code> di <code>.env</code> lalu jalankan <code>deploy/backup-offsite.sh</code>.</p>`;
  return `${backupLine}${verifyLine}${offsiteLine}<p class="empty">Direktori backup: <code>${esc(backup.directory)}</code></p>`;
}

export function renderStatusPage(
  snapshot: OperationsStatusSnapshot,
  opts: { generatedAt?: string; runtime?: DashboardRuntimeInfo | null } = {},
): string {
  const syncJob = snapshot.jobs.find((job) => job.jobName === "sync-stats");
  const token = snapshot.tokenExpiry;
  const api = snapshot.apiSummary24h;
  const target = snapshot.revenueTarget;
  const targetValue =
    target.configuredTargetUsd !== null
      ? `${fmtUsd(target.monthToDateRevenue)} / ${fmtUsd(target.configuredTargetUsd)}`
      : "belum diatur";
  const targetNote =
    target.configuredTargetUsd !== null
      ? `${(target.progressPct ?? 0).toFixed(1)}% · proyeksi ${fmtUsd(target.projectedMonthEndRevenue)} (${target.onTrack ? "on track" : "di bawah target"})`
      : `MTD ${fmtUsd(target.monthToDateRevenue)} · atur via settings monthly_revenue_target_usd`;

  const jobRows = snapshot.jobs
    .map(
      (job) => `<tr>
        <td><code>${esc(job.jobName)}</code></td>
        <td>${statusBadge(job.lastStatus, "never")}</td>
        <td>${job.lastRunAt ? timestampShort(job.lastRunAt) : `<span class="empty">—</span>`}</td>
        <td class="num">${job.lastDurationMs !== null ? `${fmtInt(job.lastDurationMs)} ms` : "—"}</td>
        <td class="wrap-cell">${job.lastError ? esc(job.lastError) : "-"}</td>
      </tr>`,
    )
    .join("");

  const lockRows = snapshot.locks
    .map(
      (lock) => `<tr>
        <td><code>${esc(lock.jobName)}</code></td>
        <td class="wrap-cell">${esc(lock.owner)}</td>
        <td>${timestampShort(lock.acquiredAt)}</td>
        <td>${timestampShort(lock.expiresAt)}</td>
      </tr>`,
    )
    .join("");

  const statusCounts =
    api.statusCounts.length > 0
      ? api.statusCounts
          .map((entry) => `<span class="badge">HTTP ${entry.status}: ${entry.count}</span>`)
          .join(" ")
      : `<span class="empty">Belum ada panggilan API dalam 24 jam terakhir.</span>`;

  const recentApiRows = snapshot.recentApiCalls
    .map(
      (call) => `<tr>
        <td>${timestampShort(call.calledAt)}</td>
        <td>${esc(call.method)}</td>
        <td>${call.status}</td>
        <td>${call.ok ? statusBadge("ok") : statusBadge("error")}</td>
        <td class="num">${fmtInt(call.durationMs)} ms</td>
        <td class="wrap-cell">${esc(call.url)}</td>
      </tr>`,
    )
    .join("");

  const targetPanel = renderRevenueTargetBody(target, snapshot.runtime?.usdIdrRate ?? null);

  const tokenPanel = token
    ? `<p class="small">Expires on <strong>${esc(token.expiresOn)}</strong> (${esc(token.raw)}) · <span class="badge badge-${esc(token.level)}">${esc(token.level)}</span></p>
       <p class="empty">${token.daysLeft} hari tersisa. Perbarui setting <code>api_token_expires_at</code> setelah rotasi token.</p>`
    : `<p class="empty">Setting <code>api_token_expires_at</code> belum diatur. Jalankan <code>settings set api_token_expires_at YYYY-MM-DD</code>.</p>`;

  const healthPanel =
    snapshot.health.status === "ok"
      ? `<p class="notice">✓ Semua pemeriksaan sehat.</p>`
      : `<div class="panel"><ul class="issue-list">${snapshot.health.checks
          .map(
            (check) =>
              `<li><span class="badge badge-${esc(check.severity)}">${esc(check.severity)}</span> ${esc(check.message)}</li>`,
          )
          .join("")}</ul></div>`;

  const backupPanel = renderBackupStatus(snapshot.backup);
  const diskPanel = snapshot.disk
    ? `<p class="small">Terpakai <strong>${fmtBytes(snapshot.disk.usedBytes)}</strong> dari <strong>${fmtBytes(snapshot.disk.totalBytes)}</strong> · sisa <strong>${fmtBytes(snapshot.disk.freeBytes)}</strong> (${snapshot.disk.freePct.toFixed(1)}%)${snapshot.disk.lowSpace ? ` <span class="badge badge-warning">low space</span>` : ""}</p>
      <div class="progress"><span style="width:${snapshot.disk.usedPct.toFixed(1)}%"></span></div>
      <p class="empty">Path: ${esc(snapshot.disk.path)}</p>`
    : `<p class="empty">Informasi disk tidak tersedia.</p>`;

  const sessionRows = snapshot.activeSessions
    .map(
      (session) => `<tr>
        <td>${esc(session.username)}</td>
        <td>${timestampShort(session.createdAt)}</td>
        <td>${timestampShort(session.expiresAt)}</td>
      </tr>`,
    )
    .join("");
  const authEventRows = snapshot.authEvents
    .map(
      (event) => `<tr>
        <td>${timestampShort(event.at)}</td>
        <td>${esc(event.username)}</td>
        <td><span class="badge">${esc(event.event)}</span></td>
        <td class="wrap-cell">${event.detail ? esc(event.detail) : "-"}</td>
      </tr>`,
    )
    .join("");

  const runtimePanel = snapshot.runtime
    ? `<div class="table-wrap"><table><tbody>
        <tr><td>Transport</td><td>${esc(snapshot.runtime.transport ?? "—")}</td></tr>
        <tr><td>API key Adsterra</td><td>${snapshot.runtime.apiKeyConfigured === undefined ? "—" : snapshot.runtime.apiKeyConfigured ? "terkonfigurasi" : "tidak"}</td></tr>
        <tr><td>Base URL API</td><td class="wrap-cell">${esc(snapshot.runtime.baseUrl ?? "—")}</td></tr>
        <tr><td>Telegram</td><td>${snapshot.runtime.telegramConfigured === undefined ? "—" : snapshot.runtime.telegramConfigured ? "terkonfigurasi" : "console fallback"}</td></tr>
        <tr><td>Quiet hours</td><td>${esc(snapshot.runtime.alertQuietHours ?? "off")}${snapshot.runtime.alertUtcOffsetMinutes !== undefined ? ` (offset ${snapshot.runtime.alertUtcOffsetMinutes} menit)` : ""}</td></tr>
        <tr><td>Verify concurrency</td><td>${snapshot.runtime.verifyConcurrency ?? "—"}</td></tr>
        <tr><td>Interval sync-stats</td><td>${snapshot.runtime.statsSyncIntervalMinutes !== undefined ? `${snapshot.runtime.statsSyncIntervalMinutes} menit` : "—"}</td></tr>
        <tr><td>Worker retry delay</td><td>${snapshot.runtime.workerRetryDelayMs !== undefined ? `${Math.round(snapshot.runtime.workerRetryDelayMs / 1000)} detik` : "—"}</td></tr>
        <tr><td>Kurs USD/IDR</td><td>${snapshot.runtime.usdIdrRate !== undefined && snapshot.runtime.usdIdrRate !== null ? `Rp ${snapshot.runtime.usdIdrRate.toLocaleString("id-ID")}/USD` : "tidak diatur"}</td></tr>
        <tr><td>MFA Google Authenticator</td><td>${snapshot.runtime.mfaEnabled ? "aktif (login + session cookie)" : "nonaktif"}</td></tr>
      </tbody></table></div>`
    : `<p class="empty">Runtime info tidak tersedia.</p>`;

  const body = `
    <div class="page-head">
      <div>
        <h1>Status & Operasional</h1>
        <div class="period">Kesehatan worker, sync, token API, dan audit panggilan Adsterra (UTC).</div>
      </div>
    </div>
    <section class="kpis" aria-label="Ringkasan operasional">
      ${infoCard("Worker Jobs", `${snapshot.jobSummary.ok}/${snapshot.jobSummary.total} ok`, `${snapshot.jobSummary.error} error · ${snapshot.jobSummary.never} belum jalan`)}
      ${infoCard("Sync Stats Terakhir", syncJob?.lastRunAt ? syncJob.lastRunAt.slice(0, 16).replace("T", " ") : "—", syncJob ? `status ${syncJob.lastStatus}` : "belum ada job run")}
      ${infoCard("Token API", token ? `${token.daysLeft} hari` : "belum diatur", token ? `${token.expiresOn} · ${token.level}` : "setting api_token_expires_at belum ada")}
      ${infoCard("API 24 Jam", `${fmtInt(api.total)} req`, `${api.errors} error · ${api.cached} cache · avg ${api.avgDurationMs.toFixed(1)} ms`)}
      ${infoCard("Data Stats", snapshot.statsFreshness.latestDate ?? "—", `${fmtInt(snapshot.statsFreshness.rows)} baris · ingest ${snapshot.statsFreshness.latestIngestedAt?.slice(0, 16).replace("T", " ") ?? "—"}`)}
      ${infoCard("Target Bulanan", targetValue, targetNote)}
    </section>
    <h2>Kesehatan Sistem <span class="badge badge-${esc(snapshot.health.status)}">${esc(snapshot.health.status)}</span></h2>
    ${healthPanel}
    <h2>Target Revenue Bulanan</h2>
    <div class="panel">${targetPanel}</div>
    <h2>Worker Jobs</h2>
    <div class="panel">
      ${
        snapshot.jobs.length === 0
          ? `<p class="empty">Belum ada riwayat job worker.</p>`
          : `<div class="table-wrap"><table>
              <thead><tr><th>Job</th><th>Status</th><th>Terakhir (UTC)</th><th class="num">Durasi</th><th>Error terakhir</th></tr></thead>
              <tbody>${jobRows}</tbody>
            </table></div>`
      }
    </div>
    <div class="grid-2">
      <div>
        <h2>Token API Adsterra</h2>
        <div class="panel">${tokenPanel}</div>
      </div>
      <div>
        <h2>Ringkasan API (24 Jam)</h2>
        <div class="panel">
          <p class="small"><strong>${fmtInt(api.total)}</strong> request · ${fmtInt(api.ok)} ok · ${fmtInt(api.errors)} error · ${fmtInt(api.cached)} dari cache · rata-rata ${api.avgDurationMs.toFixed(1)} ms</p>
          <p>${statusCounts}</p>
          <p><a href="/api-log">Lihat API call log →</a></p>
        </div>
      </div>
    </div>
    <h2>Runtime & Konfigurasi</h2>
    <div class="panel">${runtimePanel}</div>
    <h2>Backup & Restore</h2>
    <div class="panel">${backupPanel}</div>
    <h2>Disk VPS</h2>
    <div class="panel">${diskPanel}</div>
    <h2>Login & Sesi</h2>
    <div class="grid-2">
      <div class="panel">
        <p class="small"><strong>Sesi MFA aktif (${snapshot.activeSessions.length})</strong></p>
        ${
          snapshot.activeSessions.length === 0
            ? `<p class="empty">Tidak ada sesi MFA aktif.</p>`
            : `<div class="table-wrap"><table>
                <thead><tr><th>User</th><th>Dibuat (UTC)</th><th>Kedaluwarsa (UTC)</th></tr></thead>
                <tbody>${sessionRows}</tbody>
              </table></div>`
        }
      </div>
      <div class="panel">
        <p class="small"><strong>Audit login terbaru</strong></p>
        ${
          snapshot.authEvents.length === 0
            ? `<p class="empty">Belum ada event login (MFA belum aktif atau belum ada login).</p>`
            : `<div class="table-wrap"><table>
                <thead><tr><th>Waktu (UTC)</th><th>User</th><th>Event</th><th>Detail</th></tr></thead>
                <tbody>${authEventRows}</tbody>
              </table></div>`
        }
      </div>
    </div>
    <h2>Panggilan API Terbaru</h2>
    <div class="panel">
      ${
        snapshot.recentApiCalls.length === 0
          ? `<p class="empty">Belum ada panggilan API tercatat.</p>`
          : `<div class="table-wrap"><table>
              <thead><tr><th>Waktu (UTC)</th><th>Method</th><th>Status</th><th>Hasil</th><th class="num">Durasi</th><th>URL</th></tr></thead>
              <tbody>${recentApiRows}</tbody>
            </table></div>`
      }
    </div>
    <div class="grid-2">
      <div>
        <h2>Job Locks</h2>
        <div class="panel">
          ${
            snapshot.locks.length === 0
              ? `<p class="empty">Tidak ada lease job yang tersimpan.</p>`
              : `<div class="table-wrap"><table>
                  <thead><tr><th>Job</th><th>Owner</th><th>Diambil (UTC)</th><th>Kedaluwarsa (UTC)</th></tr></thead>
                  <tbody>${lockRows}</tbody>
                </table></div>`
          }
        </div>
      </div>
      <div>
        <h2>Data & Aktivitas</h2>
        <div class="panel">
          <div class="table-wrap"><table>
            <tbody>
              <tr><td>Domains</td><td class="num">${fmtInt(snapshot.counts.domains)}</td></tr>
              <tr><td>Placements</td><td class="num">${fmtInt(snapshot.counts.placements)}</td></tr>
              <tr><td>SmartLinks</td><td class="num">${fmtInt(snapshot.counts.smartlinks)}</td></tr>
              <tr><td>Stats rows</td><td class="num">${fmtInt(snapshot.counts.statsRows)}</td></tr>
              <tr><td>API calls</td><td class="num">${fmtInt(snapshot.counts.apiCalls)}</td></tr>
              <tr><td>Alerts sent</td><td class="num">${fmtInt(snapshot.counts.alertsSent)}</td></tr>
              <tr><td>Inventory changes</td><td class="num">${fmtInt(snapshot.counts.inventoryChanges)}</td></tr>
              <tr><td>Deployments</td><td class="num">${fmtInt(snapshot.counts.deployments)}</td></tr>
              <tr><td>Ad code registry</td><td class="num">${fmtInt(snapshot.counts.adCodeRegistry)}</td></tr>
            </tbody>
          </table></div>
          <p class="small"><a href="/alerts">Alerts</a> · <a href="/changes">Inventory changes</a> · <a href="/deployments">Deployments</a></p>
        </div>
      </div>
    </div>
  `;
  return dashboardLayout({
    title: "Status & Operasional",
    active: "status",
    body,
    ...(opts.generatedAt !== undefined ? { generatedAt: opts.generatedAt } : {}),
    runtime: opts.runtime ?? snapshot.runtime,
  });
}

export function renderAlertsPage(
  alerts: AlertSentRecord[],
  opts: { generatedAt?: string; runtime?: DashboardRuntimeInfo | null } = {},
): string {
  const rows = alerts
    .map(
      (alert) => `<tr>
        <td>${timestampShort(alert.sentAt)}</td>
        <td>${statusBadge(alert.severity, "info")}</td>
        <td><code>${esc(alert.key)}</code></td>
        <td class="wrap-cell">${esc(alert.message)}</td>
      </tr>`,
    )
    .join("");
  const body = `
    <h1>Alerts</h1>
    <p class="period">Riwayat alert yang sudah dikirim/didedupe di tabel <code>alerts_sent</code>, terbaru di atas.</p>
    <div class="panel">
      ${
        alerts.length === 0
          ? `<p class="empty">Belum ada alert terkirim.</p>`
          : `<div class="table-wrap"><table>
              <thead><tr><th>Waktu (UTC)</th><th>Severity</th><th>Key</th><th>Pesan</th></tr></thead>
              <tbody>${rows}</tbody>
            </table></div>`
      }
    </div>
  `;
  return dashboardLayout({
    title: "Alerts",
    active: "alerts",
    body,
    ...(opts.generatedAt !== undefined ? { generatedAt: opts.generatedAt } : {}),
    ...(opts.runtime !== undefined ? { runtime: opts.runtime } : {}),
  });
}

export function renderChangesPage(
  changes: InventoryChangeRow[],
  opts: { generatedAt?: string; runtime?: DashboardRuntimeInfo | null } = {},
): string {
  const rows = changes
    .map(
      (change) => `<tr>
        <td>${timestampShort(change.detectedAt)}</td>
        <td><span class="badge">${esc(change.kind)}</span></td>
        <td class="num">${change.entityId}</td>
        <td>${esc(change.title ?? "-")}</td>
        <td class="wrap-cell">${change.details ? esc(change.details) : "-"}</td>
      </tr>`,
    )
    .join("");
  const body = `
    <h1>Inventory Changes</h1>
    <p class="period">Riwayat perubahan domain, placement, dan SmartLink dari <code>inventory_changes</code>.</p>
    <div class="panel">
      ${
        changes.length === 0
          ? `<p class="empty">Belum ada perubahan inventory tercatat.</p>`
          : `<div class="table-wrap"><table>
              <thead><tr><th>Waktu (UTC)</th><th>Kind</th><th class="num">Entity ID</th><th>Judul</th><th>Detail</th></tr></thead>
              <tbody>${rows}</tbody>
            </table></div>`
      }
    </div>
  `;
  return dashboardLayout({
    title: "Inventory Changes",
    active: "changes",
    body,
    ...(opts.generatedAt !== undefined ? { generatedAt: opts.generatedAt } : {}),
    ...(opts.runtime !== undefined ? { runtime: opts.runtime } : {}),
  });
}

export function renderApiLogPage(
  logs: ApiCallLogRow[],
  opts: {
    errorsOnly?: boolean;
    generatedAt?: string;
    runtime?: DashboardRuntimeInfo | null;
  } = {},
): string {
  const rows = logs
    .map(
      (call) => `<tr>
        <td>${timestampShort(call.calledAt)}</td>
        <td>${esc(call.method)}</td>
        <td>${call.status}</td>
        <td>${call.ok ? statusBadge("ok") : statusBadge("error")}</td>
        <td>${call.fromCache ? "ya" : "tidak"}</td>
        <td class="num">${call.attempt}</td>
        <td class="num">${fmtInt(call.durationMs)} ms</td>
        <td class="wrap-cell">${esc(call.url)}</td>
      </tr>`,
    )
    .join("");
  const body = `
    <div class="page-head">
      <div>
        <h1>API Call Log</h1>
        <div class="period">Audit panggilan Publisher API v3 (<code>api_call_log</code>), terbaru di atas.</div>
      </div>
      <div class="range-links">Filter:
        <a class="${opts.errorsOnly ? "" : "active"}" href="/api-log">Semua</a>
        <a class="${opts.errorsOnly ? "active" : ""}" href="/api-log?errors=1">Hanya error</a>
      </div>
    </div>
    <div class="panel">
      ${
        logs.length === 0
          ? `<p class="empty">${opts.errorsOnly ? "Tidak ada panggilan API yang gagal." : "Belum ada panggilan API tercatat."}</p>`
          : `<div class="table-wrap"><table>
              <thead><tr><th>Waktu (UTC)</th><th>Method</th><th>Status</th><th>Hasil</th><th>Cache</th><th class="num">Attempt</th><th class="num">Durasi</th><th>URL</th></tr></thead>
              <tbody>${rows}</tbody>
            </table></div>`
      }
    </div>
  `;
  return dashboardLayout({
    title: "API Call Log",
    active: "status",
    body,
    ...(opts.generatedAt !== undefined ? { generatedAt: opts.generatedAt } : {}),
    ...(opts.runtime !== undefined ? { runtime: opts.runtime } : {}),
  });
}

export function renderReadinessPage(
  rows: SiteReadinessRow[],
  opts: { generatedAt?: string; runtime?: DashboardRuntimeInfo | null } = {},
): string {
  const counts = {
    total: rows.length,
    active: rows.filter((row) => row.status === "active").length,
    pending: rows.filter((row) => row.status === "pending_approval").length,
    paused: rows.filter((row) => row.status === "paused").length,
  };
  const cards = rows
    .map((row) => {
      const checks = row.checks
        .map((check) => {
          const icon = check.ok === null ? "—" : check.ok ? "✓" : "✗";
          const cls = check.ok === null ? "check-na" : check.ok ? "check-ok" : "check-fail";
          return `<li class="check ${cls}">${icon} ${esc(check.label)}: ${esc(check.detail)}</li>`;
        })
        .join("");
      const slotLine =
        row.enabledSlots.length > 0
          ? `<p class="small">Slot: ${row.enabledSlots
              .map(
                (slot) =>
                  `${esc(slot.slot)}${slot.placementId !== null ? `=${slot.placementId}` : ""} (${esc(slot.snippet)})`,
              )
              .join(" · ")}</p>`
          : `<p class="small empty">Belum ada slot enabled.</p>`;
      const issueItems = [...row.errors, ...row.warnings]
        .map((issue) => `<li class="issue-${issue.severity}">[${issue.severity}] ${esc(issue.message)}</li>`)
        .join("");
      return `<div class="panel">
        <div class="rec-head">
          <strong><a href="/sites/${encodeURIComponent(row.domain)}">${esc(row.domain)}</a></strong>
          ${statusBadge(row.status, "invalid")}
          ${row.demo ? `<span class="badge badge-warning">DEMO</span>` : ""}
          ${row.knownInAccount ? `<span class="badge badge-active">terlihat di akun Adsterra</span>` : ""}
          <span class="empty small">folder ${esc(row.dirName)} · domainId ${row.domainId ?? "—"}</span>
        </div>
        <ul class="checks">${checks}</ul>
        ${slotLine}
        ${issueItems ? `<ul class="issue-list">${issueItems}</ul>` : ""}
        <p class="small"><strong>Langkah berikutnya:</strong> ${esc(row.nextAction)}</p>
      </div>`;
    })
    .join("");
  const body = `
    <div class="page-head">
      <div>
        <h1>Kesiapan Situs</h1>
        <div class="period">Action center dari <code>sites/</code>: checklist config, placement/snippet, konten, deploy, dan verifikasi.</div>
      </div>
    </div>
    <section class="kpis" aria-label="Ringkasan situs">
      ${infoCard("Total Situs", String(counts.total), "folder di sites/")}
      ${infoCard("Active", String(counts.active), "iklan di-inject saat build")}
      ${infoCard("Pending Approval", String(counts.pending), "menunggu approval Adsterra")}
      ${infoCard("Paused", String(counts.paused), "nol kode iklan")}
    </section>
    ${
      rows.length === 0
        ? `<div class="panel"><p class="empty">Belum ada folder situs di <code>sites/</code>. Buat <code>sites/&lt;domain&gt;/site.config.json</code> dan artikel di <code>content/posts/</code>.</p></div>`
        : cards
    }
  `;
  return dashboardLayout({
    title: "Kesiapan Situs",
    active: "readiness",
    body,
    ...(opts.generatedAt !== undefined ? { generatedAt: opts.generatedAt } : {}),
    ...(opts.runtime !== undefined ? { runtime: opts.runtime } : {}),
  });
}

export function renderPlacementDetailPage(opts: {
  placementId: number;
  placementTitle: string;
  domain?: string;
  report: PortfolioReport;
  days?: number;
  generatedAt?: string;
  runtime?: DashboardRuntimeInfo | null;
  tableQuery?: TableQuery;
}): string {
  const { report } = opts;
  const base = `/placements/${encodeURIComponent(String(opts.placementId))}`;
  const tableQuery = opts.tableQuery ?? DEFAULT_TABLE_QUERY;
  const countryRows = sortMetricRows(report.countries, tableQuery);
  const domainLink = opts.domain
    ? ` · domain <a href="/sites/${encodeURIComponent(opts.domain)}">${esc(opts.domain)}</a>`
    : "";
  const body = `
    <div class="page-head">
      <div>
        <p class="period"><a href="/">← Overview</a></p>
        <h1>${esc(opts.placementTitle)}</h1>
        <div class="period">Placement #${opts.placementId}${domainLink} · ${esc(periodLabel(report.period))}</div>
      </div>
      <div class="range-controls">
        ${rangeLinks(opts.days, base)}
        ${rangeForm(report.period, base)}
        ${renderCsvExportLinks(report.period, {
          ...(opts.domain ? { domain: opts.domain } : {}),
          placement: opts.placementId,
        })}
      </div>
    </div>
    ${report.hasData ? "" : `<p class="notice">Belum ada data statistik untuk placement ini pada rentang tersebut.</p>`}
    ${renderKpis(report)}
    <div class="panel">${renderTrendChart(report.daily)}</div>
    ${renderForecastPanel(report)}
    <h2>Rekomendasi</h2>
    <div class="panel">${renderRecommendations(report.recommendations)}</div>
    <div class="grid-2">
      <div>
        <h2>Negara</h2>
        <div class="panel">${tableControlsHtml(report.period, base, tableQuery)}${renderCountryTable(countryRows.slice(0, 10))}</div>
      </div>
      <div>
        <h2>Placement Sub ID</h2>
        <div class="panel">${renderSubIdTable(report.subIds.slice(0, 10))}</div>
      </div>
    </div>
  `;
  return dashboardLayout({
    title: opts.placementTitle,
    active: "sites",
    body,
    ...(opts.generatedAt !== undefined ? { generatedAt: opts.generatedAt } : {}),
    ...(opts.runtime !== undefined ? { runtime: opts.runtime } : {}),
  });
}

export function renderLoginPage(
  opts: { error?: string; username?: string; next?: string; generatedAt?: string } = {},
): string {
  const body = `
    <h1>Login Dashboard</h1>
    <div class="panel">
      ${opts.error ? `<p class="notice">${esc(opts.error)}</p>` : ""}
      <form class="login-form" method="post" action="/login">
        <input type="hidden" name="next" value="${esc(opts.next ?? "/")}">
        <label>Username
          <input type="text" name="username" autocomplete="username" value="${esc(opts.username ?? "")}" required>
        </label>
        <label>Password
          <input type="password" name="password" autocomplete="current-password" required>
        </label>
        <label>Kode Google Authenticator
          <input type="text" name="totp" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required>
        </label>
        <button type="submit">Masuk</button>
      </form>
      <p class="empty">Masukkan kode 6 digit dari Google Authenticator.</p>
    </div>
  `;
  return dashboardLayout({
    title: "Login",
    active: "overview",
    body,
    ...(opts.generatedAt !== undefined ? { generatedAt: opts.generatedAt } : {}),
  });
}

export function renderMessagePage(
  title: string,
  message: string,
  runtime?: DashboardRuntimeInfo | null,
): string {
  return dashboardLayout({
    title,
    active: "overview",
    body: `<h1>${esc(title)}</h1><p class="notice">${esc(message)}</p><p><a href="/">← Kembali ke overview</a></p>`,
    ...(runtime !== undefined ? { runtime } : {}),
  });
}
