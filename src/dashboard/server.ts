import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import type { DashboardUser } from "../config.js";
import { EXPORT_DATASETS, exportPortfolioCsv, type ExportDataset } from "../analytics/csv.js";
import { buildPortfolioReport, resolvePortfolioDates } from "../analytics/portfolio.js";
import {
  countRows,
  getLatestDeployment,
  getPlacementCoverage,
  getPlacementFirstSeen,
  listAlertsSent,
  listApiCallLog,
  listDeployments,
  listDomains,
  listInventoryChanges,
  listPlacementsBasic,
} from "../db/repository.js";
import { loadAllSites } from "../site/config.js";
import { escapeHtml } from "../site/html.js";
import {
  buildReadinessRows,
  buildRevenueTargetStatus,
  buildStatusSnapshot,
  readBackupStatus,
  type DashboardRuntimeInfo,
} from "./ops.js";
import {
  DEFAULT_TABLE_QUERY,
  renderAlertsPage,
  renderApiLogPage,
  renderChangesPage,
  renderDeploymentsPage,
  renderMessagePage,
  renderOverviewPage,
  renderPlacementDetailPage,
  renderReadinessPage,
  renderSiteDetailPage,
  renderSitesPage,
  renderStatusPage,
  type PlacementDisplayRow,
  type SiteListRow,
  type TableQuery,
} from "./render.js";

const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'self'; base-uri 'none'",
};

export interface DashboardAuth {
  users: DashboardUser[];
}

export interface DashboardOptions {
  db: DatabaseSync;
  sitesDir?: string;
  registryDir?: string;
  now?: () => Date;
  auth?: DashboardAuth | null;
  /** Non-secret runtime config shown on /status (mode, quiet hours, etc.). */
  runtime?: DashboardRuntimeInfo | null;
  /** Static site build output directory (for readiness manifest status). */
  siteDistDir?: string | null;
  /** Directory containing backup sidecar JSON files (null disables backup status). */
  backupDir?: string | null;
  /** Failed Basic Auth limiter; `false` disables it. */
  authRateLimit?:
    | false
    | { maxFailures?: number; windowMs?: number; lockoutMs?: number };
}

export interface DashboardServerOptions extends DashboardOptions {
  host?: string;
  port?: number;
}

export interface DashboardServer {
  url: string;
  port: number;
  close: () => Promise<void>;
}

interface RangeParams {
  startDate?: string;
  endDate?: string;
  days?: number;
  error?: string;
}

function parseRangeParams(params: URLSearchParams, now: Date): RangeParams {
  const start = params.get("start") ?? undefined;
  const end = params.get("end") ?? undefined;
  const daysRaw = params.get("days") ?? undefined;
  try {
    if (start !== undefined || end !== undefined) {
      const period = resolvePortfolioDates({ startDate: start, endDate: end, now });
      return { startDate: period.startDate, endDate: period.endDate, days: period.days };
    }
    if (daysRaw !== undefined) {
      const days = Number(daysRaw);
      if (!Number.isInteger(days) || days < 1 || days > 366) {
        return { error: "Parameter days harus bilangan bulat 1..366" };
      }
      return { days };
    }
    return { days: 14 };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

function parseBasicCredentials(header: string | undefined): DashboardUser | null {
  if (!header || !header.startsWith("Basic ")) return null;
  try {
    const decoded = Buffer.from(header.slice(6).trim(), "base64").toString("utf8");
    const separator = decoded.indexOf(":");
    if (separator < 0) return null;
    return {
      username: decoded.slice(0, separator),
      password: decoded.slice(separator + 1),
    };
  } catch {
    return null;
  }
}

function safePasswordEqual(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, "utf8");
  const rightBuf = Buffer.from(right, "utf8");
  if (leftBuf.length !== rightBuf.length) return false;
  return timingSafeEqual(leftBuf, rightBuf);
}

function authenticateDashboard(
  header: string | undefined,
  auth: DashboardAuth,
): DashboardUser | null {
  const credentials = parseBasicCredentials(header);
  if (!credentials) return null;
  for (const user of auth.users) {
    if (user.username === credentials.username && safePasswordEqual(user.password, credentials.password)) {
      return user;
    }
  }
  return null;
}

function parseTableQuery(params: URLSearchParams): TableQuery {
  const sortRaw = params.get("sort");
  const sort: TableQuery["sort"] =
    sortRaw === "revenue" || sortRaw === "impressions" || sortRaw === "cpm" || sortRaw === "ctr"
      ? sortRaw
      : DEFAULT_TABLE_QUERY.sort;
  const dirRaw = params.get("dir");
  const dir: TableQuery["dir"] = dirRaw === "asc" || dirRaw === "desc" ? dirRaw : DEFAULT_TABLE_QUERY.dir;
  const trafficRaw = params.get("traffic");
  const traffic: TableQuery["traffic"] =
    trafficRaw === "all" || trafficRaw === "has" || trafficRaw === "none"
      ? trafficRaw
      : DEFAULT_TABLE_QUERY.traffic;
  return { sort, dir, traffic };
}

function applyAutoRefresh(html: string, url: URL): string {
  const raw = url.searchParams.get("refresh");
  if (raw === null) return html;
  const seconds = Number(raw);
  if (!Number.isInteger(seconds) || seconds < 15 || seconds > 3600) return html;
  return html.replace("</head>", `  <meta http-equiv="refresh" content="${seconds}">\n</head>`);
}

function withAccountPlacements(
  db: DatabaseSync,
  report: ReturnType<typeof buildPortfolioReport>,
  now: Date,
): ReturnType<typeof buildPortfolioReport> {
  if (report.placementId !== undefined) return report;
  const existing = new Set(report.placements.map((placement) => placement.placementId));
  const domainTitles = new Map(listDomains(db).map((domain) => [domain.id, domain.title] as const));
  const firstSeen = getPlacementFirstSeen(db);
  const zeroTrafficDaysFor = (placementId: number): number | null => {
    const seen = firstSeen.get(placementId);
    if (!seen) return null;
    const ms = Date.parse(seen);
    if (!Number.isFinite(ms)) return null;
    return Math.max(0, Math.floor((now.getTime() - ms) / 86_400_000));
  };
  const basePlacements: PlacementDisplayRow[] = report.placements.map((placement) => ({
    ...placement,
    zeroTrafficDays: zeroTrafficDaysFor(placement.placementId),
  }));
  const extras: PlacementDisplayRow[] = listPlacementsBasic(db)
    .filter((placement) => {
      if (report.domainId !== undefined && placement.domainId !== report.domainId) return false;
      return !existing.has(placement.id);
    })
    .map((placement) => ({
      placementId: placement.id,
      placementTitle: placement.title,
      domainId: placement.domainId,
      domain: domainTitles.get(placement.domainId) ?? `Domain #${placement.domainId}`,
      impressions: 0,
      clicks: 0,
      ctr: 0,
      cpm: 0,
      revenue: 0,
      revenueChangePct: null,
      impressionsChangePct: null,
      zeroTrafficDays: zeroTrafficDaysFor(placement.id),
    }));
  return {
    ...report,
    placements: [...basePlacements, ...extras].sort(
      (a, b) =>
        b.revenue - a.revenue ||
        b.impressions - a.impressions ||
        a.placementId - b.placementId,
    ),
  };
}

function buildSiteListRows(
  db: DatabaseSync,
  report: ReturnType<typeof buildPortfolioReport>,
  sitesDir: string | undefined,
  registryDir: string,
  hideDemo = false,
): SiteListRow[] {
  const rows = new Map<string, SiteListRow>();
  const addRow = (row: SiteListRow): void => {
    if (!rows.has(row.domain.toLowerCase())) rows.set(row.domain.toLowerCase(), row);
  };
  for (const site of report.sites) {
    addRow({
      domain: site.domain,
      domainId: site.domainId,
      ...(site.siteStatus ? { siteStatus: site.siteStatus } : {}),
      revenue: site.revenue,
      impressions: site.impressions,
      cpm: site.cpm,
      ctr: site.ctr,
      revenueChangePct: site.revenueChangePct,
    });
  }
  for (const domain of listDomains(db)) {
    addRow({
      domain: domain.title,
      domainId: domain.id,
      revenue: 0,
      impressions: 0,
      cpm: 0,
      ctr: 0,
      revenueChangePct: null,
    });
  }
  if (sitesDir) {
    for (const entry of loadAllSites(sitesDir, { registryDir, checkContent: false })) {
      if (hideDemo && entry.config?.demo === true) continue;
      const domain = entry.config?.domain ?? entry.dirName;
      addRow({
        domain,
        domainId: entry.config?.adsterra.domainId ?? null,
        ...(entry.config?.status ? { siteStatus: entry.config.status } : {}),
        revenue: 0,
        impressions: 0,
        cpm: 0,
        ctr: 0,
        revenueChangePct: null,
      });
    }
  }
  const coverageByDomainId = new Map(
    getPlacementCoverage(db).map((coverage) => [coverage.domainId, coverage] as const),
  );
  const result = [...rows.values()];
  for (const row of result) {
    const deployment = getLatestDeployment(db, row.domain);
    if (deployment) {
      row.lastDeploymentAt = deployment.checkedAt;
      row.lastDeploymentOk = deployment.ok;
    }
    if (row.domainId !== null) {
      const coverage = coverageByDomainId.get(row.domainId);
      if (coverage) {
        row.placementsTotal = coverage.total;
        row.placementsWithTraffic = coverage.withTraffic;
      }
    }
  }
  return result.sort((a, b) => b.revenue - a.revenue || a.domain.localeCompare(b.domain));
}

/** Creates the read-only dashboard request handler (plain node:http, no framework). */
export function createDashboardHandler(
  opts: DashboardOptions,
): (req: IncomingMessage, res: ServerResponse) => void {
  const { db } = opts;
  const now = opts.now ?? (() => new Date());
  const sitesDir = opts.sitesDir;
  const registryDir = opts.registryDir ?? "ads/registry/adsterra";
  const auth = opts.auth ?? null;
  const runtime = opts.runtime ?? null;
  const siteDistDir = opts.siteDistDir ?? null;
  const backupDir = opts.backupDir ?? null;
  const authRateLimit =
    auth && opts.authRateLimit !== false
      ? {
          maxFailures: opts.authRateLimit?.maxFailures ?? 10,
          windowMs: opts.authRateLimit?.windowMs ?? 5 * 60_000,
          lockoutMs: opts.authRateLimit?.lockoutMs ?? 5 * 60_000,
        }
      : null;
  const authFailures = new Map<string, { failures: number[]; lockedUntil: number }>();

  const send = (
    res: ServerResponse,
    req: IncomingMessage,
    status: number,
    contentType: string,
    body: string,
    extraHeaders: Record<string, string> = {},
  ): void => {
    res.writeHead(status, {
      ...SECURITY_HEADERS,
      "content-type": contentType,
      "content-length": Buffer.byteLength(body),
      ...extraHeaders,
    });
    res.end(req.method === "HEAD" ? undefined : body);
  };

  const handle = (req: IncomingMessage, res: ServerResponse): void => {
    try {
      const method = req.method ?? "GET";
      if (method !== "GET" && method !== "HEAD") {
        send(
          res,
          req,
          405,
          "text/html; charset=utf-8",
          renderMessagePage("405 Method Not Allowed", "Dashboard hanya mendukung GET dan HEAD."),
          { allow: "GET, HEAD" },
        );
        return;
      }
      if (auth) {
        const attempted = parseBasicCredentials(req.headers.authorization);
        const attemptedUser = (attempted?.username ?? "(none)").toLowerCase();
        const limiterKey = `${req.socket.remoteAddress ?? "unknown"}|${attemptedUser}`;
        const nowMs = now().getTime();
        const state = authFailures.get(limiterKey);
        if (state && state.lockedUntil > nowMs) {
          const retryAfter = Math.max(1, Math.ceil((state.lockedUntil - nowMs) / 1000));
          res.writeHead(429, {
            ...SECURITY_HEADERS,
            "retry-after": String(retryAfter),
            "content-type": "text/html; charset=utf-8",
          });
          res.end(
            method === "HEAD"
              ? undefined
              : renderMessagePage(
                  "429 Too Many Requests",
                  `Terlalu banyak percobaan login gagal. Coba lagi dalam ${retryAfter} detik.`,
                ),
          );
          return;
        }
        if (!authenticateDashboard(req.headers.authorization, auth)) {
          if (authRateLimit) {
            let nextState = state;
            if (!nextState) {
              nextState = { failures: [], lockedUntil: 0 };
              authFailures.set(limiterKey, nextState);
            }
            nextState.failures = nextState.failures.filter(
              (timestamp) => timestamp > nowMs - authRateLimit.windowMs,
            );
            nextState.failures.push(nowMs);
            if (nextState.failures.length >= authRateLimit.maxFailures) {
              nextState.failures = [];
              nextState.lockedUntil = nowMs + authRateLimit.lockoutMs;
              const retryAfter = Math.max(1, Math.ceil(authRateLimit.lockoutMs / 1000));
              res.writeHead(429, {
                ...SECURITY_HEADERS,
                "retry-after": String(retryAfter),
                "content-type": "text/html; charset=utf-8",
              });
              res.end(
                method === "HEAD"
                  ? undefined
                  : renderMessagePage(
                      "429 Too Many Requests",
                      `Terlalu banyak percobaan login gagal. Coba lagi dalam ${retryAfter} detik.`,
                    ),
              );
              return;
            }
          }
          res.writeHead(401, {
            ...SECURITY_HEADERS,
            "www-authenticate": 'Basic realm="Adsterra Dashboard", charset="UTF-8"',
            "content-type": "text/html; charset=utf-8",
          });
          res.end(
            method === "HEAD"
              ? undefined
              : renderMessagePage("401 Unauthorized", "Login diperlukan untuk mengakses dashboard."),
          );
          return;
        }
        if (state) authFailures.delete(limiterKey);
      }

      const current = now();
      const url = new URL(req.url ?? "/", "http://localhost");
      const pathname = url.pathname;
      const range = parseRangeParams(url.searchParams, current);
      const tableQuery = parseTableQuery(url.searchParams);
      const sendHtml = (status: number, html: string): void =>
        send(
          res,
          req,
          status,
          "text/html; charset=utf-8",
          status === 200 ? applyAutoRefresh(html, url) : html,
        );
      const sendJson = (status: number, payload: unknown): void =>
        send(res, req, status, "application/json; charset=utf-8", JSON.stringify(payload));
      const rangeErrorPage = (message: string): void =>
        sendHtml(400, renderMessagePage("Parameter tidak valid", message));

      if (pathname === "/favicon.ico") {
        res.writeHead(204, SECURITY_HEADERS);
        res.end();
        return;
      }
      if (pathname === "/api/health") {
        sendJson(200, {
          ok: true,
          time: current.toISOString(),
          domains: countRows(db, "domains"),
          statsRows: countRows(db, "stats_daily"),
          deployments: countRows(db, "deployments"),
        });
        return;
      }
      if (pathname === "/api/status") {
        sendJson(200, buildStatusSnapshot(db, current, runtime, readBackupStatus(backupDir, current)));
        return;
      }
      if (pathname.startsWith("/api/")) {
        const parseLimit = (fallback: number, max = 1000): number => {
          const raw = url.searchParams.get("limit");
          if (raw === null) return fallback;
          const value = Number(raw);
          return Number.isInteger(value) && value >= 1 && value <= max ? value : fallback;
        };
        if (pathname === "/api/alerts") {
          sendJson(200, { alerts: listAlertsSent(db, parseLimit(200)) });
          return;
        }
        if (pathname === "/api/changes") {
          sendJson(200, { changes: listInventoryChanges(db, parseLimit(200)) });
          return;
        }
        if (pathname === "/api/api-log") {
          const errorsOnly =
            url.searchParams.get("errors") === "1" || url.searchParams.get("errors") === "true";
          sendJson(200, {
            errorsOnly,
            logs: listApiCallLog(db, { limit: parseLimit(200), errorsOnly }),
          });
          return;
        }
        if (pathname !== "/api/portfolio") {
          sendJson(404, { error: "Not found" });
          return;
        }
        if (range.error) {
          sendJson(400, { error: range.error });
          return;
        }
        let domainId: number | undefined;
        const domainParam = url.searchParams.get("domain");
        if (domainParam) {
          const match = listDomains(db).find(
            (domain) => domain.title.toLowerCase() === domainParam.toLowerCase(),
          );
          if (!match) {
            sendJson(404, { error: `Domain tidak ditemukan: ${domainParam}` });
            return;
          }
          domainId = match.id;
        }
        let placementId: number | undefined;
        const placementParam = url.searchParams.get("placement");
        if (placementParam) {
          const parsed = Number(placementParam);
          if (!Number.isInteger(parsed) || parsed < 1) {
            sendJson(400, { error: "Parameter placement harus bilangan bulat positif" });
            return;
          }
          placementId = parsed;
        }
        const report = buildPortfolioReport(db, {
          ...(range.startDate !== undefined
            ? { startDate: range.startDate, endDate: range.endDate }
            : { days: range.days }),
          now: current,
          ...(sitesDir !== undefined ? { sitesDir } : {}),
          ...(domainId !== undefined ? { domainId } : {}),
          ...(placementId !== undefined ? { placementId } : {}),
        });
        if (
          placementId !== undefined &&
          !listPlacementsBasic(db).some((placement) => placement.id === placementId) &&
          !report.hasData &&
          report.placements.length === 0
        ) {
          sendJson(404, { error: `Placement tidak ditemukan: ${placementId}` });
          return;
        }
        sendJson(200, report);
        return;
      }

      const rangeSensitive =
        pathname === "/" ||
        pathname === "/sites" ||
        pathname.startsWith("/sites/") ||
        pathname.startsWith("/placements/") ||
        pathname === "/export.csv";
      if (rangeSensitive && range.error) {
        rangeErrorPage(range.error);
        return;
      }

      const buildReport = (
        domainId?: number,
        placementId?: number,
      ): ReturnType<typeof buildPortfolioReport> =>
        buildPortfolioReport(db, {
          ...(range.startDate !== undefined
            ? { startDate: range.startDate, endDate: range.endDate }
            : { days: range.days }),
          now: current,
          ...(sitesDir !== undefined ? { sitesDir } : {}),
          ...(domainId !== undefined ? { domainId } : {}),
          ...(placementId !== undefined ? { placementId } : {}),
        });
      const displayDays = range.startDate !== undefined ? undefined : (range.days ?? 14);

      if (pathname === "/") {
        const report = withAccountPlacements(db, buildReport(), current);
        sendHtml(
          200,
          renderOverviewPage(report, {
            ...(displayDays !== undefined ? { days: displayDays } : {}),
            generatedAt: current.toISOString(),
            runtime,
            tableQuery,
            revenueTarget: buildRevenueTargetStatus(db, current),
            ...(runtime?.usdIdrRate !== undefined && runtime.usdIdrRate !== null
              ? { usdIdrRate: runtime.usdIdrRate }
              : {}),
          }),
        );
        return;
      }

      if (pathname === "/sites") {
        const report = buildReport();
        const rows = buildSiteListRows(
          db,
          report,
          sitesDir,
          registryDir,
          runtime?.transport === "live",
        );
        sendHtml(
          200,
          renderSitesPage(report, rows, {
            ...(displayDays !== undefined ? { days: displayDays } : {}),
            generatedAt: current.toISOString(),
            runtime,
          }),
        );
        return;
      }

      if (pathname.startsWith("/sites/")) {
        let domainName: string;
        try {
          domainName = decodeURIComponent(pathname.slice("/sites/".length)).replace(/\/+$/, "");
        } catch {
          rangeErrorPage("Nama domain tidak valid");
          return;
        }
        const domains = listDomains(db);
        const dbMatch = domains.find(
          (domain) => domain.title.toLowerCase() === domainName.toLowerCase(),
        );
        let configStatus: string | undefined;
        if (sitesDir) {
          const entry = loadAllSites(sitesDir, { registryDir, checkContent: false }).find(
            (site) =>
              (site.config?.domain ?? site.dirName).toLowerCase() === domainName.toLowerCase(),
          );
          configStatus = entry?.config?.status;
        }
        if (!dbMatch && configStatus === undefined) {
          sendHtml(
            404,
            renderMessagePage("404 Not Found", `Situs tidak ditemukan: ${domainName}`),
          );
          return;
        }
        const canonicalDomain = dbMatch?.title ?? domainName;
        // Unknown DB domains use -1 so the report stays scoped to zero rows.
        const report = withAccountPlacements(db, buildReport(dbMatch?.id ?? -1), current);
        const deployment = getLatestDeployment(db, canonicalDomain) ?? null;
        const status = configStatus ?? report.sites[0]?.siteStatus;
        const coverage = dbMatch
          ? getPlacementCoverage(db).find((item) => item.domainId === dbMatch.id)
          : undefined;
        sendHtml(
          200,
          renderSiteDetailPage({
            domain: canonicalDomain,
            report,
            deployment,
            ...(status !== undefined ? { siteStatus: status } : {}),
            ...(displayDays !== undefined ? { days: displayDays } : {}),
            generatedAt: current.toISOString(),
            runtime,
            tableQuery,
            ...(coverage
              ? {
                  placementCoverage: {
                    total: coverage.total,
                    withTraffic: coverage.withTraffic,
                  },
                }
              : {}),
          }),
        );
        return;
      }

      if (pathname.startsWith("/placements/")) {
        const rawId = pathname.slice("/placements/".length).replace(/\/+$/, "");
        const placementId = Number(rawId);
        if (!Number.isInteger(placementId) || placementId < 1) {
          sendHtml(
            404,
            renderMessagePage("404 Not Found", `Placement tidak ditemukan: ${escapeHtml(rawId)}`),
          );
          return;
        }
        const report = buildReport(undefined, placementId);
        const placement = listPlacementsBasic(db).find((item) => item.id === placementId);
        if (!placement && !report.hasData && report.placements.length === 0) {
          sendHtml(
            404,
            renderMessagePage("404 Not Found", `Placement tidak ditemukan: ${placementId}`),
          );
          return;
        }
        const placementTitle =
          placement?.title ?? report.placements[0]?.placementTitle ?? `Placement ${placementId}`;
        const domain = report.placements[0]?.domain ?? report.sites[0]?.domain;
        sendHtml(
          200,
          renderPlacementDetailPage({
            placementId,
            placementTitle,
            ...(domain !== undefined && domain !== "Tidak diketahui" ? { domain } : {}),
            report,
            ...(displayDays !== undefined ? { days: displayDays } : {}),
            generatedAt: current.toISOString(),
            runtime,
            tableQuery,
          }),
        );
        return;
      }

      if (pathname === "/deployments") {
        const rows = listDeployments(db, { limit: 100 });
        sendHtml(
          200,
          renderDeploymentsPage(rows, { generatedAt: current.toISOString(), runtime }),
        );
        return;
      }

      if (pathname === "/alerts") {
        const rows = listAlertsSent(db, 200);
        sendHtml(200, renderAlertsPage(rows, { generatedAt: current.toISOString(), runtime }));
        return;
      }

      if (pathname === "/changes") {
        const rows = listInventoryChanges(db, 200);
        sendHtml(200, renderChangesPage(rows, { generatedAt: current.toISOString(), runtime }));
        return;
      }

      if (pathname === "/api-log") {
        const errorsOnly =
          url.searchParams.get("errors") === "1" || url.searchParams.get("errors") === "true";
        const limitRaw = url.searchParams.get("limit");
        const parsedLimit = limitRaw === null ? 200 : Number(limitRaw);
        const limit =
          Number.isInteger(parsedLimit) && parsedLimit >= 1 && parsedLimit <= 1000
            ? parsedLimit
            : 200;
        const rows = listApiCallLog(db, { limit, errorsOnly });
        sendHtml(
          200,
          renderApiLogPage(rows, {
            errorsOnly,
            generatedAt: current.toISOString(),
            runtime,
          }),
        );
        return;
      }

      if (pathname === "/status") {
        const snapshot = buildStatusSnapshot(
          db,
          current,
          runtime,
          readBackupStatus(backupDir, current),
        );
        sendHtml(
          200,
          renderStatusPage(snapshot, { generatedAt: current.toISOString(), runtime }),
        );
        return;
      }

      if (pathname === "/readiness") {
        const rows = buildReadinessRows(db, sitesDir, registryDir, {
          hideDemo: runtime?.transport === "live",
          ...(siteDistDir !== null ? { siteDistDir } : {}),
        });
        sendHtml(
          200,
          renderReadinessPage(rows, { generatedAt: current.toISOString(), runtime }),
        );
        return;
      }

      if (pathname === "/export.csv") {
        const dataset = (url.searchParams.get("dataset") ?? "daily") as ExportDataset;
        if (!EXPORT_DATASETS.includes(dataset)) {
          rangeErrorPage(
            `Dataset tidak dikenal: ${dataset}. Pilih: ${EXPORT_DATASETS.join(", ")}`,
          );
          return;
        }
        let exportDomainId: number | undefined;
        const domainParam = url.searchParams.get("domain");
        if (domainParam) {
          const match = listDomains(db).find(
            (domain) => domain.title.toLowerCase() === domainParam.toLowerCase(),
          );
          if (!match) {
            sendHtml(
              404,
              renderMessagePage("404 Not Found", `Domain tidak ditemukan: ${domainParam}`),
            );
            return;
          }
          exportDomainId = match.id;
        }
        let exportPlacementId: number | undefined;
        const placementParam = url.searchParams.get("placement");
        if (placementParam) {
          const parsed = Number(placementParam);
          if (!Number.isInteger(parsed) || parsed < 1) {
            rangeErrorPage("Parameter placement harus bilangan bulat positif");
            return;
          }
          exportPlacementId = parsed;
        }
        const report = buildReport(exportDomainId, exportPlacementId);
        if (
          exportPlacementId !== undefined &&
          !listPlacementsBasic(db).some((placement) => placement.id === exportPlacementId) &&
          !report.hasData &&
          report.placements.length === 0
        ) {
          sendHtml(
            404,
            renderMessagePage("404 Not Found", `Placement tidak ditemukan: ${exportPlacementId}`),
          );
          return;
        }
        const csv = exportPortfolioCsv(report, dataset);
        send(res, req, 200, "text/csv; charset=utf-8", csv, {
          "content-disposition": `attachment; filename="adsterra-${dataset}-${report.period.startDate}_${report.period.endDate}.csv"`,
        });
        return;
      }

      sendHtml(
        404,
        renderMessagePage("404 Not Found", `Halaman tidak ditemukan: ${escapeHtml(pathname)}`),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) {
        send(
          res,
          req,
          500,
          "text/plain; charset=utf-8",
          `Dashboard error: ${message}`,
        );
      } else {
        res.end();
      }
    }
  };

  return handle;
}

/** Starts the read-only dashboard on host:port (default 127.0.0.1, ephemeral if port 0). */
export async function startDashboardServer(opts: DashboardServerOptions): Promise<DashboardServer> {
  const handler = createDashboardHandler(opts);
  const server = createServer(handler);
  const host = opts.host ?? "127.0.0.1";
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, host, () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    server.close();
    throw new Error("Failed to determine dashboard server address");
  }
  return {
    url: `http://${host}:${address.port}`,
    port: address.port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

/** Resolves dashboard auth from CLI/config values; returns null when incomplete. */
export function resolveDashboardAuth(
  username: string | undefined,
  password: string | undefined,
  users?: DashboardUser[],
): DashboardAuth | null {
  if (users && users.length > 0) return { users };
  if (username && password) return { users: [{ username, password }] };
  return null;
}
