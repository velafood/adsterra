// Phase 2 demo: validate -> build (ad injection) -> verify (local Chromium) with fixtures.
// Run: npm run demo:phase2
import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { loadConfig } from "../src/config.js";
import { openDatabase } from "../src/db/database.js";
import { listDeployments } from "../src/db/repository.js";
import { buildAllSites } from "../src/site/builder.js";
import { errorsOf, validateAllSites, warningsOf } from "../src/site/config.js";
import type { LoadedPage, LoadedSlot, PageLoader } from "../src/site/loader.js";
import { createPlaywrightLoader } from "../src/site/playwright-loader.js";
import { verifyDeployments } from "../src/site/verify-service.js";

const BASE_DIR = "data/demo-phase2";
const REGISTRY_DIR = "ads/registry/adsterra";
const SITES_DIR = "sites";

/** Minimal HTTP-only fallback used only when Chromium is not installed. */
function fetchFallbackLoader(): PageLoader {
  return {
    async load(url: string): Promise<LoadedPage> {
      const res = await fetch(url);
      const html = await res.text();
      const slots: LoadedSlot[] = [];
      for (const match of html.matchAll(
        /data-ad-slot="([^"]+)"\s+data-placement-id="(\d+)"/g,
      )) {
        slots.push({ slot: match[1]!, placementId: Number(match[2]) });
      }
      return {
        url,
        finalUrl: url,
        status: res.status,
        slots,
        consoleErrors: [],
        failedRequests: [],
      };
    },
    async close(): Promise<void> {},
  };
}

async function main(): Promise<void> {
  rmSync(BASE_DIR, { recursive: true, force: true });
  const distDir = path.join(BASE_DIR, "dist");
  const databasePath = path.join(BASE_DIR, "adsterra.db");
  // Keep env-based fixture mode but force dedicated demo paths.
  const config = {
    ...loadConfig(process.env),
    transport: "fixture" as const,
    databasePath,
    sitesDir: SITES_DIR,
    adsRegistryDir: REGISTRY_DIR,
    siteDistDir: distDir,
  };

  console.log("== 1. Validate sites ==");
  const summary = validateAllSites(config.sitesDir, {
    registryDir: config.adsRegistryDir,
    checkContent: true,
  });
  for (const entry of summary.sites) {
    const label = entry.config?.domain ?? entry.dirName;
    const status = entry.config?.status ?? "invalid";
    console.log(
      `  ${errorsOf(entry).length === 0 ? "✅" : "❌"} ${label} (${status}) — ${errorsOf(entry).length} error, ${warningsOf(entry).length} warning`,
    );
  }
  if (!summary.ok) throw new Error("Validasi situs gagal");

  console.log("\n== 2. Build static sites + inject ad code ==");
  const build = buildAllSites({
    sitesDir: config.sitesDir,
    registryDir: config.adsRegistryDir,
    distDir,
    now: new Date(),
  });
  for (const site of build.sites) {
    const placements = site.placements.map((p) => `${p.slot}=${p.placementId}`).join(", ") || "-";
    console.log(
      `  - ${site.domain} [${site.status}]: ${site.pages.length} halaman, ${site.adsInjected} injeksi, placements: ${placements}`,
    );
  }

  console.log("\n== 3. Sample of injected HTML ==");
  const articleFile = path.join(
    distDir,
    "example-tech.com",
    "posts",
    "otomasi-publisher-dengan-ai-agent",
    "index.html",
  );
  if (existsSync(articleFile)) {
    const html = readFileSync(articleFile, "utf8");
    for (const match of html.matchAll(/<div class="ad-slot"[^>]*>/g)) {
      console.log(`  ${match[0]}`);
    }
    console.log(`  pending markup left: ${html.includes("<!-- ad-slot:")}`);
  }
  const pendingFile = path.join(distDir, "example-life.com", "index.html");
  const pendingHtml = existsSync(pendingFile) ? readFileSync(pendingFile, "utf8") : "";
  console.log(
    `  example-life.com (pending_approval) contains ad slot markup: ${/data-ad-slot|data-adsterra-fixture/.test(pendingHtml)}`,
  );

  console.log("\n== 4. Verify deployments (local static server + Chromium) ==");
  const db = openDatabase(databasePath);
  try {
    const outcome = await verifyDeployments({
      db,
      sitesDir: config.sitesDir,
      distDir,
      registryDir: config.adsRegistryDir,
      local: true,
      now: new Date(),
      createLoader: async () => {
        try {
          return await createPlaywrightLoader();
        } catch (err) {
          console.log(
            `  ⚠️  Playwright tidak tersedia (${err instanceof Error ? err.message : String(err)}); memakai fallback fetch.`,
          );
          return fetchFallbackLoader();
        }
      },
    });
    for (const result of outcome.results) {
      console.log(
        `  ${result.ok ? "✅" : "❌"} ${result.domain} — ${result.pagesChecked} halaman, ${result.placementsFound}/${result.placementsExpected} placement (${result.targetUrl})`,
      );
      for (const issue of result.issues.slice(0, 5)) console.log(`     - ${issue}`);
    }
    console.log("\n== 5. Deployment history (SQLite) ==");
    for (const row of listDeployments(db, { limit: 5 })) {
      console.log(
        `  ${row.checkedAt} ${row.status} ${row.siteDomain} pages=${row.pagesChecked} placements=${row.placementsFound}/${row.placementsExpected}`,
      );
    }
  } finally {
    db.close();
  }

  console.log(
    "\nNext human step (production): deactivate/activate via\n  npx tsx src/cli.ts site activate <domain> --domain-id <id> --placement in-article=<placementId>\nthen build, deploy, and run `site verify`.",
  );
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
