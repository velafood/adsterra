import { describe, expect, it } from "vitest";
import {
  addDays,
  diffDays,
  isValidDateString,
  minDate,
  parseDateUtc,
  toUtcDateString,
} from "../src/util/dates.js";

describe("date helpers (UTC)", () => {
  it("validates real calendar dates only", () => {
    expect(isValidDateString("2026-12-26")).toBe(true);
    expect(isValidDateString("2024-02-29")).toBe(true);
    expect(isValidDateString("2026-02-29")).toBe(false);
    expect(isValidDateString("2026-13-01")).toBe(false);
    expect(isValidDateString("2026-2-3")).toBe(false);
    expect(isValidDateString("2026-12-26T00:00:00Z")).toBe(false);
  });

  it("adds/subtracts days across month and year boundaries", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(addDays("2024-03-01", -1)).toBe("2024-02-29");
    expect(addDays("2026-12-26", -6)).toBe("2026-12-20");
  });

  it("computes inclusive range helpers", () => {
    expect(diffDays("2026-01-01", "2026-01-02")).toBe(1);
    expect(diffDays("2025-01-01", "2026-01-01")).toBe(365);
    expect(minDate("2026-01-01", "2026-01-02")).toBe("2026-01-01");
  });

  it("round-trips UTC dates", () => {
    const d = parseDateUtc("2026-12-26");
    expect(d.toISOString()).toBe("2026-12-26T00:00:00.000Z");
    expect(toUtcDateString(d)).toBe("2026-12-26");
    expect(() => parseDateUtc("2026-02-30")).toThrow(RangeError);
  });
});
