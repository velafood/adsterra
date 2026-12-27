import type { DatabaseSync } from "node:sqlite";
import { getSentAlertKeys, markAlertsSent } from "../db/repository.js";
import type { Alert, AlertSeverity } from "./engine.js";
import { isQuietTime, type QuietHoursRule } from "./quiet-hours.js";

export type NotifyFn = (text: string) => Promise<void>;

export interface DispatchOptions {
  notify: NotifyFn;
  now?: Date;
  /** Preview only: call notify() but do not mark alerts as sent. */
  dryRun?: boolean;
  /** Ignore alerts_sent dedupe and send again. */
  force?: boolean;
  title?: string;
  /** When set and `now` falls inside the window, non-critical alerts are deferred (not sent/marked). */
  quietHours?: QuietHoursRule | null;
}

export interface DispatchResult {
  sent: Alert[];
  skipped: Alert[];
  /** Non-critical alerts held back because of quiet hours (they stay unsent for a later run). */
  deferred: Alert[];
}

const SEVERITY_ORDER: Record<AlertSeverity, number> = { critical: 0, warning: 1, info: 2 };
const SEVERITY_ICON: Record<AlertSeverity, string> = {
  critical: "🚨",
  warning: "⚠️",
  info: "ℹ️",
};
const SEVERITY_LABEL: Record<AlertSeverity, string> = {
  critical: "CRITICAL",
  warning: "WARNING",
  info: "INFO",
};

export function composeAlertMessage(alerts: Alert[], title = "Adsterra Alert"): string {
  const sorted = [...alerts].sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  const lines: string[] = [`🔔 ${title} — ${alerts.length} notifikasi`, ""];
  for (const alert of sorted) {
    lines.push(`${SEVERITY_ICON[alert.severity]} [${SEVERITY_LABEL[alert.severity]}] ${alert.message}`);
  }
  return lines.join("\n");
}

/**
 * Deduplicates alerts against `alerts_sent`, applies quiet hours, composes one
 * message, sends it, and marks the sent alerts as sent (unless dryRun).
 */
export async function dispatchAlerts(
  db: DatabaseSync,
  alerts: Alert[],
  opts: DispatchOptions,
): Promise<DispatchResult> {
  if (alerts.length === 0) return { sent: [], skipped: [], deferred: [] };
  const already = opts.force ? new Set<string>() : getSentAlertKeys(db, alerts.map((a) => a.key));
  const pending = alerts.filter((a) => !already.has(a.key));
  const skipped = alerts.filter((a) => already.has(a.key));

  const now = opts.now ?? new Date();
  const quiet = opts.quietHours ? isQuietTime(now, opts.quietHours) : false;
  const deferred: Alert[] = [];
  const sendable: Alert[] = [];
  for (const alert of pending) {
    if (quiet && alert.severity !== "critical") deferred.push(alert);
    else sendable.push(alert);
  }

  if (sendable.length === 0) return { sent: [], skipped, deferred };

  await opts.notify(composeAlertMessage(sendable, opts.title));
  if (!opts.dryRun) {
    markAlertsSent(db, sendable, now.toISOString());
  }
  return { sent: sendable, skipped, deferred };
}
