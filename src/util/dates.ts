const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** True only for real calendar dates in YYYY-MM-DD form. */
export function isValidDateString(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  if (year === undefined || month === undefined || day === undefined) return false;
  const ms = Date.UTC(year, month - 1, day);
  const d = new Date(ms);
  return (
    d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day
  );
}

export function parseDateUtc(value: string): Date {
  if (!isValidDateString(value)) throw new RangeError(`Invalid date (expected YYYY-MM-DD): ${value}`);
  const [year, month, day] = value.split("-").map(Number);
  return new Date(Date.UTC(year!, month! - 1, day!));
}

export function toUtcDateString(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function addDays(date: string, days: number): string {
  const ms = parseDateUtc(date).getTime() + days * DAY_MS;
  return toUtcDateString(new Date(ms));
}

/** Inclusive difference in calendar days: diffDays("2026-01-01", "2026-01-02") === 1. */
export function diffDays(start: string, finish: string): number {
  return Math.round((parseDateUtc(finish).getTime() - parseDateUtc(start).getTime()) / DAY_MS);
}

export function minDate(a: string, b: string): string {
  return a <= b ? a : b;
}

export function todayUtc(now: Date = new Date()): string {
  return toUtcDateString(now);
}
