import { describe, expect, it } from "vitest";
import { AdsterraConfigError } from "../src/adsterra/errors.js";
import { dispatchAlerts } from "../src/alerts/dispatch.js";
import type { Alert } from "../src/alerts/engine.js";
import {
  isQuietTime,
  minutesOfDayInZone,
  parseHhMm,
  parseQuietHours,
  type QuietHoursRule,
} from "../src/alerts/quiet-hours.js";
import { openDatabase } from "../src/db/database.js";
import { getSentAlertKeys } from "../src/db/repository.js";

const WIB = 420;

describe("parseQuietHours / parseHhMm", () => {
  it("parses an overnight window with the default WIB offset and supporting off switches", () => {
    expect(parseQuietHours("22:00-07:00")).toEqual({
      startMinutes: 22 * 60,
      endMinutes: 7 * 60,
      utcOffsetMinutes: WIB,
    });
    expect(parseQuietHours("22:00 - 07:00", 0)).toEqual({
      startMinutes: 1320,
      endMinutes: 420,
      utcOffsetMinutes: 0,
    });
    for (const off of [undefined, "", "off", "OFF", "none", "false"]) {
      expect(parseQuietHours(off)).toBeNull();
    }
    expect(parseHhMm("7:05", "test")).toBe(425);
  });

  it("rejects malformed windows, invalid times, and out-of-range offsets", () => {
    expect(() => parseQuietHours("22-07")).toThrow(AdsterraConfigError);
    expect(() => parseQuietHours("22:00")).toThrow(AdsterraConfigError);
    expect(() => parseQuietHours("22:00-07:00-08:00")).toThrow(AdsterraConfigError);
    expect(() => parseQuietHours("24:00-07:00")).toThrow(AdsterraConfigError);
    expect(() => parseQuietHours("22:60-07:00")).toThrow(AdsterraConfigError);
    expect(() => parseQuietHours("22:00-07:00", 900)).toThrow(AdsterraConfigError);
    expect(() => parseQuietHours("22:00-07:00", 1.5)).toThrow(AdsterraConfigError);
  });
});

describe("isQuietTime", () => {
  const overnight: QuietHoursRule = { startMinutes: 22 * 60, endMinutes: 7 * 60, utcOffsetMinutes: WIB };
  const daytime: QuietHoursRule = { startMinutes: 9 * 60, endMinutes: 17 * 60, utcOffsetMinutes: 0 };

  it("computes minutes of day in a UTC offset timezone", () => {
    expect(minutesOfDayInZone(new Date("2026-12-27T15:00:00Z"), WIB)).toBe(22 * 60);
    expect(minutesOfDayInZone(new Date("2026-12-27T17:30:00Z"), WIB)).toBe(30);
    expect(minutesOfDayInZone(new Date("2026-12-27T17:30:00Z"), 0)).toBe(17 * 60 + 30);
    expect(minutesOfDayInZone(new Date("2026-12-27T02:00:00Z"), -300)).toBe(21 * 60);
  });

  it("handles overnight windows (WIB 22:00-07:00) with inclusive start and exclusive end", () => {
    expect(isQuietTime(new Date("2026-12-27T14:59:00Z"), overnight)).toBe(false); // 21:59 WIB
    expect(isQuietTime(new Date("2026-12-27T15:00:00Z"), overnight)).toBe(true); // 22:00 WIB
    expect(isQuietTime(new Date("2026-12-27T16:30:00Z"), overnight)).toBe(true); // 23:30 WIB
    expect(isQuietTime(new Date("2026-12-27T17:00:00Z"), overnight)).toBe(true); // 00:00 WIB
    expect(isQuietTime(new Date("2026-12-27T23:59:00Z"), overnight)).toBe(true); // 06:59 WIB
    expect(isQuietTime(new Date("2026-12-28T00:00:00Z"), overnight)).toBe(false); // 07:00 WIB
    expect(isQuietTime(new Date("2026-12-28T05:00:00Z"), overnight)).toBe(false); // 12:00 WIB
  });

  it("handles same-day windows and treats start === end as disabled", () => {
    expect(isQuietTime(new Date("2026-12-27T08:59:00Z"), daytime)).toBe(false);
    expect(isQuietTime(new Date("2026-12-27T09:00:00Z"), daytime)).toBe(true);
    expect(isQuietTime(new Date("2026-12-27T16:59:00Z"), daytime)).toBe(true);
    expect(isQuietTime(new Date("2026-12-27T17:00:00Z"), daytime)).toBe(false);

    const disabled: QuietHoursRule = { startMinutes: 600, endMinutes: 600, utcOffsetMinutes: 0 };
    expect(isQuietTime(new Date("2026-12-27T10:00:00Z"), disabled)).toBe(false);
  });
});

describe("dispatchAlerts with quiet hours", () => {
  const warning: Alert = { key: "w1", code: "c", severity: "warning", message: "warning one" };
  const info: Alert = { key: "i1", code: "c", severity: "info", message: "info one" };
  const critical: Alert = { key: "c1", code: "c", severity: "critical", message: "critical one" };
  const quietHours = parseQuietHours("22:00-07:00", WIB);

  it("defers non-critical alerts inside the window but sends critical immediately", async () => {
    const db = openDatabase(":memory:");
    const messages: string[] = [];
    const notify = async (text: string): Promise<void> => {
      messages.push(text);
    };
    const nightInWib = new Date("2026-12-27T15:30:00Z"); // 22:30 WIB

    const first = await dispatchAlerts(db, [warning, info, critical], {
      notify,
      now: nightInWib,
      quietHours,
    });
    expect(first.sent.map((a) => a.key)).toEqual(["c1"]);
    expect(first.deferred.map((a) => a.key)).toEqual(["w1", "i1"]);
    expect(first.skipped).toEqual([]);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("critical one");
    expect(messages[0]).not.toContain("warning one");
    expect(getSentAlertKeys(db, ["w1", "i1", "c1"])).toEqual(new Set(["c1"]));

    // Later, outside quiet hours (07:30 WIB): deferred alerts are delivered once.
    const morning = new Date("2026-12-28T00:30:00Z");
    const second = await dispatchAlerts(db, [warning, info, critical], {
      notify,
      now: morning,
      quietHours,
    });
    expect(second.sent.map((a) => a.key).sort()).toEqual(["i1", "w1"]);
    expect(second.skipped.map((a) => a.key)).toEqual(["c1"]);
    expect(second.deferred).toEqual([]);
    expect(messages).toHaveLength(2);
    expect(messages[1]).toContain("warning one");
    expect(messages[1]).toContain("info one");
    expect(messages[1]).not.toContain("critical one");
    expect(getSentAlertKeys(db, ["w1", "i1", "c1"]).size).toBe(3);

    const third = await dispatchAlerts(db, [warning, info, critical], {
      notify,
      now: morning,
      quietHours,
    });
    expect(third).toEqual({ sent: [], skipped: expect.any(Array), deferred: [] });
    expect(third.skipped).toHaveLength(3);
    expect(messages).toHaveLength(2);
    db.close();
  });

  it("does not send or mark anything when only non-critical alerts exist during quiet hours", async () => {
    const db = openDatabase(":memory:");
    const messages: string[] = [];
    const notify = async (text: string): Promise<void> => {
      messages.push(text);
    };
    const result = await dispatchAlerts(db, [warning, info], {
      notify,
      now: new Date("2026-12-27T17:00:00Z"), // 00:00 WIB
      quietHours,
    });
    expect(result.sent).toEqual([]);
    expect(result.deferred.map((a) => a.key)).toEqual(["w1", "i1"]);
    expect(messages).toEqual([]);
    expect(getSentAlertKeys(db, ["w1", "i1"]).size).toBe(0);

    // Without quietHours the same alerts go out immediately.
    const plain = await dispatchAlerts(db, [warning], { notify });
    expect(plain.sent.map((a) => a.key)).toEqual(["w1"]);
    expect(messages).toHaveLength(1);
    db.close();
  });

  it("skips already-sent alerts before applying quiet hours and respects dryRun", async () => {
    const db = openDatabase(":memory:");
    const messages: string[] = [];
    const notify = async (text: string): Promise<void> => {
      messages.push(text);
    };
    // Send warning in the morning so it is marked sent.
    await dispatchAlerts(db, [warning], { notify, now: new Date("2026-12-27T02:00:00Z") });
    expect(messages).toHaveLength(1);
    // During quiet hours the sent warning is 'skipped', not 'deferred'; info is deferred.
    const quietResult = await dispatchAlerts(db, [warning, info], {
      notify,
      now: new Date("2026-12-27T16:00:00Z"),
      quietHours,
    });
    expect(quietResult.skipped.map((a) => a.key)).toEqual(["w1"]);
    expect(quietResult.deferred.map((a) => a.key)).toEqual(["i1"]);
    expect(messages).toHaveLength(1);

    // dryRun during quiet hours: critical is "sent" (printed) but not marked; non-critical still deferred.
    const dry = await dispatchAlerts(db, [critical, info], {
      notify,
      now: new Date("2026-12-27T16:00:00Z"),
      quietHours,
      dryRun: true,
    });
    expect(dry.sent.map((a) => a.key)).toEqual(["c1"]);
    expect(dry.deferred.map((a) => a.key)).toEqual(["i1"]);
    expect(messages).toHaveLength(2);
    expect(getSentAlertKeys(db, ["c1", "i1"]).size).toBe(0);
    db.close();
  });
});
