import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { StatsParams } from "../src/adsterra/types.js";
import { AdsterraConfigError, AdsterraResponseError } from "../src/adsterra/errors.js";
import { openDatabase } from "../src/db/database.js";
import { countRows, getDailyTotals, getSubIdBreakdown } from "../src/db/repository.js";
import { buildDailyReport, formatDailyReport } from "../src/report/daily.js";
import { syncInventory } from "../src/sync/inventory.js";
import { syncStats, syncSubIdStats } from "../src/sync/stats.js";
import { fixtureClient, statsResponse } from "./helpers.js";

const subIdFixture = JSON.parse(
  readFileSync(path.resolve("fixtures/stats-subid.json"), "utf8"),
) as { items: Array<Record<string, unknown>>; itemCount: number };

describe("syncSubIdStats", () => {
  it("upserts placement_sub_id rows without polluting canonical totals", async () => {
    const db = openDatabase(":memory:");
    const client = fixtureClient();
    await syncInventory(client, db, { now: new Date("2026-12-27T00:00:00Z") });
    const canonical = await syncStats(client, db, {
      startDate: "2026-12-20",
      finishDate: "2026-12-26",
    });
    expect(canonical.upserted).toBe(77);
    const totalsBefore = getDailyTotals(db, "2026-12-26");

    const result = await syncSubIdStats(client, db, {
      startDate: "2026-12-20",
      finishDate: "2026-12-26",
    });
    expect(result.fetched).toBe(subIdFixture.itemCount);
    expect(result.upserted).toBe(subIdFixture.itemCount);
    expect(result.chunks).toBe(1);

    const subRows = db
      .prepare("SELECT COUNT(*) AS n FROM stats_daily WHERE country = '' AND sub_id != ''")
      .get() as { n: number };
    expect(Number(subRows.n)).toBe(subIdFixture.itemCount);
    expect(countRows(db, "stats_daily")).toBe(77 + subIdFixture.itemCount);

    // Totals must ignore sub-id rows (no double counting).
    const totals = getDailyTotals(db, "2026-12-26");
    expect(totals).toEqual(totalsBefore);
    expect(totals.impressions).toBe(7537);
    expect(totals.clicks).toBe(30);
    expect(totals.revenue).toBeCloseTo(9.951, 6);

    // Re-running is idempotent.
    await syncSubIdStats(client, db, { startDate: "2026-12-20", finishDate: "2026-12-26" });
    expect(countRows(db, "stats_daily")).toBe(77 + subIdFixture.itemCount);
    db.close();
  });

  it("matches the sub-id fixture and resolves placement titles", async () => {
    const db = openDatabase(":memory:");
    const client = fixtureClient();
    await syncInventory(client, db, { now: new Date("2026-12-27T00:00:00Z") });
    await syncSubIdStats(client, db, { startDate: "2026-12-20", finishDate: "2026-12-26" });

    const day26 = subIdFixture.items.filter((i) => i.date === "2026-12-26");
    const expectedRevenue = day26.reduce((acc, i) => acc + Number(i.revenue), 0);
    const breakdown = getSubIdBreakdown(db, "2026-12-26", 10);
    expect(breakdown.length).toBeGreaterThan(0);
    const actualRevenue = breakdown.reduce((acc, r) => acc + r.revenue, 0);
    expect(actualRevenue).toBeCloseTo(expectedRevenue, 6);
    expect(breakdown.every((r) => r.placementTitle.length > 0)).toBe(true);
    expect(new Set(breakdown.map((r) => r.subId))).toEqual(new Set(["article", "sidebar"]));

    const subIds = breakdown.map((r) => r.subId);
    expect(subIds).toContain("article");
    db.close();
  });

  it("includes a placement_sub_id section in the daily report once synced", async () => {
    const db = openDatabase(":memory:");
    const client = fixtureClient();
    await syncInventory(client, db, { now: new Date("2026-12-27T00:00:00Z") });
    await syncStats(client, db, { startDate: "2026-12-20", finishDate: "2026-12-26" });
    await syncSubIdStats(client, db, { startDate: "2026-12-20", finishDate: "2026-12-26" });

    const report = buildDailyReport(db, "2026-12-26");
    expect(report.totals.impressions).toBe(7537);
    expect(report.topSubIds.length).toBeGreaterThan(0);
    expect(report.topSubIds[0]!.subId).toBe("article");
    const text = formatDailyReport(report);
    expect(text).toContain("🔖 Top placement_sub_id:");
    expect(text).toMatch(/\d\. article \(/);
    expect(text).toMatch(/\d\. sidebar \(/);
    db.close();
  });

  it("requests group_by = [date, placement, placement_sub_id] and chunks long ranges", async () => {
    const db = openDatabase(":memory:");
    const calls: StatsParams[] = [];
    const client = {
      getStats: async (params: StatsParams) => {
        calls.push(params);
        return statsResponse([]);
      },
    };
    const result = await syncSubIdStats(client, db, {
      startDate: "2025-01-01",
      finishDate: "2026-12-26",
    });
    expect(result.chunks).toBe(2);
    expect(calls[0]).toMatchObject({
      startDate: "2025-01-01",
      finishDate: "2026-01-01",
      groupBy: ["date", "placement", "placement_sub_id"],
    });
    expect(calls[1]).toMatchObject({ startDate: "2026-01-02", finishDate: "2026-12-26" });

    const calls2: StatsParams[] = [];
    await syncSubIdStats(
      {
        getStats: async (params: StatsParams) => {
          calls2.push(params);
          return statsResponse([]);
        },
      },
      db,
      { now: new Date("2026-12-27T23:00:00Z") },
    );
    expect(calls2[0]).toMatchObject({
      startDate: "2026-12-21",
      finishDate: "2026-12-27",
      groupBy: ["date", "placement", "placement_sub_id"],
    });
    db.close();
  });

  it('maps a missing placement_sub_id to "-" and rejects malformed rows', async () => {
    const db = openDatabase(":memory:");
    const client = {
      getStats: async () =>
        statsResponse([
          {
            date: "2026-12-26",
            placement: 34895644,
            impression: 100,
            clicks: 0,
            ctr: 0,
            cpm: 1,
            revenue: 0.1,
          },
        ]),
    };
    await syncSubIdStats(client, db, { startDate: "2026-12-26", finishDate: "2026-12-26" });
    const row = db
      .prepare("SELECT sub_id, country FROM stats_daily WHERE date = '2026-12-26'")
      .get() as { sub_id: string; country: string };
    expect(row).toEqual({ sub_id: "-", country: "" });

    const broken = {
      getStats: async () =>
        statsResponse([
          { date: "not-a-date", placement: 1, impression: 1, clicks: 0, ctr: 0, cpm: 0, revenue: 0 },
        ]),
    };
    await expect(
      syncSubIdStats(broken, db, { startDate: "2026-12-26", finishDate: "2026-12-26" }),
    ).rejects.toBeInstanceOf(AdsterraResponseError);

    await expect(
      syncSubIdStats(client, db, { startDate: "2026-12-27", finishDate: "2026-12-26" }),
    ).rejects.toBeInstanceOf(AdsterraConfigError);
    db.close();
  });
});
