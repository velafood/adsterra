import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { alertsFromDeploymentResults } from "../src/alerts/engine.js";
import { openDatabase } from "../src/db/database.js";
import { getSentAlertKeys, listDeployments } from "../src/db/repository.js";
import { buildAllSites } from "../src/site/builder.js";
import type { LoadedPage, PageLoader } from "../src/site/loader.js";
import { createWorkerJobs } from "../src/worker/jobs.js";
import { statsResponse } from "./helpers.js";
import {
  cleanupDir,
  makeRegistry,
  makeTempDir,
  SAMPLE_REGISTRY_DIR,
  writeTempSite,
} from "./site-helpers.js";

describe("alertsFromDeploymentResults", () => {
  const date = "2026-12-27";

  it("creates one critical alert per failed site and ignores passed sites", () => {
    const alerts = alertsFromDeploymentResults(
      [
        {
          domain: "a.test",
          ok: false,
          pagesChecked: 5,
          placementsExpected: 6,
          placementsFound: 2,
          issues: ["/:slot_missing:in-article:1"],
        },
        {
          domain: "b.test",
          ok: true,
          pagesChecked: 3,
          placementsExpected: 0,
          placementsFound: 0,
          issues: [],
        },
        {
          domain: "c.test",
          ok: false,
          pagesChecked: 2,
          placementsExpected: 2,
          placementsFound: 0,
          issues: ["i1", "i2", "i3", "i4"],
        },
      ],
      date,
    );
    expect(alerts).toHaveLength(2);
    expect(alerts[0]).toMatchObject({
      key: "deploy_verification_failed:a.test:2026-12-27",
      code: "deploy_verification_failed",
      severity: "critical",
      date,
    });
    expect(alerts[0]!.message).toContain("2/6 placement, 5 halaman");
    expect(alerts[0]!.message).toContain("slot_missing");
    expect(alerts[0]!.message).toContain('site verify --site a.test');
    expect(alerts[1]!.key).toBe("deploy_verification_failed:c.test:2026-12-27");
    expect(alerts[1]!.message).toContain("i1; i2; i3 (+1 lainnya)");
  });

  it("falls back to a generic reason when no issues are listed", () => {
    const alerts = alertsFromDeploymentResults(
      [{ domain: "d.test", ok: false, pagesChecked: 1, placementsExpected: 1, placementsFound: 0, issues: [] }],
      date,
    );
    expect(alerts[0]!.message).toContain("slot iklan yang diharapkan tidak ditemukan");
    expect(alertsFromDeploymentResults([], date)).toEqual([]);
  });
});

describe("worker job verify-sites", () => {
  let root: string;
  let sitesRoot: string;
  let registryDir: string;
  let distDir: string;

  beforeEach(() => {
    root = makeTempDir("adsterra-verify-job-");
    sitesRoot = path.join(root, "sites");
    registryDir = makeRegistry(root, [111]);
    distDir = path.join(root, "dist");
    writeTempSite(sitesRoot, {
      domain: "deploy-site.test",
      status: "active",
      domainId: 10,
      deployUrl: "https://deploy-site.test",
      slots: { "in-article": { enabled: true } },
      placements: { "in-article": { placementId: 111 } },
    });
    buildAllSites({ sitesDir: sitesRoot, registryDir, distDir });
  });

  afterEach(() => {
    cleanupDir(root);
  });

  function stubClient() {
    return {
      getDomains: async () => [],
      getPlacements: async () => [],
      getSmartLinks: async () => [],
      getStats: async () => statsResponse([]),
    };
  }

  it("records a passed deployment and sends no alert when every slot is present", async () => {
    const db = openDatabase(":memory:");
    const messages: string[] = [];
    let loaderCreated = 0;
    const loader: PageLoader = {
      load: async (url): Promise<LoadedPage> => ({
        url,
        finalUrl: url,
        status: 200,
        slots: [{ slot: "in-article", placementId: 111 }],
        consoleErrors: [],
        failedRequests: [],
      }),
      close: async () => {},
    };
    const jobs = createWorkerJobs({
      db,
      client: stubClient(),
      notify: async (text) => {
        messages.push(text);
      },
      now: () => new Date("2026-12-27T00:45:00.000Z"),
      sitesDir: sitesRoot,
      adsRegistryDir: registryDir,
      siteDistDir: distDir,
      createSiteLoader: async () => {
        loaderCreated += 1;
        return loader;
      },
    });
    const job = jobs.find((j) => j.name === "verify-sites")!;
    expect(job.schedule).toEqual({ kind: "daily", timeUtc: "00:45" });

    await job.run();
    expect(messages).toEqual([]);
    expect(loaderCreated).toBe(1);
    const rows = listDeployments(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      siteDomain: "deploy-site.test",
      ok: true,
      status: "passed",
      pagesChecked: 2,
      placementsExpected: 1, // only the article page has the in-article slot
      placementsFound: 1,
      targetUrl: "https://deploy-site.test",
    });
    db.close();
  });

  it("records failed deployments, sends one critical alert, and dedupes on repeat runs", async () => {
    const db = openDatabase(":memory:");
    const messages: string[] = [];
    const failingLoader: PageLoader = {
      load: async (url): Promise<LoadedPage> => ({
        url,
        finalUrl: url,
        status: 200,
        slots: [],
        consoleErrors: [],
        failedRequests: [],
      }),
      close: async () => {},
    };
    const jobs = createWorkerJobs({
      db,
      client: stubClient(),
      notify: async (text) => {
        messages.push(text);
      },
      now: () => new Date("2026-12-27T00:45:00.000Z"),
      sitesDir: sitesRoot,
      adsRegistryDir: registryDir,
      siteDistDir: distDir,
      createSiteLoader: async () => failingLoader,
    });
    const job = jobs.find((j) => j.name === "verify-sites")!;

    await job.run();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("Verifikasi Deploy — 1 notifikasi");
    expect(messages[0]).toContain("[CRITICAL]");
    expect(messages[0]).toContain("deploy-site.test");
    expect(messages[0]).toContain("slot_missing:in-article:111");
    expect(messages[0]).toContain("0/1 placement");
    expect(getSentAlertKeys(db, ["deploy_verification_failed:deploy-site.test:2026-12-27"]).size).toBe(1);

    const rows = listDeployments(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: "failed",
      ok: false,
      pagesChecked: 2,
      placementsExpected: 1,
      placementsFound: 0,
      issues: ["/posts/artikel-uji/:slot_missing:in-article:111"],
    });

    // Same day repeat: another deployment row is recorded but the alert is deduped.
    await job.run();
    expect(listDeployments(db)).toHaveLength(2);
    expect(messages).toHaveLength(1);
    db.close();
  });

  it("skips sites without deployUrl without creating a browser loader", async () => {
    const db = openDatabase(":memory:");
    const localSites = path.join(root, "local-sites");
    const localRegistry = makeRegistry(path.join(root, "local-reg"), [111]);
    const localDist = path.join(root, "local-dist");
    writeTempSite(localSites, {
      domain: "local-only.test",
      status: "active",
      domainId: 10,
      slots: { "in-article": { enabled: true } },
      placements: { "in-article": { placementId: 111 } },
    });
    buildAllSites({ sitesDir: localSites, registryDir: localRegistry, distDir: localDist });
    let loaderCreated = 0;
    const messages: string[] = [];
    const jobs = createWorkerJobs({
      db,
      client: stubClient(),
      notify: async (text) => {
        messages.push(text);
      },
      now: () => new Date("2026-12-27T00:45:00.000Z"),
      sitesDir: localSites,
      adsRegistryDir: localRegistry,
      siteDistDir: localDist,
      createSiteLoader: async () => {
        loaderCreated += 1;
        throw new Error("loader must not be created");
      },
    });
    await jobs.find((j) => j.name === "verify-sites")!.run();
    expect(loaderCreated).toBe(0);
    expect(messages).toEqual([]);
    expect(listDeployments(db)).toEqual([]);
    expect(SAMPLE_REGISTRY_DIR).toContain("ads");
    db.close();
  });
});
