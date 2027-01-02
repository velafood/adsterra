#!/usr/bin/env node
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Command, type OptionValues } from "commander";
import type { DatabaseSync } from "node:sqlite";
import type { AdsterraClient } from "./adsterra/client.js";
import { AdsterraApiError, AdsterraConfigError } from "./adsterra/errors.js";
import { createAdsterraClient } from "./adsterra/factory.js";
import { EXPORT_DATASETS, exportPortfolioCsv, type ExportDataset } from "./analytics/csv.js";
import { formatPortfolioReport } from "./analytics/format.js";
import { buildPortfolioReport, resolvePortfolioDates } from "./analytics/portfolio.js";
import { runtimeInfoFromConfig } from "./dashboard/ops.js";
import { buildTotpUri, generateTotpSecret } from "./auth/totp.js";
import { resolveDashboardAuth, startDashboardServer } from "./dashboard/server.js";
import { dispatchAlerts } from "./alerts/dispatch.js";
import {
  alertsFromDeploymentResults,
  evaluateDailyAlerts,
  evaluateTokenExpiry,
  getTokenExpiryStatus,
  parseExpiryToUtcMs,
  TOKEN_EXPIRY_KV_KEY,
} from "./alerts/engine.js";
import { parseQuietHours } from "./alerts/quiet-hours.js";
import { loadConfig, type AppConfig } from "./config.js";
import { openDatabase } from "./db/database.js";
import {
  countRows,
  deleteKv,
  getKv,
  insertApiCallLog,
  insertAuthEvent,
  listActiveDashboardSessions,
  listAuthEvents,
  listDeployments,
  listDomains,
  listJobRuns,
  listKv,
  revokeAllDashboardSessions,
  revokeDashboardSessionsForUser,
  setKv,
  syncAdCodeRegistry,
} from "./db/repository.js";
import { sendTelegramMessage } from "./notify/telegram.js";
import { buildDailyReport, formatDailyReport } from "./report/daily.js";
import { buildWeeklyReport, formatWeeklyReport } from "./report/weekly.js";
import { buildAllSites } from "./site/builder.js";
import {
  activateSite,
  ALLOWED_SLOTS,
  deactivateSite,
  errorsOf,
  loadAllSites,
  scaffoldSite,
  validateAllSites,
  warningsOf,
} from "./site/config.js";
import {
  SiteBuildError,
  SiteConfigError,
  SiteValidationError,
  SiteVerificationError,
} from "./site/errors.js";
import { scanRegistry } from "./site/registry.js";
import { verifyDeployments } from "./site/verify-service.js";
import { hasInventoryChanges, syncInventory } from "./sync/inventory.js";
import { syncStats, syncSubIdStats, type SyncStatsOptions } from "./sync/stats.js";
import { addDays, isValidDateString, todayUtc } from "./util/dates.js";
import { createWorkerRuntime } from "./worker/main.js";

const VERSION = "0.1.0";

interface CommonOptions {
  fixture?: boolean;
  db?: string;
  json?: boolean;
}

function loadDotEnv(): void {
  const envPath = path.resolve(".env");
  if (!existsSync(envPath)) return;
  try {
    process.loadEnvFile(envPath);
  } catch (err) {
    console.error(`Warning: failed to load .env: ${errorMessage(err)}`);
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function addCommonOptions(cmd: Command): Command {
  return cmd
    .option("--fixture", "use local fixtures instead of the live Adsterra API")
    .option("--db <path>", "SQLite database path (overrides DATABASE_PATH)")
    .option("--json", "print machine-readable JSON output");
}

function resolveCommon(
  program: Command,
  local: CommonOptions,
): Required<Pick<CommonOptions, "json">> & CommonOptions {
  const global = program.opts<CommonOptions>();
  return {
    fixture: Boolean(local.fixture ?? global.fixture),
    db: local.db ?? global.db,
    json: Boolean(local.json ?? global.json),
  };
}

function buildConfig(common: CommonOptions): AppConfig {
  const config = loadConfig(process.env);
  if (common.fixture) config.transport = "fixture";
  if (common.db) config.databasePath = common.db;
  return config;
}

function parseIntOption(value: string, name: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new AdsterraConfigError(`${name} must be a positive integer, got: ${value}`);
  }
  return parsed;
}

function parseDateOption(value: string | undefined, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (!isValidDateString(value)) {
    throw new AdsterraConfigError(`${name} must be YYYY-MM-DD, got: ${value}`);
  }
  return value;
}

function parseThresholdOption(value: unknown): number {
  if (value === undefined) return 30;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new AdsterraConfigError(
      `--threshold must be a non-negative number, got: ${String(value)}`,
    );
  }
  return parsed;
}

function requireTelegramConfig(config: AppConfig): { botToken: string; chatId: string } {
  if (!config.telegramBotToken || !config.telegramChatId) {
    throw new AdsterraConfigError(
      "TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID must be set (use --dry-run to preview the message).",
    );
  }
  return { botToken: config.telegramBotToken, chatId: config.telegramChatId };
}

function makeAuditedClient(config: AppConfig, db: DatabaseSync): AdsterraClient {
  return createAdsterraClient(config, {
    onRequest: (entry) => {
      insertApiCallLog(db, {
        url: entry.url,
        method: entry.method,
        status: entry.status,
        attempt: entry.attempt,
        fromCache: entry.fromCache,
        durationMs: entry.durationMs,
        ok: entry.status >= 200 && entry.status < 300,
        calledAt: new Date().toISOString(),
      });
    },
  });
}

/** For alerts: dry-run prints; otherwise Telegram if configured, else console. */
function alertNotifier(
  config: AppConfig,
  dryRun: boolean,
): { notify: (text: string) => Promise<void>; printedLocally: boolean } {
  if (dryRun) {
    return {
      notify: async (text: string) => {
        console.log(text);
      },
      printedLocally: true,
    };
  }
  if (config.telegramBotToken && config.telegramChatId) {
    const botToken = config.telegramBotToken;
    const chatId = config.telegramChatId;
    return {
      notify: (text) => sendTelegramMessage({ botToken, chatId, text }),
      printedLocally: false,
    };
  }
  console.error(
    "Warning: TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID belum diatur — pesan dicetak ke console dan ditandai terkirim.",
  );
  return {
    notify: async (text: string) => {
      console.log(text);
    },
    printedLocally: true,
  };
}

function parseSyncOptions(local: OptionValues): SyncStatsOptions {
  return {
    startDate: parseDateOption(local.start as string | undefined, "--start"),
    finishDate: parseDateOption(local.finish as string | undefined, "--finish"),
    lookbackDays:
      local.lookbackDays === undefined
        ? undefined
        : parseIntOption(String(local.lookbackDays), "--lookback-days"),
    placementIds:
      typeof local.placementIds === "string"
        ? local.placementIds
            .split(",")
            .map((part) => parseIntOption(part.trim(), "--placement-ids"))
        : undefined,
    country: local.country as string | undefined,
  };
}

function parseAnalyticsRange(local: OptionValues): {
  startDate?: string;
  endDate?: string;
  days?: number;
} {
  const startDate = parseDateOption(local.start as string | undefined, "--start");
  const endDate = parseDateOption(local.end as string | undefined, "--end");
  const days =
    local.days === undefined ? undefined : parseIntOption(String(local.days), "--days");
  // Validate the combination early (throws AdsterraConfigError on bad input).
  resolvePortfolioDates({
    ...(startDate !== undefined ? { startDate } : {}),
    ...(endDate !== undefined ? { endDate } : {}),
    ...(days !== undefined ? { days } : {}),
  });
  return {
    ...(startDate !== undefined ? { startDate } : {}),
    ...(endDate !== undefined ? { endDate } : {}),
    ...(days !== undefined ? { days } : {}),
  };
}

function resolveDomainIdByTitle(db: DatabaseSync, site: string): number {
  const match = listDomains(db).find(
    (domain) => domain.title.toLowerCase() === site.trim().toLowerCase(),
  );
  if (!match) {
    throw new AdsterraConfigError(
      `Domain tidak ditemukan di database: ${site}. Jalankan "sync inventory" dan "sync stats" terlebih dahulu.`,
    );
  }
  return match.id;
}

function addAnalyticsOptions(cmd: Command): Command {
  return cmd
    .option("--start <date>", "start date YYYY-MM-DD (UTC)")
    .option("--end <date>", "end date YYYY-MM-DD (UTC), default today UTC")
    .option("--days <n>", "window length ending at --end (default 14 when --start is omitted)")
    .option("--site <domain>", "scope analytics to one site domain");
}

function addSyncOptions(cmd: Command): Command {
  return cmd
    .option("--start <date>", "start date YYYY-MM-DD (inclusive)")
    .option("--finish <date>", "finish date YYYY-MM-DD (inclusive, default today UTC)")
    .option("--lookback-days <n>", "number of days ending at finish date (default 7)")
    .option("--placement-ids <ids>", "comma-separated placement ids")
    .option("--country <cc>", "two-letter ISO country code");
}

async function main(): Promise<void> {
  loadDotEnv();

  const program = new Command();
  program
    .name("adsterra")
    .description("Adsterra Publisher API v3 automation (Phase 0 + Phase 1)")
    .version(VERSION)
    .option("--fixture", "use local fixtures instead of the live Adsterra API")
    .option("--db <path>", "SQLite database path")
    .option("--json", "print machine-readable JSON output");

  // ---- doctor -------------------------------------------------------------
  addCommonOptions(program.command("doctor"))
    .description("check configuration, connectivity, token expiry, and job state")
    .action(async (local: CommonOptions) => {
      const common = resolveCommon(program, local);
      const config = buildConfig(common);
      const db = openDatabase(config.databasePath);
      try {
        const tokenExpiry = getTokenExpiryStatus(db);
        const info: Record<string, unknown> = {
          transport: config.transport,
          baseUrl: config.baseUrl,
          fixturesDir: config.transport === "fixture" ? config.fixturesDir : undefined,
          databasePath: config.databasePath,
          apiKeyConfigured: Boolean(config.apiKey),
          ok: false,
          tokenExpiry: tokenExpiry
            ? {
                expiresOn: tokenExpiry.expiresOn,
                daysLeft: tokenExpiry.daysLeft,
                level: tokenExpiry.level,
              }
            : null,
          counts: {
            domains: countRows(db, "domains"),
            placements: countRows(db, "placements"),
            smartlinks: countRows(db, "smartlinks"),
            statsRows: countRows(db, "stats_daily"),
            alertsSent: countRows(db, "alerts_sent"),
          },
          jobs: listJobRuns(db).map((job) => ({
            job: job.jobName,
            lastRunAt: job.lastRunAt,
            lastStatus: job.lastStatus,
            lastError: job.lastError,
          })),
        };
        try {
          const client = makeAuditedClient(config, db);
          const domains = await client.getDomains();
          info.ok = true;
          info.domains = domains.length;
        } catch (err) {
          info.error = errorMessage(err);
        }
        if (common.json) {
          console.log(JSON.stringify(info, null, 2));
        } else {
          console.log(`Mode          : ${config.transport}`);
          console.log(`Base URL      : ${config.baseUrl}`);
          if (config.transport === "fixture") {
            console.log(`Fixtures dir  : ${path.resolve(config.fixturesDir)}`);
          } else {
            console.log(`API key       : ${config.apiKey ? "configured" : "NOT SET"}`);
          }
          console.log(`Database      : ${path.resolve(config.databasePath)}`);
          if (tokenExpiry) {
            const icon =
              tokenExpiry.level === "ok" ? "✅" : tokenExpiry.level === "warning" ? "⚠️" : "🚨";
            const detail =
              tokenExpiry.level === "expired"
                ? "KEDALUWARSA"
                : `${tokenExpiry.daysLeft} hari lagi`;
            console.log(`Token expiry  : ${tokenExpiry.expiresOn} (${detail}) ${icon}`);
          } else {
            console.log(
              "Token expiry  : belum diatur (jalankan: settings set api_token_expires_at YYYY-MM-DD)",
            );
          }
          console.log(
            `DB counts     : ${String(countRows(db, "domains"))} domains, ${String(countRows(db, "placements"))} placements, ${String(countRows(db, "stats_daily"))} stats rows`,
          );
          const jobs = listJobRuns(db);
          if (jobs.length === 0) {
            console.log("Jobs          : belum pernah jalan");
          } else {
            for (const job of jobs) {
              console.log(
                `Job ${job.jobName.padEnd(15)}: ${job.lastStatus ?? "-"} @ ${job.lastRunAt ?? "-"}${job.lastError ? ` (${job.lastError})` : ""}`,
              );
            }
          }
          if (info.ok) {
            console.log(`Connection    : OK — ${String(info.domains)} domains visible`);
          } else {
            console.log(`Connection    : FAILED — ${String(info.error)}`);
          }
        }
        if (info.ok !== true) process.exitCode = 1;
      } finally {
        db.close();
      }
    });

  // ---- sync ---------------------------------------------------------------
  const sync = program.command("sync").description("sync Adsterra inventory and stats into SQLite");

  addCommonOptions(sync.command("inventory"))
    .description("sync domains, placements, and SmartLinks (reports diffs)")
    .action(async (local: CommonOptions) => {
      const common = resolveCommon(program, local);
      const config = buildConfig(common);
      const db = openDatabase(config.databasePath);
      try {
        const client = makeAuditedClient(config, db);
        const result = await syncInventory(client, db);
        if (common.json) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          console.log(
            `Inventory synced: ${result.domains} domains, ${result.placements} placements, ${result.smartLinks} smart links (${result.syncedAt}).`,
          );
          const c = result.changes;
          if (c.baseline) {
            console.log("Inventory diff: baseline sync (belum ada data sebelumnya).");
          } else if (!hasInventoryChanges(c)) {
            console.log("Inventory diff: tidak ada perubahan.");
          } else {
            console.log(
              `Inventory diff: +${c.newDomains.length} domain, +${c.newPlacements.length} placement, -${c.removedPlacements.length} placement, +${c.newSmartLinks.length} smartlink.`,
            );
          }
          console.log(`Database: ${path.resolve(config.databasePath)}`);
        }
      } finally {
        db.close();
      }
    });

  addCommonOptions(addSyncOptions(sync.command("stats")))
    .description("sync canonical daily stats grouped by date + placement + country (UTC dates)")
    .action(async (local: OptionValues & CommonOptions) => {
      const common = resolveCommon(program, local);
      const config = buildConfig(common);
      const db = openDatabase(config.databasePath);
      try {
        const client = makeAuditedClient(config, db);
        const result = await syncStats(client, db, parseSyncOptions(local));
        if (common.json) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          console.log(
            `Stats synced: ${result.upserted} rows (${result.fetched} fetched, ${result.chunks} API chunk(s)) for ${result.startDate}..${result.finishDate}.`,
          );
          if (result.sourceUpdateTime) {
            console.log(`Source last update: ${result.sourceUpdateTime}`);
          }
          console.log(`Database: ${path.resolve(config.databasePath)}`);
        }
      } finally {
        db.close();
      }
    });

  addCommonOptions(addSyncOptions(sync.command("subids")))
    .description("sync SmartLink placement_sub_id stats grouped by date + placement + sub id")
    .action(async (local: OptionValues & CommonOptions) => {
      const common = resolveCommon(program, local);
      const config = buildConfig(common);
      const db = openDatabase(config.databasePath);
      try {
        const client = makeAuditedClient(config, db);
        const result = await syncSubIdStats(client, db, parseSyncOptions(local));
        if (common.json) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          console.log(
            `Sub-id stats synced: ${result.upserted} rows (${result.fetched} fetched, ${result.chunks} API chunk(s)) for ${result.startDate}..${result.finishDate}.`,
          );
          if (result.sourceUpdateTime) {
            console.log(`Source last update: ${result.sourceUpdateTime}`);
          }
          console.log(`Database: ${path.resolve(config.databasePath)}`);
        }
      } finally {
        db.close();
      }
    });

  // ---- report -------------------------------------------------------------
  const report = program.command("report").description("build reports from synced stats");

  addCommonOptions(
    report
      .command("daily")
      .description("build the daily report from synced stats")
      .option("--date <date>", "report date YYYY-MM-DD (UTC), default yesterday UTC")
      .option("--threshold <pct>", "anomaly threshold in percent (default 30)")
      .option("--top <n>", "number of top placements (default 5)"),
  ).action(async (local: OptionValues & CommonOptions) => {
    const common = resolveCommon(program, local);
    const config = buildConfig(common);
    const db = openDatabase(config.databasePath);
    try {
      const date = parseDateOption(local.date as string | undefined, "--date") ?? addDays(todayUtc(), -1);
      const threshold = parseThresholdOption(local.threshold);
      const top = local.top === undefined ? 5 : parseIntOption(String(local.top), "--top");
      const dailyReport = buildDailyReport(db, date, { alertThresholdPct: threshold, topN: top });
      if (common.json) {
        console.log(JSON.stringify(dailyReport, null, 2));
      } else {
        console.log(formatDailyReport(dailyReport));
      }
    } finally {
      db.close();
    }
  });

  addCommonOptions(
    report
      .command("weekly")
      .description("build the weekly report (7-day window ending --end, default yesterday UTC)")
      .option("--end <date>", "last day of the window YYYY-MM-DD (UTC), default yesterday UTC")
      .option("--threshold <pct>", "anomaly threshold in percent (default 30)"),
  ).action(async (local: OptionValues & CommonOptions) => {
    const common = resolveCommon(program, local);
    const config = buildConfig(common);
    const db = openDatabase(config.databasePath);
    try {
      const endDate = parseDateOption(local.end as string | undefined, "--end");
      const threshold = parseThresholdOption(local.threshold);
      const weeklyReport = buildWeeklyReport(db, { endDate, alertThresholdPct: threshold });
      if (common.json) {
        console.log(JSON.stringify(weeklyReport, null, 2));
      } else {
        console.log(formatWeeklyReport(weeklyReport));
      }
    } finally {
      db.close();
    }
  });

  // ---- alerts -------------------------------------------------------------
  const alertsCmd = program.command("alerts").description("evaluate and dispatch alerts");

  addCommonOptions(
    alertsCmd
      .command("check")
      .description("evaluate alerts for a completed day (+ token expiry) and dispatch (deduped)")
      .option("--date <date>", "report date YYYY-MM-DD (UTC), default yesterday UTC")
      .option("--threshold <pct>", "anomaly threshold in percent (default 30)")
      .option("--dry-run", "print messages without sending/marking")
      .option("--force", "ignore alerts_sent dedupe and send again")
      .option("--skip-token", "do not evaluate api token expiry")
      .option("--ignore-quiet-hours", "send warnings/info even inside ALERT_QUIET_HOURS"),
  ).action(async (local: OptionValues & CommonOptions) => {
    const common = resolveCommon(program, local);
    const config = buildConfig(common);
    const db = openDatabase(config.databasePath);
    try {
      const date = parseDateOption(local.date as string | undefined, "--date") ?? addDays(todayUtc(), -1);
      const threshold = parseThresholdOption(local.threshold);
      const alerts = evaluateDailyAlerts(db, date, { alertThresholdPct: threshold });
      if (local.skipToken !== true) alerts.push(...evaluateTokenExpiry(db));
      const dryRun = local.dryRun === true;
      const { notify } = alertNotifier(config, dryRun);
      const quietHours =
        local.ignoreQuietHours === true
          ? null
          : parseQuietHours(config.alertQuietHours, config.alertUtcOffsetMinutes);
      const result = await dispatchAlerts(db, alerts, {
        notify,
        dryRun,
        force: local.force === true,
        title: "Adsterra Alert",
        quietHours,
      });
      if (common.json) {
        console.log(
          JSON.stringify(
            {
              date,
              evaluated: alerts.length,
              sent: result.sent.map((a) => a.key),
              skipped: result.skipped.map((a) => a.key),
              deferred: result.deferred.map((a) => a.key),
              dryRun,
            },
            null,
            2,
          ),
        );
      } else if (result.sent.length === 0) {
        if (result.deferred.length > 0) {
          console.log(
            `${result.deferred.length} alert ditunda karena quiet hours${config.alertQuietHours ? ` (${config.alertQuietHours})` : ""} — akan dikirim di luar jam tenang.${result.skipped.length > 0 ? ` ${result.skipped.length} sudah terkirim sebelumnya.` : ""}`,
          );
        } else {
          console.log(
            result.skipped.length > 0
              ? `No new alerts for ${date} (${result.skipped.length} already sent).`
              : `No alerts for ${date}.`,
          );
        }
      } else {
        console.log(
          `Dispatched ${result.sent.length} alert(s) for ${date}${dryRun ? " (dry-run, not marked as sent)" : ""}.${result.deferred.length > 0 ? ` ${result.deferred.length} alert ditunda karena quiet hours.` : ""}`,
        );
      }
    } finally {
      db.close();
    }
  });

  // ---- settings -----------------------------------------------------------
  const settings = program.command("settings").description("manage key/value settings (SQLite)");

  addCommonOptions(settings.command("list")).action(async (local: CommonOptions) => {
    const common = resolveCommon(program, local);
    const config = buildConfig(common);
    const db = openDatabase(config.databasePath);
    try {
      const items = listKv(db);
      if (common.json) {
        console.log(JSON.stringify(items, null, 2));
      } else if (items.length === 0) {
        console.log("No settings.");
      } else {
        for (const item of items) {
          console.log(`${item.key} = ${item.value}  (updated ${item.updatedAt})`);
        }
      }
    } finally {
      db.close();
    }
  });

  addCommonOptions(settings.command("get").argument("<key>")).action(
    async (key: string, local: CommonOptions) => {
      const common = resolveCommon(program, local);
      const config = buildConfig(common);
      const db = openDatabase(config.databasePath);
      try {
        const value = getKv(db, key);
        if (value === undefined) throw new AdsterraConfigError(`Setting not found: ${key}`);
        if (common.json) console.log(JSON.stringify({ key, value }, null, 2));
        else console.log(value);
      } finally {
        db.close();
      }
    },
  );

  addCommonOptions(settings.command("set").argument("<key>").argument("<value>")).action(
    async (key: string, value: string, local: CommonOptions) => {
      const common = resolveCommon(program, local);
      const config = buildConfig(common);
      const db = openDatabase(config.databasePath);
      try {
        const trimmed = value.trim();
        if (key === TOKEN_EXPIRY_KV_KEY && parseExpiryToUtcMs(trimmed) === null) {
          throw new AdsterraConfigError(
            `${TOKEN_EXPIRY_KV_KEY} must be YYYY-MM-DD or an ISO timestamp, got: ${value}`,
          );
        }
        const updatedAt = new Date().toISOString();
        setKv(db, key, trimmed, updatedAt);
        if (common.json) console.log(JSON.stringify({ key, value: trimmed, updatedAt }, null, 2));
        else console.log(`Saved ${key} = ${trimmed}`);
      } finally {
        db.close();
      }
    },
  );

  addCommonOptions(settings.command("unset").argument("<key>")).action(
    async (key: string, local: CommonOptions) => {
      const common = resolveCommon(program, local);
      const config = buildConfig(common);
      const db = openDatabase(config.databasePath);
      try {
        const deleted = deleteKv(db, key);
        if (common.json) console.log(JSON.stringify({ key, deleted }, null, 2));
        else console.log(deleted > 0 ? `Removed ${key}` : `Setting not found: ${key}`);
      } finally {
        db.close();
      }
    },
  );

  // ---- notify -------------------------------------------------------------
  const notify = program.command("notify").description("send notifications via Telegram");

  addCommonOptions(
    notify
      .command("daily")
      .description("send the daily report to Telegram")
      .option("--date <date>", "report date YYYY-MM-DD (UTC), default yesterday UTC")
      .option("--threshold <pct>", "anomaly threshold in percent (default 30)")
      .option("--top <n>", "number of top placements (default 5)")
      .option("--dry-run", "print the message without sending"),
  ).action(async (local: OptionValues & CommonOptions) => {
    const common = resolveCommon(program, local);
    const config = buildConfig(common);
    const db = openDatabase(config.databasePath);
    try {
      const date = parseDateOption(local.date as string | undefined, "--date") ?? addDays(todayUtc(), -1);
      const threshold = parseThresholdOption(local.threshold);
      const top = local.top === undefined ? 5 : parseIntOption(String(local.top), "--top");
      const message = formatDailyReport(
        buildDailyReport(db, date, { alertThresholdPct: threshold, topN: top }),
      );
      if (local.dryRun === true) {
        console.log("[dry-run] Telegram message preview:\n");
        console.log(message);
      } else {
        const telegram = requireTelegramConfig(config);
        await sendTelegramMessage({ ...telegram, text: message });
        console.log(`Daily report for ${date} sent to Telegram chat ${telegram.chatId}.`);
      }
    } finally {
      db.close();
    }
  });

  addCommonOptions(
    notify
      .command("weekly")
      .description("send the weekly report to Telegram")
      .option("--end <date>", "last day of the window YYYY-MM-DD (UTC), default yesterday UTC")
      .option("--threshold <pct>", "anomaly threshold in percent (default 30)")
      .option("--dry-run", "print the message without sending"),
  ).action(async (local: OptionValues & CommonOptions) => {
    const common = resolveCommon(program, local);
    const config = buildConfig(common);
    const db = openDatabase(config.databasePath);
    try {
      const endDate = parseDateOption(local.end as string | undefined, "--end");
      const threshold = parseThresholdOption(local.threshold);
      const report = buildWeeklyReport(db, { endDate, alertThresholdPct: threshold });
      const message = formatWeeklyReport(report);
      if (local.dryRun === true) {
        console.log("[dry-run] Telegram message preview:\n");
        console.log(message);
      } else {
        const telegram = requireTelegramConfig(config);
        await sendTelegramMessage({ ...telegram, text: message });
        console.log(
          `Weekly report ${report.startDate}..${report.endDate} sent to Telegram chat ${telegram.chatId}.`,
        );
      }
    } finally {
      db.close();
    }
  });

  addCommonOptions(
    notify
      .command("test")
      .description("send a test Telegram message")
      .option("--dry-run", "print the message without sending"),
  ).action(async (local: CommonOptions & { dryRun?: boolean }) => {
    const common = resolveCommon(program, local);
    const config = buildConfig(common);
    const text = "✅ Adsterra automation: tes notifikasi Telegram berhasil.";
    if (local.dryRun === true) {
      console.log(`[dry-run] Telegram message preview:\n\n${text}`);
      return;
    }
    const telegram = requireTelegramConfig(config);
    await sendTelegramMessage({ ...telegram, text });
    console.log(`Test message sent to Telegram chat ${telegram.chatId}.`);
  });

  // ---- site (Phase 2) -----------------------------------------------------
  const site = program
    .command("site")
    .description("static site factory: validate, build, activate, verify ads");

  addCommonOptions(
    site
      .command("validate")
      .description("validate site.config.json, slot mappings, registry snippets, and content"),
  ).action(async (local: CommonOptions) => {
    const common = resolveCommon(program, local);
    const config = buildConfig(common);
    const summary = validateAllSites(config.sitesDir, {
      registryDir: config.adsRegistryDir,
      checkContent: true,
    });
    if (common.json) {
      console.log(
        JSON.stringify(
          {
            ok: summary.ok,
            sitesDir: config.sitesDir,
            sites: summary.sites.map((entry) => ({
              dir: entry.dir,
              domain: entry.config?.domain ?? entry.dirName,
              status: entry.config?.status ?? null,
              errors: errorsOf(entry),
              warnings: warningsOf(entry),
            })),
          },
          null,
          2,
        ),
      );
    } else {
      if (summary.sites.length === 0) {
        console.log(`Tidak ada situs di ${path.resolve(config.sitesDir)}`);
      }
      for (const entry of summary.sites) {
        const label = entry.config?.domain ?? entry.dirName;
        const status = entry.config?.status ?? "invalid";
        const errs = errorsOf(entry);
        const warns = warningsOf(entry);
        console.log(
          `${errs.length === 0 ? "✅" : "❌"} ${label} (${status}) — ${errs.length} error, ${warns.length} warning`,
        );
        for (const issue of errs) console.log(`   ❌ [${issue.code}] ${issue.message}`);
        for (const issue of warns) console.log(`   ⚠️ [${issue.code}] ${issue.message}`);
      }
      console.log(summary.ok ? "Validasi OK." : "Validasi GAGAL.");
    }
    if (!summary.ok) process.exitCode = 1;
  });

  addCommonOptions(
    site.command("list").description("list sites, status, slot mappings, and deploy URLs"),
  ).action(async (local: CommonOptions) => {
    const common = resolveCommon(program, local);
    const config = buildConfig(common);
    const entries = loadAllSites(config.sitesDir, {
      registryDir: config.adsRegistryDir,
      checkContent: false,
    });
    const rows = entries.map((entry) => {
      const siteConfig = entry.config;
      const slots = ALLOWED_SLOTS.filter((slot) => siteConfig?.slots[slot]?.enabled === true).map(
        (slot) => ({
          slot,
          placementId: siteConfig?.adsterra.placements[slot]?.placementId ?? null,
        }),
      );
      return {
        dir: entry.dir,
        domain: siteConfig?.domain ?? entry.dirName,
        status: siteConfig?.status ?? "invalid",
        domainId: siteConfig?.adsterra.domainId ?? null,
        slots,
        deployUrl: siteConfig?.deployUrl ?? null,
        errors: errorsOf(entry).length,
      };
    });
    if (common.json) {
      console.log(JSON.stringify(rows, null, 2));
    } else if (rows.length === 0) {
      console.log(`Tidak ada situs di ${path.resolve(config.sitesDir)}`);
    } else {
      for (const row of rows) {
        const slots =
          row.slots.length > 0
            ? row.slots.map((s) => `${s.slot}=${s.placementId ?? "?"}`).join(", ")
            : "-";
        console.log(
          `${row.domain} [${row.status}] domainId=${row.domainId ?? "-"} deployUrl=${row.deployUrl ?? "-"} slots: ${slots}${row.errors > 0 ? ` (${row.errors} error)` : ""}`,
        );
      }
    }
  });

  addCommonOptions(
    site
      .command("new")
      .description(
        "scaffold a new pending_approval site (config + draft starter article); no snippets/activation",
      )
      .argument("<domain>", "site domain, e.g. newsite.com")
      .option("--title <title>", "site title (default: domain)")
      .option("--description <text>", "site description")
      .option("--category <category>", "site category (default: General)")
      .option("--language <code>", "site language (default: id)"),
  ).action(async (domain: string, local: OptionValues & CommonOptions) => {
    const common = resolveCommon(program, local);
    const config = buildConfig(common);
    const result = scaffoldSite({
      sitesDir: config.sitesDir,
      domain,
      ...(typeof local.title === "string" ? { title: local.title } : {}),
      ...(typeof local.description === "string" ? { description: local.description } : {}),
      ...(typeof local.category === "string" ? { category: local.category } : {}),
      ...(typeof local.language === "string" ? { language: local.language } : {}),
    });
    if (common.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`✅ Scaffold situs ${result.domain} dibuat (pending_approval, tanpa iklan).`);
      console.log(`   Config : ${result.configPath}`);
      console.log(`   Artikel: ${result.articlePath}`);
      console.log(
        "   Langkah berikutnya: tulis konten, ubah draft setelah siap, jalankan `site validate`, lalu ikuti langkah manusia Adsterra sebelum `site activate`.",
      );
    }
  });

  addCommonOptions(
    site
      .command("build")
      .description("validate selected sites and build static HTML + injected ads into SITE_DIST_DIR")
      .option("--site <domain>", "build only one site (domain or folder name)"),
  ).action(async (local: OptionValues & CommonOptions) => {
    const common = resolveCommon(program, local);
    const config = buildConfig(common);
    const only = typeof local.site === "string" ? local.site : undefined;
    const result = buildAllSites({
      sitesDir: config.sitesDir,
      registryDir: config.adsRegistryDir,
      distDir: config.siteDistDir,
      ...(only !== undefined ? { only } : {}),
      now: new Date(),
    });
    const db = openDatabase(config.databasePath);
    try {
      const registryEntries = scanRegistry(config.adsRegistryDir);
      syncAdCodeRegistry(
        db,
        registryEntries.map((entry) => ({
          placementId: entry.placementId,
          filePath: entry.filePath,
          sha256: entry.sha256,
          snippetBytes: entry.bytes,
        })),
        result.builtAt,
      );
    } finally {
      db.close();
    }
    if (common.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(
        `Built ${result.sites.length} site(s) into ${path.resolve(result.distDir)} at ${result.builtAt}`,
      );
      for (const built of result.sites) {
        const placements =
          built.placements.map((p) => `${p.slot}=${p.placementId}`).join(", ") || "-";
        console.log(
          `  - ${built.domain} [${built.status}]: ${built.pages.length} halaman, ${built.adsInjected} injeksi iklan, placements: ${placements}`,
        );
      }
    }
  });

  addCommonOptions(
    site
      .command("activate")
      .description("human step: activate a site after Adsterra approval and snippet copy")
      .argument("<domain>", "site domain or folder name")
      .requiredOption("--domain-id <id>", "Adsterra domain id")
      .option(
        "--placement <slot=placementId>",
        "slot mapping, repeatable (e.g. in-article=34845646)",
        (value: string, previous: string[]) => [...previous, value],
        [] as string[],
      ),
  ).action(async (domain: string, local: OptionValues & CommonOptions) => {
    const common = resolveCommon(program, local);
    const config = buildConfig(common);
    const domainId = parseIntOption(String(local.domainId), "--domain-id");
    const rawPlacements = local.placement as string[] | undefined;
    const placements = (rawPlacements ?? []).map((raw) => {
      const idx = raw.indexOf("=");
      if (idx <= 0) {
        throw new SiteConfigError(`Format --placement harus slot=placementId, got: ${raw}`);
      }
      const slot = raw.slice(0, idx).trim();
      const id = parseIntOption(raw.slice(idx + 1).trim(), `--placement ${slot}`);
      return { slot, placementId: id };
    });
    const result = activateSite({
      sitesDir: config.sitesDir,
      registryDir: config.adsRegistryDir,
      domain,
      domainId,
      placements,
    });
    if (common.json) {
      console.log(
        JSON.stringify(
          {
            domain: result.config.domain,
            status: result.config.status,
            domainId: result.config.adsterra.domainId,
            placements: result.config.adsterra.placements,
            configPath: result.configPath,
          },
          null,
          2,
        ),
      );
    } else {
      console.log(
        `✅ ${result.config.domain} aktif (domainId ${result.config.adsterra.domainId}). Jalankan "site build" lalu deploy, kemudian "site verify".`,
      );
    }
  });

  addCommonOptions(
    site
      .command("deactivate")
      .description("pause a site so no ads are injected (placement IDs are kept)")
      .argument("<domain>", "site domain or folder name")
      .option("--status <status>", "paused (default) or pending_approval", "paused"),
  ).action(async (domain: string, local: OptionValues & CommonOptions) => {
    const common = resolveCommon(program, local);
    const config = buildConfig(common);
    const status = local.status;
    if (status !== "paused" && status !== "pending_approval") {
      throw new SiteConfigError(`--status harus "paused" atau "pending_approval", got: ${String(status)}`);
    }
    const result = deactivateSite({
      sitesDir: config.sitesDir,
      registryDir: config.adsRegistryDir,
      domain,
      status,
    });
    if (common.json) {
      console.log(
        JSON.stringify(
          { domain: result.config.domain, status: result.config.status, configPath: result.configPath },
          null,
          2,
        ),
      );
    } else {
      console.log(`⏸️  ${result.config.domain} sekarang berstatus ${result.config.status} (iklan tidak di-inject).`);
    }
  });

  addCommonOptions(
    site
      .command("verify")
      .description("verify built sites (expected ad slots present) and record results in deployments")
      .option("--site <domain>", "verify only one site (domain or folder name)")
      .option("--local", "serve local SITE_DIST_DIR on 127.0.0.1 instead of using deployUrl")
      .option(
        "--concurrency <n>",
        "pages checked in parallel per site (1..16, default VERIFY_CONCURRENCY or 3)",
      )
      .option("--notify", "dispatch Telegram/console alerts for failures (deduped per site per day)"),
  ).action(async (local: OptionValues & CommonOptions) => {
    const common = resolveCommon(program, local);
    const config = buildConfig(common);
    const db = openDatabase(config.databasePath);
    try {
      const only = typeof local.site === "string" ? local.site : undefined;
      let concurrency = config.verifyConcurrency;
      if (local.concurrency !== undefined) {
        concurrency = parseIntOption(String(local.concurrency), "--concurrency");
        if (concurrency > 16) {
          throw new AdsterraConfigError("--concurrency harus antara 1 dan 16");
        }
      }
      const outcome = await verifyDeployments({
        db,
        sitesDir: config.sitesDir,
        distDir: config.siteDistDir,
        registryDir: config.adsRegistryDir,
        local: local.local === true,
        concurrency,
        ...(only !== undefined ? { only } : {}),
        now: new Date(),
      });
      if (only !== undefined && outcome.results.length === 0) {
        const skipped = outcome.skipped.find(
          (item) => item.domain.toLowerCase() === only.toLowerCase() || item.domain.toLowerCase() === path.basename(only).toLowerCase(),
        );
        if (skipped?.reason === "deploy_url_missing") {
          throw new SiteVerificationError(
            `Site ${only} belum punya deployUrl; gunakan --local untuk verifikasi hasil build lokal atau isi deployUrl di site.config.json.`,
          );
        }
      }
      const failures = outcome.results.filter((result) => !result.ok);
      if (local.notify === true && failures.length > 0) {
        const { notify } = alertNotifier(config, false);
        await dispatchAlerts(db, alertsFromDeploymentResults(failures, todayUtc()), {
          notify,
          title: "Verifikasi Deploy",
        });
      }
      if (common.json) {
        console.log(JSON.stringify(outcome, null, 2));
      } else {
        for (const result of outcome.results) {
          console.log(
            `${result.ok ? "✅" : "❌"} ${result.domain} — ${result.pagesChecked} halaman, ${result.placementsFound}/${result.placementsExpected} placement (${result.targetUrl})`,
          );
          for (const issue of result.issues.slice(0, 10)) console.log(`   - ${issue}`);
          if (result.issues.length > 10) console.log(`   ... +${result.issues.length - 10} lainnya`);
        }
        for (const skipped of outcome.skipped) {
          console.log(`⏭️  ${skipped.domain} dilewati (${skipped.reason})`);
        }
        if (outcome.results.length === 0 && outcome.skipped.length === 0) {
          console.log(`Tidak ada situs di ${path.resolve(config.sitesDir)}.`);
        } else if (outcome.results.length === 0) {
          console.log(
            "Tidak ada situs dengan deployUrl. Build dulu lalu gunakan --local, atau isi deployUrl di site.config.json.",
          );
        }
      }
      if (failures.length > 0) process.exitCode = 1;
    } finally {
      db.close();
    }
  });

  addCommonOptions(
    site
      .command("history")
      .description("show deployment verification history")
      .option("--site <domain>", "filter by site domain")
      .option("--limit <n>", "number of rows (default 20)"),
  ).action(async (local: OptionValues & CommonOptions) => {
    const common = resolveCommon(program, local);
    const config = buildConfig(common);
    const db = openDatabase(config.databasePath);
    try {
      const limit =
        local.limit === undefined ? 20 : parseIntOption(String(local.limit), "--limit");
      const rows = listDeployments(db, {
        limit,
        ...(typeof local.site === "string" ? { domain: local.site } : {}),
      });
      if (common.json) {
        console.log(JSON.stringify(rows, null, 2));
      } else if (rows.length === 0) {
        console.log("Belum ada riwayat verifikasi.");
      } else {
        for (const row of rows) {
          console.log(
            `${row.checkedAt}  ${row.ok ? "✅ passed" : "❌ failed"}  ${row.siteDomain}  pages=${row.pagesChecked} placements=${row.placementsFound}/${row.placementsExpected}  ${row.targetUrl}${row.issues.length > 0 ? `  issues: ${row.issues.slice(0, 2).join("; ")}` : ""}`,
          );
        }
      }
    } finally {
      db.close();
    }
  });

  // ---- analytics (Phase 3) ------------------------------------------------
  const analytics = program
    .command("analytics")
    .description("multi-site portfolio analytics, optimization recommendations, and CSV export");

  addCommonOptions(
    addAnalyticsOptions(
      analytics
        .command("report")
        .description("portfolio report + optimization recommendations (text or --json)")
        .option("--top <n>", "rows per section in text output (default 5)"),
    ),
  ).action(async (local: OptionValues & CommonOptions) => {
    const common = resolveCommon(program, local);
    const config = buildConfig(common);
    const db = openDatabase(config.databasePath);
    try {
      const range = parseAnalyticsRange(local);
      const siteParam = typeof local.site === "string" ? local.site : undefined;
      const domainId = siteParam ? resolveDomainIdByTitle(db, siteParam) : undefined;
      const report = buildPortfolioReport(db, {
        ...range,
        now: new Date(),
        sitesDir: config.sitesDir,
        ...(domainId !== undefined ? { domainId } : {}),
      });
      if (common.json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        const top = local.top === undefined ? 5 : parseIntOption(String(local.top), "--top");
        console.log(formatPortfolioReport(report, { topN: top }));
      }
    } finally {
      db.close();
    }
  });

  addCommonOptions(
    addAnalyticsOptions(
      analytics
        .command("export")
        .description("export a portfolio dataset as CSV (stdout or --out file)")
        .requiredOption("--dataset <name>", `dataset: ${EXPORT_DATASETS.join(" | ")}`)
        .option("--out <file>", "write CSV to a file instead of stdout"),
    ),
  ).action(async (local: OptionValues & CommonOptions) => {
    const common = resolveCommon(program, local);
    const config = buildConfig(common);
    const dataset = String(local.dataset) as ExportDataset;
    if (!EXPORT_DATASETS.includes(dataset)) {
      throw new AdsterraConfigError(
        `--dataset harus salah satu dari: ${EXPORT_DATASETS.join(", ")}`,
      );
    }
    const db = openDatabase(config.databasePath);
    try {
      const range = parseAnalyticsRange(local);
      const siteParam = typeof local.site === "string" ? local.site : undefined;
      const domainId = siteParam ? resolveDomainIdByTitle(db, siteParam) : undefined;
      const report = buildPortfolioReport(db, {
        ...range,
        now: new Date(),
        sitesDir: config.sitesDir,
        includeRecommendations: false,
        ...(domainId !== undefined ? { domainId } : {}),
      });
      const csv = exportPortfolioCsv(report, dataset);
      const out = typeof local.out === "string" ? local.out : undefined;
      if (out === undefined) {
        process.stdout.write(csv);
      } else {
        const outPath = path.resolve(out);
        writeFileSync(outPath, csv, "utf8");
        const rows = csv.trimEnd().split("\n").length - 1;
        if (common.json) {
          console.log(
            JSON.stringify(
              {
                dataset,
                out: outPath,
                rows,
                period: report.period,
              },
              null,
              2,
            ),
          );
        } else {
          console.log(
            `CSV ${dataset} (${report.period.startDate}..${report.period.endDate}) ditulis ke ${outPath} (${rows} baris).`,
          );
        }
      }
    } finally {
      db.close();
    }
  });

  // ---- dashboard (Phase 3) ------------------------------------------------
  addCommonOptions(
    program
      .command("dashboard")
      .description("serve the read-only analytics dashboard (Phase 3)")
      .option("--host <host>", "bind host (default DASHBOARD_HOST or 127.0.0.1)")
      .option("--port <port>", "port (default DASHBOARD_PORT or 8787; 0 = random)")
      .option(
        "--no-auth",
        "disable Basic Auth even if DASHBOARD_USERS or DASHBOARD_USER/PASSWORD are set",
      ),
  ).action(async (local: OptionValues & CommonOptions) => {
    const common = resolveCommon(program, local);
    const config = buildConfig(common);
    const host = typeof local.host === "string" ? local.host : config.dashboardHost;
    const port =
      local.port === undefined ? config.dashboardPort : Number(String(local.port));
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new AdsterraConfigError(`--port tidak valid: ${String(local.port)}`);
    }
    const auth =
      local.auth === false
        ? null
        : resolveDashboardAuth(
            config.dashboardUser,
            config.dashboardPassword,
            config.dashboardUsers,
            {
              ...(config.dashboardTotpSecrets
                ? { totpSecrets: config.dashboardTotpSecrets }
                : {}),
              ...(config.dashboardSessionSecret
                ? { sessionSecret: config.dashboardSessionSecret }
                : {}),
            },
          );
    const db = openDatabase(config.databasePath);
    let server: Awaited<ReturnType<typeof startDashboardServer>>;
    try {
      const backupDir = process.env.BACKUP_DIR ?? "/home/adsterra/backups";
      server = await startDashboardServer({
        db,
        host,
        port,
        sitesDir: config.sitesDir,
        registryDir: config.adsRegistryDir,
        auth,
        runtime: runtimeInfoFromConfig(config),
        siteDistDir: config.siteDistDir,
        backupDir: existsSync(backupDir) ? backupDir : null,
      });
    } catch (err) {
      db.close();
      throw err;
    }
    if (common.json) {
      console.log(JSON.stringify({ url: server.url, host, port: server.port, auth: Boolean(auth) }));
    } else {
      console.log(`Dashboard berjalan di ${server.url}${auth ? " (Basic Auth aktif)" : ""}`);
      console.log(`Database: ${path.resolve(config.databasePath)} · tekan Ctrl+C untuk berhenti.`);
    }
    await new Promise<void>((resolve) => {
      const stop = (): void => {
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
        resolve();
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
    });
    await server.close();
    db.close();
  });

  // ---- totp (Google Authenticator helper) ---------------------------------
  program
    .command("totp")
    .description("Google Authenticator TOTP helper")
    .command("generate")
    .description("generate a Base32 secret + otpauth URI for a dashboard user")
    .argument("<username>", "dashboard username (must match DASHBOARD_USERS)")
    .option("--issuer <issuer>", "issuer label shown in Google Authenticator", "Adsterra Dashboard")
    .action((username: string, local: OptionValues) => {
      const secret = generateTotpSecret();
      const issuer = typeof local.issuer === "string" ? local.issuer : "Adsterra Dashboard";
      const uri = buildTotpUri({ secret, username, issuer });
      console.log(`User        : ${username}`);
      console.log(`Secret      : ${secret}`);
      console.log(`otpauth URI : ${uri}`);
      console.log("");
      console.log("Tambahkan ke .env (gabungkan dengan user lain, pisah koma):");
      console.log(`DASHBOARD_TOTP_SECRETS=${username}:${secret}`);
      console.log("Jangan commit atau tampilkan secret ini di log publik.");
    });

  // ---- sessions (dashboard MFA sessions & audit) --------------------------
  const sessions = program
    .command("sessions")
    .description("manage dashboard MFA sessions and recent login audit events");
  addCommonOptions(
    sessions
      .command("list")
      .description("list active dashboard sessions and recent auth events"),
  ).action(async (local: CommonOptions) => {
    const common = resolveCommon(program, local);
    const config = buildConfig(common);
    const db = openDatabase(config.databasePath);
    try {
      const nowIso = new Date().toISOString();
      const activeSessions = listActiveDashboardSessions(db, nowIso);
      const recentAuthEvents = listAuthEvents(db, 20);
      if (common.json) {
        console.log(JSON.stringify({ activeSessions, recentAuthEvents }, null, 2));
      } else {
        if (activeSessions.length === 0) {
          console.log("Tidak ada sesi MFA aktif.");
        } else {
          for (const session of activeSessions) {
            console.log(
              `${session.username}  dibuat=${session.createdAt}  expires=${session.expiresAt}`,
            );
          }
        }
        if (recentAuthEvents.length > 0) {
          console.log("Event login terbaru:");
          for (const event of recentAuthEvents) {
            console.log(
              `${event.at}  ${event.username}  ${event.event}${event.detail ? `  (${event.detail})` : ""}`,
            );
          }
        }
      }
    } finally {
      db.close();
    }
  });
  addCommonOptions(
    sessions
      .command("revoke")
      .description("revoke active sessions for one username, or all")
      .argument("<username|all>", "username to revoke, or 'all'"),
  ).action(async (target: string, local: CommonOptions) => {
    const common = resolveCommon(program, local);
    const config = buildConfig(common);
    const db = openDatabase(config.databasePath);
    try {
      const nowIso = new Date().toISOString();
      const revoked =
        target.toLowerCase() === "all"
          ? revokeAllDashboardSessions(db, nowIso)
          : revokeDashboardSessionsForUser(db, target, nowIso);
      insertAuthEvent(db, {
        at: nowIso,
        username: target,
        event: "session_revoked",
        detail: `${revoked} session(s) revoked via CLI`,
      });
      if (common.json) {
        console.log(JSON.stringify({ target, revoked }, null, 2));
      } else {
        console.log(`Revoked ${revoked} active session(s) for ${target}.`);
      }
    } finally {
      db.close();
    }
  });

  // ---- worker -------------------------------------------------------------
  addCommonOptions(
    program
      .command("worker")
      .description("run the Phase 1 scheduler (sync, daily/weekly reports, alerts, pruning)")
      .option("--once", "run all currently due jobs once and exit"),
  ).action(async (local: CommonOptions & { once?: boolean }) => {
    const common = resolveCommon(program, local);
    const config = buildConfig(common);
    const db = openDatabase(config.databasePath);
    const runtime = createWorkerRuntime(config, { db });
    if (runtime.notifier.kind === "console") {
      console.error("Warning: Telegram belum dikonfigurasi — notifikasi dicetak ke console.");
    }
    try {
      if (local.once === true) {
        const results = await runtime.scheduler.tick();
        if (common.json) {
          console.log(JSON.stringify(results, null, 2));
        } else {
          for (const r of results) {
            console.log(`${r.job}: ${r.status}${r.error ? ` (${r.error})` : ""}`);
          }
        }
        if (results.some((r) => r.status === "failed")) process.exitCode = 1;
        return;
      }

      let stopping = false;
      let tickRunning = false;
      const safeTick = async (): Promise<void> => {
        if (tickRunning || stopping) return;
        tickRunning = true;
        try {
          await runtime.scheduler.tick();
        } catch (err) {
          console.error(`[worker] tick error: ${errorMessage(err)}`);
        } finally {
          tickRunning = false;
        }
      };

      console.log(
        `Worker started (mode=${config.transport}, notifier=${runtime.notifier.kind}, tick=${config.workerTickMs}ms, stats every ${config.statsSyncIntervalMinutes} min).`,
      );
      await safeTick();
      const timer = setInterval(() => {
        void safeTick();
      }, config.workerTickMs);
      await new Promise<void>((resolve) => {
        const stop = (): void => {
          if (stopping) return;
          stopping = true;
          clearInterval(timer);
          resolve();
        };
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
      });
      console.log("Worker stopping — waiting for running jobs...");
      await runtime.scheduler.idle();
    } finally {
      db.close();
    }
  });

  await program.parseAsync(process.argv);
}

main().catch((err: unknown) => {
  if (err instanceof AdsterraApiError) {
    console.error(
      `Adsterra API error (HTTP ${err.status}${err.code !== undefined ? `, code ${err.code}` : ""}): ${err.message}`,
    );
  } else if (err instanceof SiteValidationError || err instanceof SiteBuildError) {
    console.error(`Error: ${err.message}`);
    for (const issue of err.issues) console.error(`  - [${issue.code}] ${issue.message}`);
  } else {
    console.error(`Error: ${errorMessage(err)}`);
  }
  process.exitCode = 1;
});
