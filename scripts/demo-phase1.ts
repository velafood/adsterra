// Phase 1 demo: runs the worker scheduler once against fixtures (no account/token).
// Run: npm run demo:phase1
import { rmSync } from "node:fs";
import { TOKEN_EXPIRY_KV_KEY } from "../src/alerts/engine.js";
import { loadConfig } from "../src/config.js";
import { openDatabase } from "../src/db/database.js";
import {
  countRows,
  getSentAlertKeys,
  listJobRuns,
  setKv,
} from "../src/db/repository.js";
import { createWorkerRuntime } from "../src/worker/main.js";

const DEMO_DB = "data/demo-phase1.db";

async function main(): Promise<void> {
  rmSync(DEMO_DB, { force: true });
  rmSync(`${DEMO_DB}-wal`, { force: true });
  rmSync(`${DEMO_DB}-shm`, { force: true });

  const config = { ...loadConfig(process.env), transport: "fixture" as const, databasePath: DEMO_DB };
  const db = openDatabase(config.databasePath);
  // Pretend the API token expires in 15 days so token-check produces a warning.
  setKv(db, TOKEN_EXPIRY_KV_KEY, "2027-01-10", "2026-12-20T00:00:00.000Z");

  let nowMs = Date.UTC(2026, 11, 27, 0, 5, 0); // Sunday 00:05 UTC = 07:05 WIB
  const messages: string[] = [];
  const runtime = createWorkerRuntime(config, {
    db,
    notifier: {
      kind: "console",
      notify: async (text) => {
        messages.push(text);
      },
    },
    now: () => new Date(nowMs),
    owner: "demo-worker",
    log: (line) => console.log(line),
  });

  try {
    console.log("\n== 1. First scheduler tick ==");
    const results = await runtime.scheduler.tick();
    for (const r of results) {
      console.log(`  ${r.job.padEnd(15)} ${r.status}${r.error ? ` (${r.error})` : ""}`);
    }

    console.log(`\n== 2. Notifications produced (${messages.length}) ==`);
    messages.forEach((message, index) => {
      console.log(`\n--- message ${index + 1} ---`);
      console.log(message);
    });

    console.log("\n== 3. Database state ==");
    console.log(`  stats_daily rows     : ${countRows(db, "stats_daily")} (canonical 77 + sub-id 70)`);
    console.log(`  api_call_log rows    : ${countRows(db, "api_call_log")} (all audited)`);
    console.log(`  alerts_sent rows     : ${countRows(db, "alerts_sent")}`);
    console.log(
      `  sent alert keys      : ${[...getSentAlertKeys(db, [
        "revenue_vs_previous:2026-12-26",
        "impressions_vs_previous:2026-12-26",
        "revenue_vs_average:2026-12-26",
        "impressions_vs_average:2026-12-26",
        "token_expiry:2027-01-10:warning",
      ])].join(", ")}`,
    );
    console.log("  job runs:");
    for (const job of listJobRuns(db)) {
      console.log(`    ${job.jobName.padEnd(15)} ${job.lastStatus} @ ${job.lastRunAt}`);
    }

    console.log("\n== 4. Second tick 30 seconds later (dedupe + schedule guards) ==");
    nowMs += 30_000;
    const second = await runtime.scheduler.tick();
    for (const r of second) {
      console.log(`  ${r.job.padEnd(15)} ${r.status}`);
    }
    console.log(`  Total messages after second tick: ${messages.length}`);
  } finally {
    db.close();
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
