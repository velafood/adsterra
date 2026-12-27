import { AdsterraApiError, AdsterraConfigError, AdsterraResponseError } from "./errors.js";
import {
  Semaphore,
  SlidingWindowLimiter,
  TtlCache,
  defaultSleep,
  type Now,
  type Sleep,
} from "./limiter.js";
import type { Transport, TransportResponse } from "./transport.js";
import {
  apiErrorBodySchema,
  domainPlacementSchema,
  domainPlacementsResponseSchema,
  domainSchema,
  domainsResponseSchema,
  FORMATS,
  GROUP_BY_VALUES,
  placementSchema,
  placementsResponseSchema,
  smartLinkSchema,
  smartLinksResponseSchema,
  statsResponseSchema,
  type Domain,
  type DomainPlacement,
  type GroupBy,
  type Placement,
  type ResponseFormat,
  type SmartLink,
  type SmartLinksParams,
  type StatsParams,
  type StatsResponse,
} from "./types.js";
import { diffDays, isValidDateString } from "../util/dates.js";
import type { z } from "zod";

export const DEFAULT_BASE_URL = "https://api3.adsterratools.com/publisher";
export const DEFAULT_REQUESTS_PER_MINUTE = 1200;
export const DEFAULT_MAX_CONCURRENT_STATS = 5;
export const DEFAULT_CACHE_TTL_MS = 60_000;
export const DEFAULT_MAX_RETRIES = 3;
export const DEFAULT_RETRY_BASE_DELAY_MS = 500;
const MAX_RETRY_DELAY_MS = 30_000;
const MIN_STATS_DATE = "2016-12-17";
const MAX_STATS_RANGE_DAYS = 366;
const MAX_PLACEMENT_IDS = 499;

export interface RequestLog {
  url: string;
  method: string;
  attempt: number;
  status: number;
  fromCache: boolean;
  durationMs: number;
}

export interface AdsterraClientOptions {
  /** Required for live calls; sent as the X-API-Key header. */
  apiKey?: string;
  baseUrl?: string;
  transport: Transport;
  requestsPerMinute?: number;
  maxConcurrentStats?: number;
  cacheTtlMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  now?: Now;
  sleep?: Sleep;
  onRequest?: (log: RequestLog) => void;
}

type QueryValue = string | number | Array<string | number> | undefined;

/**
 * Typed client for the Adsterra Publisher API v3.
 * Docs: https://docs.adsterratools.com/public/v3/publishers-api
 */
export class AdsterraClient {
  private readonly apiKey?: string;
  private readonly baseUrl: string;
  private readonly transport: Transport;
  private readonly limiter: SlidingWindowLimiter;
  private readonly statsSemaphore: Semaphore;
  private readonly cache: TtlCache<string>;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly now: Now;
  private readonly sleep: Sleep;
  private readonly onRequest?: (log: RequestLog) => void;

  constructor(options: AdsterraClientOptions) {
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.transport = options.transport;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? defaultSleep;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
    this.onRequest = options.onRequest;

    this.limiter = new SlidingWindowLimiter(
      options.requestsPerMinute ?? DEFAULT_REQUESTS_PER_MINUTE,
      60_000,
      this.now,
      this.sleep,
    );
    this.statsSemaphore = new Semaphore(options.maxConcurrentStats ?? DEFAULT_MAX_CONCURRENT_STATS);
    this.cache = new TtlCache<string>(options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS, this.now);
  }

  /** GET /domains.json — websites added to the publisher account. */
  async getDomains(): Promise<Domain[]> {
    const schema = domainsResponseSchema;
    const data = await this.requestJson("/domains.json", schema);
    return data.items.map((item) => domainSchema.parse(item));
  }

  /** GET /domain/{domain_id}/placements.json — placements for one domain. */
  async getDomainPlacements(domainId: number): Promise<DomainPlacement[]> {
    assertPositiveInt(domainId, "domainId");
    const schema = domainPlacementsResponseSchema;
    const data = await this.requestJson(`/domain/${domainId}/placements.json`, schema);
    return data.items.map((item) => domainPlacementSchema.parse(item));
  }

  /** GET /placements.json — all placements across all domains. */
  async getPlacements(): Promise<Placement[]> {
    const schema = placementsResponseSchema;
    const data = await this.requestJson("/placements.json", schema);
    return data.items.map((item) => placementSchema.parse(item));
  }

  /** GET /smart-links.json — SmartLinks (response is normalized from data.items). */
  async getSmartLinks(params: SmartLinksParams = {}): Promise<SmartLink[]> {
    const query: Record<string, QueryValue> = {
      status: params.status,
      traffic_type: params.trafficType,
    };
    const schema = smartLinksResponseSchema;
    const data = await this.requestJson("/smart-links.json", schema, query);
    return data.data.items.map((item) => smartLinkSchema.parse(item));
  }

  /** GET /stats.json — impressions, clicks, CTR, CPM, revenue. */
  async getStats(params: StatsParams): Promise<StatsResponse> {
    validateStatsParams(params);
    const query: Record<string, QueryValue> = {
      start_date: params.startDate,
      finish_date: params.finishDate,
      "group_by[]": params.groupBy,
      domain: params.domain,
      "placement_ids[]": params.placementIds,
      country: params.country,
      placement: params.placement,
    };
    return this.requestJson("/stats.json", statsResponseSchema, query, { stats: true });
  }

  /** Low-level GET that also supports xml/csv response bodies. */
  async getRaw(
    path: string,
    opts: { format?: ResponseFormat; query?: Record<string, QueryValue> } = {},
  ): Promise<string> {
    const format = opts.format ?? "json";
    if (!FORMATS.includes(format)) throw new AdsterraConfigError(`Unsupported format: ${format}`);
    const normalized = path.startsWith("/") ? path : `/${path}`;
    const separator = normalized.lastIndexOf(".");
    const basePath = separator > normalized.lastIndexOf("/") ? normalized.slice(0, separator) : normalized;
    const url = this.buildUrl(`${basePath}.${format}`, opts.query ?? {});
    return this.execute(url, { stats: basePath === "/stats" });
  }

  private async requestJson<T>(
    path: string,
    schema: z.ZodType<T>,
    query: Record<string, QueryValue> = {},
    opts: { stats?: boolean } = {},
  ): Promise<T> {
    const url = this.buildUrl(path, query);
    let body = this.cache.get(url);
    let fromCache = true;
    if (body === undefined) {
      fromCache = false;
      const raw = await this.execute(url, { stats: opts.stats ?? false });
      const parsed = parseJsonBody(raw, url);
      const validated = schema.safeParse(parsed);
      if (!validated.success) {
        throw new AdsterraResponseError(`Unexpected response shape from ${url}`, {
          url,
          details: validated.error.issues,
        });
      }
      body = raw;
      this.cache.set(url, body);
    }
    if (fromCache) {
      this.onRequest?.({
        url,
        method: "GET",
        attempt: 0,
        status: 200,
        fromCache: true,
        durationMs: 0,
      });
    }
    return schema.parse(parseJsonBody(body, url));
  }

  private buildUrl(path: string, query: Record<string, QueryValue>): string {
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        for (const item of value) url.searchParams.append(key, String(item));
      } else {
        url.searchParams.set(key, String(value));
      }
    }
    return url.toString();
  }

  private async execute(url: string, opts: { stats: boolean }): Promise<string> {
    const run = async (): Promise<string> => {
      for (let attempt = 1; ; attempt += 1) {
        await this.limiter.acquire();
        const startedAt = this.now();
        let res: TransportResponse;
        try {
          res = await this.transport.request({
            url,
            method: "GET",
            headers: this.headers(),
          });
        } catch (err) {
          if (attempt <= this.maxRetries) {
            await this.sleep(this.backoffMs(attempt));
            continue;
          }
          throw err;
        }
        this.onRequest?.({
          url,
          method: "GET",
          attempt,
          status: res.status,
          fromCache: false,
          durationMs: Math.max(0, this.now() - startedAt),
        });
        if (res.status >= 200 && res.status < 300) return res.body;

        const retryable = res.status === 429 || res.status >= 500;
        if (retryable && attempt <= this.maxRetries) {
          const retryAfterMs = parseRetryAfterMs(res);
          const delay = retryAfterMs ?? this.backoffMs(attempt);
          await this.sleep(Math.min(delay, MAX_RETRY_DELAY_MS));
          continue;
        }
        throw this.apiError(res, url);
      }
    };

    if (opts.stats) return this.statsSemaphore.run(run);
    return run();
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (this.apiKey) headers["X-API-Key"] = this.apiKey;
    return headers;
  }

  private backoffMs(attempt: number): number {
    return this.retryBaseDelayMs * 2 ** (attempt - 1);
  }

  private apiError(res: TransportResponse, url: string): AdsterraApiError {
    const parsed = apiErrorBodySchema.safeParse(tryParseJson(res.body));
    const code = parsed.success && parsed.data.code !== undefined ? parsed.data.code : res.status;
    const message =
      (parsed.success ? parsed.data.message : undefined) ?? `HTTP ${res.status}`;
    return new AdsterraApiError(message, {
      status: res.status,
      code,
      details: parsed.success ? parsed.data.data : res.body.slice(0, 500),
      url,
    });
  }
}

function validateStatsParams(params: StatsParams): void {
  const { startDate, finishDate, groupBy, placementIds, placement } = params;
  if (!isValidDateString(startDate)) {
    throw new AdsterraConfigError(`start_date must be YYYY-MM-DD, got: ${startDate}`);
  }
  if (!isValidDateString(finishDate)) {
    throw new AdsterraConfigError(`finish_date must be YYYY-MM-DD, got: ${finishDate}`);
  }
  if (startDate < MIN_STATS_DATE) {
    throw new AdsterraConfigError(`start_date must be on or after ${MIN_STATS_DATE}`);
  }
  if (startDate > finishDate) {
    throw new AdsterraConfigError("start_date must be before or equal to finish_date");
  }
  if (diffDays(startDate, finishDate) + 1 > MAX_STATS_RANGE_DAYS) {
    throw new AdsterraConfigError(`Date range cannot exceed ${MAX_STATS_RANGE_DAYS} days`);
  }
  if (!Array.isArray(groupBy) || groupBy.length < 1 || groupBy.length > 3) {
    throw new AdsterraConfigError("group_by must contain 1 to 3 dimensions");
  }
  if (new Set(groupBy).size !== groupBy.length) {
    throw new AdsterraConfigError("group_by values must be unique");
  }
  for (const value of groupBy) {
    if (!GROUP_BY_VALUES.includes(value as GroupBy)) {
      throw new AdsterraConfigError(`Unsupported group_by value: ${String(value)}`);
    }
  }
  if (placement !== undefined && placementIds !== undefined) {
    throw new AdsterraConfigError("placement and placementIds cannot be used together");
  }
  if (placementIds !== undefined && placementIds.length > MAX_PLACEMENT_IDS) {
    throw new AdsterraConfigError(`placementIds count must be <= ${MAX_PLACEMENT_IDS}`);
  }
}

function assertPositiveInt(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new AdsterraConfigError(`${name} must be a positive integer, got: ${String(value)}`);
  }
}

function tryParseJson(body: string): unknown {
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return undefined;
  }
}

function parseJsonBody(body: string, url: string): unknown {
  try {
    return JSON.parse(body) as unknown;
  } catch (err) {
    throw new AdsterraResponseError(`Response from ${url} is not valid JSON`, {
      url,
      details: err instanceof Error ? err.message : String(err),
    });
  }
}

function parseRetryAfterMs(res: TransportResponse): number | undefined {
  for (const [key, value] of Object.entries(res.headers)) {
    if (key.toLowerCase() !== "retry-after") continue;
    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  }
  return undefined;
}
