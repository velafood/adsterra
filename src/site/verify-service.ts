import { existsSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { insertDeployment } from "../db/repository.js";
import { loadAllSites, type SiteEntry } from "./config.js";
import { SiteVerificationError } from "./errors.js";
import type { PageLoader } from "./loader.js";
import { startStaticServer } from "./static-server.js";
import { verifySiteWithLoader, type SiteVerificationResult } from "./verifier.js";

export interface VerifyDeploymentsOptions {
  db: DatabaseSync;
  sitesDir: string;
  distDir: string;
  registryDir: string;
  /** true = serve local build output (distDir/<domain>) on 127.0.0.1; false = use site.config.json deployUrl */
  local: boolean;
  only?: string;
  loader?: PageLoader;
  createLoader?: () => Promise<PageLoader>;
  now?: Date;
  /** Pages checked in parallel per site (clamped to 1..16). Default 1. */
  concurrency?: number;
}

export interface VerifyDeploymentsResult {
  checkedAt: string;
  results: SiteVerificationResult[];
  skipped: Array<{ domain: string; reason: string }>;
}

function defaultLoaderFactory(): Promise<PageLoader> {
  return import("./playwright-loader.js").then((mod) => mod.createPlaywrightLoader());
}

function resolveTargets(entries: SiteEntry[], only: string | undefined): SiteEntry[] {
  if (only === undefined) return entries;
  const wanted = only.trim().toLowerCase();
  const matched = entries.filter(
    (entry) =>
      (entry.config?.domain ?? entry.dirName).toLowerCase() === wanted ||
      entry.dirName.toLowerCase() === wanted,
  );
  if (matched.length === 0) throw new SiteVerificationError(`Site tidak ditemukan: ${only}`);
  return matched;
}

function recordDeployment(db: DatabaseSync, result: SiteVerificationResult): void {
  insertDeployment(db, {
    siteDomain: result.domain,
    targetUrl: result.targetUrl,
    checkedAt: result.checkedAt,
    ok: result.ok,
    pagesChecked: result.pagesChecked,
    placementsExpected: result.placementsExpected,
    placementsFound: result.placementsFound,
    issues: result.issues,
    details: {
      pages: result.pages.map((page) => ({
        path: page.path,
        ok: page.ok,
        status: page.status,
        missing: page.missing,
        consoleErrors: page.consoleErrors,
        failedRequests: page.failedRequests,
      })),
    },
  });
}

/**
 * Verifies built sites page-by-page, records every run in the `deployments`
 * table and returns the results. In remote mode (worker) only sites with a
 * deployUrl are checked; other sites are reported in `skipped`.
 */
export async function verifyDeployments(
  opts: VerifyDeploymentsOptions,
): Promise<VerifyDeploymentsResult> {
  const checkedAt = (opts.now ?? new Date()).toISOString();
  const entries = loadAllSites(opts.sitesDir, {
    registryDir: opts.registryDir,
    checkContent: false,
  });
  const targets = resolveTargets(entries, opts.only);
  const skipped: Array<{ domain: string; reason: string }> = [];
  const selected = targets.filter((entry) => {
    if (opts.local) return true;
    if (!entry.config?.deployUrl) {
      skipped.push({
        domain: entry.config?.domain ?? entry.dirName,
        reason: "deploy_url_missing",
      });
      return false;
    }
    return true;
  });

  const results: SiteVerificationResult[] = [];
  if (selected.length === 0) return { checkedAt, results, skipped };

  let loader: PageLoader | undefined = opts.loader;
  let ownsLoader = false;
  const getLoader = async (): Promise<PageLoader> => {
    if (loader) return loader;
    const factory = opts.createLoader ?? defaultLoaderFactory;
    loader = await factory();
    ownsLoader = true;
    return loader;
  };

  try {
    for (const entry of selected) {
      const domain = entry.config?.domain ?? entry.dirName;
      let server: Awaited<ReturnType<typeof startStaticServer>> | undefined;
      let baseUrl: string | undefined;

      if (opts.local) {
        const siteOut = path.join(opts.distDir, domain);
        if (!existsSync(path.join(siteOut, "index.html"))) {
          const failed: SiteVerificationResult = {
            domain,
            targetUrl: siteOut,
            ok: false,
            checkedAt,
            pagesChecked: 0,
            placementsExpected: 0,
            placementsFound: 0,
            issues: ["build_missing"],
            pages: [],
          };
          results.push(failed);
          recordDeployment(opts.db, failed);
          continue;
        }
        server = await startStaticServer(siteOut);
        baseUrl = server.url;
      }

      try {
        const activeLoader = await getLoader();
        const verified = await verifySiteWithLoader({
          siteDir: entry.dir,
          distDir: opts.distDir,
          registryDir: opts.registryDir,
          loader: activeLoader,
          local: opts.local,
          ...(baseUrl !== undefined ? { baseUrl } : {}),
          ...(opts.now !== undefined ? { now: opts.now } : {}),
          ...(opts.concurrency !== undefined ? { concurrency: opts.concurrency } : {}),
        });
        results.push(verified);
        recordDeployment(opts.db, verified);
      } finally {
        if (server) await server.close();
      }
    }
  } finally {
    if (ownsLoader && loader) await loader.close();
  }

  return { checkedAt, results, skipped };
}
