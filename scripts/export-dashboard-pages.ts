// Export the read-only dashboard as a static site (for GitHub Pages).
//
// The interactive dashboard is a Node HTTP server backed by SQLite + Basic Auth.
// GitHub Pages can only serve static files, so this script renders every page
// (all period ranges, site details, API JSON, CSV exports) through the same
// request handler and writes them as static HTML/JSON/CSV with links rewritten
// to the Pages base path (e.g. /adsterra/).
//
// Usage:
//   npx tsx scripts/export-dashboard-pages.ts \
//     --db data/adsterra.db --out dist-dashboard --base-path /adsterra
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { EXPORT_DATASETS } from "../src/analytics/csv.js";
import { loadConfig } from "../src/config.js";
import { openDatabase } from "../src/db/database.js";
import { runtimeInfoFromConfig } from "../src/dashboard/ops.js";
import { startDashboardServer } from "../src/dashboard/server.js";

const RANGES = [7, 14, 30, 90] as const;

function normalizeBasePath(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (trimmed === "" || trimmed === "/") return "";
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

function escapeNotice(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Rewrite server-rendered root-relative links (`/`, `/sites`, `/?days=7`, ...)
 * to directory-style static URLs under the Pages base path.
 */
export function rewriteDashboardLinks(html: string, rawBasePath: string): string {
  const base = normalizeBasePath(rawBasePath);
  let out = html;

  // Range links first (they carry query strings).
  out = out.replace(/href="\/\?days=(\d+)"/g, (_match, days: string) => {
    const target = days === "14" ? `${base}/` : `${base}/days/${days}/`;
    return `href="${target}"`;
  });
  out = out.replace(/href="\/sites\?days=(\d+)"/g, (_match, days: string) => {
    const target = days === "14" ? `${base}/sites/` : `${base}/sites/days/${days}/`;
    return `href="${target}"`;
  });
  out = out.replace(
    /href="\/sites\/([^"/?]+)\?days=(\d+)"/g,
    (_match, domain: string, days: string) => {
      const target =
        days === "14"
          ? `${base}/sites/${domain}/`
          : `${base}/sites/${domain}/days/${days}/`;
      return `href="${target}"`;
    },
  );
  out = out.replace(
    /href="\/placements\/(\d+)\?days=(\d+)"/g,
    (_match, id: string, days: string) => {
      const target =
        days === "14"
          ? `${base}/placements/${id}/`
          : `${base}/placements/${id}/days/${days}/`;
      return `href="${target}"`;
    },
  );

  // Exact navigation links.
  out = out.replace(/href="\/"/g, `href="${base}/"`);
  out = out.replace(/href="\/sites"/g, `href="${base}/sites/"`);
  out = out.replace(/href="\/readiness"/g, `href="${base}/readiness/"`);
  out = out.replace(/href="\/deployments"/g, `href="${base}/deployments/"`);
  out = out.replace(/href="\/alerts"/g, `href="${base}/alerts/"`);
  out = out.replace(/href="\/changes"/g, `href="${base}/changes/"`);
  out = out.replace(/href="\/status"/g, `href="${base}/status/"`);
  out = out.replace(/href="\/api-log"/g, `href="${base}/api-log/"`);
  out = out.replace(/href="\/api-log\?errors=1"/g, `href="${base}/api-log/errors/"`);
  // Site and placement detail links without query string.
  out = out.replace(/href="\/sites\/([^"/?#]+)"/g, `href="${base}/sites/$1/"`);
  out = out.replace(/href="\/placements\/(\d+)"/g, `href="${base}/placements/$1/"`);

  return out;
}

/** Server-only GET range forms cannot submit on static hosting; strip them from snapshots. */
export function stripDashboardForms(html: string): string {
  return html
    .replace(/<form class="range-form"[\s\S]*?<\/form>/g, "")
    .replace(/<div class="small csv-export">[\s\S]*?<\/div>/g, "")
    .replace(/<div class="small table-controls">[\s\S]*?<\/div>/g, "");
}

function injectNotice(html: string, notice: string | undefined): string {
  if (!notice) return html;
  return html.replace("<main>", `<main>\n    <p class="notice">${escapeNotice(notice)}</p>`);
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      db: { type: "string" },
      out: { type: "string", default: "dist-dashboard" },
      "base-path": { type: "string", default: "/adsterra" },
      now: { type: "string" },
      notice: { type: "string" },
      quiet: { type: "boolean", default: false },
    },
  });

  const config = loadConfig(process.env);
  const dbPath = values.db ?? config.databasePath;
  const outDir = path.resolve(values.out ?? "dist-dashboard");
  const basePath = normalizeBasePath(values["base-path"] ?? "/adsterra");
  const notice = values.notice;
  const now = values.now ? new Date(values.now) : new Date();
  if (Number.isNaN(now.getTime())) {
    throw new Error(`--now tidak valid: ${values.now}`);
  }
  const log = (line: string): void => {
    if (!values.quiet) console.log(line);
  };

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  const db = openDatabase(dbPath);
  const server = await startDashboardServer({
    db,
    sitesDir: config.sitesDir,
    registryDir: config.adsRegistryDir,
    port: 0,
    auth: null,
    now: () => now,
    runtime: runtimeInfoFromConfig(config),
    siteDistDir: config.siteDistDir,
  });

  let written = 0;
  const writeText = (relPath: string, content: string): void => {
    const target = path.join(outDir, relPath);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content, "utf8");
    written += 1;
  };
  const fetchText = async (urlPath: string): Promise<{ status: number; body: string }> => {
    const res = await fetch(`${server.url}${urlPath}`);
    return { status: res.status, body: await res.text() };
  };
  const writePage = async (
    urlPath: string,
    relPath: string,
    expectedStatus = 200,
  ): Promise<void> => {
    const { status, body } = await fetchText(urlPath);
    if (status !== expectedStatus) {
      throw new Error(`GET ${urlPath} returned HTTP ${status} (expected ${expectedStatus})`);
    }
    const html = injectNotice(stripDashboardForms(rewriteDashboardLinks(body, basePath)), notice);
    writeText(relPath, html);
  };

  try {
    // Discover domain detail links from the rendered sites page.
    const sitesProbe = await fetchText("/sites?days=14");
    const domains = new Set<string>();
    for (const match of sitesProbe.body.matchAll(/href="\/sites\/([^"/?]+)"/g)) {
      domains.add(match[1]!);
    }
    const placementRows = db
      .prepare(
        `SELECT placement_id AS id FROM placements
         UNION
         SELECT DISTINCT placement_id AS id FROM stats_daily WHERE sub_id = ''
         ORDER BY id`,
      )
      .all() as Array<{ id: number }>;
    const placements = placementRows.map((row) => Number(row.id));
    log(
      `Export dashboard: db=${dbPath} out=${outDir} base=${basePath || "/"} domains=${domains.size} placements=${placements.length}`,
    );

    for (const days of RANGES) {
      const overviewOut = days === 14 ? "index.html" : `days/${days}/index.html`;
      await writePage(`/?days=${days}`, overviewOut);
      const sitesOut = days === 14 ? "sites/index.html" : `sites/days/${days}/index.html`;
      await writePage(`/sites?days=${days}`, sitesOut);
      for (const domain of domains) {
        const detailOut =
          days === 14
            ? `sites/${domain}/index.html`
            : `sites/${domain}/days/${days}/index.html`;
        await writePage(`/sites/${domain}?days=${days}`, detailOut);
      }
      for (const placementId of placements) {
        const detailOut =
          days === 14
            ? `placements/${placementId}/index.html`
            : `placements/${placementId}/days/${days}/index.html`;
        await writePage(`/placements/${placementId}?days=${days}`, detailOut);
      }
    }

    await writePage("/deployments", "deployments/index.html");
    await writePage("/readiness", "readiness/index.html");
    await writePage("/alerts", "alerts/index.html");
    await writePage("/changes", "changes/index.html");
    await writePage("/status", "status/index.html");
    await writePage("/api-log", "api-log/index.html");
    await writePage("/api-log?errors=1", "api-log/errors/index.html");
    await writePage("/halaman-tidak-ditemukan", "404.html", 404);

    // Static JSON/CSV artifacts (useful for integrations or downloads).
    writeText("api/health.json", (await fetchText("/api/health")).body);
    writeText("api/status.json", (await fetchText("/api/status")).body);
    writeText("api/alerts.json", (await fetchText("/api/alerts")).body);
    writeText("api/changes.json", (await fetchText("/api/changes")).body);
    writeText("api/api-log.json", (await fetchText("/api/api-log")).body);
    writeText("api/portfolio.json", (await fetchText("/api/portfolio?days=14")).body);
    for (const dataset of EXPORT_DATASETS) {
      const csv = await fetchText(`/export.csv?dataset=${dataset}&days=14`);
      if (csv.status !== 200) throw new Error(`CSV export ${dataset}: HTTP ${csv.status}`);
      writeText(`export/${dataset}.csv`, csv.body);
    }

    // Disable Jekyll processing on GitHub Pages.
    writeText(".nojekyll", "");
    log(`Wrote ${written} files to ${outDir}`);
  } finally {
    await server.close();
    db.close();
  }
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.stack ?? err.message : String(err));
    process.exitCode = 1;
  });
}
