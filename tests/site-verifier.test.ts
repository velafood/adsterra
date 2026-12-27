import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { openDatabase } from "../src/db/database.js";
import { getLatestDeployment, listDeployments } from "../src/db/repository.js";
import { buildAllSites } from "../src/site/builder.js";
import { SiteVerificationError } from "../src/site/errors.js";
import type { LoadedPage, LoadedSlot, PageLoader } from "../src/site/loader.js";
import { verifyDeployments } from "../src/site/verify-service.js";
import { verifySiteWithLoader } from "../src/site/verifier.js";
import {
  cleanupDir,
  fixtureSnippet,
  makeRegistry,
  makeTempDir,
  SAMPLE_REGISTRY_DIR,
  writeTempSite,
} from "./site-helpers.js";

let root: string;
let distDir: string;
let db: DatabaseSync;

beforeAll(() => {
  root = makeTempDir("adsterra-verifier-");
  distDir = path.join(root, "dist");
  buildAllSites({
    sitesDir: "sites",
    registryDir: SAMPLE_REGISTRY_DIR,
    distDir,
    now: new Date("2026-12-27T00:00:00.000Z"),
  });
});

afterAll(() => {
  cleanupDir(root);
});

beforeEach(() => {
  db = openDatabase(":memory:");
});

afterEach(() => {
  db.close();
});

/** Loads pages over real HTTP and extracts injected slots from the HTML. */
function fetchBasedLoader(): PageLoader {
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

function loaderFrom(
  handler: (url: string) => Partial<LoadedPage> | Promise<Partial<LoadedPage>>,
): PageLoader {
  return {
    async load(url: string): Promise<LoadedPage> {
      const partial = await handler(url);
      return {
        url,
        finalUrl: url,
        status: 200,
        slots: [],
        consoleErrors: [],
        failedRequests: [],
        ...partial,
      };
    },
    async close(): Promise<void> {},
  };
}

describe("verifyDeployments --local with built sample sites (HTTP-level loader)", () => {
  it("passes both sites, counts expected/found placements, and records deployments", async () => {
    const outcome = await verifyDeployments({
      db,
      sitesDir: "sites",
      distDir,
      registryDir: SAMPLE_REGISTRY_DIR,
      local: true,
      loader: fetchBasedLoader(),
      now: new Date("2026-12-27T01:00:00.000Z"),
    });

    expect(outcome.skipped).toEqual([]);
    expect(outcome.results).toHaveLength(2);

    const tech = outcome.results.find((r) => r.domain === "example-tech.com")!;
    expect(tech.ok).toBe(true);
    expect(tech.issues).toEqual([]);
    expect(tech.pagesChecked).toBe(5);
    expect(tech.placementsExpected).toBe(13);
    expect(tech.placementsFound).toBe(13);
    expect(tech.targetUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(tech.pages.every((p) => p.ok && p.status === 200)).toBe(true);
    const articlePage = tech.pages.find(
      (p) => p.path === "/posts/otomasi-publisher-dengan-ai-agent/",
    )!;
    expect(articlePage.missing).toEqual([]);
    expect(articlePage.found.map((s) => s.slot).sort()).toEqual([
      "header-banner",
      "in-article",
      "popunder",
    ]);

    const life = outcome.results.find((r) => r.domain === "example-life.com")!;
    expect(life.ok).toBe(true);
    expect(life.pagesChecked).toBe(3);
    expect(life.placementsExpected).toBe(0);
    expect(life.placementsFound).toBe(0);

    const rows = listDeployments(db);
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.status === "passed" && row.ok)).toBe(true);
    const latest = getLatestDeployment(db, "example-tech.com")!;
    expect(latest).toMatchObject({
      pagesChecked: 5,
      placementsExpected: 13,
      placementsFound: 13,
      issues: [],
    });
    expect(latest.checkedAt).toBe("2026-12-27T01:00:00.000Z");
    expect(latest.details).toMatchObject({ pages: expect.any(Array) });
  });

  it("records a failed build_missing deployment when local build output is absent", async () => {
    const registryDir = makeRegistry(path.join(root, "partial"), [111]);
    const sitesRoot = path.join(root, "partial-sites");
    const partialDist = path.join(root, "partial-dist");
    writeTempSite(sitesRoot, {
      domain: "built.test",
      status: "pending_approval",
    });
    writeTempSite(sitesRoot, {
      domain: "unbuilt.test",
      status: "pending_approval",
    });
    buildAllSites({ sitesDir: sitesRoot, registryDir, distDir: partialDist, only: "built.test" });

    const outcome = await verifyDeployments({
      db,
      sitesDir: sitesRoot,
      distDir: partialDist,
      registryDir,
      local: true,
      loader: loaderFrom(() => ({})),
    });
    expect(outcome.results).toHaveLength(2);
    const failed = outcome.results.find((r) => r.domain === "unbuilt.test")!;
    expect(failed.ok).toBe(false);
    expect(failed.issues).toEqual(["build_missing"]);
    expect(listDeployments(db, { domain: "unbuilt.test" })[0]).toMatchObject({
      status: "failed",
      issues: ["build_missing"],
    });
  });
});

describe("verifySiteWithLoader failure detection", () => {
  const baseOpts = () => ({
    siteDir: path.resolve("sites/example-tech.com"),
    distDir,
    registryDir: SAMPLE_REGISTRY_DIR,
    local: true,
    baseUrl: "http://fake.test",
  });

  it("fails when an expected slot is missing from a page", async () => {
    const loader = loaderFrom(() => ({
      slots: [
        { slot: "header-banner", placementId: 34854561 },
        { slot: "popunder", placementId: 34895644 },
      ],
    }));
    const result = await verifySiteWithLoader({ ...baseOpts(), loader, now: new Date("2026-12-27T02:00:00.000Z") });
    expect(result.ok).toBe(false);
    expect(result.placementsExpected).toBe(13);
    expect(result.placementsFound).toBe(10); // 3 article pages miss in-article
    expect(result.issues).toContain(
      "/posts/otomasi-publisher-dengan-ai-agent/:slot_missing:in-article:34845646",
    );
    const article = result.pages.find(
      (p) => p.path === "/posts/otomasi-publisher-dengan-ai-agent/",
    )!;
    expect(article.ok).toBe(false);
    expect(article.missing).toEqual([{ slot: "in-article", placementId: 34845646 }]);
  });

  it("fails on HTTP errors and loader exceptions", async () => {
    const loader = loaderFrom((url) => {
      if (url.endsWith("/about/")) throw new Error("navigation timeout");
      if (url === "http://fake.test/") {
        return {
          status: 500,
          slots: [
            { slot: "header-banner", placementId: 34854561 },
            { slot: "popunder", placementId: 34895644 },
          ],
        };
      }
      return {
        slots: [
          { slot: "header-banner", placementId: 34854561 },
          { slot: "in-article", placementId: 34845646 },
          { slot: "popunder", placementId: 34895644 },
        ],
      };
    });
    const result = await verifySiteWithLoader({ ...baseOpts(), loader });
    expect(result.ok).toBe(false);
    expect(result.issues).toContain("/:http_status:500");
    expect(result.issues.some((i) => i.startsWith("/about/:load_failed:navigation timeout"))).toBe(
      true,
    );
    const home = result.pages.find((p) => p.path === "/")!;
    expect(home.ok).toBe(false);
    expect(home.issues).toEqual(["http_status:500"]);
    const about = result.pages.find((p) => p.path === "/about/")!;
    expect(about.status).toBeNull();
    expect(about.missing).toHaveLength(2);
  });

  it("checks pages in parallel up to the concurrency limit while keeping result order", async () => {
    const makeLoader = (counter: { active: number; peak: number }): PageLoader => ({
      async load(url: string): Promise<LoadedPage> {
        counter.active += 1;
        counter.peak = Math.max(counter.peak, counter.active);
        await new Promise((resolve) => setTimeout(resolve, 15));
        counter.active -= 1;
        const slots = url.includes("/posts/")
          ? [
              { slot: "header-banner", placementId: 34854561 },
              { slot: "in-article", placementId: 34845646 },
              { slot: "popunder", placementId: 34895644 },
            ]
          : [
              { slot: "header-banner", placementId: 34854561 },
              { slot: "popunder", placementId: 34895644 },
            ];
        return {
          url,
          finalUrl: url,
          status: 200,
          slots,
          consoleErrors: [],
          failedRequests: [],
        };
      },
      async close(): Promise<void> {},
    });

    const parallelCounter = { active: 0, peak: 0 };
    const parallel = await verifySiteWithLoader({
      ...baseOpts(),
      loader: makeLoader(parallelCounter),
      concurrency: 3,
    });
    expect(parallel.ok).toBe(true);
    expect(parallel.placementsExpected).toBe(13);
    expect(parallel.placementsFound).toBe(13);
    expect(parallelCounter.peak).toBe(3);
    expect(parallel.pages.map((page) => page.path)).toEqual([
      "/",
      "/posts/checklist-sebelum-menambah-iklan/",
      "/posts/memahami-cpm-dan-ctr-untuk-pemula/",
      "/posts/otomasi-publisher-dengan-ai-agent/",
      "/about/",
    ]);

    const sequentialCounter = { active: 0, peak: 0 };
    const sequential = await verifySiteWithLoader({
      ...baseOpts(),
      loader: makeLoader(sequentialCounter),
      concurrency: 1,
    });
    expect(sequential.ok).toBe(true);
    expect(sequentialCounter.peak).toBe(1);
    expect(sequentialCounter.peak).toBeLessThan(parallelCounter.peak);
  });

  it("captures console errors and failed requests as diagnostics without failing a complete page", async () => {
    const loader = loaderFrom((url) => {
      if (url.endsWith("/about/")) {
        return {
          slots: [
            { slot: "header-banner", placementId: 34854561 },
            { slot: "popunder", placementId: 34895644 },
          ],
          consoleErrors: ["ads script blocked"],
          failedRequests: ["GET https://ads.example/x.js (net::ERR_BLOCKED_BY_CLIENT)"],
        };
      }
      if (url.includes("/posts/")) {
        return {
          slots: [
            { slot: "header-banner", placementId: 34854561 },
            { slot: "in-article", placementId: 34845646 },
            { slot: "popunder", placementId: 34895644 },
          ],
        };
      }
      return {
        slots: [
          { slot: "header-banner", placementId: 34854561 },
          { slot: "popunder", placementId: 34895644 },
        ],
      };
    });
    const result = await verifySiteWithLoader({ ...baseOpts(), loader });
    expect(result.ok).toBe(true);
    const about = result.pages.find((p) => p.path === "/about/")!;
    expect(about.ok).toBe(true);
    expect(about.consoleErrors).toEqual(["ads script blocked"]);
    expect(about.failedRequests).toHaveLength(1);
  });

  it("reports missing manifest, missing deployUrl, and invalid config", async () => {
    const loader = loaderFrom(() => ({}));
    const noManifest = await verifySiteWithLoader({
      siteDir: path.resolve("sites/example-tech.com"),
      distDir: path.join(root, "empty-dist"),
      registryDir: SAMPLE_REGISTRY_DIR,
      loader,
      local: true,
      baseUrl: "http://fake.test",
    });
    expect(noManifest.ok).toBe(false);
    expect(noManifest.issues).toEqual(["manifest_missing"]);

    const noDeployUrl = await verifySiteWithLoader({
      siteDir: path.resolve("sites/example-tech.com"),
      distDir,
      registryDir: SAMPLE_REGISTRY_DIR,
      loader,
      local: false,
    });
    expect(noDeployUrl.ok).toBe(false);
    expect(noDeployUrl.issues).toEqual(["deploy_url_missing"]);

    const brokenDir = path.join(root, "broken-site");
    const registryDir = makeRegistry(path.join(root, "broken-reg"), [111]);
    writeTempSite(path.dirname(brokenDir), {
      folder: "broken-site",
      domain: "broken.test",
      status: "pending_approval",
      posts: [],
    });
    // Remove the config to trigger invalid_config.
    const fs = await import("node:fs");
    fs.rmSync(path.join(brokenDir, "site.config.json"));
    const invalid = await verifySiteWithLoader({
      siteDir: brokenDir,
      distDir,
      registryDir,
      loader,
      local: true,
      baseUrl: "http://fake.test",
    });
    expect(invalid.ok).toBe(false);
    expect(invalid.issues[0]).toMatch(/^invalid_config:/);
  });
});

describe("verifyDeployments — remote mode, filters, and loader lifecycle", () => {
  function makeRemoteSetup(): { sitesRoot: string; registryDir: string; remoteDist: string } {
    const base = path.join(root, `remote-${Math.random().toString(36).slice(2)}`);
    const sitesRoot = path.join(base, "sites");
    const registryDir = makeRegistry(base, [111]);
    const remoteDist = path.join(base, "dist");
    writeTempSite(sitesRoot, {
      domain: "site-a.test",
      status: "active",
      domainId: 10,
      deployUrl: "https://site-a.test",
      slots: { "in-article": { enabled: true } },
      placements: { "in-article": { placementId: 111 } },
    });
    writeTempSite(sitesRoot, {
      domain: "site-b.test",
      status: "pending_approval",
    });
    buildAllSites({ sitesDir: sitesRoot, registryDir, distDir: remoteDist });
    return { sitesRoot, registryDir, remoteDist };
  }

  it("checks only sites with deployUrl, uses deployUrl as base, and skips the rest", async () => {
    const setup = makeRemoteSetup();
    const urls: string[] = [];
    const loader = loaderFrom((url) => {
      urls.push(url);
      return { slots: [{ slot: "in-article", placementId: 111 }] };
    });
    const outcome = await verifyDeployments({
      db,
      sitesDir: setup.sitesRoot,
      distDir: setup.remoteDist,
      registryDir: setup.registryDir,
      local: false,
      loader,
      now: new Date("2026-12-27T03:00:00.000Z"),
    });
    expect(outcome.results).toHaveLength(1);
    expect(outcome.results[0]!.domain).toBe("site-a.test");
    expect(outcome.results[0]!.ok).toBe(true);
    expect(outcome.results[0]!.targetUrl).toBe("https://site-a.test");
    // Only the article page carries the in-article slot (home has no in-article marker).
    expect(outcome.results[0]!.placementsExpected).toBe(1);
    expect(outcome.results[0]!.placementsFound).toBe(1);
    expect(urls).toEqual([
      "https://site-a.test/",
      "https://site-a.test/posts/artikel-uji/",
    ]);
    expect(outcome.skipped).toEqual([{ domain: "site-b.test", reason: "deploy_url_missing" }]);
    expect(listDeployments(db)).toHaveLength(1);

    // Filtering to a site without deployUrl skips it; unknown site throws.
    const onlyB = await verifyDeployments({
      db,
      sitesDir: setup.sitesRoot,
      distDir: setup.remoteDist,
      registryDir: setup.registryDir,
      local: false,
      only: "site-b.test",
      loader,
    });
    expect(onlyB.results).toEqual([]);
    expect(onlyB.skipped).toEqual([{ domain: "site-b.test", reason: "deploy_url_missing" }]);
    await expect(
      verifyDeployments({
        db,
        sitesDir: setup.sitesRoot,
        distDir: setup.remoteDist,
        registryDir: setup.registryDir,
        local: false,
        only: "nope.test",
        loader,
      }),
    ).rejects.toBeInstanceOf(SiteVerificationError);
  });

  it("lazily creates the loader only when needed and closes loaders it owns", async () => {
    const setup = makeRemoteSetup();
    let created = 0;
    let closed = 0;
    const createLoader = async (): Promise<PageLoader> => {
      created += 1;
      return loaderFrom((url) => ({
        slots: url.startsWith("https://site-a.test") ? [{ slot: "in-article", placementId: 111 }] : [],
      }));
    };
    // Wrap close to count calls.
    const factory = async (): Promise<PageLoader> => {
      const inner = await createLoader();
      return {
        load: (url) => inner.load(url),
        close: async () => {
          closed += 1;
          await inner.close();
        },
      };
    };

    // Only site-b (no deployUrl) selected -> factory is never called.
    const skippedOnly = await verifyDeployments({
      db,
      sitesDir: setup.sitesRoot,
      distDir: setup.remoteDist,
      registryDir: setup.registryDir,
      local: false,
      only: "site-b.test",
      createLoader: factory,
    });
    expect(skippedOnly.results).toEqual([]);
    expect(created).toBe(0);

    const outcome = await verifyDeployments({
      db,
      sitesDir: setup.sitesRoot,
      distDir: setup.remoteDist,
      registryDir: setup.registryDir,
      local: false,
      only: "site-a.test",
      createLoader: factory,
    });
    expect(outcome.results[0]!.ok).toBe(true);
    expect(created).toBe(1);
    expect(closed).toBe(1);

    // A caller-supplied loader is not closed by verifyDeployments.
    let externalClosed = 0;
    const external: PageLoader = {
      load: async (url) => ({
        url,
        finalUrl: url,
        status: 200,
        slots: [{ slot: "in-article", placementId: 111 }],
        consoleErrors: [],
        failedRequests: [],
      }),
      close: async () => {
        externalClosed += 1;
      },
    };
    const again = await verifyDeployments({
      db,
      sitesDir: setup.sitesRoot,
      distDir: setup.remoteDist,
      registryDir: setup.registryDir,
      local: false,
      only: "site-a.test",
      loader: external,
    });
    expect(again.results[0]!.ok).toBe(true);
    expect(externalClosed).toBe(0);
  });
});
