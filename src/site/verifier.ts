import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { BuildManifest, ManifestPage } from "./builder.js";
import { loadSite } from "./config.js";
import type { PageLoader } from "./loader.js";

export interface SlotPlacement {
  slot: string;
  placementId: number;
}

export interface PageCheckResult {
  path: string;
  url: string;
  ok: boolean;
  status: number | null;
  expected: SlotPlacement[];
  found: SlotPlacement[];
  missing: SlotPlacement[];
  issues: string[];
  consoleErrors: string[];
  failedRequests: string[];
}

export interface SiteVerificationResult {
  domain: string;
  targetUrl: string;
  ok: boolean;
  checkedAt: string;
  pagesChecked: number;
  placementsExpected: number;
  placementsFound: number;
  issues: string[];
  pages: PageCheckResult[];
}

export function joinUrl(baseUrl: string, pagePath: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  const suffix = pagePath.startsWith("/") ? pagePath : `/${pagePath}`;
  return `${base}${suffix}`;
}

export function readBuildManifest(distDir: string, domain: string): BuildManifest | null {
  const file = path.join(distDir, domain, "manifest.json");
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as BuildManifest;
  } catch {
    return null;
  }
}

export interface VerifySiteOptions {
  siteDir: string;
  distDir: string;
  registryDir: string;
  loader: PageLoader;
  /** True when verifying local build output served by a local static server. */
  local: boolean;
  /** Base URL to check (local server URL, or override for remote verification). */
  baseUrl?: string;
  now?: Date;
  /** How many pages are checked in parallel (clamped to 1..16). Default 1. */
  concurrency?: number;
}

/**
 * Verifies built pages against the build manifest: every page must load with
 * HTTP 2xx/3xx and every expected ad slot/placement must exist in the rendered
 * DOM. Console errors / failed requests are captured as diagnostics only.
 * Pages can be checked in parallel (`concurrency`); results stay ordered.
 */
export async function verifySiteWithLoader(
  opts: VerifySiteOptions,
): Promise<SiteVerificationResult> {
  const entry = loadSite(opts.siteDir, { registryDir: opts.registryDir, checkContent: false });
  const config = entry.config;
  const domain = config?.domain ?? entry.dirName;
  const checkedAt = (opts.now ?? new Date()).toISOString();

  const result: SiteVerificationResult = {
    domain,
    targetUrl: opts.baseUrl ?? config?.deployUrl ?? "",
    ok: false,
    checkedAt,
    pagesChecked: 0,
    placementsExpected: 0,
    placementsFound: 0,
    issues: [],
    pages: [],
  };

  if (!config) {
    result.issues.push(
      ...entry.issues
        .filter((issue) => issue.severity === "error")
        .map((issue) => `invalid_config:${issue.code}`),
    );
    return result;
  }

  const manifest = readBuildManifest(opts.distDir, domain);
  if (!manifest) {
    result.issues.push("manifest_missing");
    return result;
  }
  if (manifest.pages.length === 0) {
    result.issues.push("no_pages");
    return result;
  }

  let baseUrl = opts.baseUrl;
  if (!baseUrl) {
    if (!config.deployUrl) {
      result.issues.push("deploy_url_missing");
      return result;
    }
    baseUrl = config.deployUrl;
  }
  result.targetUrl = baseUrl;

  const concurrency = Math.max(1, Math.min(16, Math.trunc(opts.concurrency ?? 1)));
  const checkPage = async (page: ManifestPage): Promise<PageCheckResult> => {
    const url = joinUrl(baseUrl, page.path);
    const expected: SlotPlacement[] = page.expectedPlacements.map((item) => ({
      slot: item.slot,
      placementId: item.placementId,
    }));
    try {
      const loaded = await opts.loader.load(url);
      const pageIssues: string[] = [];
      if (loaded.status === null || loaded.status < 200 || loaded.status >= 400) {
        pageIssues.push(`http_status:${loaded.status === null ? "none" : loaded.status}`);
      }
      const foundKeys = new Set(loaded.slots.map((slot) => `${slot.slot}:${slot.placementId}`));
      const missing = expected.filter((item) => !foundKeys.has(`${item.slot}:${item.placementId}`));
      for (const item of missing) {
        pageIssues.push(`slot_missing:${item.slot}:${item.placementId}`);
      }
      return {
        path: page.path,
        url,
        ok: pageIssues.length === 0,
        status: loaded.status,
        expected,
        found: loaded.slots,
        missing,
        issues: pageIssues,
        consoleErrors: loaded.consoleErrors,
        failedRequests: loaded.failedRequests,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        path: page.path,
        url,
        ok: false,
        status: null,
        expected,
        found: [],
        missing: expected,
        issues: [`load_failed:${message}`],
        consoleErrors: [],
        failedRequests: [],
      };
    }
  };

  const pages: PageCheckResult[] = new Array<PageCheckResult>(manifest.pages.length);
  let nextIndex = 0;
  const runWorker = async (): Promise<void> => {
    for (;;) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= manifest.pages.length) return;
      pages[index] = await checkPage(manifest.pages[index]!);
    }
  };
  const workerCount = Math.min(concurrency, manifest.pages.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

  for (const page of pages) {
    result.placementsExpected += page.expected.length;
    const foundKeys = new Set(page.found.map((slot) => `${slot.slot}:${slot.placementId}`));
    result.placementsFound += page.expected.filter((item) =>
      foundKeys.has(`${item.slot}:${item.placementId}`),
    ).length;
    if (page.issues.length > 0) {
      result.issues.push(...page.issues.map((issue) => `${page.path}:${issue}`));
    }
    result.pages.push(page);
  }

  result.pagesChecked = result.pages.length;
  result.ok = result.issues.length === 0 && result.pages.length > 0;
  return result;
}
