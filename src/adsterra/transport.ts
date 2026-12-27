import { readFile } from "node:fs/promises";
import path from "node:path";

export interface TransportRequest {
  url: string;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
}

export interface TransportResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface Transport {
  request(req: TransportRequest): Promise<TransportResponse>;
}

/** Real HTTP transport built on Node's global fetch (Node >= 22). */
export class FetchTransport implements Transport {
  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  async request(req: TransportRequest): Promise<TransportResponse> {
    const res = await this.fetchImpl(req.url, {
      method: req.method,
      headers: req.headers,
      body: req.body,
    });
    const headers: Record<string, string> = {};
    res.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    return { status: res.status, headers, body: await res.text() };
  }
}

/**
 * Replays local JSON fixtures instead of calling Adsterra. This lets the whole
 * pipeline (sync + report + tests) run without an account or API token.
 *
 * Notes:
 * - Only `.json` requests are supported.
 * - Date filters on /stats.json are ignored on purpose so the demo stays
 *   reproducible over time (fixtures cover 2026-12-20 .. 2026-12-26).
 */
export class FixtureTransport implements Transport {
  constructor(private readonly fixturesDir: string) {}

  async request(req: TransportRequest): Promise<TransportResponse> {
    const url = new URL(req.url);
    const file = fixtureFileFor(url);
    if (!file) {
      return jsonResponse(404, {
        code: 404,
        message: `No fixture mapped for ${url.pathname}`,
        data: null,
      });
    }
    try {
      const body = await readFile(path.join(this.fixturesDir, file), "utf8");
      return { status: 200, headers: { "content-type": "application/json" }, body };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        return jsonResponse(404, {
          code: 404,
          message: `Fixture not found: ${file}`,
          data: null,
        });
      }
      throw err;
    }
  }
}

function jsonResponse(status: number, body: unknown): TransportResponse {
  return { status, headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

export function fixtureFileFor(url: URL): string | null {
  const pathname = url.pathname.replace(/^\/publisher/, "");
  if (!pathname.endsWith(".json")) return null;
  if (pathname === "/domains.json") return "domains.json";
  if (pathname === "/placements.json") return "placements.json";
  if (pathname === "/smart-links.json") return "smart-links.json";

  const domainPlacements = /^\/domain\/(\d+)\/placements\.json$/.exec(pathname);
  if (domainPlacements) return `domain-${domainPlacements[1]}-placements.json`;

  if (pathname === "/stats.json") {
    const groups = url.searchParams.getAll("group_by[]").sort().join("+");
    switch (groups) {
      case "date":
        return "stats-date.json";
      case "date+placement":
        return "stats-date-placement.json";
      case "country+date+placement":
        return "stats-date-placement-country.json";
      case "date+placement+placement_sub_id":
      case "placement+placement_sub_id":
        return "stats-subid.json";
      default:
        return null;
    }
  }
  return null;
}
