import { AdsterraConfigError } from "./adsterra/errors.js";
import { DEFAULT_BASE_URL, DEFAULT_CACHE_TTL_MS, DEFAULT_MAX_CONCURRENT_STATS, DEFAULT_REQUESTS_PER_MINUTE } from "./adsterra/client.js";
import { isValidTotpSecret, normalizeTotpSecret } from "./auth/totp.js";
import {
  DEFAULT_QUIET_HOURS,
  DEFAULT_UTC_OFFSET_MINUTES,
  parseQuietHours,
} from "./alerts/quiet-hours.js";

export type TransportMode = "live" | "fixture";

export interface DashboardUser {
  username: string;
  password: string;
}

export function parseDashboardUsers(raw: string | undefined): DashboardUser[] | undefined {
  if (!raw || raw.trim() === "") return undefined;
  const entries = raw
    .split(/[,\n]/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (entries.length === 0) return undefined;
  const users: DashboardUser[] = [];
  const seen = new Set<string>();
  for (const [index, entry] of entries.entries()) {
    const separator = entry.indexOf(":");
    if (separator <= 0 || separator === entry.length - 1) {
      throw new AdsterraConfigError(
        `DASHBOARD_USERS entry ${index + 1} harus berformat username:password`,
      );
    }
    const username = entry.slice(0, separator).trim();
    const password = entry.slice(separator + 1);
    if (!username || !password) {
      throw new AdsterraConfigError(
        `DASHBOARD_USERS entry ${index + 1} harus berformat username:password`,
      );
    }
    const key = username.toLowerCase();
    if (seen.has(key)) {
      throw new AdsterraConfigError(`DASHBOARD_USERS memiliki username duplikat: ${username}`);
    }
    seen.add(key);
    users.push({ username, password });
  }
  return users;
}

export function parseDashboardTotpSecrets(
  raw: string | undefined,
): Record<string, string> | undefined {
  if (!raw || raw.trim() === "") return undefined;
  const entries = raw
    .split(/[,\n]/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (entries.length === 0) return undefined;
  const secrets: Record<string, string> = {};
  for (const [index, entry] of entries.entries()) {
    const separator = entry.indexOf(":");
    if (separator <= 0 || separator === entry.length - 1) {
      throw new AdsterraConfigError(
        `DASHBOARD_TOTP_SECRETS entry ${index + 1} harus berformat username:BASE32SECRET`,
      );
    }
    const username = entry.slice(0, separator).trim();
    const secret = normalizeTotpSecret(entry.slice(separator + 1));
    if (!username || !secret || !isValidTotpSecret(secret)) {
      throw new AdsterraConfigError(
        `DASHBOARD_TOTP_SECRETS entry ${index + 1} tidak valid (secret harus Base32).`,
      );
    }
    const key = username.toLowerCase();
    if (secrets[key] !== undefined) {
      throw new AdsterraConfigError(`DASHBOARD_TOTP_SECRETS memiliki username duplikat: ${username}`);
    }
    secrets[key] = secret;
  }
  return secrets;
}

export interface AppConfig {
  transport: TransportMode;
  apiKey?: string;
  baseUrl: string;
  fixturesDir: string;
  databasePath: string;
  requestsPerMinute: number;
  maxConcurrentStats: number;
  cacheTtlMs: number;
  telegramBotToken?: string;
  telegramChatId?: string;
  /** Worker scheduler tick interval. Default 30_000 ms. */
  workerTickMs: number;
  /** Interval for the sync-stats worker job. Default 30 minutes. */
  statsSyncIntervalMinutes: number;
  /** Delay before retrying a failed worker job. Default 300_000 ms. */
  workerRetryDelayMs: number;
  /** Phase 2: static site factory directories. */
  sitesDir: string;
  adsRegistryDir: string;
  siteDistDir: string;
  /** Phase 3: quiet hours window in the alert timezone ("HH:MM-HH:MM"); undefined when disabled. */
  alertQuietHours?: string;
  /** Minutes offset from UTC for quiet hours (default 420 = WIB). */
  alertUtcOffsetMinutes: number;
  /** Phase 3: read-only analytics dashboard. */
  dashboardHost: string;
  dashboardPort: number;
  dashboardUser?: string;
  dashboardPassword?: string;
  /** Optional multi-user Basic Auth list (overrides DASHBOARD_USER/PASSWORD when set). */
  dashboardUsers?: DashboardUser[];
  /** Optional Google Authenticator TOTP secrets keyed by lowercase username. */
  dashboardTotpSecrets?: Record<string, string>;
  /** Required signing secret for session cookies when MFA/TOTP is enabled. */
  dashboardSessionSecret?: string;
  /** Optional USD→IDR rate for dashboard estimates (no external API call). */
  usdIdrRate?: number;
  /** Parallel pages checked per site during deployment verification (1..16). Default 3. */
  verifyConcurrency: number;
}

function intFromEnv(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new AdsterraConfigError(`${name} must be a positive integer, got: ${value}`);
  }
  return parsed;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function optionalPositiveNumber(value: string | undefined, name: string): number | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new AdsterraConfigError(`${name} must be a positive number, got: ${value}`);
  }
  return parsed;
}

/**
 * Transport defaults:
 * - ADSTERRA_TRANSPORT=live|fixture when set.
 * - Otherwise live when ADSTERRA_API_KEY is present, fixture when it is not.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const apiKey = nonEmpty(env.ADSTERRA_API_KEY);
  const rawTransport = nonEmpty(env.ADSTERRA_TRANSPORT)?.toLowerCase();
  let transport: TransportMode;
  if (rawTransport === undefined) {
    transport = apiKey ? "live" : "fixture";
  } else if (rawTransport === "live" || rawTransport === "fixture") {
    transport = rawTransport;
  } else {
    throw new AdsterraConfigError(
      `ADSTERRA_TRANSPORT must be "live" or "fixture", got: ${rawTransport}`,
    );
  }
  const dashboardUsers = parseDashboardUsers(env.DASHBOARD_USERS);
  const dashboardUser = nonEmpty(env.DASHBOARD_USER);
  const dashboardPassword = nonEmpty(env.DASHBOARD_PASSWORD);
  const dashboardTotpSecrets = parseDashboardTotpSecrets(env.DASHBOARD_TOTP_SECRETS);
  const dashboardSessionSecret = nonEmpty(env.DASHBOARD_SESSION_SECRET);
  if (dashboardTotpSecrets) {
    if (!dashboardSessionSecret) {
      throw new AdsterraConfigError(
        "DASHBOARD_SESSION_SECRET wajib diisi saat DASHBOARD_TOTP_SECRETS (MFA) aktif.",
      );
    }
    const effectiveUsers =
      dashboardUsers ??
      (dashboardUser && dashboardPassword
        ? [{ username: dashboardUser, password: dashboardPassword }]
        : []);
    if (effectiveUsers.length === 0) {
      throw new AdsterraConfigError(
        "DASHBOARD_TOTP_SECRETS membutuhkan DASHBOARD_USERS atau DASHBOARD_USER/DASHBOARD_PASSWORD.",
      );
    }
    const knownUsers = new Set(effectiveUsers.map((user) => user.username.toLowerCase()));
    for (const user of effectiveUsers) {
      if (!dashboardTotpSecrets[user.username.toLowerCase()]) {
        throw new AdsterraConfigError(
          `DASHBOARD_TOTP_SECRETS tidak memiliki secret untuk user: ${user.username}`,
        );
      }
    }
    for (const key of Object.keys(dashboardTotpSecrets)) {
      if (!knownUsers.has(key)) {
        throw new AdsterraConfigError(
          `DASHBOARD_TOTP_SECRETS berisi username yang tidak ada di DASHBOARD_USERS: ${key}`,
        );
      }
    }
  }

  return {
    transport,
    apiKey,
    baseUrl: nonEmpty(env.ADSTERRA_BASE_URL) ?? DEFAULT_BASE_URL,
    fixturesDir: nonEmpty(env.ADSTERRA_FIXTURES_DIR) ?? "fixtures",
    databasePath: nonEmpty(env.DATABASE_PATH) ?? "data/adsterra.db",
    requestsPerMinute: intFromEnv(
      env.ADSTERRA_REQUESTS_PER_MINUTE,
      DEFAULT_REQUESTS_PER_MINUTE,
      "ADSTERRA_REQUESTS_PER_MINUTE",
    ),
    maxConcurrentStats: intFromEnv(
      env.ADSTERRA_MAX_CONCURRENT_STATS,
      DEFAULT_MAX_CONCURRENT_STATS,
      "ADSTERRA_MAX_CONCURRENT_STATS",
    ),
    cacheTtlMs: intFromEnv(env.ADSTERRA_CACHE_TTL_MS, DEFAULT_CACHE_TTL_MS, "ADSTERRA_CACHE_TTL_MS"),
    telegramBotToken: nonEmpty(env.TELEGRAM_BOT_TOKEN),
    telegramChatId: nonEmpty(env.TELEGRAM_CHAT_ID),
    workerTickMs: intFromEnv(env.WORKER_TICK_MS, 30_000, "WORKER_TICK_MS"),
    statsSyncIntervalMinutes: intFromEnv(
      env.WORKER_SYNC_STATS_MINUTES,
      30,
      "WORKER_SYNC_STATS_MINUTES",
    ),
    workerRetryDelayMs: intFromEnv(env.WORKER_RETRY_DELAY_MS, 300_000, "WORKER_RETRY_DELAY_MS"),
    sitesDir: nonEmpty(env.SITES_DIR) ?? "sites",
    adsRegistryDir: nonEmpty(env.ADS_REGISTRY_DIR) ?? "ads/registry/adsterra",
    siteDistDir: nonEmpty(env.SITE_DIST_DIR) ?? "dist-sites",
    ...buildQuietHoursConfig(env),
    dashboardHost: nonEmpty(env.DASHBOARD_HOST) ?? "127.0.0.1",
    dashboardPort: intFromEnv(env.DASHBOARD_PORT, 8787, "DASHBOARD_PORT"),
    dashboardUser,
    dashboardPassword,
    dashboardUsers,
    dashboardTotpSecrets,
    dashboardSessionSecret,
    usdIdrRate: optionalPositiveNumber(env.USD_IDR_RATE, "USD_IDR_RATE"),
    verifyConcurrency: parseVerifyConcurrency(env.VERIFY_CONCURRENCY),
  };
}

function parseVerifyConcurrency(raw: string | undefined): number {
  const value = intFromEnv(raw, 3, "VERIFY_CONCURRENCY");
  if (value > 16) {
    throw new AdsterraConfigError(`VERIFY_CONCURRENCY must be between 1 and 16, got: ${value}`);
  }
  return value;
}

function buildQuietHoursConfig(env: NodeJS.ProcessEnv): {
  alertQuietHours?: string;
  alertUtcOffsetMinutes: number;
} {
  const rawOffset = env.ALERT_UTC_OFFSET_MINUTES?.trim();
  let offset = DEFAULT_UTC_OFFSET_MINUTES;
  if (rawOffset !== undefined && rawOffset !== "") {
    const parsed = Number(rawOffset);
    if (!Number.isInteger(parsed)) {
      throw new AdsterraConfigError(
        `ALERT_UTC_OFFSET_MINUTES harus bilangan bulat, got: ${rawOffset}`,
      );
    }
    offset = parsed;
  }
  const raw =
    env.ALERT_QUIET_HOURS === undefined ? DEFAULT_QUIET_HOURS : env.ALERT_QUIET_HOURS.trim();
  // Validate early so a bad window fails at startup rather than inside a job.
  const rule = parseQuietHours(raw, offset);
  const lowered = raw.toLowerCase();
  const disabled = lowered === "" || lowered === "off" || lowered === "none" || lowered === "false";
  return {
    ...(rule !== null && !disabled ? { alertQuietHours: raw } : {}),
    alertUtcOffsetMinutes: offset,
  };
}

export function assertLiveReady(config: AppConfig): void {
  if (config.transport === "live" && !config.apiKey) {
    throw new AdsterraConfigError(
      "ADSTERRA_API_KEY is required in live mode. Create a token in the publisher dashboard (Settings -> API) or use fixture mode.",
    );
  }
}
