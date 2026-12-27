import { AdsterraConfigError } from "../adsterra/errors.js";

/**
 * Quiet hours (Phase 3): non-critical alerts are deferred inside the window and
 * delivered later, while critical alerts are always sent immediately.
 * Window is evaluated in a fixed UTC offset (default WIB = UTC+7 = 420 minutes).
 */
export interface QuietHoursRule {
  startMinutes: number;
  endMinutes: number;
  utcOffsetMinutes: number;
}

export const DEFAULT_QUIET_HOURS = "22:00-07:00";
export const DEFAULT_UTC_OFFSET_MINUTES = 420;

export function parseHhMm(value: string, label: string): number {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) {
    throw new AdsterraConfigError(`${label} harus berformat HH:MM, got: ${value}`);
  }
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) {
    throw new AdsterraConfigError(`${label} tidak valid: ${value}`);
  }
  return hours * 60 + minutes;
}

/**
 * Accepts "HH:MM-HH:MM" (window may wrap past midnight, e.g. 22:00-07:00) or
 * "off" / "none" / "false" / "" to disable. Returns null when disabled.
 */
export function parseQuietHours(
  value: string | undefined,
  utcOffsetMinutes: number = DEFAULT_UTC_OFFSET_MINUTES,
): QuietHoursRule | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  const lowered = trimmed.toLowerCase();
  if (lowered === "" || lowered === "off" || lowered === "none" || lowered === "false") {
    return null;
  }
  if (!Number.isInteger(utcOffsetMinutes) || Math.abs(utcOffsetMinutes) > 14 * 60) {
    throw new AdsterraConfigError(
      `ALERT_UTC_OFFSET_MINUTES harus bilangan bulat menit antara -840 dan 840, got: ${utcOffsetMinutes}`,
    );
  }
  const parts = trimmed.split("-");
  if (parts.length !== 2) {
    throw new AdsterraConfigError(
      `ALERT_QUIET_HOURS harus berformat HH:MM-HH:MM (contoh 22:00-07:00) atau "off", got: ${value}`,
    );
  }
  return {
    startMinutes: parseHhMm(parts[0]!, "quiet hours start"),
    endMinutes: parseHhMm(parts[1]!, "quiet hours end"),
    utcOffsetMinutes,
  };
}

export function minutesOfDayInZone(date: Date, utcOffsetMinutes: number): number {
  const total = date.getUTCHours() * 60 + date.getUTCMinutes() + utcOffsetMinutes;
  return ((total % 1440) + 1440) % 1440;
}

export function isQuietTime(date: Date, rule: QuietHoursRule): boolean {
  if (rule.startMinutes === rule.endMinutes) return false;
  const minutes = minutesOfDayInZone(date, rule.utcOffsetMinutes);
  if (rule.startMinutes < rule.endMinutes) {
    return minutes >= rule.startMinutes && minutes < rule.endMinutes;
  }
  return minutes >= rule.startMinutes || minutes < rule.endMinutes;
}
