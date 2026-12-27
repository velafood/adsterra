import { describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { AdsterraApiError } from "../src/adsterra/errors.js";
import { composeAlertMessage, dispatchAlerts } from "../src/alerts/dispatch.js";
import {
  alertForJobFailure,
  alertsFromInventoryChanges,
  evaluateDailyAlerts,
  evaluateTokenExpiry,
  getTokenExpiryStatus,
  parseExpiryToUtcMs,
  TOKEN_EXPIRY_KV_KEY,
  type Alert,
} from "../src/alerts/engine.js";
import { openDatabase } from "../src/db/database.js";
import {
  countApiCallErrorsSince,
  countRows,
  getSentAlertKeys,
  insertApiCallLog,
  pruneAlertsSent,
  pruneApiCallLog,
  setKv,
  upsertDomains,
  upsertPlacements,
  upsertStatsRows,
  type StatsRowInput,
} from "../src/db/repository.js";
import { syncInventory } from "../src/sync/inventory.js";
import { syncStats, syncSubIdStats } from "../src/sync/stats.js";
import { fixtureClient } from "./helpers.js";

async function seededDb(): Promise<DatabaseSync> {
  const db = openDatabase(":memory:");
  const client = fixtureClient();
  await syncInventory(client, db, { now: new Date("2026-12-27T00:00:00Z") });
  await syncStats(client, db, { startDate: "2026-12-20", finishDate: "2026-12-26" });
  await syncSubIdStats(client, db, { startDate: "2026-12-20", finishDate: "2026-12-26" });
  return db;
}

function canonicalRow(
  date: string,
  placementId: number,
  impressions: number,
  clicks: number,
  revenue = 2,
): StatsRowInput {
  return {
    date,
    placementId,
    country: "US",
    subId: "",
    impressions,
    clicks,
    ctr: impressions > 0 ? (clicks / impressions) * 100 : 0,
    cpm: impressions > 0 ? (revenue / impressions) * 1000 : 0,
    revenue,
  };
}

function seedPlacements(db: DatabaseSync, items: Array<{ id: number; title: string }>, domainId = 700): void {
  const now = "2026-12-19T00:00:00.000Z";
  upsertDomains(db, [{ id: domainId, title: "synthetic.example" }], now);
  upsertPlacements(
    db,
    items.map((p) => ({ id: p.id, domain_id: domainId, title: p.title, alias: p.title })),
    now,
  );
}

describe("evaluateDailyAlerts — fixture data", () => {
  it("returns revenue/impression move alerts for 2026-12-26", async () => {
    const db = await seededDb();
    const alerts = evaluateDailyAlerts(db, "2026-12-26");
    const codes = alerts.map((a) => a.code).sort();
    expect(codes).toEqual([
      "impressions_vs_average",
      "impressions_vs_previous",
      "revenue_vs_average",
      "revenue_vs_previous",
    ]);
    for (const alert of alerts) {
      expect(alert.severity).toBe("warning");
      expect(alert.key.endsWith(":2026-12-26")).toBe(true);
      expect(alert.message).toContain("turun");
      expect(alert.date).toBe("2026-12-26");
    }
    const revenueAlert = alerts.find((a) => a.code === "revenue_vs_previous")!;
    expect(revenueAlert.key).toBe("revenue_vs_previous:2026-12-26");
    expect(revenueAlert.message).toContain("Revenue turun 50.0% dibanding kemarin");
    expect(revenueAlert.message).toContain("$19.90 → $9.95");
    db.close();
  });

  it("respects the threshold and returns nothing when there is no data", async () => {
    const db = await seededDb();
    expect(evaluateDailyAlerts(db, "2026-12-26", { alertThresholdPct: 60 })).toEqual([]);
    expect(evaluateDailyAlerts(db, "2026-12-19")).toEqual([]);
    db.close();
  });
});

describe("evaluateDailyAlerts — CTR spike", () => {
  it("flags a total and per-placement CTR spike vs the trailing 7-day baseline", () => {
    const db = openDatabase(":memory:");
    seedPlacements(db, [{ id: 701, title: "Popunder_X" }]);
    const rows: StatsRowInput[] = [];
    for (let day = 19; day <= 25; day += 1) {
      rows.push(canonicalRow(`2026-12-${String(day).padStart(2, "0")}`, 701, 1000, 10));
    }
    rows.push(canonicalRow("2026-12-26", 701, 1000, 80)); // 8% CTR vs 1% baseline
    upsertStatsRows(db, rows, { ingestedAt: "2026-12-27T00:00:00Z" });

    const alerts = evaluateDailyAlerts(db, "2026-12-26");
    const codes = alerts.map((a) => a.code).sort();
    expect(codes).toContain("ctr_spike");
    expect(codes).toContain("ctr_spike_placement");
    const total = alerts.find((a) => a.code === "ctr_spike")!;
    expect(total.key).toBe("ctr_spike:2026-12-26");
    expect(total.severity).toBe("warning");
    expect(total.message).toContain("CTR melonjak ke 8.00%");
    expect(total.message).toContain("8.0× rata-rata 7 hari 1.00%");
    const placement = alerts.find((a) => a.code === "ctr_spike_placement")!;
    expect(placement.key).toBe("ctr_spike_placement:2026-12-26:701");
    expect(placement.message).toContain("Popunder_X");
    db.close();
  });

  it("does not flag CTR without a baseline or below the impression minimum", () => {
    const db = openDatabase(":memory:");
    seedPlacements(db, [{ id: 701, title: "Popunder_X" }]);
    // Only one day of data -> no trailing baseline.
    upsertStatsRows(db, [canonicalRow("2026-12-26", 701, 5000, 400)], {
      ingestedAt: "2026-12-27T00:00:00Z",
    });
    expect(evaluateDailyAlerts(db, "2026-12-26").filter((a) => a.code.startsWith("ctr_spike"))).toEqual(
      [],
    );

    // Baseline exists but impressions below the minimum (default 1000 total / 500 per placement).
    const rows: StatsRowInput[] = [];
    for (let day = 19; day <= 25; day += 1) {
      rows.push(canonicalRow(`2026-12-${String(day).padStart(2, "0")}`, 701, 100, 1));
    }
    rows.push(canonicalRow("2026-12-26", 701, 200, 20)); // 10% CTR but only 200 impressions
    upsertStatsRows(db, rows, { ingestedAt: "2026-12-27T00:00:00Z" });
    const alerts = evaluateDailyAlerts(db, "2026-12-26").filter((a) => a.code.startsWith("ctr_spike"));
    expect(alerts).toEqual([]);
    db.close();
  });
});

describe("evaluateDailyAlerts — zero-impression placements", () => {
  it("flags placements that had traffic recently but none on the report day", () => {
    const db = openDatabase(":memory:");
    seedPlacements(db, [
      { id: 701, title: "Popunder_A" },
      { id: 702, title: "Banner_B" },
      { id: 703, title: "Never_Launched" },
    ]);
    const rows: StatsRowInput[] = [];
    for (let day = 20; day <= 25; day += 1) {
      const date = `2026-12-${day}`;
      rows.push(canonicalRow(date, 701, 500, 5, 1));
      rows.push(canonicalRow(date, 702, 400, 4, 1));
    }
    rows.push(canonicalRow("2026-12-26", 702, 800, 8, 2));
    upsertStatsRows(db, rows, { ingestedAt: "2026-12-27T00:00:00Z" });

    const alerts = evaluateDailyAlerts(db, "2026-12-26");
    expect(alerts).toHaveLength(1);
    const alert = alerts[0]!;
    expect(alert.code).toBe("placement_zero_impressions");
    expect(alert.key).toBe("placement_zero_impressions:2026-12-26:701");
    expect(alert.severity).toBe("warning");
    expect(alert.message).toContain("Popunder_A");
    expect(alert.message).toContain("domain id 700");
    expect(alert.message).toContain("rata-rata 429 imp/hari");
    db.close();
  });
});

describe("token expiry", () => {
  const now = new Date("2026-12-27T00:00:00Z");

  it("parses date-only values as end of day UTC and rejects invalid dates", () => {
    expect(parseExpiryToUtcMs("2026-12-31")).toBe(Date.UTC(2026, 11, 31, 23, 59, 59, 999));
    expect(parseExpiryToUtcMs("2027-01-01T00:00:00Z")).toBe(Date.UTC(2027, 0, 1));
    expect(parseExpiryToUtcMs("2026-02-30")).toBeNull();
    expect(parseExpiryToUtcMs("not-a-date")).toBeNull();
  });

  it("returns nothing when unset, invalid, or far in the future", () => {
    const db = openDatabase(":memory:");
    expect(getTokenExpiryStatus(db, now)).toBeNull();
    expect(evaluateTokenExpiry(db, now)).toEqual([]);

    setKv(db, TOKEN_EXPIRY_KV_KEY, "2027-06-03", "2026-12-27T00:00:00Z");
    expect(getTokenExpiryStatus(db, now)).toMatchObject({ level: "ok", expiresOn: "2027-06-03" });
    expect(evaluateTokenExpiry(db, now)).toEqual([]);

    setKv(db, TOKEN_EXPIRY_KV_KEY, "garbage", "2026-12-27T00:00:00Z");
    expect(getTokenExpiryStatus(db, now)).toBeNull();
    expect(evaluateTokenExpiry(db, now)).toEqual([]);
    db.close();
  });

  it("warns at <= 30 days, escalates to critical at <= 7 days, then expires", () => {
    const db = openDatabase(":memory:");

    setKv(db, TOKEN_EXPIRY_KV_KEY, "2027-01-21", "2026-12-27T00:00:00Z");
    const warn = evaluateTokenExpiry(db, now);
    expect(warn).toHaveLength(1);
    expect(warn[0]).toMatchObject({
      key: "token_expiry:2027-01-21:warning",
      code: "token_expiry",
      severity: "warning",
    });
    expect(warn[0]!.message).toContain("26 hari");
    expect(warn[0]!.message).toContain("2027-01-21");

    setKv(db, TOKEN_EXPIRY_KV_KEY, "2027-01-01", "2026-12-27T00:00:00Z");
    const critical = evaluateTokenExpiry(db, now);
    expect(critical).toHaveLength(1);
    expect(critical[0]).toMatchObject({
      key: "token_expiry:2027-01-01:critical",
      code: "token_expiry",
      severity: "critical",
    });
    expect(critical[0]!.message).toContain("6 hari");

    setKv(db, TOKEN_EXPIRY_KV_KEY, "2026-12-26", "2026-12-27T00:00:00Z");
    const expired = evaluateTokenExpiry(db, now);
    expect(expired).toHaveLength(1);
    expect(expired[0]).toMatchObject({
      key: "token_expiry:2026-12-26:expired",
      severity: "critical",
    });
    expect(expired[0]!.message).toContain("sudah kedaluwarsa sejak 2026-12-26");
    db.close();
  });
});

describe("alertsFromInventoryChanges / alertForJobFailure", () => {
  it("maps inventory diffs to info/warning alerts and ignores the baseline", () => {
    const changes = {
      baseline: false,
      newDomains: [{ id: 1, title: "new.example" }],
      newPlacements: [{ id: 2, title: "Popunder_9", domainId: 1 }],
      removedPlacements: [{ id: 3, title: "Banner_9", domainId: 1 }],
      newSmartLinks: [{ id: 4, title: "SmartLink_9" }],
    };
    const alerts = alertsFromInventoryChanges(changes);
    expect(alerts.map((a) => [a.code, a.severity, a.key])).toEqual([
      ["new_domain", "info", "inventory:new_domain:1"],
      ["new_placement", "info", "inventory:new_placement:2"],
      ["removed_placement", "warning", "inventory:removed_placement:3"],
      ["new_smartlink", "info", "inventory:new_smartlink:4"],
    ]);
    expect(alertsFromInventoryChanges({ ...changes, baseline: true })).toEqual([]);
  });

  it("classifies auth failures as critical hourly-deduped alerts", () => {
    const now = new Date("2026-12-27T03:15:00Z");
    const authErr = new AdsterraApiError("Token not found", { status: 401, code: 401 });
    const alert = alertForJobFailure("sync-stats", authErr, now);
    expect(alert).toMatchObject({
      code: "api_auth_error",
      severity: "critical",
      key: "job_auth_error:sync-stats:401:2026-12-27T03",
    });
    expect(alert.message).toContain("ADSTERRA_API_KEY");
    expect(alert.message).toContain("HTTP 401");

    const other = alertForJobFailure("daily-report", new Error("boom"), now);
    expect(other).toMatchObject({
      code: "job_failure",
      severity: "critical",
      key: "job_failure:daily-report:2026-12-27T03",
    });
    expect(other.message).toContain("Job daily-report gagal: boom");

    const nextHour = alertForJobFailure("daily-report", new Error("boom"), new Date("2026-12-27T04:00:00Z"));
    expect(nextHour.key).toBe("job_failure:daily-report:2026-12-27T04");
  });
});

describe("dispatchAlerts + dedupe + audit log pruning", () => {
  const a1: Alert = { key: "k1", code: "c1", severity: "warning", message: "warn one" };
  const a2: Alert = { key: "k2", code: "c2", severity: "critical", message: "crit two" };
  const a3: Alert = { key: "k3", code: "c3", severity: "info", message: "info three" };

  it("composes messages ordered by severity with icons and labels", () => {
    const text = composeAlertMessage([a3, a1, a2]);
    expect(text.split("\n")[0]).toBe("🔔 Adsterra Alert — 3 notifikasi");
    const lines = text.split("\n").slice(2);
    expect(lines[0]).toContain("🚨 [CRITICAL] crit two");
    expect(lines[1]).toContain("⚠️ [WARNING] warn one");
    expect(lines[2]).toContain("ℹ️ [INFO] info three");
  });

  it("sends only unsent alerts and records them in alerts_sent", async () => {
    const db = openDatabase(":memory:");
    const messages: string[] = [];
    const notify = async (text: string): Promise<void> => {
      messages.push(text);
    };

    const first = await dispatchAlerts(db, [a1, a2], {
      notify,
      now: new Date("2026-12-27T00:05:00Z"),
    });
    expect(first.sent.map((a) => a.key)).toEqual(["k1", "k2"]);
    expect(first.skipped).toEqual([]);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("crit two");
    expect(countRows(db, "alerts_sent")).toBe(2);

    const second = await dispatchAlerts(db, [a1, a2, a3], { notify });
    expect(second.sent.map((a) => a.key)).toEqual(["k3"]);
    expect(second.skipped.map((a) => a.key)).toEqual(["k1", "k2"]);
    expect(messages).toHaveLength(2);
    expect(messages[1]).not.toContain("crit two");
    expect(messages[1]).toContain("info three");
    expect(getSentAlertKeys(db, ["k1", "k2", "k3", "nope"])).toEqual(new Set(["k1", "k2", "k3"]));

    const third = await dispatchAlerts(db, [a1, a2, a3], { notify });
    expect(third.sent).toEqual([]);
    expect(third.skipped).toHaveLength(3);
    expect(messages).toHaveLength(2);

    // Empty list = no-op.
    const empty = await dispatchAlerts(db, [], { notify });
    expect(empty).toEqual({ sent: [], skipped: [], deferred: [] });
    expect(messages).toHaveLength(2);

    // force resends even if already sent.
    const forced = await dispatchAlerts(db, [a1], { notify, force: true });
    expect(forced.sent.map((a) => a.key)).toEqual(["k1"]);
    expect(messages).toHaveLength(3);
    db.close();
  });

  it("dry-run calls the notifier but does not mark alerts as sent", async () => {
    const db = openDatabase(":memory:");
    const messages: string[] = [];
    const notify = async (text: string): Promise<void> => {
      messages.push(text);
    };
    const result = await dispatchAlerts(db, [a1], { notify, dryRun: true });
    expect(result.sent.map((a) => a.key)).toEqual(["k1"]);
    expect(messages).toHaveLength(1);
    expect(getSentAlertKeys(db, ["k1"]).size).toBe(0);
    db.close();
  });

  it("prunes old API audit rows and sent alert rows", () => {
    const db = openDatabase(":memory:");
    insertApiCallLog(db, {
      url: "https://example.test/old",
      method: "GET",
      status: 500,
      attempt: 1,
      fromCache: false,
      durationMs: 12,
      ok: false,
      calledAt: "2026-12-01T00:00:00.000Z",
    });
    insertApiCallLog(db, {
      url: "https://example.test/new",
      method: "GET",
      status: 401,
      attempt: 1,
      fromCache: false,
      durationMs: 8,
      ok: false,
      calledAt: "2026-12-26T00:00:00.000Z",
    });
    expect(countRows(db, "api_call_log")).toBe(2);
    expect(countApiCallErrorsSince(db, "2026-12-20T00:00:00.000Z")).toBe(1);
    expect(pruneApiCallLog(db, "2026-12-10T00:00:00.000Z")).toBe(1);
    expect(countRows(db, "api_call_log")).toBe(1);
    db.close();
  });

  it("pruneAlertsSent removes alerts older than the cutoff", async () => {
    const db = openDatabase(":memory:");
    await dispatchAlerts(db, [a1], {
      notify: async () => {},
      now: new Date("2026-01-01T00:00:00Z"),
    });
    await dispatchAlerts(db, [a2], {
      notify: async () => {},
      now: new Date("2026-12-26T00:00:00Z"),
    });
    expect(pruneAlertsSent(db, "2026-12-01T00:00:00.000Z")).toBe(1);
    expect(getSentAlertKeys(db, ["k1", "k2"])).toEqual(new Set(["k2"]));
    db.close();
  });
});
