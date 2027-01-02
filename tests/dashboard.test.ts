import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import {
  buildPortfolioReport,
  forecastRevenue,
  type PortfolioReport,
} from "../src/analytics/portfolio.js";
import { openDatabase } from "../src/db/database.js";
import {
  countAuthFailuresSince,
  insertApiCallLog,
  insertDeployment,
  listActiveDashboardSessions,
  listAuthEvents,
  markAlertsSent,
  recordInventoryChanges,
  recordJobFailure,
  recordJobSuccess,
  revokeDashboardSessionsForUser,
  setKv,
  upsertDomains,
  upsertPlacements,
} from "../src/db/repository.js";
import {
  renderDeploymentsPage,
  renderOverviewPage,
  renderRecommendations,
  renderSiteDetailPage,
  renderSitesPage,
  renderSiteTable,
  renderTrendChart,
  type SiteListRow,
} from "../src/dashboard/render.js";
import { generateTotpCode, generateTotpSecret } from "../src/auth/totp.js";
import { buildStatusSnapshot } from "../src/dashboard/ops.js";
import {
  resolveDashboardAuth,
  startDashboardServer,
  type DashboardServer,
} from "../src/dashboard/server.js";
import { syncInventory } from "../src/sync/inventory.js";
import { syncStats, syncSubIdStats } from "../src/sync/stats.js";
import { fixtureClient } from "./helpers.js";
import {
  cleanupDir,
  makeTempDir,
  SAMPLE_REGISTRY_DIR,
  writeText,
} from "./site-helpers.js";

const NOW = new Date("2026-12-27T10:00:00.000Z");

async function seededDb(): Promise<DatabaseSync> {
  const db = openDatabase(":memory:");
  const client = fixtureClient();
  await syncInventory(client, db, { now: new Date("2026-12-27T00:00:00Z") });
  await syncStats(client, db, { startDate: "2026-12-20", finishDate: "2026-12-26" });
  await syncSubIdStats(client, db, { startDate: "2026-12-20", finishDate: "2026-12-26" });
  insertDeployment(db, {
    siteDomain: "example-tech.com",
    targetUrl: "https://example-tech.com",
    checkedAt: "2026-12-27T00:45:00.000Z",
    ok: true,
    pagesChecked: 5,
    placementsExpected: 13,
    placementsFound: 13,
    issues: [],
    details: { pages: [] },
  });
  insertDeployment(db, {
    siteDomain: "example-life.com",
    targetUrl: "https://example-life.com",
    checkedAt: "2026-12-27T00:45:00.000Z",
    ok: false,
    pagesChecked: 3,
    placementsExpected: 2,
    placementsFound: 1,
    issues: ["/posts/a/:slot_missing:in-article:222"],
    details: { pages: [] },
  });
  recordJobSuccess(db, {
    jobName: "sync-stats",
    runAt: "2026-12-27T09:30:00.000Z",
    durationMs: 120,
  });
  recordJobFailure(db, {
    jobName: "verify-sites",
    error: "browser crash",
    updatedAt: "2026-12-27T00:45:00.000Z",
  });
  insertApiCallLog(db, {
    url: "https://api3.example/stats.json",
    method: "GET",
    status: 200,
    attempt: 1,
    fromCache: false,
    durationMs: 42,
    ok: true,
    calledAt: "2026-12-27T09:30:00.000Z",
  });
  insertApiCallLog(db, {
    url: "https://api3.example/domains.json",
    method: "GET",
    status: 429,
    attempt: 2,
    fromCache: false,
    durationMs: 120,
    ok: false,
    calledAt: "2026-12-27T09:31:00.000Z",
  });
  markAlertsSent(
    db,
    [
      {
        key: "token_expiry:2027-01-15:warning",
        severity: "warning",
        message: "Token API Adsterra akan kedaluwarsa dalam 19 hari (2027-01-15).",
      },
    ],
    "2026-12-27T00:20:00.000Z",
  );
  recordInventoryChanges(db, "2026-12-27T00:10:00.000Z", [
    { kind: "new_domain", entityId: 11104450, title: "example-tech.com" },
  ]);
  setKv(db, "api_token_expires_at", "2027-01-15", "2026-12-27T00:00:00.000Z");
  setKv(db, "monthly_revenue_target_usd", "500", "2026-12-27T00:00:00.000Z");
  return db;
}

describe("dashboard render functions", () => {
  let db: DatabaseSync;
  let report: PortfolioReport;

  beforeAll(async () => {
    db = await seededDb();
    report = buildPortfolioReport(db, {
      startDate: "2026-12-20",
      endDate: "2026-12-26",
      sitesDir: "sites",
    });
  });

  afterAll(() => {
    db.close();
  });

  it("renders the overview page with KPIs, SVG chart, tables, and recommendations", () => {
    const html = renderOverviewPage(report, {
      days: 7,
      generatedAt: "2026-12-27T10:00:00.000Z",
    });
    expect(html).toContain("<!doctype html>");
    expect(html).toContain("<title>Portfolio Overview · Adsterra Dashboard</title>");
    expect(html).toContain("Portfolio Overview");
    expect(html).toContain("2026-12-20 s/d 2026-12-26 (UTC)");
    expect(html).toContain('class="active" href="/?days=7"');
    expect(html).toContain("$124.45");
    expect(html).toContain("94,260");
    expect(html).toContain("381");
    expect(html).toContain("<svg");
    expect(html).toContain("<rect");
    expect(html).toContain("Rekomendasi Optimasi");
    expect(html).toContain("CPM ID rendah");
    expect(html).toContain('href="/sites/example-tech.com"');
    expect(html).toContain("Negara Teratas");
    expect(html).toContain("Placement Teratas");
    expect(html).toContain("Placement Sub ID");
    expect(html).toContain("Popunder_1");
    expect(html).toContain("article");
    expect(html).toContain('<form class="range-form" method="get" action="/">');
    expect(html).toContain('value="2026-12-20"');
    expect(html).toContain("Proyeksi 7 Hari");
    expect(html).toContain('href="/placements/34895644"');
    expect(html).not.toContain("Target Bulanan");
    // No client-side JS is shipped.
    expect(html).not.toContain("<script");
  });

  it("filters a portfolio report by placement and computes moving-average forecast", () => {
    const scoped = buildPortfolioReport(db, {
      startDate: "2026-12-20",
      endDate: "2026-12-26",
      placementId: 34895644,
    });
    expect(scoped.placementId).toBe(34895644);
    expect(scoped.placements).toHaveLength(1);
    expect(scoped.placements[0]!.placementId).toBe(34895644);
    expect(scoped.totals.revenue).toBeLessThan(report.totals.revenue);
    expect(
      forecastRevenue([
        { date: "2026-12-25", impressions: 0, clicks: 0, ctr: 0, cpm: 0, revenue: 2 },
        { date: "2026-12-26", impressions: 0, clicks: 0, ctr: 0, cpm: 0, revenue: 4 },
      ]),
    ).toEqual({ basisDays: 2, avgDailyRevenue: 3, horizonDays: 7, projectedRevenue: 21 });
    expect(forecastRevenue([])).toMatchObject({ basisDays: 0, projectedRevenue: 0 });
  });

  it("escapes untrusted domain names in tables", () => {
    const html = renderSiteTable([
      {
        domainId: 1,
        domain: '<img src=x onerror="alert(1)">',
        revenue: 1,
        impressions: 100,
        clicks: 1,
        ctr: 1,
        cpm: 10,
        revenueChangePct: 0,
        impressionsChangePct: 0,
      },
    ]);
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(html).not.toContain("<script");
  });

  it("renders trend chart empty and zero states", () => {
    expect(renderTrendChart([])).toContain("Belum ada data.");
    expect(
      renderTrendChart([
        { date: "2026-12-26", impressions: 0, clicks: 0, ctr: 0, cpm: 0, revenue: 0 },
      ]),
    ).toContain("Belum ada revenue pada rentang ini.");
    const svg = renderTrendChart(report.daily);
    expect(svg).toContain('role="img"');
    expect(svg).toContain("<title>2026-12-26: $9.95 (7,537 imp)</title>");
    expect(svg).toContain(">12-20</text>");
    expect(svg).toContain(">12-26</text>");
  });

  it("renders recommendations with priority labels and empty state", () => {
    expect(renderRecommendations([])).toContain("Tidak ada rekomendasi");
    const html = renderRecommendations([
      { id: "a", priority: "high", category: "site", title: "Judul A", detail: "Detail A" },
      { id: "b", priority: "medium", category: "country", title: "Judul B", detail: "Detail B" },
      { id: "c", priority: "low", category: "tracking", title: "Judul C", detail: "Detail C" },
    ]);
    expect(html).toContain("PRIORITAS TINGGI");
    expect(html).toContain("PRIORITAS SEDANG");
    expect(html).toContain("INFO");
    expect(html).toContain("rec-high");
    expect(html).toContain("Detail B");
  });

  it("renders sites page, site detail page, and deployments page", () => {
    const rows: SiteListRow[] = [
      {
        domain: "example-tech.com",
        domainId: 11104450,
        siteStatus: "active",
        revenue: 10,
        impressions: 1000,
        cpm: 10,
        ctr: 1,
        revenueChangePct: 12.5,
        lastDeploymentAt: "2026-12-27T00:45:00.000Z",
        lastDeploymentOk: true,
      },
      {
        domain: "new-site.example",
        domainId: null,
        siteStatus: "pending_approval",
        revenue: 0,
        impressions: 0,
        cpm: 0,
        ctr: 0,
        revenueChangePct: null,
      },
    ];
    const sitesHtml = renderSitesPage(report, rows, { days: 14 });
    expect(sitesHtml).toContain("example-tech.com");
    expect(sitesHtml).toContain("new-site.example");
    expect(sitesHtml).toContain("pending_approval");
    expect(sitesHtml).toContain("✅ passed");
    expect(sitesHtml).toContain('href="/sites/example-tech.com"');

    const detail = renderSiteDetailPage({
      domain: "example-tech.com",
      report,
      siteStatus: "active",
      deployment: {
        id: 1,
        siteDomain: "example-tech.com",
        targetUrl: "https://example-tech.com",
        checkedAt: "2026-12-27T00:45:00.000Z",
        status: "passed",
        ok: true,
        pagesChecked: 5,
        placementsExpected: 13,
        placementsFound: 13,
        issues: [],
        details: null,
      },
      days: 7,
    });
    expect(detail).toContain("example-tech.com");
    expect(detail).toContain("Verifikasi Deploy Terakhir");
    expect(detail).toContain("✅ passed");
    expect(detail).toContain("13/13 placement");
    expect(detail).toContain('class="active" href="/sites/example-tech.com?days=7"');

    const noDeployment = renderSiteDetailPage({ domain: "example-tech.com", report });
    expect(noDeployment).toContain("Belum ada riwayat verifikasi deploy");

    const deploymentsHtml = renderDeploymentsPage([
      {
        id: 2,
        siteDomain: "example-life.com",
        targetUrl: "https://example-life.com",
        checkedAt: "2026-12-27T00:45:00.000Z",
        status: "failed",
        ok: false,
        pagesChecked: 3,
        placementsExpected: 2,
        placementsFound: 1,
        issues: ["slot_missing:in-article:222"],
        details: null,
      },
    ]);
    expect(deploymentsHtml).toContain("example-life.com");
    expect(deploymentsHtml).toContain("❌ failed");
    expect(deploymentsHtml).toContain("1/2");
    expect(deploymentsHtml).toContain("slot_missing:in-article:222");
    expect(renderDeploymentsPage([])).toContain("Belum ada riwayat verifikasi");
  });

  it("resolves single and multi-user dashboard auth", () => {
    expect(resolveDashboardAuth("admin", "secret")).toEqual({
      users: [{ username: "admin", password: "secret" }],
    });
    expect(resolveDashboardAuth(undefined, "secret")).toBeNull();
    expect(resolveDashboardAuth("admin", undefined)).toBeNull();
    expect(resolveDashboardAuth(undefined, undefined)).toBeNull();
    const users = [
      { username: "alice", password: "one" },
      { username: "bob", password: "two" },
    ];
    expect(resolveDashboardAuth("admin", "secret", users)).toEqual({ users });
    expect(resolveDashboardAuth(undefined, undefined, users)).toEqual({ users });
    expect(
      resolveDashboardAuth("alice", "one", users, {
        totpSecrets: { alice: "JBSWY3DPEHPK3PXP" },
        sessionSecret: "session",
      }),
    ).toMatchObject({ users, sessionSecret: "session" });
    expect(() =>
      resolveDashboardAuth("alice", "one", users, {
        totpSecrets: { alice: "JBSWY3DPEHPK3PXP" },
      }),
    ).toThrow(/DASHBOARD_SESSION_SECRET/);
  });
});

describe("dashboard HTTP server", () => {
  let db: DatabaseSync;
  let server: DashboardServer;

  beforeAll(async () => {
    db = await seededDb();
    server = await startDashboardServer({
      db,
      sitesDir: "sites",
      registryDir: SAMPLE_REGISTRY_DIR,
      port: 0,
      now: () => NOW,
      runtime: {
        transport: "live",
        baseUrl: "https://api3.adsterratools.com/publisher",
        apiKeyConfigured: true,
        telegramConfigured: true,
        alertQuietHours: "22:00-07:00",
        alertUtcOffsetMinutes: 420,
        verifyConcurrency: 8,
        statsSyncIntervalMinutes: 30,
        workerRetryDelayMs: 300000,
        usdIdrRate: 16000,
      },
    });
  });

  afterAll(async () => {
    await server.close();
    db.close();
  });

  it("serves the overview with security headers and filters by range", async () => {
    const res = await fetch(`${server.url}/?start=2026-12-20&end=2026-12-26`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    const html = await res.text();
    expect(html).toContain("Portfolio Overview");
    expect(html).toContain("$124.45");
    expect(html).toContain("example-tech.com");
    expect(html).toContain("Target Bulanan");
    expect(html).toContain("Proyeksi akhir bulan (run-rate)");
    expect(html).toContain("mode-live");
    expect(html).not.toContain("Mode DEMO/FIXTURE");

    const sevenDays = await fetch(`${server.url}/?days=7`);
    expect(sevenDays.status).toBe(200);
    const sevenHtml = await sevenDays.text();
    expect(sevenHtml).toContain("2026-12-21 s/d 2026-12-27 (UTC)");
    expect(sevenHtml).toContain('class="active" href="/?days=7"');
  });

  it("rejects invalid range parameters with 400", async () => {
    for (const query of ["start=bad", "days=0", "days=abc", "start=2026-12-27&end=2026-12-20"]) {
      const res = await fetch(`${server.url}/?${query}`);
      expect(res.status).toBe(400);
      expect(await res.text()).toContain("Parameter tidak valid");
    }
  });

  it("serves /sites, site detail, deployments, and 404 pages", async () => {
    const sites = await fetch(`${server.url}/sites?start=2026-12-20&end=2026-12-26`);
    expect(sites.status).toBe(200);
    const sitesHtml = await sites.text();
    expect(sitesHtml).toContain("Sites");
    expect(sitesHtml).toContain('href="/sites/example-tech.com"');
    expect(sitesHtml).toContain('href="/sites/example-life.com"');
    expect(sitesHtml).toContain("active");
    expect(sitesHtml).toContain("pending_approval");
    expect(sitesHtml).toContain("✅ passed");
    expect(sitesHtml).toContain("❌ failed");

    const tech = await fetch(
      `${server.url}/sites/example-tech.com?start=2026-12-20&end=2026-12-26`,
    );
    expect(tech.status).toBe(200);
    const techHtml = await tech.text();
    expect(techHtml).toContain("example-tech.com");
    expect(techHtml).toContain("Placements");
    expect(techHtml).toContain("Popunder_1");
    expect(techHtml).toContain("Verifikasi Deploy Terakhir");
    expect(techHtml).toContain("✅ passed");
    expect(techHtml).not.toContain("Popunder_2");

    const life = await fetch(
      `${server.url}/sites/example-life.com?start=2026-12-20&end=2026-12-26`,
    );
    expect(life.status).toBe(200);
    const lifeHtml = await life.text();
    expect(lifeHtml).toContain("❌ failed");
    expect(lifeHtml).toContain("slot_missing:in-article:222");

    const unknown = await fetch(`${server.url}/sites/unknown.example`);
    expect(unknown.status).toBe(404);
    expect(await unknown.text()).toContain("tidak ditemukan");

    const notFound = await fetch(`${server.url}/nope`);
    expect(notFound.status).toBe(404);
    expect(await notFound.text()).toContain("Halaman tidak ditemukan");

    const deployments = await fetch(`${server.url}/deployments`);
    expect(deployments.status).toBe(200);
    const depHtml = await deployments.text();
    expect(depHtml).toContain("example-tech.com");
    expect(depHtml).toContain("example-life.com");
    expect(depHtml).toContain("slot_missing:in-article:222");
  });

  it("serves operations status, alerts, changes, and API log pages", async () => {
    const status = await fetch(`${server.url}/status`);
    expect(status.status).toBe(200);
    const statusHtml = await status.text();
    expect(statusHtml).toContain("Status & Operasional");
    expect(statusHtml).toContain("sync-stats");
    expect(statusHtml).toContain("verify-sites");
    expect(statusHtml).toContain("Token API Adsterra");
    expect(statusHtml).toContain("$124.45");
    expect(statusHtml).toContain("$500.00");
    expect(statusHtml).toContain("warning");
    expect(statusHtml).toContain("Kesehatan Sistem");
    expect(statusHtml).toContain("Job worker gagal: verify-sites.");
    expect(statusHtml).toContain("Runtime & Konfigurasi");
    expect(statusHtml).toContain("terkonfigurasi");
    expect(statusHtml).toContain("22:00-07:00");
    expect(statusHtml).toContain("Proyeksi akhir bulan (run-rate)");
    expect(statusHtml).toContain("Disk VPS");
    expect(statusHtml).toContain("di bawah target");
    expect(statusHtml).toContain("Estimasi kurs Rp 16.000/USD");
    expect(statusHtml).toMatch(/Rp 1\.991\.\d{3}/);
    expect(statusHtml).not.toContain("ADSTERRA_API_KEY=");

    const statusRes = await fetch(`${server.url}/api/status`);
    expect(statusRes.status).toBe(200);
    const snapshot = (await statusRes.json()) as {
      jobSummary: { total: number; ok: number; error: number; never: number };
      tokenExpiry: { level: string; expiresOn: string } | null;
      apiSummary24h: { total: number; ok: number; errors: number; cached: number };
      revenueTarget: {
        configuredTargetUsd: number | null;
        monthToDateRevenue: number;
        daysInMonth: number;
        daysElapsed: number;
        projectedMonthEndRevenue: number;
        projectedVsTargetUsd: number | null;
        onTrack: boolean | null;
      };
      statsFreshness: { latestDate: string | null };
      counts: { alertsSent: number; inventoryChanges: number };
      runtime: {
        transport: string;
        apiKeyConfigured: boolean;
        verifyConcurrency: number;
        usdIdrRate: number | null;
      };
      health: { status: string; checks: Array<{ key: string; severity: string }> };
    };
    expect(snapshot.jobSummary).toEqual({ total: 8, ok: 1, error: 1, never: 6 });
    expect(snapshot.tokenExpiry).toMatchObject({ level: "warning", expiresOn: "2027-01-15" });
    expect(snapshot.apiSummary24h).toMatchObject({ total: 2, ok: 1, errors: 1, cached: 0 });
    expect(snapshot.revenueTarget.configuredTargetUsd).toBe(500);
    expect(snapshot.revenueTarget.monthToDateRevenue).toBeCloseTo(124.45, 2);
    expect(snapshot.revenueTarget.daysInMonth).toBe(31);
    expect(snapshot.revenueTarget.daysElapsed).toBe(27);
    expect(snapshot.revenueTarget.projectedMonthEndRevenue).toBeCloseTo(142.893, 2);
    expect(snapshot.revenueTarget.projectedVsTargetUsd).toBeCloseTo(-357.107, 2);
    expect(snapshot.revenueTarget.onTrack).toBe(false);
    expect(snapshot.statsFreshness.latestDate).toBe("2026-12-26");
    expect(snapshot.counts).toMatchObject({ alertsSent: 1, inventoryChanges: 1 });
    expect(snapshot.runtime).toMatchObject({
      transport: "live",
      apiKeyConfigured: true,
      verifyConcurrency: 8,
      usdIdrRate: 16000,
    });
    expect(snapshot.health.status).toBe("critical");
    expect(snapshot.health.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: "job_error", severity: "critical" }),
        expect.objectContaining({ key: "token_expiry", severity: "warning" }),
        expect.objectContaining({ key: "api_errors", severity: "warning" }),
      ]),
    );

    const alertsHtml = await (await fetch(`${server.url}/alerts`)).text();
    expect(alertsHtml).toContain("Token API Adsterra akan kedaluwarsa");
    expect(alertsHtml).toContain("token_expiry:2027-01-15:warning");

    const changesHtml = await (await fetch(`${server.url}/changes`)).text();
    expect(changesHtml).toContain("new_domain");
    expect(changesHtml).toContain("example-tech.com");

    const logHtml = await (await fetch(`${server.url}/api-log`)).text();
    expect(logHtml).toContain("https://api3.example/stats.json");
    expect(logHtml).toContain("https://api3.example/domains.json");
    const errorLogHtml = await (await fetch(`${server.url}/api-log?errors=1`)).text();
    expect(errorLogHtml).toContain("https://api3.example/domains.json");
    expect(errorLogHtml).not.toContain("https://api3.example/stats.json");

    const alertsJson = (await (await fetch(`${server.url}/api/alerts`)).json()) as {
      alerts: Array<{ key: string; severity: string }>;
    };
    expect(alertsJson.alerts).toHaveLength(1);
    expect(alertsJson.alerts[0]).toMatchObject({
      key: "token_expiry:2027-01-15:warning",
      severity: "warning",
    });

    const changesJson = (await (await fetch(`${server.url}/api/changes`)).json()) as {
      changes: Array<{ kind: string; title: string | null }>;
    };
    expect(changesJson.changes).toEqual([
      expect.objectContaining({ kind: "new_domain", title: "example-tech.com" }),
    ]);

    const apiLogJson = (await (await fetch(`${server.url}/api/api-log`)).json()) as {
      errorsOnly: boolean;
      logs: Array<{ url: string; ok: boolean }>;
    };
    expect(apiLogJson.errorsOnly).toBe(false);
    expect(apiLogJson.logs).toHaveLength(2);
    const apiLogErrors = (await (
      await fetch(`${server.url}/api/api-log?errors=1&limit=5`)
    ).json()) as {
      errorsOnly: boolean;
      logs: Array<{ url: string; ok: boolean }>;
    };
    expect(apiLogErrors.errorsOnly).toBe(true);
    expect(apiLogErrors.logs).toEqual([
      expect.objectContaining({ url: "https://api3.example/domains.json", ok: false }),
    ]);
  });

  it("hides demo sites from live views and labels fixture mode clearly", async () => {
    const liveReadiness = await fetch(`${server.url}/readiness`);
    expect(liveReadiness.status).toBe(200);
    const liveReadinessHtml = await liveReadiness.text();
    expect(liveReadinessHtml).toContain("Kesiapan Situs");
    expect(liveReadinessHtml).toContain("Belum ada folder situs");
    expect(liveReadinessHtml).not.toContain("example-tech.com");
    expect(liveReadinessHtml).not.toContain("example-life.com");
    expect(liveReadinessHtml).toContain("mode-live");
    expect(liveReadinessHtml).not.toContain("Mode DEMO/FIXTURE");

    const fixtureServer = await startDashboardServer({
      db,
      sitesDir: "sites",
      registryDir: SAMPLE_REGISTRY_DIR,
      port: 0,
      now: () => NOW,
      runtime: { transport: "fixture" },
    });
    try {
      const fixtureOverview = await (await fetch(`${fixtureServer.url}/`)).text();
      expect(fixtureOverview).toContain("DEMO/FIXTURE");
      expect(fixtureOverview).toContain("Mode DEMO/FIXTURE");
      const fixtureReadiness = await (await fetch(`${fixtureServer.url}/readiness`)).text();
      expect(fixtureReadiness).toContain("example-tech.com");
      expect(fixtureReadiness).toContain("example-life.com");
      expect(fixtureReadiness).toContain("DEMO");
      expect(fixtureReadiness).toContain("Langkah berikutnya");
      expect(fixtureReadiness).toContain("Daftarkan domain di dashboard Adsterra");
    } finally {
      await fixtureServer.close();
    }
  });

  it("serves placement drill-down and range forms", async () => {
    const placement = await fetch(
      `${server.url}/placements/34895644?start=2026-12-20&end=2026-12-26`,
    );
    expect(placement.status).toBe(200);
    const placementHtml = await placement.text();
    expect(placementHtml).toContain("Popunder_1");
    expect(placementHtml).toContain("Placement #34895644");
    expect(placementHtml).toContain("Placement Sub ID");
    expect(placementHtml).toContain(
      '<form class="range-form" method="get" action="/placements/34895644">',
    );
    expect(placementHtml).not.toContain("Popunder_2");

    const missingPlacement = await fetch(`${server.url}/placements/99999999`);
    expect(missingPlacement.status).toBe(404);

    const sitesHtml = await (
      await fetch(`${server.url}/sites?start=2026-12-20&end=2026-12-26`)
    ).text();
    expect(sitesHtml).toContain('<form class="range-form" method="get" action="/sites">');
    const detailHtml = await (
      await fetch(`${server.url}/sites/example-tech.com?start=2026-12-20&end=2026-12-26`)
    ).text();
    expect(detailHtml).toContain(
      '<form class="range-form" method="get" action="/sites/example-tech.com">',
    );
    expect(detailHtml).toContain("csv-export");
    expect(detailHtml).toContain("dataset=daily&amp;start=2026-12-20&amp;end=2026-12-26");
    expect(detailHtml).toContain("domain=example-tech.com");
    expect(placementHtml).toContain("csv-export");
    expect(placementHtml).toContain("placement=34895644");
  });

  it("serves JSON API endpoints", async () => {
    const health = await fetch(`${server.url}/api/health`);
    expect(health.status).toBe(200);
    const healthJson = (await health.json()) as Record<string, unknown>;
    expect(healthJson).toMatchObject({
      ok: true,
      time: NOW.toISOString(),
      domains: 2,
      statsRows: 147,
      deployments: 2,
    });

    const portfolio = await fetch(
      `${server.url}/api/portfolio?start=2026-12-20&end=2026-12-26`,
    );
    expect(portfolio.status).toBe(200);
    const body = (await portfolio.json()) as PortfolioReport;
    expect(body.totals.impressions).toBe(94260);
    expect(body.sites).toHaveLength(2);
    expect(body.recommendations.map((r) => r.id)).toContain("low_cpm_country:ID");

    const scoped = await fetch(
      `${server.url}/api/portfolio?start=2026-12-20&end=2026-12-26&domain=example-tech.com`,
    );
    const scopedBody = (await scoped.json()) as PortfolioReport;
    expect(scopedBody.sites).toHaveLength(1);
    expect(scopedBody.sites[0]!.domain).toBe("example-tech.com");
    expect(scopedBody.totals.impressions).toBeLessThan(body.totals.impressions);

    const placementScoped = await fetch(
      `${server.url}/api/portfolio?start=2026-12-20&end=2026-12-26&placement=34895644`,
    );
    expect(placementScoped.status).toBe(200);
    const placementBody = (await placementScoped.json()) as PortfolioReport;
    expect(placementBody.placementId).toBe(34895644);
    expect(placementBody.placements).toHaveLength(1);
    expect(placementBody.totals.revenue).toBeLessThan(body.totals.revenue);

    const badPlacement = await fetch(`${server.url}/api/portfolio?placement=abc`);
    expect(badPlacement.status).toBe(400);
    const unknownPlacement = await fetch(`${server.url}/api/portfolio?placement=99999999`);
    expect(unknownPlacement.status).toBe(404);

    const unknownDomain = await fetch(
      `${server.url}/api/portfolio?start=2026-12-20&end=2026-12-26&domain=nope.example`,
    );
    expect(unknownDomain.status).toBe(404);

    const badRange = await fetch(`${server.url}/api/portfolio?days=0`);
    expect(badRange.status).toBe(400);
    expect(await badRange.json()).toMatchObject({ error: expect.stringContaining("days") });

    const unknownApi = await fetch(`${server.url}/api/nope`);
    expect(unknownApi.status).toBe(404);
  });

  it("exports CSV datasets and handles HTTP methods/HEAD", async () => {
    const res = await fetch(
      `${server.url}/export.csv?dataset=placements&start=2026-12-20&end=2026-12-26`,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/csv");
    expect(res.headers.get("content-disposition")).toContain("attachment;");
    expect(res.headers.get("content-disposition")).toContain(
      "adsterra-placements-2026-12-20_2026-12-26.csv",
    );
    const csv = await res.text();
    expect(csv.split("\n")[0]).toBe(
      "placementId,placementTitle,domain,slot,impressions,clicks,ctr,cpm,revenue,revenueChangePct",
    );
    expect(csv).toContain("Popunder_1");

    const badDataset = await fetch(`${server.url}/export.csv?dataset=nope`);
    expect(badDataset.status).toBe(400);

    const scopedCsv = await fetch(
      `${server.url}/export.csv?dataset=placements&start=2026-12-20&end=2026-12-26&domain=example-tech.com&placement=34895644`,
    );
    expect(scopedCsv.status).toBe(200);
    const scopedCsvText = await scopedCsv.text();
    expect(scopedCsvText).toContain("Popunder_1");
    expect(scopedCsvText).not.toContain("Popunder_2");
    expect(scopedCsvText).not.toContain("example-life.com");
    const badCsvPlacement = await fetch(`${server.url}/export.csv?placement=abc`);
    expect(badCsvPlacement.status).toBe(400);
    const missingCsvDomain = await fetch(`${server.url}/export.csv?domain=nope.example`);
    expect(missingCsvDomain.status).toBe(404);
    const missingCsvPlacement = await fetch(`${server.url}/export.csv?placement=99999999`);
    expect(missingCsvPlacement.status).toBe(404);

    const post = await fetch(`${server.url}/`, { method: "POST" });
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET, HEAD");

    const head = await fetch(`${server.url}/`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(Number(head.headers.get("content-length"))).toBeGreaterThan(100);
    expect(await head.text()).toBe("");
  });

  it("reads backup status sidecars and reports missing offsite backup", async () => {
    const backupDir = makeTempDir("adsterra-backup-status-");
    writeText(
      backupDir,
      "last-backup.json",
      JSON.stringify({
        file: `${backupDir}/adsterra-20270101T234833Z.db.gz`,
        completedAt: "2026-12-27T00:00:00.000Z",
        bytes: 16384,
      }),
    );
    writeText(
      backupDir,
      "last-verify.json",
      JSON.stringify({
        ok: true,
        verifiedAt: "2026-12-27T00:10:00.000Z",
        file: "adsterra-20270101T234833Z.db.gz",
        integrity: "ok",
        counts: "domains=1,placements=4",
      }),
    );
    const backupServer = await startDashboardServer({
      db,
      port: 0,
      now: () => NOW,
      backupDir,
      runtime: { transport: "live" },
    });
    try {
      const statusHtml = await (await fetch(`${backupServer.url}/status`)).text();
      expect(statusHtml).toContain("Backup & Restore");
      expect(statusHtml).toContain("Disk VPS");
      expect(statusHtml).toContain("Path: /");
      expect(statusHtml).toContain("adsterra-20270101T234833Z.db.gz");
      expect(statusHtml).toContain("16.0 KB");
      expect(statusHtml).toContain("domains=1,placements=4");
      expect(statusHtml).toContain("Belum ada upload backup offsite");

      const statusJson = (await (await fetch(`${backupServer.url}/api/status`)).json()) as {
        backup: {
          lastBackup: { bytes: number } | null;
          lastVerify: { ok: boolean } | null;
          lastOffsite: unknown;
        };
        health: { checks: Array<{ key: string }> };
      };
      expect(statusJson.backup.lastBackup?.bytes).toBe(16384);
      expect(statusJson.backup.lastVerify?.ok).toBe(true);
      expect(statusJson.backup.lastOffsite).toBeNull();
      const keys = statusJson.health.checks.map((check) => check.key);
      expect(keys).toContain("backup_offsite_missing");
      expect(keys).not.toContain("backup_stale");
    } finally {
      await backupServer.close();
      cleanupDir(backupDir);
    }
  });

  it("shows all account placements including zero traffic age and coverage", async () => {
    const db = openDatabase(":memory:");
    upsertDomains(
      db,
      [{ id: 11104450, title: "example-tech.com" }],
      "2026-12-20T00:00:00.000Z",
    );
    upsertPlacements(
      db,
      [
        { id: 34895644, domain_id: 11104450, title: "Popunder_1" },
        { id: 99990001, domain_id: 11104450, title: "ZeroTraffic_1" },
      ],
      "2026-12-20T00:00:00.000Z",
    );
    const placementServer = await startDashboardServer({
      db,
      port: 0,
      now: () => NOW,
      runtime: { transport: "live" },
    });
    try {
      const overview = await (await fetch(`${placementServer.url}/`)).text();
      expect(overview).toContain("Popunder_1");
      expect(overview).toContain("ZeroTraffic_1");
      expect(overview).toContain("belum ada traffic · terdaftar 7 hari");
      expect(overview).toContain('href="/placements/99990001"');
      expect(overview).toContain("table-controls");

      const filtered = await (await fetch(`${placementServer.url}/?traffic=has`)).text();
      expect(filtered).not.toContain("ZeroTraffic_1");
      expect(filtered).toContain("Belum ada data placement");

      const sites = await (await fetch(`${placementServer.url}/sites`)).text();
      expect(sites).toContain("0/2 traffic");

      const detail = await fetch(`${placementServer.url}/sites/example-tech.com`);
      expect(detail.status).toBe(200);
      const detailHtml = await detail.text();
      expect(detailHtml).toContain("ZeroTraffic_1");
      expect(detailHtml).toContain("belum ada traffic · terdaftar 7 hari");
      expect(detailHtml).toContain("0/2 traffic");
      expect(detailHtml).toContain("2 placement · 0 sudah traffic · 2 belum");

      const placement = await fetch(`${placementServer.url}/placements/99990001`);
      expect(placement.status).toBe(200);
      const placementHtml = await placement.text();
      expect(placementHtml).toContain("ZeroTraffic_1");
      expect(placementHtml).toContain("Belum ada data statistik untuk placement ini");
    } finally {
      await placementServer.close();
      db.close();
    }
  });

  it("gives a low-disk-space health warning when free space is below thresholds", () => {
    const snapshot = buildStatusSnapshot(db, NOW, null, null, {
      path: "/",
      totalBytes: 100 * 1024 ** 3,
      freeBytes: 4 * 1024 ** 3,
      usedBytes: 96 * 1024 ** 3,
      usedPct: 96,
      freePct: 4,
      lowSpace: true,
    });
    expect(snapshot.disk).toMatchObject({ path: "/", lowSpace: true });
    expect(snapshot.health.checks.map((check) => check.key)).toContain("disk_low_space");
  });

  it("sorts tables with GET params and supports optional auto-refresh", async () => {
    const api = (await (
      await fetch(`${server.url}/api/portfolio?start=2026-12-20&end=2026-12-26`)
    ).json()) as PortfolioReport;
    const expectedIds = [...api.placements]
      .sort((a, b) => a.cpm - b.cpm || b.revenue - a.revenue)
      .slice(0, 10)
      .map((placement) => String(placement.placementId));
    const sortedHtml = await (
      await fetch(
        `${server.url}/?start=2026-12-20&end=2026-12-26&sort=cpm&dir=asc`,
      )
    ).text();
    const renderedIds = [...sortedHtml.matchAll(/href="\/placements\/(\d+)"/g)].map(
      (match) => match[1]!,
    );
    expect(renderedIds.slice(0, expectedIds.length)).toEqual(expectedIds);
    expect(sortedHtml).toContain("table-controls");
    expect(sortedHtml).toContain("sort=cpm");

    const refreshed = await (await fetch(`${server.url}/status?refresh=60`)).text();
    expect(refreshed).toContain('<meta http-equiv="refresh" content="60">');
    const normal = await (await fetch(`${server.url}/status`)).text();
    expect(normal).not.toContain('http-equiv="refresh"');
    const invalidRefresh = await (await fetch(`${server.url}/status?refresh=5`)).text();
    expect(invalidRefresh).not.toContain('http-equiv="refresh"');
  });

  it("shows site build manifest status in readiness", async () => {
    const siteDistDir = makeTempDir("adsterra-site-dist-");
    writeText(
      siteDistDir,
      "example-tech.com/manifest.json",
      JSON.stringify({
        domain: "example-tech.com",
        status: "active",
        builtAt: "2026-12-27T00:00:00.000Z",
        pages: [{ path: "/" }, { path: "/about/" }, { path: "/posts/a/" }],
        placements: [],
      }),
    );
    const readinessServer = await startDashboardServer({
      db,
      sitesDir: "sites",
      registryDir: SAMPLE_REGISTRY_DIR,
      siteDistDir,
      port: 0,
      now: () => NOW,
      runtime: { transport: "fixture" },
    });
    try {
      const html = await (await fetch(`${readinessServer.url}/readiness`)).text();
      expect(html).toContain("Build terakhir");
      expect(html).toContain("2026-12-27T00:00:00.000Z");
      expect(html).toContain("3 halaman");
      expect(html).toContain("status active");
    } finally {
      await readinessServer.close();
      cleanupDir(siteDistDir);
    }
  });

  it("rate-limits failed Basic Auth attempts per user and recovers after lockout", async () => {
    let clock = NOW.getTime();
    const limitedServer = await startDashboardServer({
      db,
      port: 0,
      now: () => new Date(clock),
      auth: {
        users: [
          { username: "admin", password: "secret" },
          { username: "bob", password: "hunter2" },
        ],
      },
      authRateLimit: { maxFailures: 2, windowMs: 60_000, lockoutMs: 10_000 },
    });
    try {
      const wrong = {
        authorization: `Basic ${Buffer.from("admin:wrong").toString("base64")}`,
      };
      const right = {
        authorization: `Basic ${Buffer.from("admin:secret").toString("base64")}`,
      };
      const bob = {
        authorization: `Basic ${Buffer.from("bob:hunter2").toString("base64")}`,
      };
      const first = await fetch(`${limitedServer.url}/`, { headers: wrong });
      expect(first.status).toBe(401);
      const second = await fetch(`${limitedServer.url}/`, { headers: wrong });
      expect(second.status).toBe(429);
      expect(second.headers.get("retry-after")).toBe("10");
      expect(await second.text()).toContain("Terlalu banyak percobaan login gagal");
      const stillLocked = await fetch(`${limitedServer.url}/`, { headers: right });
      expect(stillLocked.status).toBe(429);
      const bobStillAllowed = await fetch(`${limitedServer.url}/`, { headers: bob });
      expect(bobStillAllowed.status).toBe(200);
      clock += 11_000;
      const unlocked = await fetch(`${limitedServer.url}/`, { headers: right });
      expect(unlocked.status).toBe(200);
      const wrongAgain = await fetch(`${limitedServer.url}/`, { headers: wrong });
      expect(wrongAgain.status).toBe(401);
    } finally {
      await limitedServer.close();
    }
  });

  it("enforces Basic Auth when configured", async () => {
    const authServer = await startDashboardServer({
      db,
      sitesDir: "sites",
      registryDir: SAMPLE_REGISTRY_DIR,
      port: 0,
      now: () => NOW,
      auth: { users: [{ username: "admin", password: "secret" }] },
    });
    try {
      const unauth = await fetch(`${authServer.url}/`);
      expect(unauth.status).toBe(401);
      expect(unauth.headers.get("www-authenticate")).toContain("Basic");
      expect(await unauth.text()).toContain("401 Unauthorized");

      const apiUnauth = await fetch(`${authServer.url}/api/health`);
      expect(apiUnauth.status).toBe(401);

      const wrong = await fetch(`${authServer.url}/`, {
        headers: {
          authorization: `Basic ${Buffer.from("admin:wrong").toString("base64")}`,
        },
      });
      expect(wrong.status).toBe(401);

      const ok = await fetch(`${authServer.url}/?start=2026-12-20&end=2026-12-26`, {
        headers: {
          authorization: `Basic ${Buffer.from("admin:secret").toString("base64")}`,
        },
      });
      expect(ok.status).toBe(200);
      expect(await ok.text()).toContain("Portfolio Overview");
    } finally {
      await authServer.close();
    }
  });

  it("enforces MFA login via Google Authenticator TOTP and session cookie", async () => {
    const secretAlice = generateTotpSecret();
    const secretBob = generateTotpSecret();
    const clock = NOW.getTime();
    const mfaServer = await startDashboardServer({
      db,
      port: 0,
      now: () => new Date(clock),
      runtime: { transport: "live", mfaEnabled: true },
      auth: {
        users: [
          { username: "alice", password: "alice-pw" },
          { username: "bob", password: "bob-pw" },
        ],
        totpSecrets: { alice: secretAlice, bob: secretBob },
        sessionSecret: "test-session-secret",
        sessionTtlMs: 60_000,
      },
    });
    try {
      const root = await fetch(`${mfaServer.url}/`, { redirect: "manual" });
      expect(root.status).toBe(303);
      expect(root.headers.get("location")).toBe("/login?next=%2F");

      const apiUnauth = await fetch(`${mfaServer.url}/api/health`);
      expect(apiUnauth.status).toBe(401);
      expect(await apiUnauth.json()).toEqual({ error: "Login required" });

      const loginPage = await fetch(`${mfaServer.url}/login`);
      expect(loginPage.status).toBe(200);
      const loginHtml = await loginPage.text();
      expect(loginHtml).toContain('action="/login"');
      expect(loginHtml).toContain("Google Authenticator");
      expect(loginHtml).toContain('name="totp"');

      const code = generateTotpCode(secretAlice, clock);
      const loginRes = await fetch(`${mfaServer.url}/login`, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          username: "alice",
          password: "alice-pw",
          totp: code,
          next: "/",
        }).toString(),
      });
      expect(loginRes.status).toBe(303);
      expect(loginRes.headers.get("location")).toBe("/");
      const setCookie = loginRes.headers.get("set-cookie") ?? "";
      expect(setCookie).toContain("adsterra_session=");
      expect(setCookie).toContain("HttpOnly");
      expect(setCookie).toContain("SameSite=Lax");
      expect(setCookie).toContain("Max-Age=60");
      const cookie = setCookie.split(";")[0]!;

      const health = await fetch(`${mfaServer.url}/api/health`, { headers: { cookie } });
      expect(health.status).toBe(200);
      expect(await health.json()).toMatchObject({ ok: true });
      const overview = await fetch(`${mfaServer.url}/`, { headers: { cookie } });
      expect(overview.status).toBe(200);
      const overviewHtml = await overview.text();
      expect(overviewHtml).toContain("Portfolio Overview");
      expect(overviewHtml).toContain('href="/logout"');

      const wrongRes = await fetch(`${mfaServer.url}/login`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          username: "alice",
          password: "alice-pw",
          totp: "000000",
          next: "/",
        }).toString(),
      });
      expect(wrongRes.status).toBe(401);
      expect(await wrongRes.text()).toContain(
        "Username, password, atau kode Google Authenticator salah",
      );

      const logout = await fetch(`${mfaServer.url}/logout`, {
        headers: { cookie },
        redirect: "manual",
      });
      expect(logout.status).toBe(303);
      expect(logout.headers.get("location")).toBe("/login");
      expect(logout.headers.get("set-cookie")).toContain("Max-Age=0");
    } finally {
      await mfaServer.close();
    }
  });

  it("expires MFA sessions and rate-limits failed TOTP logins", async () => {
    const secret = generateTotpSecret();
    let clock = NOW.getTime();
    const expiringServer = await startDashboardServer({
      db,
      port: 0,
      now: () => new Date(clock),
      auth: {
        users: [{ username: "alice", password: "alice-pw" }],
        totpSecrets: { alice: secret },
        sessionSecret: "test-session-secret",
        sessionTtlMs: 60_000,
      },
      authRateLimit: { maxFailures: 2, windowMs: 60_000, lockoutMs: 10_000 },
    });
    try {
      const login = await fetch(`${expiringServer.url}/login`, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          username: "alice",
          password: "alice-pw",
          totp: generateTotpCode(secret, clock),
          next: "/status",
        }).toString(),
      });
      expect(login.status).toBe(303);
      expect(login.headers.get("location")).toBe("/status");
      const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
      expect((await fetch(`${expiringServer.url}/api/health`, { headers: { cookie } })).status).toBe(
        200,
      );
      clock += 61_000;
      expect((await fetch(`${expiringServer.url}/api/health`, { headers: { cookie } })).status).toBe(
        401,
      );

      const badBody = () =>
        new URLSearchParams({
          username: "alice",
          password: "alice-pw",
          totp: "000000",
          next: "/",
        }).toString();
      const firstBad = await fetch(`${expiringServer.url}/login`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: badBody(),
      });
      expect(firstBad.status).toBe(401);
      const secondBad = await fetch(`${expiringServer.url}/login`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: badBody(),
      });
      expect(secondBad.status).toBe(429);
      expect(secondBad.headers.get("retry-after")).toBe("10");
      const lockedGood = await fetch(`${expiringServer.url}/login`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          username: "alice",
          password: "alice-pw",
          totp: generateTotpCode(secret, clock),
          next: "/",
        }).toString(),
      });
      expect(lockedGood.status).toBe(429);
    } finally {
      await expiringServer.close();
    }
  });

  it("revokes MFA sessions per user and records auth audit events", async () => {
    const secretAlice = generateTotpSecret();
    const secretBob = generateTotpSecret();
    const clock = NOW.getTime();
    const auditServer = await startDashboardServer({
      db,
      port: 0,
      now: () => new Date(clock),
      auth: {
        users: [
          { username: "alice", password: "a-pass" },
          { username: "bob", password: "b-pass" },
        ],
        totpSecrets: { alice: secretAlice, bob: secretBob },
        sessionSecret: "audit-secret",
        sessionTtlMs: 60_000,
      },
    });
    try {
      const login = async (username: string, password: string, secret: string) => {
        const res = await fetch(`${auditServer.url}/login`, {
          method: "POST",
          redirect: "manual",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            username,
            password,
            totp: generateTotpCode(secret, clock),
            next: "/",
          }).toString(),
        });
        expect(res.status).toBe(303);
        return (res.headers.get("set-cookie") ?? "").split(";")[0]!;
      };
      const aliceCookie = await login("alice", "a-pass", secretAlice);
      const bobCookie = await login("bob", "b-pass", secretBob);
      const active = listActiveDashboardSessions(db, new Date(clock).toISOString());
      expect(active.filter((session) => session.username === "alice").length).toBeGreaterThan(0);
      expect(active.filter((session) => session.username === "bob").length).toBeGreaterThan(0);
      expect(
        listAuthEvents(db, 20).some(
          (event) => event.username === "alice" && event.event === "login_success",
        ),
      ).toBe(true);

      const bad = await fetch(`${auditServer.url}/login`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          username: "alice",
          password: "wrong",
          totp: "000000",
          next: "/",
        }).toString(),
      });
      expect(bad.status).toBe(401);
      expect(
        listAuthEvents(db, 20).some(
          (event) => event.username === "alice" && event.event === "login_failure",
        ),
      ).toBe(true);
      expect(countAuthFailuresSince(db, "2026-12-27T00:00:00.000Z")).toBeGreaterThanOrEqual(1);

      const revoked = revokeDashboardSessionsForUser(db, "alice", new Date(clock).toISOString());
      expect(revoked).toBeGreaterThan(0);
      expect(
        (await fetch(`${auditServer.url}/api/health`, { headers: { cookie: aliceCookie } })).status,
      ).toBe(401);
      expect(
        (await fetch(`${auditServer.url}/api/health`, { headers: { cookie: bobCookie } })).status,
      ).toBe(200);

      const logout = await fetch(`${auditServer.url}/logout`, {
        headers: { cookie: bobCookie },
        redirect: "manual",
      });
      expect(logout.status).toBe(303);
      expect(
        (await fetch(`${auditServer.url}/api/health`, { headers: { cookie: bobCookie } })).status,
      ).toBe(401);
      expect(
        listAuthEvents(db, 20).some(
          (event) => event.username === "bob" && event.event === "logout",
        ),
      ).toBe(true);
    } finally {
      await auditServer.close();
    }
  });

  it("accepts any configured user in multi-user Basic Auth", async () => {
    const multiServer = await startDashboardServer({
      db,
      port: 0,
      now: () => NOW,
      auth: {
        users: [
          { username: "alice", password: "alice-pass" },
          { username: "bob", password: "bob-pass:with-colon" },
        ],
      },
    });
    try {
      for (const [user, pass] of [
        ["alice", "alice-pass"],
        ["bob", "bob-pass:with-colon"],
      ] as const) {
        const res = await fetch(`${multiServer.url}/api/health`, {
          headers: { authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}` },
        });
        expect(res.status).toBe(200);
      }
      const wrong = await fetch(`${multiServer.url}/api/health`, {
        headers: { authorization: `Basic ${Buffer.from("alice:wrong").toString("base64")}` },
      });
      expect(wrong.status).toBe(401);
    } finally {
      await multiServer.close();
    }
  });
});

describe("dashboard HTTP server — empty database", () => {
  it("hides demo folder sites from live /sites but shows them in fixture mode", async () => {
    const db = openDatabase(":memory:");
    const liveServer = await startDashboardServer({
      db,
      sitesDir: "sites",
      registryDir: SAMPLE_REGISTRY_DIR,
      port: 0,
      now: () => NOW,
      runtime: { transport: "live" },
    });
    const fixtureServer = await startDashboardServer({
      db,
      sitesDir: "sites",
      registryDir: SAMPLE_REGISTRY_DIR,
      port: 0,
      now: () => NOW,
      runtime: { transport: "fixture" },
    });
    try {
      const liveSites = await (await fetch(`${liveServer.url}/sites`)).text();
      expect(liveSites).toContain("Belum ada situs");
      expect(liveSites).not.toContain("example-tech.com");
      expect(liveSites).not.toContain("example-life.com");

      const fixtureSites = await (await fetch(`${fixtureServer.url}/sites`)).text();
      expect(fixtureSites).toContain("example-tech.com");
      expect(fixtureSites).toContain("example-life.com");
    } finally {
      await liveServer.close();
      await fixtureServer.close();
      db.close();
    }
  });

  it("renders friendly empty states", async () => {
    const db = openDatabase(":memory:");
    const server = await startDashboardServer({ db, port: 0, now: () => NOW });
    try {
      const overview = await fetch(`${server.url}/?days=14`);
      expect(overview.status).toBe(200);
      const html = await overview.text();
      expect(html).toContain("Belum ada data statistik pada rentang ini");
      expect(html).toContain("Belum ada data situs");

      const sites = await fetch(`${server.url}/sites`);
      expect(sites.status).toBe(200);
      expect(await sites.text()).toContain("Belum ada situs");

      const deployments = await fetch(`${server.url}/deployments`);
      expect(deployments.status).toBe(200);
      expect(await deployments.text()).toContain("Belum ada riwayat verifikasi");

      const status = await fetch(`${server.url}/status`);
      expect(status.status).toBe(200);
      expect(await status.text()).toContain("Status & Operasional");
      const alerts = await fetch(`${server.url}/alerts`);
      expect(alerts.status).toBe(200);
      expect(await alerts.text()).toContain("Belum ada alert terkirim");
      const changes = await fetch(`${server.url}/changes`);
      expect(changes.status).toBe(200);
      expect(await changes.text()).toContain("Belum ada perubahan inventory");
      const apiLog = await fetch(`${server.url}/api-log`);
      expect(apiLog.status).toBe(200);
      expect(await apiLog.text()).toContain("Belum ada panggilan API tercatat");
      const readiness = await fetch(`${server.url}/readiness`);
      expect(readiness.status).toBe(200);
      expect(await readiness.text()).toContain("Belum ada folder situs");
      const missingPlacement = await fetch(`${server.url}/placements/1`);
      expect(missingPlacement.status).toBe(404);

      const health = (await (await fetch(`${server.url}/api/health`)).json()) as Record<
        string,
        unknown
      >;
      expect(health).toMatchObject({ ok: true, statsRows: 0, domains: 0, deployments: 0 });
      const statusJson = (await (await fetch(`${server.url}/api/status`)).json()) as {
        tokenExpiry: unknown;
        revenueTarget: { configuredTargetUsd: number | null };
        jobSummary: { total: number; never: number };
        runtime: unknown;
        health: { status: string; checks: Array<{ key: string }> };
      };
      expect(statusJson.tokenExpiry).toBeNull();
      expect(statusJson.revenueTarget.configuredTargetUsd).toBeNull();
      expect(statusJson.jobSummary).toMatchObject({ total: 8, never: 8 });
      expect(statusJson.runtime).toBeNull();
      expect(statusJson.health.status).toBe("warning");
      expect(statusJson.health.checks.map((check) => check.key)).toEqual(
        expect.arrayContaining(["sync_never", "token_unset", "no_domains"]),
      );
    } finally {
      await server.close();
      db.close();
    }
  });
});
