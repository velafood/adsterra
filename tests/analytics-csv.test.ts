import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import {
  EXPORT_DATASETS,
  exportPortfolioCsv,
  portfolioDataset,
  toCsv,
  type ExportDataset,
} from "../src/analytics/csv.js";
import { formatPortfolioReport } from "../src/analytics/format.js";
import { buildPortfolioReport, type PortfolioReport } from "../src/analytics/portfolio.js";
import { openDatabase } from "../src/db/database.js";
import { syncInventory } from "../src/sync/inventory.js";
import { syncStats, syncSubIdStats } from "../src/sync/stats.js";
import { fixtureClient } from "./helpers.js";

let db: DatabaseSync;
let report: PortfolioReport;
let emptyReport: PortfolioReport;

beforeAll(async () => {
  db = openDatabase(":memory:");
  const client = fixtureClient();
  await syncInventory(client, db, { now: new Date("2026-12-27T00:00:00Z") });
  await syncStats(client, db, { startDate: "2026-12-20", finishDate: "2026-12-26" });
  await syncSubIdStats(client, db, { startDate: "2026-12-20", finishDate: "2026-12-26" });
  report = buildPortfolioReport(db, {
    startDate: "2026-12-20",
    endDate: "2026-12-26",
    sitesDir: "sites",
  });
  emptyReport = buildPortfolioReport(db, { startDate: "2025-01-01", endDate: "2025-01-07" });
});

afterAll(() => {
  db.close();
});

function csvRowCount(csv: string): number {
  return csv.trimEnd().split("\n").length - 1;
}

describe("toCsv", () => {
  it("escapes commas, quotes, and newlines and renders numbers/null", () => {
    const csv = toCsv(
      [
        { name: "a,b", note: 'say "hi"', multi: "line1\nline2", num: 1.5, empty: null },
        { name: "plain", note: "ok", multi: "single", num: 0, empty: undefined },
      ],
      ["name", "note", "multi", "num", "empty"],
    );
    expect(csv).toBe(
      'name,note,multi,num,empty\n"a,b","say ""hi""","line1\nline2",1.5,\nplain,ok,single,0,\n',
    );
  });
});

describe("exportPortfolioCsv — fixture datasets", () => {
  it("exports sites with status and change columns", () => {
    const csv = exportPortfolioCsv(report, "sites");
    const lines = csv.trimEnd().split("\n");
    expect(lines[0]).toBe(
      "domainId,domain,siteStatus,impressions,clicks,ctr,cpm,revenue,revenueChangePct,impressionsChangePct",
    );
    expect(csvRowCount(csv)).toBe(2);
    expect(csv).toContain("11104450,example-tech.com,active,");
    expect(csv).toContain("11561045,example-life.com,pending_approval,");
    expect(csv).toContain(",,"); // null change percentages render empty
  });

  it("exports placements with slot mapping", () => {
    const csv = exportPortfolioCsv(report, "placements");
    expect(csv.split("\n")[0]).toBe(
      "placementId,placementTitle,domain,slot,impressions,clicks,ctr,cpm,revenue,revenueChangePct",
    );
    expect(csvRowCount(csv)).toBe(5);
    expect(csv).toContain("34895644,Popunder_1,example-tech.com,popunder,");
    expect(csv).toContain("34899999,Popunder_2,example-life.com,,");
  });

  it("exports countries, sub-ids, and daily series", () => {
    const countries = exportPortfolioCsv(report, "countries");
    expect(countries.split("\n")[0]).toBe(
      "country,impressions,clicks,ctr,cpm,revenue,impressionsSharePct,revenueSharePct",
    );
    expect(csvRowCount(countries)).toBe(4);
    expect(countries).toContain("US,");
    expect(countries).toContain("ID,");

    const subids = exportPortfolioCsv(report, "subids");
    expect(subids.split("\n")[0]).toBe(
      "subId,placementId,placementTitle,domain,impressions,clicks,ctr,cpm,revenue",
    );
    expect(csvRowCount(subids)).toBe(10);
    expect(subids).toContain("article,34895644,Popunder_1,example-tech.com,");

    const daily = exportPortfolioCsv(report, "daily");
    expect(daily.split("\n")[0]).toBe("date,impressions,clicks,ctr,cpm,revenue");
    expect(csvRowCount(daily)).toBe(7);
    expect(daily.trimEnd().split("\n")[1]).toMatch(/^2026-12-20,/);
  });

  it("exposes every supported dataset and handles empty reports", () => {
    for (const dataset of EXPORT_DATASETS) {
      const { columns, rows } = portfolioDataset(report, dataset as ExportDataset);
      expect(columns.length).toBeGreaterThan(0);
      expect(rows.length).toBeGreaterThan(0);
      const empty = portfolioDataset(emptyReport, dataset);
      if (dataset === "daily") {
        // Daily series is zero-filled for the requested window.
        expect(empty.rows).toHaveLength(7);
        expect(empty.rows.every((row) => Number(row.revenue) === 0)).toBe(true);
      } else {
        expect(empty.rows).toEqual([]);
      }
    }
  });
});

describe("formatPortfolioReport", () => {
  it("renders KPIs, breakdowns, and recommendations", () => {
    const text = formatPortfolioReport(report);
    expect(text).toContain(
      "📊 Laporan Portofolio Adsterra — 2026-12-20 s/d 2026-12-26 (UTC)",
    );
    expect(text).toContain("Pembanding: 2026-12-13 s/d 2026-12-19");
    expect(text).toContain("Revenue     : $124.45  (— vs periode sebelumnya)");
    expect(text).toContain("Impressions : 94,260  (—)");
    expect(text).toContain("Clicks      : 381  (CTR 0.40%)");
    expect(text).toContain("🏠 Situs:");
    expect(text).toContain("- example-tech.com [active]: $79.54");
    expect(text).toContain("🌍 Negara (by revenue):");
    expect(text).toContain("🏆 Placement (by revenue):");
    expect(text).toContain("Popunder_1 (example-tech.com, popunder)");
    expect(text).toContain("🔖 Top placement_sub_id:");
    expect(text).toContain("💡 Rekomendasi (");
    expect(text).toContain("[MEDIUM] CPM ID rendah");
    expect(text).toContain("placement_sub_id");
  });

  it("respects topN and handles empty reports", () => {
    const short = formatPortfolioReport(report, { topN: 1 });
    const siteLines = short.split("\n").filter((line) => line.startsWith("  - example-tech.com"));
    expect(siteLines).toHaveLength(1);
    expect(short).not.toContain("  - example-life.com");

    const empty = formatPortfolioReport(emptyReport);
    expect(empty).toContain("Belum ada data statistik pada rentang ini.");
    expect(empty).not.toContain("🏠 Situs:");
  });
});
