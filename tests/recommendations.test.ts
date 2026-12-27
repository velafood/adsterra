import { describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { buildPortfolioReport } from "../src/analytics/portfolio.js";
import { buildRecommendations, type Recommendation } from "../src/analytics/recommendations.js";
import { openDatabase } from "../src/db/database.js";
import {
  upsertDomains,
  upsertPlacements,
  upsertStatsRows,
  type StatsRowInput,
} from "../src/db/repository.js";

const SYNCED_AT = "2026-12-01T00:00:00.000Z";
const RANGE = { startDate: "2026-12-20", endDate: "2026-12-26" };

function registerPlacements(
  db: DatabaseSync,
  items: Array<{ placementId: number; title: string }>,
  domainId = 700,
  domainTitle = "synthetic.example",
): void {
  upsertDomains(db, [{ id: domainId, title: domainTitle }], SYNCED_AT);
  upsertPlacements(
    db,
    items.map((item) => ({
      id: item.placementId,
      domain_id: domainId,
      title: item.title,
      alias: item.title,
    })),
    SYNCED_AT,
  );
}

function canonical(
  date: string,
  placementId: number,
  country: string,
  impressions: number,
  clicks: number,
  revenue: number,
): StatsRowInput {
  return {
    date,
    placementId,
    country,
    subId: "",
    impressions,
    clicks,
    ctr: impressions > 0 ? (clicks / impressions) * 100 : 0,
    cpm: impressions > 0 ? (revenue / impressions) * 1000 : 0,
    revenue,
  };
}

function subIdRow(
  date: string,
  placementId: number,
  subId: string,
  impressions: number,
  clicks: number,
  revenue: number,
): StatsRowInput {
  return {
    date,
    placementId,
    country: "",
    subId,
    impressions,
    clicks,
    ctr: impressions > 0 ? (clicks / impressions) * 100 : 0,
    cpm: impressions > 0 ? (revenue / impressions) * 1000 : 0,
    revenue,
  };
}

function addRows(db: DatabaseSync, rows: StatsRowInput[]): void {
  upsertStatsRows(db, rows, { ingestedAt: SYNCED_AT });
}

function ids(recs: Recommendation[]): string[] {
  return recs.map((rec) => rec.id);
}

describe("buildRecommendations — country CPM gaps", () => {
  it("flags low-CPM and high-CPM countries and ignores countries below the share threshold", () => {
    const db = openDatabase(":memory:");
    registerPlacements(db, [{ placementId: 701, title: "Popunder_GEO" }]);
    addRows(db, [
      canonical("2026-12-26", 701, "US", 1000, 10, 5.0),
      canonical("2026-12-26", 701, "ID", 1000, 10, 0.5),
      canonical("2026-12-26", 701, "DE", 50, 1, 0.005), // ~2.4% impressions -> ignored
    ]);

    const report = buildPortfolioReport(db, RANGE);
    expect(ids(report.recommendations)).toEqual([
      "high_cpm_country:US",
      "low_cpm_country:ID",
      "tracking_subid_missing",
    ]);
    const high = report.recommendations.find((r) => r.id === "high_cpm_country:US")!;
    expect(high).toMatchObject({ priority: "medium", category: "country", entity: "US" });
    expect(high.title).toContain("Prioritaskan konten untuk US");
    expect(high.detail).toContain("1.86×");
    const low = report.recommendations.find((r) => r.id === "low_cpm_country:ID")!;
    expect(low.title).toContain("CPM ID rendah");
    expect(low.detail).toContain("48.8% impressions");

    // Threshold overrides can silence country rules (tracking hint stays).
    expect(ids(buildRecommendations(report, { highCpmRatio: 10, cpmGapRatio: 0.01 }))).toEqual([
      "tracking_subid_missing",
    ]);
    db.close();
  });
});

describe("buildRecommendations — placements", () => {
  it("flags a low-CPM placement only when at least two placements exist", () => {
    const single = openDatabase(":memory:");
    registerPlacements(single, [{ placementId: 701, title: "Popunder_A" }]);
    addRows(single, [canonical("2026-12-26", 701, "US", 1000, 10, 0.5)]);
    expect(ids(buildPortfolioReport(single, RANGE).recommendations)).not.toContain(
      "placement_low_cpm:701",
    );
    single.close();

    const db = openDatabase(":memory:");
    registerPlacements(db, [
      { placementId: 701, title: "Popunder_A" },
      { placementId: 702, title: "Banner_B" },
    ]);
    addRows(db, [
      canonical("2026-12-26", 701, "US", 1000, 10, 5.0), // CPM 5
      canonical("2026-12-26", 702, "US", 1000, 10, 1.0), // CPM 1 vs portfolio 3
    ]);
    const report = buildPortfolioReport(db, RANGE);
    expect(ids(report.recommendations)).toEqual(["placement_low_cpm:702", "tracking_subid_missing"]);
    const rec = report.recommendations[0]!;
    expect(rec).toMatchObject({ priority: "medium", category: "placement", entity: "702" });
    expect(rec.title).toContain("Banner_B");
    expect(rec.detail).toContain("50.0% impressions");
    expect(rec.detail).toContain("synthetic.example");
    db.close();
  });

  it("flags site and placement revenue declines vs the previous period", () => {
    const db = openDatabase(":memory:");
    registerPlacements(db, [{ placementId: 701, title: "Popunder_D" }], 700, "decline.example");
    addRows(db, [
      canonical("2026-12-19", 701, "US", 1000, 10, 10), // previous period
      canonical("2026-12-26", 701, "US", 1000, 10, 5), // -50%
    ]);
    const report = buildPortfolioReport(db, RANGE);
    const recs = report.recommendations;
    expect(recs.map((r) => r.id)).toEqual([
      "site_decline:decline.example",
      "placement_decline:701",
      "tracking_subid_missing",
    ]);
    expect(recs[0]).toMatchObject({ priority: "high", category: "site", entity: "decline.example" });
    expect(recs[0]!.title).toContain("turun 50.0%");
    expect(recs[0]!.detail).toContain("$5.00");
    expect(recs[1]).toMatchObject({ priority: "medium", category: "placement", entity: "701" });
    expect(recs[1]!.title).toContain("Popunder_D");
    db.close();
  });
});

describe("buildRecommendations — CTR review", () => {
  it("flags an abnormally high-CTR placement with enough impressions", () => {
    const db = openDatabase(":memory:");
    registerPlacements(db, [
      { placementId: 701, title: "HighCTR" },
      { placementId: 702, title: "Normal" },
    ]);
    addRows(db, [
      canonical("2026-12-26", 701, "US", 2000, 200, 2.0), // CTR 10%, CPM 1
      canonical("2026-12-26", 702, "US", 20000, 10, 20.0), // CTR 0.05%, CPM 1
    ]);
    const report = buildPortfolioReport(db, RANGE);
    expect(ids(report.recommendations)).toEqual(["ctr_review:701", "tracking_subid_missing"]);
    const rec = report.recommendations[0]!;
    expect(rec).toMatchObject({ priority: "high", category: "traffic", entity: "701" });
    expect(rec.title).toContain("HighCTR");
    expect(rec.detail).toContain("invalid traffic");
    expect(ids(buildRecommendations(report, { ctrSpikeRatio: 20 }))).toEqual([
      "tracking_subid_missing",
    ]);
    db.close();
  });
});

describe("buildRecommendations — sub-id tracking & SmartLink", () => {
  it("recommends shifting traffic when one placement_sub_id has a much higher CPM", () => {
    const db = openDatabase(":memory:");
    registerPlacements(db, [{ placementId: 701, title: "Popunder_S" }]);
    addRows(db, [
      canonical("2026-12-26", 701, "US", 2000, 20, 4.0),
      subIdRow("2026-12-26", 701, "artikel", 1000, 10, 3.0), // CPM 3
      subIdRow("2026-12-26", 701, "sidebar", 1000, 10, 1.0), // CPM 1
    ]);
    const report = buildPortfolioReport(db, RANGE);
    expect(report.subIds).toHaveLength(2);
    const rec = report.recommendations.find((r) => r.id === "subid_optimize:701")!;
    expect(rec).toMatchObject({ priority: "medium", category: "subid", entity: "701" });
    expect(rec.title).toContain('placement_sub_id "artikel"');
    expect(rec.detail).toContain('"sidebar"');
    expect(rec.detail).toContain("3.00×");
    expect(ids(report.recommendations)).not.toContain("tracking_subid_missing");

    // Ratio below threshold -> no sub-id recommendation.
    expect(buildRecommendations(report, { subIdShiftRatio: 4 })).toEqual([]);
    db.close();
  });

  it("does not recommend shifting when sub-id CPMs are close", () => {
    const db = openDatabase(":memory:");
    registerPlacements(db, [{ placementId: 701, title: "Popunder_S" }]);
    addRows(db, [
      canonical("2026-12-26", 701, "US", 2000, 20, 2.1),
      subIdRow("2026-12-26", 701, "artikel", 1000, 10, 1.1),
      subIdRow("2026-12-26", 701, "sidebar", 1000, 10, 1.0),
    ]);
    const report = buildPortfolioReport(db, RANGE);
    expect(ids(report.recommendations)).not.toContain("subid_optimize:701");
    db.close();
  });

  it("recommends adding placement_sub_id tracking when no sub-id data exists", () => {
    const db = openDatabase(":memory:");
    registerPlacements(db, [{ placementId: 701, title: "Popunder_T" }]);
    addRows(db, [canonical("2026-12-26", 701, "US", 1000, 10, 2)]);
    const report = buildPortfolioReport(db, RANGE);
    expect(report.subIds).toEqual([]);
    expect(ids(report.recommendations)).toContain("tracking_subid_missing");
    const rec = report.recommendations.find((r) => r.id === "tracking_subid_missing")!;
    expect(rec).toMatchObject({ priority: "low", category: "tracking" });
    expect(rec.detail).toContain("sync subids");
    db.close();
  });
});

describe("buildRecommendations — ordering and edge cases", () => {
  it("returns nothing when there is no data", () => {
    const db = openDatabase(":memory:");
    const report = buildPortfolioReport(db, RANGE);
    expect(report.hasData).toBe(false);
    expect(report.recommendations).toEqual([]);
    db.close();
  });

  it("sorts recommendations by priority high -> medium -> low", () => {
    const db = openDatabase(":memory:");
    registerPlacements(db, [{ placementId: 701, title: "Mix" }], 700, "mix.example");
    addRows(db, [
      canonical("2026-12-19", 701, "US", 1000, 10, 8.0), // previous period
      canonical("2026-12-26", 701, "US", 1000, 10, 4.0),
      canonical("2026-12-26", 701, "ID", 1000, 10, 0.4),
    ]);
    const report = buildPortfolioReport(db, RANGE);
    expect(report.recommendations.map((r) => r.id)).toEqual([
      "site_decline:mix.example",
      "high_cpm_country:US",
      "low_cpm_country:ID",
      "placement_decline:701",
      "tracking_subid_missing",
    ]);
    expect(report.recommendations.map((r) => r.priority)).toEqual([
      "high",
      "medium",
      "medium",
      "medium",
      "low",
    ]);
    db.close();
  });
});
