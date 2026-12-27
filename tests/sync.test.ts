import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { StatsParams } from "../src/adsterra/types.js";
import { AdsterraConfigError, AdsterraResponseError } from "../src/adsterra/errors.js";
import { openDatabase } from "../src/db/database.js";
import { countRows } from "../src/db/repository.js";
import { syncInventory } from "../src/sync/inventory.js";
import { syncStats } from "../src/sync/stats.js";
import { fixtureClient, statsResponse } from "./helpers.js";

describe("syncInventory", () => {
  it("syncs domains, placements, and SmartLinks and is idempotent", async () => {
    const db = openDatabase(":memory:");
    const client = fixtureClient();

    const first = await syncInventory(client, db, { now: new Date("2026-12-27T05:00:00Z") });
    expect(first).toMatchObject({ domains: 2, placements: 5, smartLinks: 2 });
    expect(countRows(db, "domains")).toBe(2);
    expect(countRows(db, "placements")).toBe(5);
    expect(countRows(db, "smartlinks")).toBe(2);

    const second = await syncInventory(client, db, { now: new Date("2026-12-28T05:00:00Z") });
    expect(second.domains).toBe(2);
    expect(countRows(db, "domains")).toBe(2);
    expect(countRows(db, "placements")).toBe(5);
    expect(countRows(db, "smartlinks")).toBe(2);

    const domain = db
      .prepare("SELECT title, first_seen, last_seen FROM domains WHERE domain_id = ?")
      .get(11104450) as { title: string; first_seen: string; last_seen: string };
    expect(domain.title).toBe("example-tech.com");
    expect(domain.first_seen).toBe("2026-12-27T05:00:00.000Z");
    expect(domain.last_seen).toBe("2026-12-28T05:00:00.000Z");

    const placement = db
      .prepare("SELECT domain_id, alias FROM placements WHERE placement_id = ?")
      .get(34895644) as { domain_id: number; alias: string };
    expect(placement.domain_id).toBe(11104450);
    expect(placement.alias).toBe("Popunder_1");

    db.close();
  });
});

describe("syncStats", () => {
  it("upserts daily stats and re-running does not duplicate rows", async () => {
    const db = openDatabase(":memory:");
    const client = fixtureClient();
    await syncInventory(client, db, { now: new Date("2026-12-27T05:00:00Z") });

    const first = await syncStats(client, db, {
      startDate: "2026-12-20",
      finishDate: "2026-12-26",
    });
    expect(first).toMatchObject({
      startDate: "2026-12-20",
      finishDate: "2026-12-26",
      chunks: 1,
      fetched: 77,
      upserted: 77,
      sourceUpdateTime: "2026-12-27 05:00:00",
    });
    expect(countRows(db, "stats_daily")).toBe(77);

    const second = await syncStats(client, db, {
      startDate: "2026-12-20",
      finishDate: "2026-12-26",
    });
    expect(second.upserted).toBe(77);
    expect(countRows(db, "stats_daily")).toBe(77);

    // domain_id is resolved from the inventory table on insert.
    const row = db
      .prepare("SELECT domain_id FROM stats_daily WHERE placement_id = ? LIMIT 1")
      .get(34895644) as { domain_id: number };
    expect(row.domain_id).toBe(11104450);

    // Totals must match the aggregated fixture (date-level stats) for 2026-12-26.
    const dayRows = JSON.parse(
      readFileSync(path.resolve("fixtures/stats-date.json"), "utf8"),
    ).items as Array<{ date: string; impression: number; clicks: number; revenue: number }>;
    const expected = dayRows.find((r) => r.date === "2026-12-26")!;
    const actual = db
      .prepare(
        "SELECT SUM(impressions) AS impressions, SUM(clicks) AS clicks, SUM(revenue) AS revenue FROM stats_daily WHERE date = ?",
      )
      .get("2026-12-26") as { impressions: number; clicks: number; revenue: number };
    expect(actual.impressions).toBe(expected.impression);
    expect(actual.clicks).toBe(expected.clicks);
    expect(actual.revenue).toBeCloseTo(expected.revenue, 6);

    db.close();
  });

  it("updates metrics in place when Adsterra revises a day", async () => {
    const db = openDatabase(":memory:");
    let revenue = 10.5;
    const client = {
      getStats: async () =>
        statsResponse([
          {
            date: "2026-12-26",
            placement: 34895644,
            country: "US",
            impression: 100,
            clicks: 5,
            ctr: 5,
            cpm: 105,
            revenue,
          },
        ]),
    };

    await syncStats(client, db, { startDate: "2026-12-26", finishDate: "2026-12-26" });
    revenue = 12.25;
    await syncStats(client, db, { startDate: "2026-12-26", finishDate: "2026-12-26" });

    const rows = db.prepare("SELECT revenue, country FROM stats_daily").all() as Array<{
      revenue: number;
      country: string;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.revenue).toBe(12.25);
    expect(rows[0]!.country).toBe("US");
    db.close();
  });

  it("splits ranges longer than 366 days into API-sized chunks", async () => {
    const db = openDatabase(":memory:");
    const calls: StatsParams[] = [];
    const client = {
      getStats: async (params: StatsParams) => {
        calls.push(params);
        return statsResponse([]);
      },
    };

    const result = await syncStats(client, db, {
      startDate: "2025-01-01",
      finishDate: "2026-12-26",
    });

    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({
      startDate: "2025-01-01",
      finishDate: "2026-01-01",
      groupBy: ["date", "placement", "country"],
    });
    expect(calls[1]).toMatchObject({
      startDate: "2026-01-02",
      finishDate: "2026-12-26",
    });
    expect(result.chunks).toBe(2);
    db.close();
  });

  it("defaults to a 7-day window ending today (UTC)", async () => {
    const db = openDatabase(":memory:");
    const calls: StatsParams[] = [];
    const client = {
      getStats: async (params: StatsParams) => {
        calls.push(params);
        return statsResponse([]);
      },
    };

    await syncStats(client, db, { now: new Date("2026-12-27T23:30:00Z") });
    expect(calls[0]).toMatchObject({
      startDate: "2026-12-21",
      finishDate: "2026-12-27",
    });
    db.close();
  });

  it("forwards placementIds and country filters", async () => {
    const db = openDatabase(":memory:");
    const calls: StatsParams[] = [];
    const client = {
      getStats: async (params: StatsParams) => {
        calls.push(params);
        return statsResponse([]);
      },
    };

    await syncStats(client, db, {
      startDate: "2026-12-26",
      finishDate: "2026-12-26",
      placementIds: [34895644],
      country: "US",
    });
    expect(calls[0]).toMatchObject({ placementIds: [34895644], country: "US" });
    db.close();
  });

  it("rejects invalid options and malformed API rows", async () => {
    const db = openDatabase(":memory:");
    const client = { getStats: async () => statsResponse([]) };

    await expect(
      syncStats(client, db, { startDate: "2026-12-27", finishDate: "2026-12-26" }),
    ).rejects.toBeInstanceOf(AdsterraConfigError);
    await expect(syncStats(client, db, { lookbackDays: 0 })).rejects.toBeInstanceOf(
      AdsterraConfigError,
    );
    await expect(
      syncStats(client, db, { finishDate: "2026-13-01" }),
    ).rejects.toBeInstanceOf(AdsterraConfigError);

    const brokenClient = {
      getStats: async () =>
        statsResponse([
          { date: "2026-12-26", impression: 1, clicks: 0, ctr: 0, cpm: 0, revenue: 0 },
        ]),
    };
    await expect(
      syncStats(brokenClient, db, { startDate: "2026-12-26", finishDate: "2026-12-26" }),
    ).rejects.toBeInstanceOf(AdsterraResponseError);

    expect(countRows(db, "stats_daily")).toBe(0);
    db.close();
  });
});
