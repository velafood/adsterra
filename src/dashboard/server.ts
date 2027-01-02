import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import type { DashboardUser } from "../config.js";
import { verifyTotpCode } from "../auth/totp.js";
import { EXPORT_DATASETS, exportPortfolioCsv, type ExportDataset } from "../analytics/csv.js";
import { buildPortfolioReport, resolvePortfolioDates } from "../analytics/portfolio.js";
import {
  countRows,
  createDashboardSession,
  getDashboardSession,
  getLatestDeployment,
  getPlacementCoverage,
  getPlacementFirstSeen,
  insertAuthEvent,
  listAlertsSent,
  listApiCallLog,
  listDeployments,
  listDomains,
  listInventoryChanges,
  listPlacementsBasic,
  revokeDashboardSession,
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
  renderLoginPage,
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
  /** When set, login requires a valid 6-digit TOTP for each user plus a session cookie. */
  totpSecrets?: Record<string, string>;
  sessionSecret?: string;
  /** Session lifetime override (default 12 hours). */
  sessionTtlMs?: number;
}

const SESSION_COOKIE_NAME = "adsterra_session";
const DEFAULT_SESSION_TTL_MS = 12 * 60 * 60 * 1000;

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

function mfaEnabled(auth: DashboardAuth | null): auth is DashboardAuth & {
  totpSecrets: Record<string, string>;
  sessionSecret: string;
} {
  return Boolean(
    auth &&
      auth.sessionSecret &&
      auth.totpSecrets &&
      Object.keys(auth.totpSecrets).length > 0,
  );
}

function parseCookieHeader(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!header) return cookies;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index <= 0) continue;
    const name = part.slice(0, index).trim();
    const raw = part.slice(index + 1).trim();
    if (!name) continue;
    try {
      cookies[name] = decodeURIComponent(raw);
    } catch {
      cookies[name] = raw;
    }
  }
  return cookies;
}

function decodeSessionPayload(
  auth: DashboardAuth & { sessionSecret: string },
  token: string | undefined,
): { u: string; exp: number; sid: string } | null {
  if (!token) return null;
  const separator = token.lastIndexOf(".");
  if (separator <= 0 || separator === token.length - 1) return null;
  const payload = token.slice(0, separator);
  const signature = token.slice(separator + 1);
  const expected = createHmac("sha256", auth.sessionSecret)
    .update(payload)
    .digest("base64url");
  const left = Buffer.from(signature);
  const right = Buffer.from(expected);
  if (left.length !== right.length || !timingSafeEqual(left, right)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      u?: unknown;
      exp?: unknown;
      sid?: unknown;
    };
    if (
      typeof parsed.u !== "string" ||
      typeof parsed.exp !== "number" ||
      typeof parsed.sid !== "string" ||
      !parsed.sid
    ) {
      return null;
    }
    return { u: parsed.u, exp: parsed.exp, sid: parsed.sid };
  } catch {
    return null;
  }
}

function signSessionToken(
  auth: DashboardAuth & { sessionSecret: string },
  username: string,
  nowMs: number,
  sessionId: string,
): { token: string; maxAgeSeconds: number; expiresAt: string } {
  const ttlMs = auth.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  const expiresAtMs = nowMs + ttlMs;
  const payload = Buffer.from(
    JSON.stringify({ u: username, exp: expiresAtMs, sid: sessionId }),
    "utf8",
  ).toString("base64url");
  const signature = createHmac("sha256", auth.sessionSecret)
    .update(payload)
    .digest("base64url");
  return {
    token: `${payload}.${signature}`,
    maxAgeSeconds: Math.floor(ttlMs / 1000),
    expiresAt: new Date(expiresAtMs).toISOString(),
  };
}

function verifySessionToken(
  db: DatabaseSync,
  auth: DashboardAuth & { sessionSecret: string; totpSecrets: Record<string, string> },
  token: string | undefined,
  nowMs: number,
): string | null {
  const payload = decodeSessionPayload(auth, token);
  if (!payload) return null;
  if (!Number.isFinite(payload.exp) || payload.exp <= nowMs) return null;
  const user = auth.users.find((entry) => entry.username === payload.u);
  if (!user) return null;
  if (!auth.totpSecrets[user.username.toLowerCase()]) return null;
  const session = getDashboardSession(db, payload.sid);
  if (!session) return null;
  if (session.username !== user.username) return null;
  if (session.revokedAt !== null) return null;
  if (!(Date.parse(session.expiresAt) > nowMs)) return null;
  return user.username;
}

function secureCookieSuffix(req: IncomingMessage): string {
  const forwardedProto = req.headers["x-forwarded-proto"];
  const proto =
    typeof forwardedProto === "string"
      ? forwardedProto.split(",")[0]?.trim().toLowerCase()
      : undefined;
  if (proto === "https") return "; Secure";
  const hostHeader = req.headers.host ?? "";
  const host = hostHeader.replace(/^\[/, "").replace(/\](:\d+)?$/, "").split(":")[0] ?? "";
  if (!host || host === "127.0.0.1" || host === "localhost" || host === "::1") return "";
  return "; Secure";
}

function buildSessionCookie(
  req: IncomingMessage,
  token: string,
  maxAgeSeconds: number,
): string {
  return `${SESSION_COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secureCookieSuffix(req)}`;
}

function buildClearSessionCookie(req: IncomingMessage): string {
  return `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureCookieSuffix(req)}`;
}

function safeNextPath(raw: string | null | undefined): string {
  if (!raw || !raw.startsWith("/") || raw.startsWith("//")) return "/";
  if (raw.includes("\r") || raw.includes("\n")) return "/";
  return raw;
}

async function readFormBody(req: IncomingMessage, maxBytes = 8192): Promise<URLSearchParams> {
  const chunks: Buffer[] = [];
  let total = 0;
  await new Promise<void>((resolve, reject) => {
    req.on("data", (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > maxBytes) {
        reject(new Error("Body terlalu besar"));
        return;
      }
      chunks.push(buffer);
    });
    req.on("end", () => resolve());
    req.on("error", reject);
  });
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

function sendRedirect(
  res: ServerResponse,
  location: string,
  setCookie?: string,
): void {
  res.writeHead(303, {
    ...SECURITY_HEADERS,
    location,
    "content-length": "0",
    ...(setCookie ? { "set-cookie": setCookie } : {}),
  });
  res.end();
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
  const checkLockout = (key: string, nowMs: number): number => {
    const state = authFailures.get(key);
    if (!state || state.lockedUntil <= nowMs) return 0;
    return Math.max(1, Math.ceil((state.lockedUntil - nowMs) / 1000));
  };
  const recordLimiterFailure = (key: string, nowMs: number): number => {
    if (!authRateLimit) return 0;
    let state = authFailures.get(key);
    if (!state) {
      state = { failures: [], lockedUntil: 0 };
      authFailures.set(key, state);
    }
    state.failures = state.failures.filter(
      (timestamp) => timestamp > nowMs - authRateLimit.windowMs,
    );
    state.failures.push(nowMs);
    if (state.failures.length >= authRateLimit.maxFailures) {
      state.failures = [];
      state.lockedUntil = nowMs + authRateLimit.lockoutMs;
      return Math.max(1, Math.ceil(authRateLimit.lockoutMs / 1000));
    }
    return 0;
  };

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

  const handleAsync = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const method = req.method ?? "GET";
      const url = new URL(req.url ?? "/", "http://localhost");
      const pathname = url.pathname;
      const mfa = mfaEnabled(auth);
      const postLogin = mfa && method === "POST" && pathname === "/login";
      if (method !== "GET" && method !== "HEAD" && !postLogin) {
        send(
          res,
          req,
          405,
          "text/html; charset=utf-8",
          renderMessagePage(
            "405 Method Not Allowed",
            mfa ? "Dashboard mendukung GET/HEAD (POST hanya untuk /login)." : "Dashboard hanya mendukung GET dan HEAD.",
          ),
          { allow: mfa ? "GET, HEAD, POST" : "GET, HEAD" },
        );
        return;
      }

      const current = now();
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

      if (mfa && auth) {
        const nowMs = current.getTime();
        if (pathname === "/logout") {
          const cookies = parseCookieHeader(req.headers.cookie);
          const payload = decodeSessionPayload(auth, cookies[SESSION_COOKIE_NAME]);
          if (payload) {
            revokeDashboardSession(db, payload.sid, current.toISOString());
            insertAuthEvent(db, {
              at: current.toISOString(),
              username: payload.u,
              event: "logout",
              detail: "session revoked",
            });
          }
          sendRedirect(res, "/login", buildClearSessionCookie(req));
          return;
        }
        if (pathname === "/login") {
          const next = safeNextPath(url.searchParams.get("next"));
          if (method === "GET" || method === "HEAD") {
            const cookies = parseCookieHeader(req.headers.cookie);
            if (verifySessionToken(db, auth, cookies[SESSION_COOKIE_NAME], nowMs)) {
              sendRedirect(res, next);
              return;
            }
            sendHtml(200, renderLoginPage({ next, generatedAt: current.toISOString() }));
            return;
          }
          let form: URLSearchParams;
          try {
            form = await readFormBody(req);
          } catch {
            sendHtml(
              400,
              renderLoginPage({
                error: "Permintaan login tidak valid.",
                next,
                generatedAt: current.toISOString(),
              }),
            );
            return;
          }
          const username = (form.get("username") ?? "").trim();
          const password = form.get("password") ?? "";
          const totp = (form.get("totp") ?? "").trim();
          const nextForm = safeNextPath(form.get("next") ?? next);
          const limiterKey = `${req.socket.remoteAddress ?? "unknown"}|${(username || "(none)").toLowerCase()}`;
          const lockedFor = checkLockout(limiterKey, nowMs);
          if (lockedFor > 0) {
            insertAuthEvent(db, {
              at: current.toISOString(),
              username: username || "(unknown)",
              event: "login_locked",
              detail: `locked ${lockedFor}s`,
            });
            const body = renderLoginPage({
              error: `Terlalu banyak percobaan login gagal. Coba lagi dalam ${lockedFor} detik.`,
              username,
              next: nextForm,
              generatedAt: current.toISOString(),
            });
            res.writeHead(429, {
              ...SECURITY_HEADERS,
              "retry-after": String(lockedFor),
              "content-type": "text/html; charset=utf-8",
              "content-length": Buffer.byteLength(body),
            });
            res.end(body);
            return;
          }
          const user = auth.users.find((entry) => entry.username === username);
          const passwordOk = user ? safePasswordEqual(user.password, password) : false;
          const secret = user ? auth.totpSecrets[user.username.toLowerCase()] : undefined;
          const totpOk = Boolean(passwordOk && secret && verifyTotpCode(secret, totp, nowMs));
          if (user && passwordOk && totpOk) {
            authFailures.delete(limiterKey);
            const sessionId = randomBytes(24).toString("base64url");
            const { token, maxAgeSeconds, expiresAt } = signSessionToken(
              auth,
              user.username,
              nowMs,
              sessionId,
            );
            createDashboardSession(db, {
              id: sessionId,
              username: user.username,
              createdAt: current.toISOString(),
              expiresAt,
            });
            insertAuthEvent(db, {
              at: current.toISOString(),
              username: user.username,
              event: "login_success",
              detail: "mfa",
            });
            sendRedirect(res, nextForm, buildSessionCookie(req, token, maxAgeSeconds));
            return;
          }
          const retryAfter = recordLimiterFailure(limiterKey, nowMs);
          insertAuthEvent(db, {
            at: current.toISOString(),
            username: username || "(unknown)",
            event: retryAfter > 0 ? "login_locked" : "login_failure",
            detail: retryAfter > 0 ? `lockout ${retryAfter}s` : "invalid_credentials_or_totp",
          });
          if (retryAfter > 0) {
            const body = renderLoginPage({
              error: `Terlalu banyak percobaan login gagal. Coba lagi dalam ${retryAfter} detik.`,
              username,
              next: nextForm,
              generatedAt: current.toISOString(),
            });
            res.writeHead(429, {
              ...SECURITY_HEADERS,
              "retry-after": String(retryAfter),
              "content-type": "text/html; charset=utf-8",
              "content-length": Buffer.byteLength(body),
            });
            res.end(body);
            return;
          }
          sendHtml(
            401,
            renderLoginPage({
              error: "Username, password, atau kode Google Authenticator salah.",
              username,
              next: nextForm,
              generatedAt: current.toISOString(),
            }),
          );
          return;
        }
        const cookies = parseCookieHeader(req.headers.cookie);
        if (!verifySessionToken(db, auth, cookies[SESSION_COOKIE_NAME], nowMs)) {
          if (pathname.startsWith("/api/")) {
            sendJson(401, { error: "Login required" });
          } else {
            const target = safeNextPath(`${url.pathname}${url.search}`);
            sendRedirect(res, `/login?next=${encodeURIComponent(target)}`);
          }
          return;
        }
      } else if (auth) {
        const attempted = parseBasicCredentials(req.headers.authorization);
        const attemptedUser = (attempted?.username ?? "(none)").toLowerCase();
        const limiterKey = `${req.socket.remoteAddress ?? "unknown"}|${attemptedUser}`;
        const nowMs = current.getTime();
        const lockedFor = checkLockout(limiterKey, nowMs);
        if (lockedFor > 0) {
          res.writeHead(429, {
            ...SECURITY_HEADERS,
            "retry-after": String(lockedFor),
            "content-type": "text/html; charset=utf-8",
          });
          res.end(
            method === "HEAD"
              ? undefined
              : renderMessagePage(
                  "429 Too Many Requests",
                  `Terlalu banyak percobaan login gagal. Coba lagi dalam ${lockedFor} detik.`,
                ),
          );
          return;
        }
        if (!authenticateDashboard(req.headers.authorization, auth)) {
          const retryAfter = recordLimiterFailure(limiterKey, nowMs);
          if (retryAfter > 0) {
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
        authFailures.delete(limiterKey);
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

  return (req: IncomingMessage, res: ServerResponse): void => {
    void handleAsync(req, res);
  };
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
  mfa?: {
    totpSecrets?: Record<string, string>;
    sessionSecret?: string;
    sessionTtlMs?: number;
  },
): DashboardAuth | null {
  const resolvedUsers =
    users && users.length > 0
      ? users
      : username && password
        ? [{ username, password }]
        : [];
  if (resolvedUsers.length === 0) return null;
  if (mfa?.totpSecrets && Object.keys(mfa.totpSecrets).length > 0) {
    if (!mfa.sessionSecret) {
      throw new Error("DASHBOARD_SESSION_SECRET wajib diisi saat MFA aktif");
    }
    return {
      users: resolvedUsers,
      totpSecrets: mfa.totpSecrets,
      sessionSecret: mfa.sessionSecret,
      ...(mfa.sessionTtlMs !== undefined ? { sessionTtlMs: mfa.sessionTtlMs } : {}),
    };
  }
  return { users: resolvedUsers };
}
