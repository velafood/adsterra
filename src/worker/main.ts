import os from "node:os";
import type { DatabaseSync } from "node:sqlite";
import { createAdsterraClient } from "../adsterra/factory.js";
import { parseQuietHours } from "../alerts/quiet-hours.js";
import type { AppConfig } from "../config.js";
import { insertApiCallLog } from "../db/repository.js";
import { sendTelegramMessage } from "../notify/telegram.js";
import {
  createWorkerJobs,
  dispatchJobFailureAlert,
  type WorkerJobDefinition,
  type WorkerSystemHealthOptions,
} from "./jobs.js";
import { Scheduler } from "./scheduler.js";

export interface WorkerNotifier {
  kind: "telegram" | "console";
  notify: (text: string) => Promise<void>;
}

/** Telegram when configured; otherwise prints notifications to the console. */
export function createNotifier(config: AppConfig, fetchImpl: typeof fetch = fetch): WorkerNotifier {
  if (config.telegramBotToken && config.telegramChatId) {
    const botToken = config.telegramBotToken;
    const chatId = config.telegramChatId;
    return {
      kind: "telegram",
      notify: (text) => sendTelegramMessage({ botToken, chatId, text, fetchImpl }),
    };
  }
  return {
    kind: "console",
    notify: async (text) => {
      console.log(`[notify:console]\n${text}`);
    },
  };
}

export interface WorkerRuntime {
  scheduler: Scheduler;
  jobs: WorkerJobDefinition[];
  notifier: WorkerNotifier;
}

export interface WorkerRuntimeOptions {
  db: DatabaseSync;
  notifier?: WorkerNotifier;
  owner?: string;
  now?: () => Date;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
  /** Enable proactive system-health alerts (default enabled with VPS backup dir). */
  systemHealth?: WorkerSystemHealthOptions | false;
}

/**
 * Wires config + DB + Adsterra client (with API audit log) + notifier + jobs +
 * scheduler. All external effects (time, notifier, fetch) are injectable so
 * tests can run the worker deterministically.
 */
export function createWorkerRuntime(config: AppConfig, opts: WorkerRuntimeOptions): WorkerRuntime {
  const { db } = opts;
  const now = opts.now ?? (() => new Date());
  const log = opts.log ?? ((line: string) => console.log(line));
  const notifier = opts.notifier ?? createNotifier(config, opts.fetchImpl);

  const client = createAdsterraClient(config, {
    onRequest: (entry) => {
      insertApiCallLog(db, {
        url: entry.url,
        method: entry.method,
        status: entry.status,
        attempt: entry.attempt,
        fromCache: entry.fromCache,
        durationMs: entry.durationMs,
        ok: entry.status >= 200 && entry.status < 300,
        calledAt: now().toISOString(),
      });
    },
  });

  const systemHealth =
    opts.systemHealth === false
      ? undefined
      : {
          backupDir: process.env.BACKUP_DIR ?? "/home/adsterra/backups",
          diskPath: "/",
          statsSyncIntervalMinutes: config.statsSyncIntervalMinutes,
          ...opts.systemHealth,
        };
  const jobs = createWorkerJobs({
    db,
    client,
    notify: notifier.notify,
    now,
    statsIntervalMinutes: config.statsSyncIntervalMinutes,
    sitesDir: config.sitesDir,
    adsRegistryDir: config.adsRegistryDir,
    siteDistDir: config.siteDistDir,
    quietHours: parseQuietHours(config.alertQuietHours, config.alertUtcOffsetMinutes),
    verifyConcurrency: config.verifyConcurrency,
    ...(systemHealth !== undefined ? { systemHealth } : {}),
  });

  const scheduler = new Scheduler(db, jobs, {
    owner: opts.owner ?? `${os.hostname()}-${process.pid}`,
    now,
    retryDelayMs: config.workerRetryDelayMs,
    lockTtlMs: 15 * 60_000,
    onJobStart: (job, at) => log(`[worker] ${at.toISOString()} start ${job.name}`),
    onJobSuccess: (job, info) =>
      log(`[worker] ${info.at.toISOString()} ok ${job.name} (${info.durationMs}ms)`),
    onJobError: async (job, err, at) => {
      log(
        `[worker] ${at.toISOString()} FAILED ${job.name}: ${err instanceof Error ? err.message : String(err)}`,
      );
      try {
        await dispatchJobFailureAlert(db, notifier.notify, job.name, err, at);
      } catch (notifyErr) {
        console.error(
          `[worker] failed to send job failure alert for ${job.name}: ${notifyErr instanceof Error ? notifyErr.message : String(notifyErr)}`,
        );
      }
    },
  });

  return { scheduler, jobs, notifier };
}
