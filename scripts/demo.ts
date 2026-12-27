// End-to-end demo using local fixtures (no Adsterra account or API token needed).
// Run: npm run demo
import { rmSync } from "node:fs";
import { createAdsterraClient } from "../src/adsterra/factory.js";
import { loadConfig } from "../src/config.js";
import { openDatabase } from "../src/db/database.js";
import { countRows } from "../src/db/repository.js";
import { buildDailyReport, formatDailyReport } from "../src/report/daily.js";
import { syncInventory } from "../src/sync/inventory.js";
import { syncStats } from "../src/sync/stats.js";

const DEMO_DB = "data/demo.db";
const DEMO_START = "2026-12-20";
const DEMO_FINISH = "2026-12-26";
const DEMO_REPORT_DATE = "2026-12-26";

async function main(): Promise<void> {
  rmSync(DEMO_DB, { force: true });
  rmSync(`${DEMO_DB}-wal`, { force: true });
  rmSync(`${DEMO_DB}-shm`, { force: true });

  const config = { ...loadConfig(process.env), transport: "fixture" as const, databasePath: DEMO_DB };
  const client = createAdsterraClient(config);
  const db = openDatabase(config.databasePath);

  try {
    console.log("== 1. Sync inventory (domains, placements, SmartLinks) ==");
    const inventory = await syncInventory(client, db);
    console.log(inventory);
    console.log(
      `DB rows: domains=${countRows(db, "domains")}, placements=${countRows(db, "placements")}, smartlinks=${countRows(db, "smartlinks")}`,
    );

    console.log(`\n== 2. Sync stats ${DEMO_START}..${DEMO_FINISH} (fixture mode ignores the date filter) ==`);
    const stats = await syncStats(client, db, { startDate: DEMO_START, finishDate: DEMO_FINISH });
    console.log(stats);
    console.log(`DB rows: stats_daily=${countRows(db, "stats_daily")}`);

    console.log("\n== 3. Re-run stats sync (idempotent upsert) ==");
    const rerun = await syncStats(client, db, { startDate: DEMO_START, finishDate: DEMO_FINISH });
    console.log(`Upserted again: ${rerun.upserted}; stats_daily rows still ${countRows(db, "stats_daily")}`);

    console.log(`\n== 4. Daily report for ${DEMO_REPORT_DATE} ==\n`);
    console.log(formatDailyReport(buildDailyReport(db, DEMO_REPORT_DATE)));
  } finally {
    db.close();
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
