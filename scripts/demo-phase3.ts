// Phase 3 demo: portfolio analytics + recommendations + CSV export + dashboard smoke test.
// Run: npm run demo:phase3
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { exportPortfolioCsv } from "../src/analytics/csv.js";
import { formatPortfolioReport } from "../src/analytics/format.js";
import { buildPortfolioReport } from "../src/analytics/portfolio.js";
import { loadConfig } from "../src/config.js";
import { openDatabase } from "../src/db/database.js";
import { upsertStatsRows, type StatsRowInput } from "../src/db/repository.js";
import { startDashboardServer } from "../src/dashboard/server.js";
import { syncInventory } from "../src/sync/inventory.js";
import { syncStats, syncSubIdStats } from "../src/sync/stats.js";
import { addDays } from "../src/util/dates.js";
import { createAdsterraClient } from "../src/adsterra/factory.js";

const BASE_DIR = "data/demo-phase3";
const RANGE = { startDate: "2026-12-20", endDate: "2026-12-26" };
const DEMO_NOW = new Date("2026-12-27T10:00:00.000Z");

async function main(): Promise<void> {
  rmSync(BASE_DIR, { recursive: true, force: true });
  mkdirSync(BASE_DIR, { recursive: true });
  const config = {
    ...loadConfig(process.env),
    transport: "fixture" as const,
    databasePath: path.join(BASE_DIR, "adsterra.db"),
  };
  const db = openDatabase(config.databasePath);
  try {
    console.log("== 1. Seed fixture data (inventory + 20..26 Des 2026 + sub-id) ==");
    const client = createAdsterraClient(config);
    await syncInventory(client, db, { now: new Date("2026-12-27T00:00:00Z") });
    await syncStats(client, db, { startDate: RANGE.startDate, finishDate: RANGE.endDate });
    await syncSubIdStats(client, db, { startDate: RANGE.startDate, finishDate: RANGE.endDate });

    // Add a synthetic previous week so period-over-period comparisons are visible:
    // example-tech previous = 80% of current (current +25%), example-life previous = 160% (current -37.5%).
    const currentRows = db
      .prepare(
        "SELECT date, placement_id, country, domain_id, impressions, clicks, ctr, cpm, revenue FROM stats_daily WHERE sub_id = '' AND date BETWEEN ? AND ?",
      )
      .all(RANGE.startDate, RANGE.endDate) as Array<{
      date: string;
      placement_id: number;
      country: string;
      domain_id: number | null;
      impressions: number;
      clicks: number;
      ctr: number;
      cpm: number;
      revenue: number;
    }>;
    const previousRows: StatsRowInput[] = currentRows.map((row) => {
      const factor = Number(row.domain_id) === 11104450 ? 0.8 : 1.6;
      return {
        date: addDays(row.date, -7),
        placementId: Number(row.placement_id),
        country: row.country,
        subId: "",
        domainId: row.domain_id === null ? null : Number(row.domain_id),
        impressions: Number(row.impressions),
        clicks: Number(row.clicks),
        ctr: Number(row.ctr),
        cpm: Number(row.cpm),
        revenue: Number(row.revenue) * factor,
      };
    });
    upsertStatsRows(db, previousRows, { ingestedAt: "2026-12-27T00:00:00.000Z" });
    console.log(
      `  seeded ${currentRows.length} canonical rows + ${previousRows.length} previous-week rows + sub-id rows`,
    );

    console.log("\n== 2. Portfolio report + recommendations ==");
    const report = buildPortfolioReport(db, {
      ...RANGE,
      sitesDir: "sites",
      now: DEMO_NOW,
    });
    console.log(formatPortfolioReport(report, { topN: 5 }));

    console.log("\n== 3. CSV export (placements) ==");
    const csv = exportPortfolioCsv(report, "placements");
    const outFile = path.join(BASE_DIR, "placements.csv");
    writeFileSync(outFile, csv, "utf8");
    const lines = csv.trimEnd().split("\n");
    console.log(`  wrote ${outFile} (${lines.length - 1} rows)`);
    console.log(`  header: ${lines[0]}`);
    console.log(`  first : ${lines[1]}`);

    console.log("\n== 4. Dashboard HTTP smoke test (ephemeral port) ==");
    const server = await startDashboardServer({
      db,
      sitesDir: config.sitesDir,
      registryDir: config.adsRegistryDir,
      port: 0,
      auth: null,
      now: () => DEMO_NOW,
    });
    try {
      const urls = [
        "/?start=2026-12-20&end=2026-12-26",
        "/sites?start=2026-12-20&end=2026-12-26",
        "/sites/example-tech.com?start=2026-12-20&end=2026-12-26",
        "/api/portfolio?start=2026-12-20&end=2026-12-26",
        "/export.csv?dataset=daily&start=2026-12-20&end=2026-12-26",
      ];
      for (const url of urls) {
        const res = await fetch(`${server.url}${url}`);
        const body = await res.text();
        console.log(`  ${res.status} ${url} (${body.length} bytes)`);
      }
      const overviewHtml = await (
        await fetch(`${server.url}/?start=2026-12-20&end=2026-12-26`)
      ).text();
      console.log(
        `  overview contains recommendation block: ${overviewHtml.includes("Rekomendasi Optimasi")}, inline SVG chart: ${overviewHtml.includes("<svg")}`,
      );
    } finally {
      await server.close();
    }

    console.log(
      `\nJalankan dashboard interaktif:\n  npx tsx src/cli.ts dashboard --db ${config.databasePath}\nlalu buka http://127.0.0.1:8787`,
    );
    console.log(
      `CSV sample: ${path.relative(process.cwd(), outFile)} (${readFileSync(outFile, "utf8").split("\n").length - 2} data rows)`,
    );
  } finally {
    db.close();
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
