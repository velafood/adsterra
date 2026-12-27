import type { AppConfig } from "../config.js";
import { assertLiveReady } from "../config.js";
import { AdsterraClient, type RequestLog } from "./client.js";
import { FetchTransport, FixtureTransport } from "./transport.js";

export function createAdsterraClient(
  config: AppConfig,
  opts: { onRequest?: (log: RequestLog) => void } = {},
): AdsterraClient {
  assertLiveReady(config);
  const transport =
    config.transport === "fixture"
      ? new FixtureTransport(config.fixturesDir)
      : new FetchTransport();
  return new AdsterraClient({
    apiKey: config.transport === "live" ? config.apiKey : undefined,
    baseUrl: config.baseUrl,
    transport,
    requestsPerMinute: config.requestsPerMinute,
    maxConcurrentStats: config.maxConcurrentStats,
    cacheTtlMs: config.cacheTtlMs,
    onRequest: opts.onRequest,
  });
}
