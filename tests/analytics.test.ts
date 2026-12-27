import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { AdsterraConfigError } from "../src/adsterra/errors.js";
import { buildPortfolioReport, resolvePortfolioDates } from "../src/analytics/portfolio.js";
import { openDatabase } from "../src/db/database.js";
import { upsertStatsRows, type StatsRowInput } from "../src/db/repository.js";
import { syncInventory } from "../src/sync/inventory.js";
import { syncStats, syncSubIdStats } from "../src/sync/stats.js";
import { addDays } from "../src/util/dates.js";
import { fixtureClient } from "./helpers.js";

interface CountryFixtureRow {
  date: string;
  placement: number;
  country: string;
  impression: number;
  clicks: number;
  ctr: number;
  cpm: number;
  revenue: number;
}

const countryFixture = JSON.parse(
  readFileSync(path.resolve("fixtures/stats-date-placement-country.json"), "utf8"),
).items as CountryFixtureRow[];

async function seededDb(): Promise<DatabaseSync> {
  const db = openDatabase(":memory:");
  const client = fixtureClient();
  await syncInventory(client, db, { now: new Date("2026-12-27T00:00:00Z") });
  await syncStats(client, db, { startDate: "2026-12-20", finishDate: "2026-12-26" });
  await syncSubIdStats(client, db, { startDate: "2026-12-20", finishDate: "2026-12-26" });
  return db;
}

describe("resolvePortfolioDates", () => {
  const now = new Date("2026-12-27T10:00:00Z");

  it("defaults to 14 days ending today (UTC) and supports explicit windows", () => {
    expect(resolvePortfolioDates({ now })).toEqual({
      startDate: "2026-12-14",
      endDate: "2026-12-27",
      days: 14,
    });
    expect(resolvePortfolioDates({ days: 7, now })).toEqual({
      startDate: "2026-12-21",
      endDate: "2026-12-27",
      days: 7,
    });
    expect(resolvePortfolioDates({ startDate: "2026-12-20", endDate: "2026-12-26", now })).toEqual({
      startDate: "2026-12-20",
      endDate: "2026-12-26",
      days: 7,
    });
    expect(resolvePortfolioDates({ startDate: "2026-12-20", now })).toEqual({
      startDate: "2026-12-20",
      endDate: "2026-12-27",
      days: 8,
    });
    expect(resolvePortfolioDates({ startDate: "2025-01-01", endDate: "2026-01-01", now }).days).toBe(
      366,
    );
  });

  it("rejects reversed, invalid, or overly long ranges", () => {
    expect(() =>
      resolvePortfolioDates({ startDate: "2026-12-27", endDate: "2026-12-26", now }),
    ).toThrow(AdsterraConfigError);
    expect(() => resolvePortfolioDates({ startDate: "2026-02-30", now })).toThrow(
      AdsterraConfigError,
    );
    expect(() => resolvePortfolioDates({ startDate: "2026-12-01", endDate: "bad", now })).toThrow(
      AdsterraConfigError,
    );
    expect(() => resolvePortfolioDates({ days: 0, now })).toThrow(AdsterraConfigError);
    expect(() => resolvePortfolioDates({ days: 1.5, now })).toThrow(AdsterraConfigError);
    expect(() => resolvePortfolioDates({ days: 367, now })).toThrow(AdsterraConfigError);
  });
});

describe("buildPortfolioReport — fixture portfolio", () => {
  let db: DatabaseSync;

  beforeEach(async () => {
    db = await seededDb();
  });

  afterEach(() => {
    db.close();
  });

  it("aggregates totals, daily series, sites, placements, countries, and sub-ids", () => {
    const report = buildPortfolioReport(db, {
      startDate: "2026-12-20",
      endDate: "2026-12-26",
      sitesDir: "sites",
    });

    const inRange = countryFixture.filter((row) => row.date >= "2026-12-20" && row.date <= "2026-12-26");
    const expectedRevenue = inRange.reduce((sum, row) => sum + row.revenue, 0);
    const expectedImpressions = inRange.reduce((sum, row) => sum + row.impression, 0);
    const expectedClicks = inRange.reduce((sum, row) => sum + row.clicks, 0);

    expect(report.period).toEqual({ startDate: "2026-12-20", endDate: "2026-12-26", days: 7 });
    expect(report.previousPeriod).toEqual({
      startDate: "2026-12-13",
      endDate: "2026-12-19",
      days: 7,
    });
    expect(report.hasData).toBe(true);
    expect(report.previousHasData).toBe(false);
    expect(report.previousTotals).toBeNull();
    expect(report.changes).toEqual({
      revenuePct: null,
      impressionsPct: null,
      clicksPct: null,
      cpmPct: null,
    });
    expect(report.totals.impressions).toBe(expectedImpressions);
    expect(report.totals.clicks).toBe(expectedClicks);
    expect(report.totals.revenue).toBeCloseTo(expectedRevenue, 6);
    expect(report.totals.ctr).toBeCloseTo((expectedClicks / expectedImpressions) * 100, 8);
    expect(report.totals.cpm).toBeCloseTo((expectedRevenue / expectedImpressions) * 1000, 8);

    expect(report.daily).toHaveLength(7);
    expect(report.daily[0]!.date).toBe("2026-12-20");
    expect(report.daily[6]).toMatchObject({ date: "2026-12-26", impressions: 7537, clicks: 30 });
    expect(report.daily[6]!.revenue).toBeCloseTo(9.951, 6);

    expect(report.sites.map((site) => site.domain)).toEqual([
      "example-tech.com",
      "example-life.com",
    ]);
    expect(report.sites[0]).toMatchObject({
      domainId: 11104450,
      domain: "example-tech.com",
      siteStatus: "active",
      revenueChangePct: null,
    });
    expect(report.sites[1]).toMatchObject({
      domainId: 11561045,
      domain: "example-life.com",
      siteStatus: "pending_approval",
    });
    expect(report.sites.reduce((sum, site) => sum + site.revenue, 0)).toBeCloseTo(
      report.totals.revenue,
      6,
    );

    expect(report.placements).toHaveLength(5);
    expect(report.placements[0]).toMatchObject({
      placementId: 34895644,
      placementTitle: "Popunder_1",
      domain: "example-tech.com",
      slot: "popunder",
    });
    expect(report.placements.find((p) => p.placementId === 34845646)!.slot).toBe("in-article");
    expect(report.placements.find((p) => p.placementId === 34854561)!.slot).toBe("header-banner");
    const pop2 = report.placements.find((p) => p.placementId === 34899999)!;
    expect(pop2.domain).toBe("example-life.com");
    expect(pop2.slot).toBeUndefined();
    expect(report.placements.reduce((sum, p) => sum + p.revenue, 0)).toBeCloseTo(
      report.totals.revenue,
      6,
    );

    expect(report.countries).toHaveLength(4);
    expect(report.countries[0]!.country).toBe("US");
    expect(
      report.countries.reduce((sum, country) => sum + country.revenueSharePct, 0),
    ).toBeCloseTo(100, 4);
    expect(
      report.countries.reduce((sum, country) => sum + country.impressionsSharePct, 0),
    ).toBeCloseTo(100, 4);

    expect(report.subIds).toHaveLength(10);
    expect(new Set(report.subIds.map((sub) => sub.subId))).toEqual(
      new Set(["article", "sidebar"]),
    );
    const topSub = report.subIds.find(
      (sub) => sub.subId === "article" && sub.placementId === 34895644,
    )!;
    expect(topSub).toMatchObject({
      placementTitle: "Popunder_1",
      domain: "example-tech.com",
      domainId: 11104450,
    });
    expect(topSub.cpm).toBeGreaterThan(0);

    const recIds = report.recommendations.map((rec) => rec.id);
    expect(recIds).toContain("low_cpm_country:ID");
    expect(recIds).toContain("placement_low_cpm:34854561");
    expect(recIds).not.toContain("tracking_subid_missing");
    expect(recIds).not.toContain("high_cpm_country:US");
    expect(report.recommendations.find((r) => r.id === "low_cpm_country:ID")!.detail).toContain(
      "GEO ID",
    );
  });

  it("omits site status and slot mapping when sitesDir is not provided", () => {
    const report = buildPortfolioReport(db, {
      startDate: "2026-12-20",
      endDate: "2026-12-26",
    });
    expect(report.sites[0]!.siteStatus).toBeUndefined();
    expect(report.placements.every((p) => p.slot === undefined)).toBe(true);
    expect(report.recommendations.length).toBeGreaterThan(0);
  });

  it("zero-fills daily points and handles empty ranges and disabled recommendations", () => {
    const padded = buildPortfolioReport(db, {
      startDate: "2026-12-18",
      endDate: "2026-12-27",
      includeRecommendations: false,
    });
    expect(padded.daily).toHaveLength(10);
    expect(padded.daily.map((d) => d.date)[0]).toBe("2026-12-18");
    expect(padded.daily[0]).toMatchObject({ impressions: 0, clicks: 0, revenue: 0, cpm: 0, ctr: 0 });
    expect(padded.daily[1]).toMatchObject({ impressions: 0, revenue: 0 });
    expect(padded.daily[2]!.impressions).toBeGreaterThan(0);
    expect(padded.daily[9]).toMatchObject({ date: "2026-12-27", impressions: 0, revenue: 0 });
    expect(padded.recommendations).toEqual([]);

    const empty = buildPortfolioReport(db, {
      startDate: "2025-01-01",
      endDate: "2025-01-07",
    });
    expect(empty.hasData).toBe(false);
    expect(empty.totals).toMatchObject({ impressions: 0, clicks: 0, revenue: 0 });
    expect(empty.daily).toHaveLength(7);
    expect(empty.sites).toEqual([]);
    expect(empty.placements).toEqual([]);
    expect(empty.countries).toEqual([]);
    expect(empty.subIds).toEqual([]);
    expect(empty.recommendations).toEqual([]);
  });

  it("computes previous-period comparisons and decline recommendations", () => {
    const rows = db
      .prepare(
        "SELECT date, placement_id, country, domain_id, impressions, clicks, ctr, cpm, revenue FROM stats_daily WHERE sub_id = '' AND date BETWEEN '2026-12-20' AND '2026-12-26'",
      )
      .all() as Array<{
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
    const previousRows: StatsRowInput[] = rows.map((row) => {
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
    upsertStatsRows(db, previousRows, { ingestedAt: "2026-12-27T00:00:00Z" });

    const report = buildPortfolioReport(db, {
      startDate: "2026-12-20",
      endDate: "2026-12-26",
      sitesDir: "sites",
    });
    expect(report.previousHasData).toBe(true);
    expect(report.previousTotals).not.toBeNull();
    expect(report.changes.revenuePct).toBeCloseTo(
      ((report.totals.revenue - report.previousTotals!.revenue) / report.previousTotals!.revenue) * 100,
      6,
    );
    expect(report.changes.impressionsPct).toBeCloseTo(0, 6);

    const tech = report.sites.find((site) => site.domain === "example-tech.com")!;
    const life = report.sites.find((site) => site.domain === "example-life.com")!;
    expect(tech.revenueChangePct).toBeCloseTo(25, 2);
    expect(life.revenueChangePct).toBeCloseTo(-37.5, 2);

    const recIds = report.recommendations.map((rec) => rec.id);
    expect(recIds).toContain("site_decline:example-life.com");
    expect(recIds).toContain("placement_decline:34899999");
    expect(recIds).toContain("placement_decline:34900001");
    expect(recIds).not.toContain("site_decline:example-tech.com");
    expect(report.recommendations[0]!.priority).toBe("high");
    expect(report.recommendations[0]!.id).toBe("site_decline:example-life.com");
  });

  it("scopes every metric to one domain when domainId is given", () => {
    const full = buildPortfolioReport(db, { startDate: "2026-12-20", endDate: "2026-12-26" });
    const techSite = full.sites.find((site) => site.domain === "example-tech.com")!;

    const scoped = buildPortfolioReport(db, {
      startDate: "2026-12-20",
      endDate: "2026-12-26",
      domainId: 11104450,
      sitesDir: "sites",
    });
    expect(scoped.domainId).toBe(11104450);
    expect(scoped.totals.revenue).toBeCloseTo(techSite.revenue, 6);
    expect(scoped.totals.impressions).toBe(techSite.impressions);
    expect(scoped.sites).toHaveLength(1);
    expect(scoped.sites[0]!.domain).toBe("example-tech.com");
    expect(scoped.placements).toHaveLength(3);
    expect(scoped.placements.every((p) => p.domain === "example-tech.com")).toBe(true);
    expect(scoped.subIds.every((s) => s.domain === "example-tech.com")).toBe(true);
    expect(scoped.countries.length).toBeGreaterThan(0);
    expect(scoped.recommendations.every((rec) => !rec.id.includes("example-life"))).toBe(true);
  });
});
