import { describe, expect, it } from "vitest";
import { TOKEN_EXPIRY_KV_KEY } from "../src/alerts/engine.js";
import { AdsterraApiError } from "../src/adsterra/errors.js";
import { loadConfig } from "../src/config.js";
import { openDatabase } from "../src/db/database.js";
import {
  countRows,
  getJobRun,
  getSentAlertKeys,
  setKv,
} from "../src/db/repository.js";
import { createWorkerJobs, dispatchJobFailureAlert } from "../src/worker/jobs.js";
import { createNotifier, createWorkerRuntime } from "../src/worker/main.js";
import { Scheduler } from "../src/worker/scheduler.js";
import { fixtureClient, statsResponse } from "./helpers.js";

const DAILY_REPORT_KEYS = [
  "revenue_vs_previous:2026-12-26",
  "impressions_vs_previous:2026-12-26",
  "revenue_vs_average:2026-12-26",
  "impressions_vs_average:2026-12-26",
];

describe("worker runtime with fixtures (end-to-end Phase 1)", () => {
  it("runs all jobs on the first tick, sends daily + weekly reports, and persists state", async () => {
    const db = openDatabase(":memory:");
    const config = { ...loadConfig({}), databasePath: ":memory:" };
    const messages: string[] = [];
    const notify = async (text: string): Promise<void> => {
      messages.push(text);
    };
    let nowMs = Date.UTC(2026, 11, 27, 0, 5, 0); // Sunday 00:05 UTC
    const runtime = createWorkerRuntime(config, {
      db,
      notifier: { kind: "console", notify },
      now: () => new Date(nowMs),
      owner: "test-worker",
      log: () => {},
      systemHealth: false,
    });

    const results = await runtime.scheduler.tick();
    expect(Object.fromEntries(results.map((r) => [r.job, r.status]))).toEqual({
      "sync-stats": "ran",
      "sync-inventory": "ran",
      "daily-report": "ran",
      "weekly-report": "ran",
      "token-check": "ran",
      prune: "ran",
      "verify-sites": "ran",
    });

    // Two messages: daily report (with fixture extra alerts) and weekly report.
    expect(messages).toHaveLength(2);
    const daily = messages.find((m) => m.includes("Laporan Harian Adsterra"));
    const weekly = messages.find((m) => m.includes("Laporan Mingguan Adsterra"));
    expect(daily).toBeDefined();
    expect(weekly).toBeDefined();

    expect(daily).toContain("📊 Laporan Harian Adsterra — 2026-12-26 (UTC)");
    expect(daily).toContain("Revenue     : $9.95");
    expect(daily).toContain("⚠️ Anomali:");
    expect(daily).toContain("Revenue turun 50.0% dibanding kemarin");
    expect(daily).toContain("🏆 Top placements (by revenue):");
    expect(daily).toContain("1. Popunder_1 (example-tech.com)");
    expect(daily).toContain("🔖 Top placement_sub_id:");

    expect(weekly).toContain("📈 Laporan Mingguan Adsterra — 2026-12-20 s/d 2026-12-26 (UTC)");
    expect(weekly).toContain("Revenue     : $124.45");
    expect(weekly).toContain("🌍 Top countries (by revenue):");

    // Canonical (77) + sub-id (70) stats rows.
    expect(countRows(db, "stats_daily")).toBe(147);
    // Daily report marked the four moving alerts for 2026-12-26 as sent.
    expect(getSentAlertKeys(db, DAILY_REPORT_KEYS).size).toBe(4);
    expect(countRows(db, "alerts_sent")).toBe(4);

    // API calls were audited and all succeeded (2 sync-stats + 3 inventory + 2 daily + 2 weekly).
    expect(countRows(db, "api_call_log")).toBe(9);
    expect(countRows(db, "inventory_changes")).toBe(0);

    // Job state persisted.
    expect(getJobRun(db, "daily-report")).toMatchObject({
      lastStatus: "success",
      lastRunAt: "2026-12-27T00:05:00.000Z",
    });
    expect(getJobRun(db, "sync-stats")!.lastRunAt).toBe("2026-12-27T00:05:00.000Z");

    // A second tick right after does nothing.
    nowMs = Date.UTC(2026, 11, 27, 0, 5, 30);
    const second = await runtime.scheduler.tick();
    expect(second.every((r) => r.status === "not_due")).toBe(true);
    expect(messages).toHaveLength(2);

    // At 00:40 sync-stats runs again (30 min interval) and the daily jobs whose
    // scheduled time (00:10 / 00:20 / 00:30) has now passed run too. Re-sync is
    // idempotent and no extra messages are produced.
    nowMs = Date.UTC(2026, 11, 27, 0, 40, 0);
    const third = await runtime.scheduler.tick();
    const ran = third
      .filter((r) => r.status === "ran")
      .map((r) => r.job)
      .sort();
    expect(ran).toEqual(["prune", "sync-inventory", "sync-stats", "token-check"]);
    expect(third.find((r) => r.job === "daily-report")!.status).toBe("not_due");
    expect(third.find((r) => r.job === "weekly-report")!.status).toBe("not_due");
    expect(third.find((r) => r.job === "verify-sites")!.status).toBe("not_due");
    expect(countRows(db, "stats_daily")).toBe(147);
    expect(messages).toHaveLength(2);
    db.close();
  });

  it("alerts on inventory changes and dedupes repeated notifications", async () => {
    const db = openDatabase(":memory:");
    const messages: string[] = [];
    const notify = async (text: string): Promise<void> => {
      messages.push(text);
    };
    const data = {
      domains: [{ id: 100, title: "alpha.example" }],
      placements: [{ id: 501, domain_id: 100, title: "Popunder_1", alias: "Popunder_1" }],
      smartLinks: [] as Array<{ id: number; title: string; alias: string; url: string }>,
    };
    const stubClient = {
      getDomains: async () => data.domains,
      getPlacements: async () => data.placements,
      getSmartLinks: async () => data.smartLinks,
      getStats: async () => statsResponse([]),
    };
    const jobs = createWorkerJobs({
      db,
      client: stubClient,
      notify,
      now: () => new Date("2026-12-27T00:10:00Z"),
    });
    const inventoryJob = jobs.find((j) => j.name === "sync-inventory")!;

    await inventoryJob.run(); // baseline sync -> silent
    expect(messages).toEqual([]);

    data.domains.push({ id: 200, title: "new.example" });
    data.placements.push({ id: 502, domain_id: 200, title: "Popunder_2", alias: "Popunder_2" });
    await inventoryJob.run();

    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("Inventory Adsterra — 2 notifikasi");
    expect(messages[0]).toContain("[INFO]");
    expect(messages[0]).toContain("new.example");
    expect(messages[0]).toContain("Popunder_2");

    await inventoryJob.run(); // no changes -> silent
    expect(messages).toHaveLength(1);

    // Token check: silent when unset, warns once when configured.
    const tokenJob = jobs.find((j) => j.name === "token-check")!;
    await tokenJob.run();
    expect(messages).toHaveLength(1);

    setKv(db, TOKEN_EXPIRY_KV_KEY, "2027-01-10", "2026-12-27T00:10:00Z");
    await tokenJob.run();
    expect(messages).toHaveLength(2);
    expect(messages[1]).toContain("Token API Adsterra — 1 notifikasi");
    expect(messages[1]).toContain("[WARNING]");
    expect(messages[1]).toContain("2027-01-10");

    await tokenJob.run(); // deduped via alerts_sent
    expect(messages).toHaveLength(2);
    db.close();
  });

  it("sends an hourly-deduped critical alert when a job fails with an auth error", async () => {
    const db = openDatabase(":memory:");
    const messages: string[] = [];
    const notify = async (text: string): Promise<void> => {
      messages.push(text);
    };
    const authErr = new AdsterraApiError("Token not found", { status: 401, code: 401 });
    let nowMs = Date.UTC(2026, 11, 27, 3, 15, 0);
    let runs = 0;
    const scheduler = new Scheduler(
      db,
      [
        {
          name: "failing-job",
          schedule: { kind: "interval", everyMs: 1000 },
          run: async () => {
            runs += 1;
            throw authErr;
          },
        },
      ],
      {
        owner: "test-worker",
        now: () => new Date(nowMs),
        retryDelayMs: 60_000,
        onJobError: async (job, err, at) => {
          await dispatchJobFailureAlert(db, notify, job.name, err, at);
        },
      },
    );

    const first = await scheduler.tick();
    expect(first[0]).toMatchObject({ job: "failing-job", status: "failed", error: "Token not found" });
    expect(runs).toBe(1);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("Adsterra Job Failure — 1 notifikasi");
    expect(messages[0]).toContain("[CRITICAL]");
    expect(messages[0]).toContain("ADSTERRA_API_KEY");
    expect(await scheduler.tick()).toEqual([{ job: "failing-job", status: "not_due" }]);

    // Same hour retry fails again: deduped, no second message.
    nowMs += 60_000;
    expect((await scheduler.tick())[0]!.status).toBe("failed");
    expect(runs).toBe(2);
    expect(messages).toHaveLength(1);

    // Next hour: a fresh alert is allowed.
    nowMs += 60 * 60_000;
    expect((await scheduler.tick())[0]!.status).toBe("failed");
    expect(messages).toHaveLength(2);
    db.close();
  });

  it("createNotifier falls back to console without Telegram config and uses fetch otherwise", async () => {
    const consoleConfig = loadConfig({});
    const consoleNotifier = createNotifier(consoleConfig);
    expect(consoleNotifier.kind).toBe("console");

    const telegramConfig = loadConfig({
      TELEGRAM_BOT_TOKEN: "123:abc",
      TELEGRAM_CHAT_ID: "42",
    });
    const calls: Array<{ url: string; body: string }> = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), body: String(init?.body ?? "") });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;
    const telegramNotifier = createNotifier(telegramConfig, fakeFetch);
    expect(telegramNotifier.kind).toBe("telegram");
    await telegramNotifier.notify("hello");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.telegram.org/bot123:abc/sendMessage");
    expect(JSON.parse(calls[0]!.body)).toMatchObject({ chat_id: "42", text: "hello" });
  });

  it("jobs use fixture client directly when called outside the scheduler", async () => {
    const db = openDatabase(":memory:");
    const messages: string[] = [];
    const jobs = createWorkerJobs({
      db,
      client: fixtureClient(),
      notify: async (text) => {
        messages.push(text);
      },
      now: () => new Date("2026-12-27T00:05:00Z"),
    });
    const dailyJob = jobs.find((j) => j.name === "daily-report")!;
    expect(dailyJob.schedule).toEqual({ kind: "daily", timeUtc: "00:05" });
    await dailyJob.run();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("Laporan Harian Adsterra — 2026-12-26 (UTC)");
    db.close();
  });
});
