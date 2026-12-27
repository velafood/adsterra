import type { DatabaseSync } from "node:sqlite";
import type { Domain, Placement, SmartLink } from "../adsterra/types.js";

export interface StatsRowInput {
  date: string;
  placementId: number;
  country: string;
  subId?: string;
  domainId?: number | null;
  impressions: number;
  clicks: number;
  ctr: number;
  cpm: number;
  revenue: number;
}

export interface DailyTotals {
  date: string;
  impressions: number;
  clicks: number;
  revenue: number;
}

export interface RangeTotals {
  impressions: number;
  clicks: number;
  revenue: number;
}

export interface PlacementBreakdownRow {
  placementId: number;
  title: string;
  domainId: number | null;
  domainTitle: string;
  impressions: number;
  clicks: number;
  revenue: number;
}

export interface CountryBreakdownRow {
  country: string;
  impressions: number;
  clicks: number;
  revenue: number;
}

export interface SubIdBreakdownRow {
  subId: string;
  placementId: number;
  placementTitle: string;
  impressions: number;
  clicks: number;
  revenue: number;
}

// ---------------------------------------------------------------------------
// Inventory
// ---------------------------------------------------------------------------

export function upsertDomains(db: DatabaseSync, domains: Domain[], syncedAt: string): void {
  const stmt = db.prepare(`
    INSERT INTO domains (domain_id, title, first_seen, last_seen)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(domain_id) DO UPDATE SET
      title = excluded.title,
      last_seen = excluded.last_seen
  `);
  for (const domain of domains) {
    stmt.run(domain.id, domain.title, syncedAt, syncedAt);
  }
}

export function upsertPlacements(db: DatabaseSync, placements: Placement[], syncedAt: string): void {
  const stmt = db.prepare(`
    INSERT INTO placements (placement_id, domain_id, title, alias, direct_url, first_seen, last_seen)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(placement_id) DO UPDATE SET
      domain_id = excluded.domain_id,
      title = excluded.title,
      alias = excluded.alias,
      direct_url = excluded.direct_url,
      last_seen = excluded.last_seen
  `);
  for (const placement of placements) {
    stmt.run(
      placement.id,
      placement.domain_id,
      placement.title,
      placement.alias ?? null,
      placement.direct_url ?? null,
      syncedAt,
      syncedAt,
    );
  }
}

export function upsertSmartLinks(db: DatabaseSync, smartLinks: SmartLink[], syncedAt: string): void {
  const stmt = db.prepare(`
    INSERT INTO smartlinks (smartlink_id, title, alias, url, traffic_type, status, synced_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(smartlink_id) DO UPDATE SET
      title = excluded.title,
      alias = excluded.alias,
      url = excluded.url,
      traffic_type = excluded.traffic_type,
      status = excluded.status,
      synced_at = excluded.synced_at
  `);
  for (const link of smartLinks) {
    stmt.run(
      link.id,
      link.title,
      link.alias ?? null,
      link.url,
      link.traffic_type ?? null,
      link.status ?? null,
      syncedAt,
    );
  }
}

export function deletePlacements(db: DatabaseSync, placementIds: number[]): number {
  if (placementIds.length === 0) return 0;
  const stmt = db.prepare("DELETE FROM placements WHERE placement_id = ?");
  let deleted = 0;
  for (const id of placementIds) {
    deleted += Number(stmt.run(id).changes);
  }
  return deleted;
}

export function listDomainIds(db: DatabaseSync): number[] {
  const rows = db.prepare("SELECT domain_id FROM domains ORDER BY domain_id").all() as Array<{
    domain_id: number;
  }>;
  return rows.map((r) => Number(r.domain_id));
}

export function listPlacementsBasic(
  db: DatabaseSync,
): Array<{ id: number; title: string; domainId: number }> {
  const rows = db
    .prepare("SELECT placement_id, title, domain_id FROM placements ORDER BY placement_id")
    .all() as Array<{ placement_id: number; title: string; domain_id: number }>;
  return rows.map((r) => ({
    id: Number(r.placement_id),
    title: r.title,
    domainId: Number(r.domain_id),
  }));
}

export function listSmartLinkIds(db: DatabaseSync): number[] {
  const rows = db
    .prepare("SELECT smartlink_id FROM smartlinks ORDER BY smartlink_id")
    .all() as Array<{ smartlink_id: number }>;
  return rows.map((r) => Number(r.smartlink_id));
}

// ---------------------------------------------------------------------------
// Stats
// ---------------------------------------------------------------------------

/**
 * Idempotent upsert of stats rows. Re-running a sync updates metrics in place
 * (Adsterra can revise recent days) without duplicating rows.
 */
export function upsertStatsRows(
  db: DatabaseSync,
  rows: StatsRowInput[],
  meta: { ingestedAt: string; sourceUpdateTime?: string },
): number {
  const stmt = db.prepare(`
    INSERT INTO stats_daily (
      date, placement_id, country, sub_id, domain_id,
      impressions, clicks, ctr, cpm, revenue,
      source_update_time, ingested_at
    )
    VALUES (
      ?, ?, ?, ?, COALESCE(?, (SELECT domain_id FROM placements WHERE placement_id = ?)),
      ?, ?, ?, ?, ?, ?, ?
    )
    ON CONFLICT(date, placement_id, country, sub_id) DO UPDATE SET
      domain_id = COALESCE(excluded.domain_id, stats_daily.domain_id),
      impressions = excluded.impressions,
      clicks = excluded.clicks,
      ctr = excluded.ctr,
      cpm = excluded.cpm,
      revenue = excluded.revenue,
      source_update_time = excluded.source_update_time,
      ingested_at = excluded.ingested_at
  `);
  for (const row of rows) {
    stmt.run(
      row.date,
      row.placementId,
      row.country,
      row.subId ?? "",
      row.domainId ?? null,
      row.placementId,
      row.impressions,
      row.clicks,
      row.ctr,
      row.cpm,
      row.revenue,
      meta.sourceUpdateTime ?? null,
      meta.ingestedAt,
    );
  }
  return rows.length;
}

/** Canonical daily totals (sub_id = '' so SmartLink sub-id rows are excluded). */
export function getDailyTotals(db: DatabaseSync, date: string): DailyTotals {
  const row = db
    .prepare(
      `SELECT
         COALESCE(SUM(impressions), 0) AS impressions,
         COALESCE(SUM(clicks), 0) AS clicks,
         COALESCE(SUM(revenue), 0) AS revenue
       FROM stats_daily
       WHERE date = ? AND sub_id = ''`,
    )
    .get(date) as { impressions: number; clicks: number; revenue: number } | undefined;
  return {
    date,
    impressions: Number(row?.impressions ?? 0),
    clicks: Number(row?.clicks ?? 0),
    revenue: Number(row?.revenue ?? 0),
  };
}

export function getRangeTotals(
  db: DatabaseSync,
  startDate: string,
  finishDate: string,
  domainId?: number,
): RangeTotals {
  const params: Array<string | number> = [startDate, finishDate];
  let sql = `SELECT
         COALESCE(SUM(impressions), 0) AS impressions,
         COALESCE(SUM(clicks), 0) AS clicks,
         COALESCE(SUM(revenue), 0) AS revenue
       FROM stats_daily
       WHERE sub_id = '' AND date BETWEEN ? AND ?`;
  if (domainId !== undefined) {
    sql += " AND domain_id = ?";
    params.push(domainId);
  }
  const row = db.prepare(sql).get(...params) as
    | { impressions: number; clicks: number; revenue: number }
    | undefined;
  return {
    impressions: Number(row?.impressions ?? 0),
    clicks: Number(row?.clicks ?? 0),
    revenue: Number(row?.revenue ?? 0),
  };
}

export function getPlacementBreakdown(db: DatabaseSync, date: string): PlacementBreakdownRow[] {
  return queryPlacementBreakdown(db, "s.sub_id = '' AND s.date = ?", [date]);
}

export function getPlacementBreakdownRange(
  db: DatabaseSync,
  startDate: string,
  finishDate: string,
  domainId?: number,
): PlacementBreakdownRow[] {
  if (domainId !== undefined) {
    return queryPlacementBreakdown(
      db,
      "s.sub_id = '' AND s.date BETWEEN ? AND ? AND s.domain_id = ?",
      [startDate, finishDate, domainId],
    );
  }
  return queryPlacementBreakdown(db, "s.sub_id = '' AND s.date BETWEEN ? AND ?", [
    startDate,
    finishDate,
  ]);
}

function queryPlacementBreakdown(
  db: DatabaseSync,
  whereSql: string,
  params: Array<string | number>,
): PlacementBreakdownRow[] {
  const rows = db
    .prepare(
      `SELECT
         s.placement_id AS placementId,
         COALESCE(p.title, 'Placement ' || s.placement_id) AS title,
         p.domain_id AS domainId,
         COALESCE(d.title, '') AS domainTitle,
         SUM(s.impressions) AS impressions,
         SUM(s.clicks) AS clicks,
         SUM(s.revenue) AS revenue
       FROM stats_daily s
       LEFT JOIN placements p ON p.placement_id = s.placement_id
       LEFT JOIN domains d ON d.domain_id = p.domain_id
       WHERE ${whereSql}
       GROUP BY s.placement_id
       ORDER BY revenue DESC, s.placement_id ASC`,
    )
    .all(...params) as Array<{
    placementId: number;
    title: string;
    domainId: number | null;
    domainTitle: string;
    impressions: number;
    clicks: number;
    revenue: number;
  }>;
  return rows.map((row) => ({
    placementId: Number(row.placementId),
    title: row.title,
    domainId: row.domainId === null ? null : Number(row.domainId),
    domainTitle: row.domainTitle,
    impressions: Number(row.impressions),
    clicks: Number(row.clicks),
    revenue: Number(row.revenue),
  }));
}

export function getCountryBreakdownRange(
  db: DatabaseSync,
  startDate: string,
  finishDate: string,
  limit = 10,
  domainId?: number,
): CountryBreakdownRow[] {
  const params: Array<string | number> = [startDate, finishDate];
  let domainSql = "";
  if (domainId !== undefined) {
    domainSql = " AND domain_id = ?";
    params.push(domainId);
  }
  params.push(limit);
  const rows = db
    .prepare(
      `SELECT
         country,
         SUM(impressions) AS impressions,
         SUM(clicks) AS clicks,
         SUM(revenue) AS revenue
       FROM stats_daily
       WHERE sub_id = '' AND country != '' AND date BETWEEN ? AND ?${domainSql}
       GROUP BY country
       ORDER BY revenue DESC, country ASC
       LIMIT ?`,
    )
    .all(...params) as Array<{
    country: string;
    impressions: number;
    clicks: number;
    revenue: number;
  }>;
  return rows.map((row) => ({
    country: row.country,
    impressions: Number(row.impressions),
    clicks: Number(row.clicks),
    revenue: Number(row.revenue),
  }));
}

export function getSubIdBreakdown(
  db: DatabaseSync,
  date: string,
  limit = 5,
): SubIdBreakdownRow[] {
  const rows = db
    .prepare(
      `SELECT
         s.sub_id AS subId,
         s.placement_id AS placementId,
         COALESCE(p.title, 'Placement ' || s.placement_id) AS placementTitle,
         SUM(s.impressions) AS impressions,
         SUM(s.clicks) AS clicks,
         SUM(s.revenue) AS revenue
       FROM stats_daily s
       LEFT JOIN placements p ON p.placement_id = s.placement_id
       WHERE s.date = ? AND s.country = '' AND s.sub_id != ''
       GROUP BY s.sub_id, s.placement_id
       ORDER BY revenue DESC, s.placement_id ASC
       LIMIT ?`,
    )
    .all(date, limit) as Array<{
    subId: string;
    placementId: number;
    placementTitle: string;
    impressions: number;
    clicks: number;
    revenue: number;
  }>;
  return rows.map((row) => ({
    subId: row.subId,
    placementId: Number(row.placementId),
    placementTitle: row.placementTitle,
    impressions: Number(row.impressions),
    clicks: Number(row.clicks),
    revenue: Number(row.revenue),
  }));
}

export interface SubIdRangeRow {
  subId: string;
  placementId: number;
  placementTitle: string;
  domainId: number | null;
  impressions: number;
  clicks: number;
  revenue: number;
}

/** Sub-id breakdown across a date range (all placements, no limit). */
export function getSubIdBreakdownRange(
  db: DatabaseSync,
  startDate: string,
  finishDate: string,
  domainId?: number,
): SubIdRangeRow[] {
  const params: Array<string | number> = [startDate, finishDate];
  let domainSql = "";
  if (domainId !== undefined) {
    domainSql = " AND s.domain_id = ?";
    params.push(domainId);
  }
  const rows = db
    .prepare(
      `SELECT
         s.sub_id AS subId,
         s.placement_id AS placementId,
         COALESCE(p.title, 'Placement ' || s.placement_id) AS placementTitle,
         COALESCE(p.domain_id, s.domain_id) AS domainId,
         SUM(s.impressions) AS impressions,
         SUM(s.clicks) AS clicks,
         SUM(s.revenue) AS revenue
       FROM stats_daily s
       LEFT JOIN placements p ON p.placement_id = s.placement_id
       WHERE s.date BETWEEN ? AND ? AND s.country = '' AND s.sub_id != ''${domainSql}
       GROUP BY s.sub_id, s.placement_id
       ORDER BY revenue DESC, s.placement_id ASC`,
    )
    .all(...params) as Array<{
    subId: string;
    placementId: number;
    placementTitle: string;
    domainId: number | null;
    impressions: number;
    clicks: number;
    revenue: number;
  }>;
  return rows.map((row) => ({
    subId: row.subId,
    placementId: Number(row.placementId),
    placementTitle: row.placementTitle,
    domainId: row.domainId === null ? null : Number(row.domainId),
    impressions: Number(row.impressions),
    clicks: Number(row.clicks),
    revenue: Number(row.revenue),
  }));
}

export interface DomainBreakdownRow {
  domainId: number | null;
  domainTitle: string;
  impressions: number;
  clicks: number;
  revenue: number;
}

/** Revenue/impressions per domain for a date range (uses stats_daily.domain_id). */
export function getDomainBreakdownRange(
  db: DatabaseSync,
  startDate: string,
  finishDate: string,
): DomainBreakdownRow[] {
  const rows = db
    .prepare(
      `SELECT
         s.domain_id AS domainId,
         CASE
           WHEN s.domain_id IS NULL THEN 'Tidak diketahui'
           ELSE COALESCE(d.title, 'Domain #' || s.domain_id)
         END AS domainTitle,
         SUM(s.impressions) AS impressions,
         SUM(s.clicks) AS clicks,
         SUM(s.revenue) AS revenue
       FROM stats_daily s
       LEFT JOIN domains d ON d.domain_id = s.domain_id
       WHERE s.sub_id = '' AND s.date BETWEEN ? AND ?
       GROUP BY s.domain_id
       ORDER BY revenue DESC, s.domain_id ASC`,
    )
    .all(startDate, finishDate) as Array<{
    domainId: number | null;
    domainTitle: string;
    impressions: number;
    clicks: number;
    revenue: number;
  }>;
  return rows.map((row) => ({
    domainId: row.domainId === null ? null : Number(row.domainId),
    domainTitle: row.domainTitle,
    impressions: Number(row.impressions),
    clicks: Number(row.clicks),
    revenue: Number(row.revenue),
  }));
}

export interface DailySeriesRow {
  date: string;
  impressions: number;
  clicks: number;
  revenue: number;
}

/** Daily canonical totals for a range, ascending by date (days without data are omitted). */
export function getDailySeries(
  db: DatabaseSync,
  startDate: string,
  finishDate: string,
  domainId?: number,
): DailySeriesRow[] {
  const params: Array<string | number> = [startDate, finishDate];
  let domainSql = "";
  if (domainId !== undefined) {
    domainSql = " AND domain_id = ?";
    params.push(domainId);
  }
  const rows = db
    .prepare(
      `SELECT
         date,
         SUM(impressions) AS impressions,
         SUM(clicks) AS clicks,
         SUM(revenue) AS revenue
       FROM stats_daily
       WHERE sub_id = '' AND date BETWEEN ? AND ?${domainSql}
       GROUP BY date
       ORDER BY date ASC`,
    )
    .all(...params) as Array<{
    date: string;
    impressions: number;
    clicks: number;
    revenue: number;
  }>;
  return rows.map((row) => ({
    date: row.date,
    impressions: Number(row.impressions),
    clicks: Number(row.clicks),
    revenue: Number(row.revenue),
  }));
}

export function listDomains(db: DatabaseSync): Array<{ id: number; title: string }> {
  const rows = db.prepare("SELECT domain_id, title FROM domains ORDER BY title").all() as Array<{
    domain_id: number;
    title: string;
  }>;
  return rows.map((row) => ({ id: Number(row.domain_id), title: row.title }));
}

// ---------------------------------------------------------------------------
// Row counts
// ---------------------------------------------------------------------------

export type CountableTable =
  | "domains"
  | "placements"
  | "smartlinks"
  | "stats_daily"
  | "api_call_log"
  | "alerts_sent"
  | "inventory_changes"
  | "ad_code_registry"
  | "deployments";

export function countRows(db: DatabaseSync, table: CountableTable): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

// ---------------------------------------------------------------------------
// API audit log
// ---------------------------------------------------------------------------

export interface ApiCallLogInput {
  url: string;
  method: string;
  status: number;
  attempt: number;
  fromCache: boolean;
  durationMs: number;
  ok: boolean;
  calledAt: string;
}

export function insertApiCallLog(db: DatabaseSync, log: ApiCallLogInput): void {
  db.prepare(
    `INSERT INTO api_call_log (url, method, status, attempt, from_cache, duration_ms, ok, called_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    log.url,
    log.method,
    log.status,
    log.attempt,
    log.fromCache ? 1 : 0,
    Math.round(log.durationMs),
    log.ok ? 1 : 0,
    log.calledAt,
  );
}

export function pruneApiCallLog(db: DatabaseSync, olderThanIso: string): number {
  const res = db.prepare("DELETE FROM api_call_log WHERE called_at < ?").run(olderThanIso);
  return Number(res.changes);
}

export function countApiCallErrorsSince(db: DatabaseSync, sinceIso: string): number {
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM api_call_log WHERE ok = 0 AND called_at >= ?")
    .get(sinceIso) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

// ---------------------------------------------------------------------------
// Inventory change history
// ---------------------------------------------------------------------------

export interface InventoryChangeRecord {
  kind: "new_domain" | "new_placement" | "removed_placement" | "new_smartlink";
  entityId: number;
  title?: string;
  details?: string;
}

export function recordInventoryChanges(
  db: DatabaseSync,
  detectedAt: string,
  changes: InventoryChangeRecord[],
): void {
  const stmt = db.prepare(
    `INSERT INTO inventory_changes (detected_at, kind, entity_id, title, details)
     VALUES (?, ?, ?, ?, ?)`,
  );
  for (const change of changes) {
    stmt.run(detectedAt, change.kind, change.entityId, change.title ?? null, change.details ?? null);
  }
}

export function listInventoryChanges(
  db: DatabaseSync,
  limit = 50,
): Array<{
  id: number;
  detectedAt: string;
  kind: string;
  entityId: number;
  title: string | null;
  details: string | null;
}> {
  const rows = db
    .prepare(
      `SELECT id, detected_at, kind, entity_id, title, details
       FROM inventory_changes ORDER BY id DESC LIMIT ?`,
    )
    .all(limit) as Array<{
    id: number;
    detected_at: string;
    kind: string;
    entity_id: number;
    title: string | null;
    details: string | null;
  }>;
  return rows.map((r) => ({
    id: Number(r.id),
    detectedAt: r.detected_at,
    kind: r.kind,
    entityId: Number(r.entity_id),
    title: r.title,
    details: r.details,
  }));
}

// ---------------------------------------------------------------------------
// Alert dedupe
// ---------------------------------------------------------------------------

export function getSentAlertKeys(db: DatabaseSync, keys: string[]): Set<string> {
  const sent = new Set<string>();
  const chunkSize = 400;
  for (let i = 0; i < keys.length; i += chunkSize) {
    const chunk = keys.slice(i, i + chunkSize);
    if (chunk.length === 0) continue;
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = db
      .prepare(`SELECT key FROM alerts_sent WHERE key IN (${placeholders})`)
      .all(...chunk) as Array<{ key: string }>;
    for (const row of rows) sent.add(row.key);
  }
  return sent;
}

export function markAlertsSent(
  db: DatabaseSync,
  alerts: Array<{ key: string; severity: string; message: string }>,
  sentAt: string,
): void {
  const stmt = db.prepare(
    `INSERT INTO alerts_sent (key, sent_at, severity, message)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       sent_at = excluded.sent_at,
       severity = excluded.severity,
       message = excluded.message`,
  );
  for (const alert of alerts) {
    stmt.run(alert.key, sentAt, alert.severity, alert.message);
  }
}

export function pruneAlertsSent(db: DatabaseSync, olderThanIso: string): number {
  const res = db.prepare("DELETE FROM alerts_sent WHERE sent_at < ?").run(olderThanIso);
  return Number(res.changes);
}

// ---------------------------------------------------------------------------
// Key/value settings (e.g. api_token_expires_at)
// ---------------------------------------------------------------------------

export function getKv(db: DatabaseSync, key: string): string | undefined {
  const row = db.prepare("SELECT value FROM kv_store WHERE key = ?").get(key) as
    | { value: string }
    | undefined;
  return row?.value;
}

export function setKv(db: DatabaseSync, key: string, value: string, updatedAt: string): void {
  db.prepare(
    `INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, value, updatedAt);
}

export function deleteKv(db: DatabaseSync, key: string): number {
  const res = db.prepare("DELETE FROM kv_store WHERE key = ?").run(key);
  return Number(res.changes);
}

export function listKv(
  db: DatabaseSync,
): Array<{ key: string; value: string; updatedAt: string }> {
  const rows = db.prepare("SELECT key, value, updated_at FROM kv_store ORDER BY key").all() as Array<{
    key: string;
    value: string;
    updated_at: string;
  }>;
  return rows.map((r) => ({ key: r.key, value: r.value, updatedAt: r.updated_at }));
}

// ---------------------------------------------------------------------------
// Job runs & leases (worker scheduler)
// ---------------------------------------------------------------------------

export interface JobRunRow {
  jobName: string;
  lastRunAt: string | null;
  lastStatus: string | null;
  lastError: string | null;
  lastDurationMs: number | null;
  updatedAt: string;
}

function mapJobRun(row: {
  job_name: string;
  last_run_at: string | null;
  last_status: string | null;
  last_error: string | null;
  last_duration_ms: number | null;
  updated_at: string;
}): JobRunRow {
  return {
    jobName: row.job_name,
    lastRunAt: row.last_run_at,
    lastStatus: row.last_status,
    lastError: row.last_error,
    lastDurationMs: row.last_duration_ms === null ? null : Number(row.last_duration_ms),
    updatedAt: row.updated_at,
  };
}

export function getJobRun(db: DatabaseSync, jobName: string): JobRunRow | undefined {
  const row = db
    .prepare(
      `SELECT job_name, last_run_at, last_status, last_error, last_duration_ms, updated_at
       FROM job_runs WHERE job_name = ?`,
    )
    .get(jobName) as
    | {
        job_name: string;
        last_run_at: string | null;
        last_status: string | null;
        last_error: string | null;
        last_duration_ms: number | null;
        updated_at: string;
      }
    | undefined;
  return row ? mapJobRun(row) : undefined;
}

export function listJobRuns(db: DatabaseSync): JobRunRow[] {
  const rows = db
    .prepare(
      `SELECT job_name, last_run_at, last_status, last_error, last_duration_ms, updated_at
       FROM job_runs ORDER BY job_name`,
    )
    .all() as Array<{
    job_name: string;
    last_run_at: string | null;
    last_status: string | null;
    last_error: string | null;
    last_duration_ms: number | null;
    updated_at: string;
  }>;
  return rows.map(mapJobRun);
}

export function recordJobSuccess(
  db: DatabaseSync,
  input: { jobName: string; runAt: string; durationMs: number },
): void {
  db.prepare(
    `INSERT INTO job_runs (job_name, last_run_at, last_status, last_error, last_duration_ms, updated_at)
     VALUES (?, ?, 'success', NULL, ?, ?)
     ON CONFLICT(job_name) DO UPDATE SET
       last_run_at = excluded.last_run_at,
       last_status = 'success',
       last_error = NULL,
       last_duration_ms = excluded.last_duration_ms,
       updated_at = excluded.updated_at`,
  ).run(input.jobName, input.runAt, Math.round(input.durationMs), input.runAt);
}

/** Records failure without moving last_run_at (so the job stays due for retry). */
export function recordJobFailure(
  db: DatabaseSync,
  input: { jobName: string; error: string; updatedAt: string },
): void {
  db.prepare(
    `INSERT INTO job_runs (job_name, last_run_at, last_status, last_error, last_duration_ms, updated_at)
     VALUES (?, NULL, 'error', ?, NULL, ?)
     ON CONFLICT(job_name) DO UPDATE SET
       last_status = 'error',
       last_error = excluded.last_error,
       updated_at = excluded.updated_at`,
  ).run(input.jobName, input.error, input.updatedAt);
}

/**
 * Tries to acquire a lease for a job. Succeeds when no lock exists, the lock
 * has expired, or the same owner already holds it.
 */
export function acquireJobLease(
  db: DatabaseSync,
  input: { jobName: string; owner: string; nowIso: string; expiresAtIso: string },
): boolean {
  const res = db
    .prepare(
      `INSERT INTO job_locks (job_name, owner, acquired_at, expires_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(job_name) DO UPDATE SET
         owner = excluded.owner,
         acquired_at = excluded.acquired_at,
         expires_at = excluded.expires_at
       WHERE job_locks.expires_at <= ? OR job_locks.owner = ?`,
    )
    .run(input.jobName, input.owner, input.nowIso, input.expiresAtIso, input.nowIso, input.owner);
  return Number(res.changes) > 0;
}

export function releaseJobLease(db: DatabaseSync, jobName: string, owner: string): void {
  db.prepare("DELETE FROM job_locks WHERE job_name = ? AND owner = ?").run(jobName, owner);
}

// ---------------------------------------------------------------------------
// Phase 2: ad code registry mirror & deployment verification history
// ---------------------------------------------------------------------------

export interface AdCodeRegistryInput {
  placementId: number;
  filePath: string;
  sha256: string;
  snippetBytes: number;
}

export interface AdCodeRegistryRow extends AdCodeRegistryInput {
  syncedAt: string;
}

/** Replaces the DB mirror of the file-based registry (`ads/registry/adsterra`). */
export function syncAdCodeRegistry(
  db: DatabaseSync,
  entries: AdCodeRegistryInput[],
  syncedAt: string,
): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec("DELETE FROM ad_code_registry");
    const stmt = db.prepare(
      `INSERT INTO ad_code_registry (placement_id, file_path, sha256, snippet_bytes, synced_at)
       VALUES (?, ?, ?, ?, ?)`,
    );
    for (const entry of entries) {
      stmt.run(entry.placementId, entry.filePath, entry.sha256, entry.snippetBytes, syncedAt);
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function listAdCodeRegistry(db: DatabaseSync): AdCodeRegistryRow[] {
  const rows = db
    .prepare(
      `SELECT placement_id, file_path, sha256, snippet_bytes, synced_at
       FROM ad_code_registry ORDER BY placement_id`,
    )
    .all() as Array<{
    placement_id: number;
    file_path: string;
    sha256: string;
    snippet_bytes: number;
    synced_at: string;
  }>;
  return rows.map((r) => ({
    placementId: Number(r.placement_id),
    filePath: r.file_path,
    sha256: r.sha256,
    snippetBytes: Number(r.snippet_bytes),
    syncedAt: r.synced_at,
  }));
}

export interface DeploymentInput {
  siteDomain: string;
  targetUrl: string;
  checkedAt: string;
  ok: boolean;
  pagesChecked: number;
  placementsExpected: number;
  placementsFound: number;
  issues: string[];
  details?: unknown;
}

export interface DeploymentRecord {
  id: number;
  siteDomain: string;
  targetUrl: string;
  checkedAt: string;
  status: "passed" | "failed";
  ok: boolean;
  pagesChecked: number;
  placementsExpected: number;
  placementsFound: number;
  issues: string[];
  details: unknown;
}

export function insertDeployment(db: DatabaseSync, input: DeploymentInput): number {
  const res = db
    .prepare(
      `INSERT INTO deployments (
         site_domain, target_url, checked_at, status, pages_checked,
         placements_expected, placements_found, issues_json, details_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.siteDomain,
      input.targetUrl,
      input.checkedAt,
      input.ok ? "passed" : "failed",
      input.pagesChecked,
      input.placementsExpected,
      input.placementsFound,
      JSON.stringify(input.issues),
      input.details === undefined ? null : JSON.stringify(input.details),
    );
  return Number(res.lastInsertRowid);
}

function mapDeployment(row: {
  id: number;
  site_domain: string;
  target_url: string;
  checked_at: string;
  status: string;
  pages_checked: number;
  placements_expected: number;
  placements_found: number;
  issues_json: string;
  details_json: string | null;
}): DeploymentRecord {
  let issues: string[] = [];
  try {
    const parsed = JSON.parse(row.issues_json) as unknown;
    if (Array.isArray(parsed)) issues = parsed.map((item) => String(item));
  } catch {
    issues = [];
  }
  let details: unknown = null;
  if (row.details_json) {
    try {
      details = JSON.parse(row.details_json) as unknown;
    } catch {
      details = null;
    }
  }
  return {
    id: Number(row.id),
    siteDomain: row.site_domain,
    targetUrl: row.target_url,
    checkedAt: row.checked_at,
    status: row.status === "passed" ? "passed" : "failed",
    ok: row.status === "passed",
    pagesChecked: Number(row.pages_checked),
    placementsExpected: Number(row.placements_expected),
    placementsFound: Number(row.placements_found),
    issues,
    details,
  };
}

const DEPLOYMENT_COLUMNS = `id, site_domain, target_url, checked_at, status, pages_checked,
  placements_expected, placements_found, issues_json, details_json`;

export function getLatestDeployment(
  db: DatabaseSync,
  domain: string,
): DeploymentRecord | undefined {
  const row = db
    .prepare(
      `SELECT ${DEPLOYMENT_COLUMNS} FROM deployments
       WHERE site_domain = ? ORDER BY checked_at DESC, id DESC LIMIT 1`,
    )
    .get(domain) as Parameters<typeof mapDeployment>[0] | undefined;
  return row ? mapDeployment(row) : undefined;
}

export function listDeployments(
  db: DatabaseSync,
  opts: { limit?: number; domain?: string } = {},
): DeploymentRecord[] {
  const limit = opts.limit ?? 50;
  const rows = (
    opts.domain
      ? db
          .prepare(
            `SELECT ${DEPLOYMENT_COLUMNS} FROM deployments
             WHERE site_domain = ? ORDER BY checked_at DESC, id DESC LIMIT ?`,
          )
          .all(opts.domain, limit)
      : db
          .prepare(
            `SELECT ${DEPLOYMENT_COLUMNS} FROM deployments
             ORDER BY checked_at DESC, id DESC LIMIT ?`,
          )
          .all(limit)
  ) as Array<Parameters<typeof mapDeployment>[0]>;
  return rows.map(mapDeployment);
}
