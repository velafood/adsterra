import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { openDatabase } from "../src/db/database.js";
import {
  buildDailyReport,
  computeMetrics,
  formatDailyReport,
  pctChange,
} from "../src/report/daily.js";
import { syncInventory } from "../src/sync/inventory.js";
import { syncStats } from "../src/sync/stats.js";
import { addDays } from "../src/util/dates.js";
import { fixtureClient } from "./helpers.js";

interface DayFixtureRow {
  date: string;
  impression: number;
  clicks: number;
  ctr: number;
  cpm: number;
  revenue: number;
}

const dayFixtures = JSON.parse(
  readFileSync(path.resolve("fixtures/stats-date.json"), "utf8"),
).items as DayFixtureRow[];

function fixtureFor(date: string): DayFixtureRow {
  const row = dayFixtures.find((r) => r.date === date);
  if (!row) throw new Error(`No fixture for ${date}`);
  return row;
}

async function seededDb(): Promise<DatabaseSync> {
  const db = openDatabase(":memory:");
  const client = fixtureClient();
  await syncInventory(client, db, { now: new Date("2026-12-27T05:00:00Z") });
  await syncStats(client, db, { startDate: "2026-12-20", finishDate: "2026-12-26" });
  return db;
}

describe("computeMetrics / pctChange", () => {
  it("derives CTR and CPM from impressions, clicks, and revenue", () => {
    const m = computeMetrics({ impressions: 1000, clicks: 25, revenue: 1.5 });
    expect(m.ctr).toBeCloseTo(2.5, 10);
    expect(m.cpm).toBeCloseTo(1.5, 10);
    expect(computeMetrics({ impressions: 0, clicks: 0, revenue: 0 })).toMatchObject({
      ctr: 0,
      cpm: 0,
    });
  });

  it("returns null percent change when there is no baseline", () => {
    expect(pctChange(10, 0)).toBeNull();
    expect(pctChange(10, -5)).toBeNull();
    expect(pctChange(15, 10)).toBeCloseTo(50, 10);
    expect(pctChange(5, 10)).toBeCloseTo(-50, 10);
  });
});

describe("buildDailyReport", () => {
  let db: DatabaseSync;

  beforeEach(async () => {
    db = await seededDb();
  });

  it("aggregates totals for the day and matches the fixture", () => {
    const report = buildDailyReport(db, "2026-12-26");
    const expected = fixtureFor("2026-12-26");

    expect(report.hasData).toBe(true);
    expect(report.totals.impressions).toBe(expected.impression);
    expect(report.totals.clicks).toBe(expected.clicks);
    expect(report.totals.revenue).toBeCloseTo(expected.revenue, 6);
    expect(report.totals.ctr).toBeCloseTo((expected.clicks / expected.impression) * 100, 8);
    expect(report.totals.cpm).toBeCloseTo((expected.revenue / expected.impression) * 1000, 8);
  });

  it("computes previous-day and trailing-average comparisons", () => {
    const report = buildDailyReport(db, "2026-12-26");
    const prev = fixtureFor("2026-12-25");

    expect(report.previousDay).not.toBeNull();
    expect(report.previousDay!.revenue).toBeCloseTo(prev.revenue, 6);
    expect(report.changes.revenueVsPreviousPct).toBeCloseTo(
      ((report.totals.revenue - prev.revenue) / prev.revenue) * 100,
      6,
    );
    expect(report.changes.impressionsVsPreviousPct).toBeCloseTo(
      ((report.totals.impressions - prev.impression) / prev.impression) * 100,
      6,
    );

    // Trailing average covers the 7 days before 2026-12-26 (2026-12-19 is empty => 0).
    let sumRevenue = 0;
    for (let i = 1; i <= 7; i += 1) {
      const date = addDays("2026-12-26", -i);
      sumRevenue += dayFixtures.find((r) => r.date === date)?.revenue ?? 0;
    }
    expect(report.trailingDays).toBe(7);
    expect(report.trailingAverage!.revenue).toBeCloseTo(sumRevenue / 7, 6);
    expect(report.changes.revenueVsAveragePct).toBeCloseTo(
      ((report.totals.revenue - sumRevenue / 7) / (sumRevenue / 7)) * 100,
      6,
    );
  });

  it("flags an anomaly when the day drops sharply vs baseline", () => {
    const report = buildDailyReport(db, "2026-12-26");
    expect(report.alerts.length).toBeGreaterThanOrEqual(2);
    expect(report.alerts.some((a) => a.startsWith("Revenue turun"))).toBe(true);
    expect(report.alerts.some((a) => a.startsWith("Impressions turun"))).toBe(true);

    const calm = buildDailyReport(db, "2026-12-26", { alertThresholdPct: 60 });
    expect(calm.alerts).toEqual([]);
  });

  it("lists top placements sorted by revenue with domain names", () => {
    const report = buildDailyReport(db, "2026-12-26");
    expect(report.topPlacements).toHaveLength(5);
    expect(report.topPlacements[0]).toMatchObject({
      placementId: 34895644,
      title: "Popunder_1",
      domainTitle: "example-tech.com",
    });
    const revenues = report.topPlacements.map((p) => p.revenue);
    expect([...revenues].sort((a, b) => b - a)).toEqual(revenues);
    const topSum = revenues.reduce((acc, v) => acc + v, 0);
    expect(topSum).toBeCloseTo(report.totals.revenue, 6);

    const limited = buildDailyReport(db, "2026-12-26", { topN: 2 });
    expect(limited.topPlacements).toHaveLength(2);
  });

  it("handles days without data", () => {
    const report = buildDailyReport(db, "2026-12-19");
    expect(report.hasData).toBe(false);
    expect(report.totals.impressions).toBe(0);
    expect(report.trailingAverage).toBeNull();
    expect(report.alerts[0]).toContain("Tidak ada data statistik untuk 2026-12-19");
  });
});

describe("formatDailyReport", () => {
  it("renders a readable Indonesian report with totals, anomalies, and top placements", async () => {
    const db = await seededDb();
    const text = formatDailyReport(buildDailyReport(db, "2026-12-26"));

    expect(text).toContain("📊 Laporan Harian Adsterra — 2026-12-26 (UTC)");
    expect(text).toContain("Revenue     : $9.95");
    expect(text).toContain("vs kemarin");
    expect(text).toContain("CTR");
    expect(text).toContain("CPM");
    expect(text).toContain("⚠️ Anomali:");
    expect(text).toContain("- Revenue turun");
    expect(text).toContain("🏆 Top placements (by revenue):");
    expect(text).toContain("1. Popunder_1 (example-tech.com)");
    expect(text).toContain("Rata-rata 7 hari:");
  });

  it("renders the all-clear and no-data variants", async () => {
    const db = await seededDb();
    const calm = formatDailyReport(buildDailyReport(db, "2026-12-26", { alertThresholdPct: 60 }));
    expect(calm).toContain("✅ Tidak ada anomali.");

    const noData = formatDailyReport(buildDailyReport(db, "2026-12-19"));
    expect(noData).toContain("Tidak ada data statistik untuk 2026-12-19");
  });
});
