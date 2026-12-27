import { describe, expect, it } from "vitest";
import { AdsterraClient, type AdsterraClientOptions } from "../src/adsterra/client.js";
import {
  AdsterraApiError,
  AdsterraConfigError,
  AdsterraResponseError,
} from "../src/adsterra/errors.js";
import type { GroupBy, StatsParams } from "../src/adsterra/types.js";
import { DOMAINS_RESPONSE, MockTransport, fixtureClient, statsResponse } from "./helpers.js";

function clientWith(
  transport: MockTransport,
  overrides: Partial<AdsterraClientOptions> = {},
): AdsterraClient {
  return new AdsterraClient({ transport, apiKey: "test-token", ...overrides });
}

describe("AdsterraClient — endpoints and URLs", () => {
  it("calls GET /domains.json with the X-API-Key header", async () => {
    const transport = new MockTransport(() => ({ body: DOMAINS_RESPONSE }));
    const domains = await clientWith(transport).getDomains();

    expect(domains).toEqual(DOMAINS_RESPONSE.items);
    expect(transport.requests).toHaveLength(1);
    expect(transport.requests[0]!.method).toBe("GET");
    expect(transport.requests[0]!.url).toBe(
      "https://api3.adsterratools.com/publisher/domains.json",
    );
    expect(transport.requests[0]!.headers["X-API-Key"]).toBe("test-token");
  });

  it("calls /domain/{id}/placements.json and validates the id locally", async () => {
    const transport = new MockTransport(() => ({
      body: {
        items: [{ id: 34895644, title: "Popunder_1", alias: "Popunder_1" }],
        itemCount: 1,
      },
    }));
    const client = clientWith(transport);
    const placements = await client.getDomainPlacements(11104450);

    expect(placements).toHaveLength(1);
    expect(transport.requests[0]!.url).toBe(
      "https://api3.adsterratools.com/publisher/domain/11104450/placements.json",
    );

    await expect(client.getDomainPlacements(0)).rejects.toBeInstanceOf(AdsterraConfigError);
    await expect(client.getDomainPlacements(1.5)).rejects.toBeInstanceOf(AdsterraConfigError);
    expect(transport.requests).toHaveLength(1);
  });

  it("calls /placements.json", async () => {
    const transport = new MockTransport(() => ({
      body: {
        items: [
          {
            id: 15928739,
            domain_id: 123455,
            title: "Popunder_1",
            alias: "Popunder_1",
            direct_url: "https://example.com/x",
          },
        ],
        itemCount: 1,
      },
    }));
    const placements = await clientWith(transport).getPlacements();

    expect(placements[0]!.domain_id).toBe(123455);
    expect(transport.requests[0]!.url).toBe(
      "https://api3.adsterratools.com/publisher/placements.json",
    );
  });

  it("normalizes SmartLinks from data.items and serializes filters", async () => {
    const transport = new MockTransport(() => ({
      body: {
        data: {
          items: [
            {
              id: 16440365,
              title: "SmartLink_1",
              alias: "SmartLink_1",
              url: "https://example.com/sl",
              traffic_type: "Mainstream",
              status: "Active",
            },
          ],
        },
      },
    }));
    const links = await clientWith(transport).getSmartLinks({ status: 3, trafficType: 1 });

    expect(links).toHaveLength(1);
    expect(links[0]!.id).toBe(16440365);
    const url = new URL(transport.requests[0]!.url);
    expect(url.pathname).toBe("/publisher/smart-links.json");
    expect(url.searchParams.get("status")).toBe("3");
    expect(url.searchParams.get("traffic_type")).toBe("1");
  });

  it("serializes /stats.json query parameters (group_by[], placement_ids[])", async () => {
    const transport = new MockTransport(() => ({ body: statsResponse([]) }));
    await clientWith(transport).getStats({
      startDate: "2026-12-01",
      finishDate: "2026-12-26",
      groupBy: ["date", "placement", "country"],
      placementIds: [34895644, 34845646],
      country: "US",
    });

    const url = new URL(transport.requests[0]!.url);
    expect(url.pathname).toBe("/publisher/stats.json");
    expect(url.searchParams.get("start_date")).toBe("2026-12-01");
    expect(url.searchParams.get("finish_date")).toBe("2026-12-26");
    expect(url.searchParams.getAll("group_by[]")).toEqual(["date", "placement", "country"]);
    expect(url.searchParams.getAll("placement_ids[]")).toEqual(["34895644", "34845646"]);
    expect(url.searchParams.get("country")).toBe("US");
    expect(url.searchParams.has("domain")).toBe(false);
    expect(url.searchParams.has("placement")).toBe(false);
  });

  it("supports xml/csv via getRaw", async () => {
    const transport = new MockTransport(() => ({ body: "id,title\n1,example.com\n" }));
    const csv = await clientWith(transport).getRaw("/domains", { format: "csv" });

    expect(csv).toContain("example.com");
    expect(transport.requests[0]!.url).toBe(
      "https://api3.adsterratools.com/publisher/domains.csv",
    );
  });
});

describe("AdsterraClient — stats parameter validation", () => {
  const valid: StatsParams = {
    startDate: "2026-12-01",
    finishDate: "2026-12-26",
    groupBy: ["date"] satisfies GroupBy[],
  };

  function rejectingClient(): { client: AdsterraClient; transport: MockTransport } {
    const transport = new MockTransport(() => ({ body: statsResponse([]) }));
    return { client: clientWith(transport), transport };
  }

  it("rejects more than 3 or duplicate group_by dimensions", async () => {
    const { client, transport } = rejectingClient();

    await expect(
      client.getStats({
        ...valid,
        groupBy: ["date", "domain", "placement", "country"],
      }),
    ).rejects.toBeInstanceOf(AdsterraConfigError);
    await expect(
      client.getStats({ ...valid, groupBy: ["date", "date"] }),
    ).rejects.toBeInstanceOf(AdsterraConfigError);
    await expect(client.getStats({ ...valid, groupBy: [] })).rejects.toBeInstanceOf(
      AdsterraConfigError,
    );
    expect(transport.requests).toHaveLength(0);
  });

  it("rejects invalid, reversed, or too-wide date ranges", async () => {
    const { client } = rejectingClient();

    await expect(
      client.getStats({ ...valid, startDate: "2026-02-30" }),
    ).rejects.toBeInstanceOf(AdsterraConfigError);
    await expect(
      client.getStats({ ...valid, startDate: "2026-12-27", finishDate: "2026-12-26" }),
    ).rejects.toBeInstanceOf(AdsterraConfigError);
    await expect(
      client.getStats({ ...valid, startDate: "2016-12-16", finishDate: "2016-12-20" }),
    ).rejects.toBeInstanceOf(AdsterraConfigError);
    // 2025-01-01..2026-01-02 is 367 inclusive days (> 366).
    await expect(
      client.getStats({ ...valid, startDate: "2025-01-01", finishDate: "2026-01-02" }),
    ).rejects.toBeInstanceOf(AdsterraConfigError);
  });

  it("accepts exactly 366 inclusive days", async () => {
    const { client } = rejectingClient();
    await expect(
      client.getStats({ ...valid, startDate: "2025-01-01", finishDate: "2026-01-01" }),
    ).resolves.toBeDefined();
  });

  it("rejects placement + placementIds together and > 499 placement ids", async () => {
    const { client } = rejectingClient();

    await expect(
      client.getStats({ ...valid, placement: 1, placementIds: [2] }),
    ).rejects.toBeInstanceOf(AdsterraConfigError);
    await expect(
      client.getStats({
        ...valid,
        placementIds: Array.from({ length: 500 }, (_, i) => i + 1),
      }),
    ).rejects.toBeInstanceOf(AdsterraConfigError);
  });
});

describe("AdsterraClient — errors, retries, limits, cache", () => {
  it("maps 401/403/422 responses to AdsterraApiError without retrying", async () => {
    for (const [status, message] of [
      [401, "Token not found"],
      [403, "Invalid token"],
      [422, "Data validation error"],
    ] as const) {
      const transport = new MockTransport(() => ({ status, body: { code: status, message, data: null } }));
      const client = clientWith(transport, { maxRetries: 3, sleep: async () => {} });

      await expect(client.getDomains()).rejects.toMatchObject({
        name: "AdsterraApiError",
        status,
        code: status,
        message,
      });
      expect(transport.requests).toHaveLength(1);
    }
  });

  it("retries 429 using the Retry-After header", async () => {
    const sleeps: number[] = [];
    const transport = new MockTransport((_req, index) =>
      index === 0
        ? { status: 429, headers: { "retry-after": "2" }, body: { message: "Too many" } }
        : { body: DOMAINS_RESPONSE },
    );
    const client = clientWith(transport, {
      sleep: async (ms: number) => {
        sleeps.push(ms);
      },
    });

    await expect(client.getDomains()).resolves.toHaveLength(2);
    expect(sleeps).toEqual([2000]);
    expect(transport.requests).toHaveLength(2);
  });

  it("retries 5xx with exponential backoff", async () => {
    const sleeps: number[] = [];
    const transport = new MockTransport((_req, index) =>
      index < 2 ? { status: 500, body: "oops" } : { body: DOMAINS_RESPONSE },
    );
    const client = clientWith(transport, {
      retryBaseDelayMs: 10,
      sleep: async (ms: number) => {
        sleeps.push(ms);
      },
    });

    await expect(client.getDomains()).resolves.toHaveLength(2);
    expect(sleeps).toEqual([10, 20]);
    expect(transport.requests).toHaveLength(3);
  });

  it("gives up after maxRetries and throws the last API error", async () => {
    const sleeps: number[] = [];
    const transport = new MockTransport(() => ({ status: 429, body: { message: "Too many" } }));
    const client = clientWith(transport, {
      maxRetries: 2,
      retryBaseDelayMs: 5,
      sleep: async (ms: number) => {
        sleeps.push(ms);
      },
    });

    await expect(client.getDomains()).rejects.toBeInstanceOf(AdsterraApiError);
    expect(sleeps).toEqual([5, 10]);
    expect(transport.requests).toHaveLength(3);
  });

  it("retries network errors and recovers", async () => {
    const sleeps: number[] = [];
    const transport = new MockTransport((_req, index) => {
      if (index === 0) return { error: new Error("ECONNRESET") };
      return { body: DOMAINS_RESPONSE };
    });
    const client = clientWith(transport, {
      retryBaseDelayMs: 7,
      sleep: async (ms: number) => {
        sleeps.push(ms);
      },
    });

    await expect(client.getDomains()).resolves.toHaveLength(2);
    expect(sleeps).toEqual([7]);
    expect(transport.requests).toHaveLength(2);
  });

  it("caps concurrent /stats requests at 5 by default", async () => {
    const transport = new MockTransport(() => ({ body: statsResponse([]), delayMs: 10 }));
    const client = clientWith(transport);

    await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        client.getStats({
          startDate: `2026-12-${String(i + 1).padStart(2, "0")}`,
          finishDate: `2026-12-${String(i + 1).padStart(2, "0")}`,
          groupBy: ["date"],
        }),
      ),
    );

    expect(transport.requests).toHaveLength(12);
    expect(transport.peakInFlight).toBe(5);
  });

  it("caches identical requests for 60s (and does not cache different queries)", async () => {
    let nowMs = 1_000_000;
    const transport = new MockTransport(() => ({ body: DOMAINS_RESPONSE }));
    const client = clientWith(transport, { cacheTtlMs: 60_000, now: () => nowMs });

    await client.getDomains();
    await client.getDomains();
    expect(transport.requests).toHaveLength(1);

    nowMs += 60_001;
    await client.getDomains();
    expect(transport.requests).toHaveLength(2);
  });

  it("throws AdsterraResponseError on non-JSON or unexpected shapes", async () => {
    const nonJson = new MockTransport(() => ({ body: "<html>maintenance</html>" }));
    await expect(clientWith(nonJson).getDomains()).rejects.toBeInstanceOf(AdsterraResponseError);

    const wrongShape = new MockTransport(() => ({ body: { items: [{ id: "not-a-number" }] } }));
    await expect(clientWith(wrongShape).getDomains()).rejects.toBeInstanceOf(
      AdsterraResponseError,
    );

    const noData = new MockTransport(() => ({ body: { items: [] } }));
    await expect(clientWith(noData).getSmartLinks()).rejects.toBeInstanceOf(AdsterraResponseError);
  });

  it("reports request logs through onRequest (attempts + cache hits)", async () => {
    const logs: Array<{ attempt: number; fromCache: boolean; status: number }> = [];
    const transport = new MockTransport((_req, index) =>
      index === 0 ? { status: 500, body: "oops" } : { body: DOMAINS_RESPONSE },
    );
    const client = clientWith(transport, {
      retryBaseDelayMs: 1,
      sleep: async () => {},
      onRequest: (log) => logs.push(log),
    });

    await client.getDomains();
    await client.getDomains(); // second call is served from cache

    expect(logs.map((l) => [l.attempt, l.fromCache, l.status])).toEqual([
      [1, false, 500],
      [2, false, 200],
      [0, true, 200],
    ]);
  });
});

describe("AdsterraClient + FixtureTransport (no account needed)", () => {
  it("reads domains, placements, SmartLinks, and stats from fixtures", async () => {
    const client = fixtureClient();

    const domains = await client.getDomains();
    expect(domains.map((d) => d.title)).toEqual(["example-tech.com", "example-life.com"]);

    const placements = await client.getDomainPlacements(11104450);
    expect(placements).toHaveLength(3);

    const links = await client.getSmartLinks();
    expect(links).toHaveLength(2);

    const stats = await client.getStats({
      startDate: "2026-12-20",
      finishDate: "2026-12-26",
      groupBy: ["date", "placement", "country"],
    });
    expect(stats.items).toHaveLength(77);
    expect(stats.dbLastUpdateTime).toBe("2026-12-27 05:00:00");
  });

  it("returns 404 errors for unknown fixture routes", async () => {
    const client = fixtureClient();
    await expect(
      client.getStats({
        startDate: "2026-12-20",
        finishDate: "2026-12-26",
        groupBy: ["date", "domain"],
      }),
    ).rejects.toMatchObject({ name: "AdsterraApiError", status: 404 });
  });
});
