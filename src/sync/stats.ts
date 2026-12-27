import type { DatabaseSync } from "node:sqlite";
import type { AdsterraClient } from "../adsterra/client.js";
import { AdsterraConfigError, AdsterraResponseError } from "../adsterra/errors.js";
import type { GroupBy, StatsItem } from "../adsterra/types.js";
import { withTransaction } from "../db/database.js";
import { upsertStatsRows, type StatsRowInput } from "../db/repository.js";
import { addDays, isValidDateString, minDate, todayUtc } from "../util/dates.js";

const API_MAX_RANGE_DAYS = 366;

export interface SyncStatsOptions {
  /** YYYY-MM-DD (UTC). Defaults to finishDate - (lookbackDays - 1). */
  startDate?: string;
  /** YYYY-MM-DD (UTC). Defaults to today (UTC). */
  finishDate?: string;
  /** Window length in days when startDate is omitted. Default 7 (includes finishDate). */
  lookbackDays?: number;
  placementIds?: number[];
  country?: string;
  now?: Date;
}

export interface StatsSyncResult {
  startDate: string;
  finishDate: string;
  chunks: number;
  fetched: number;
  upserted: number;
  sourceUpdateTime?: string;
}

type StatsClient = Pick<AdsterraClient, "getStats">;

interface SyncSpec {
  groupBy: GroupBy[];
  normalize: (item: StatsItem) => StatsRowInput;
}

/**
 * Fetches canonical stats grouped by [date, placement, country] and upserts
 * them into `stats_daily` (sub_id = ''). Ranges longer than 366 days are split
 * into multiple chunks (the API limit per request). Re-running is idempotent.
 */
export async function syncStats(
  client: StatsClient,
  db: DatabaseSync,
  opts: SyncStatsOptions = {},
): Promise<StatsSyncResult> {
  return syncStatsWindow(client, db, opts, {
    groupBy: ["date", "placement", "country"],
    normalize: normalizeCanonicalItem,
  });
}

/**
 * Fetches SmartLink sub-id stats grouped by [date, placement, placement_sub_id]
 * and upserts them into `stats_daily` with country = '' and sub_id set.
 * Canonical queries (sub_id = '') are not affected.
 */
export async function syncSubIdStats(
  client: StatsClient,
  db: DatabaseSync,
  opts: SyncStatsOptions = {},
): Promise<StatsSyncResult> {
  return syncStatsWindow(client, db, opts, {
    groupBy: ["date", "placement", "placement_sub_id"],
    normalize: normalizeSubIdItem,
  });
}

async function syncStatsWindow(
  client: StatsClient,
  db: DatabaseSync,
  opts: SyncStatsOptions,
  spec: SyncSpec,
): Promise<StatsSyncResult> {
  const now = opts.now ?? new Date();
  const finishDate = opts.finishDate ?? todayUtc(now);
  if (!isValidDateString(finishDate)) {
    throw new AdsterraConfigError(`finishDate must be YYYY-MM-DD, got: ${finishDate}`);
  }
  const lookbackDays = opts.lookbackDays ?? 7;
  if (!Number.isInteger(lookbackDays) || lookbackDays < 1) {
    throw new AdsterraConfigError(`lookbackDays must be a positive integer, got: ${lookbackDays}`);
  }
  const startDate = opts.startDate ?? addDays(finishDate, -(lookbackDays - 1));
  if (!isValidDateString(startDate)) {
    throw new AdsterraConfigError(`startDate must be YYYY-MM-DD, got: ${startDate}`);
  }
  if (startDate > finishDate) {
    throw new AdsterraConfigError(`startDate (${startDate}) must be <= finishDate (${finishDate})`);
  }

  const result: StatsSyncResult = {
    startDate,
    finishDate,
    chunks: 0,
    fetched: 0,
    upserted: 0,
  };

  let chunkStart = startDate;
  while (chunkStart <= finishDate) {
    const chunkEnd = minDate(addDays(chunkStart, API_MAX_RANGE_DAYS - 1), finishDate);
    const res = await client.getStats({
      startDate: chunkStart,
      finishDate: chunkEnd,
      groupBy: spec.groupBy,
      placementIds: opts.placementIds,
      country: opts.country,
    });

    const rows = res.items.map((item) => spec.normalize(item));
    const ingestedAt = new Date().toISOString();
    withTransaction(db, () => {
      upsertStatsRows(db, rows, {
        ingestedAt,
        sourceUpdateTime: res.dbLastUpdateTime,
      });
    });

    result.chunks += 1;
    result.fetched += res.items.length;
    result.upserted += rows.length;
    if (res.dbLastUpdateTime) result.sourceUpdateTime = res.dbLastUpdateTime;
    chunkStart = addDays(chunkEnd, 1);
  }
  return result;
}

function normalizeCanonicalItem(item: StatsItem): StatsRowInput {
  const { date, placementId } = requireDateAndPlacement(item);
  return {
    date,
    placementId,
    country: (item.country ?? "").toUpperCase(),
    subId: "",
    domainId: null,
    impressions: item.impression,
    clicks: item.clicks,
    ctr: item.ctr,
    cpm: item.cpm,
    revenue: item.revenue,
  };
}

function normalizeSubIdItem(item: StatsItem): StatsRowInput {
  const { date, placementId } = requireDateAndPlacement(item);
  const subId = item.placement_sub_id?.trim() || "-";
  return {
    date,
    placementId,
    country: "",
    subId,
    domainId: null,
    impressions: item.impression,
    clicks: item.clicks,
    ctr: item.ctr,
    cpm: item.cpm,
    revenue: item.revenue,
  };
}

function requireDateAndPlacement(item: StatsItem): { date: string; placementId: number } {
  const date = item.date;
  if (!date || !isValidDateString(date)) {
    throw new AdsterraResponseError(`Stats row is missing a valid date: ${JSON.stringify(item)}`, {
      details: item,
    });
  }
  const placementId = Number(item.placement);
  if (!Number.isInteger(placementId) || placementId < 1) {
    throw new AdsterraResponseError(
      `Stats row is missing a valid placement id: ${JSON.stringify(item)}`,
      { details: item },
    );
  }
  return { date, placementId };
}
