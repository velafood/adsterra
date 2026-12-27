import path from "node:path";
import { AdsterraClient, type AdsterraClientOptions } from "../src/adsterra/client.js";
import type { StatsItem, StatsResponse } from "../src/adsterra/types.js";
import {
  FixtureTransport,
  type Transport,
  type TransportRequest,
  type TransportResponse,
} from "../src/adsterra/transport.js";

export interface MockReply {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
  error?: Error;
  delayMs?: number;
}

/** In-memory transport for deterministic client tests (tracks concurrency too). */
export class MockTransport implements Transport {
  readonly requests: TransportRequest[] = [];
  inFlight = 0;
  peakInFlight = 0;

  constructor(private readonly handler: (req: TransportRequest, index: number) => MockReply) {}

  async request(req: TransportRequest): Promise<TransportResponse> {
    const index = this.requests.length;
    this.requests.push(req);
    this.inFlight += 1;
    this.peakInFlight = Math.max(this.peakInFlight, this.inFlight);
    try {
      const reply = this.handler(req, index);
      if (reply.delayMs) await new Promise((resolve) => setTimeout(resolve, reply.delayMs));
      if (reply.error) throw reply.error;
      const body =
        typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body ?? {});
      return { status: reply.status ?? 200, headers: reply.headers ?? {}, body };
    } finally {
      this.inFlight -= 1;
    }
  }
}

export const FIXTURES_DIR = path.resolve("fixtures");

export function fixtureClient(overrides: Partial<AdsterraClientOptions> = {}): AdsterraClient {
  return new AdsterraClient({
    transport: new FixtureTransport(FIXTURES_DIR),
    cacheTtlMs: 0,
    ...overrides,
  });
}

export const DOMAINS_RESPONSE = {
  items: [
    { id: 11104450, title: "example-tech.com" },
    { id: 11561045, title: "example-life.com" },
  ],
  itemCount: 2,
};

export function statsResponse(items: StatsItem[] = []): StatsResponse {
  return {
    items,
    itemCount: items.length,
    dbLastUpdateTime: "2026-12-27 05:00:00",
    dbDateTime: "2026-12-27 05:00:05",
  };
}
