import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  activateSite,
  deactivateSite,
  errorsOf,
  isEntryOk,
  loadSite,
  normalizeSiteConfig,
  scaffoldSite,
  validateAllSites,
  validateSiteConfig,
  warningsOf,
  type SiteConfig,
} from "../src/site/config.js";
import { SiteConfigError, SiteValidationError } from "../src/site/errors.js";
import { isValidSnippet, listRegistryPlacementIds, readSnippet, scanRegistry } from "../src/site/registry.js";
import {
  cleanupDir,
  fixtureSnippet,
  makeRegistry,
  makeTempDir,
  postMarkdown,
  SAMPLE_REGISTRY_DIR,
  writeTempSite,
  writeText,
} from "./site-helpers.js";

let root: string;
let registryDir: string;

beforeEach(() => {
  root = makeTempDir("adsterra-site-config-");
  registryDir = makeRegistry(root, [111, 222, 333]);
});

afterEach(() => {
  cleanupDir(root);
});

function baseConfig(overrides: Partial<SiteConfig> = {}): SiteConfig {
  return {
    domain: "example.test",
    status: "active",
    adsterra: { domainId: 10, placements: { "in-article": { placementId: 111 } } },
    slots: { "in-article": { enabled: true } },
    ...overrides,
  };
}

function codes(issues: Array<{ code: string; severity: string }>, severity: "error" | "warning"): string[] {
  return issues.filter((i) => i.severity === severity).map((i) => i.code);
}

describe("normalizeSiteConfig (schema)", () => {
  it("normalizes defaults for placements, slots, and domainId", () => {
    const result = normalizeSiteConfig({
      domain: "example.test",
      status: "pending_approval",
      title: "Example",
      adsterra: { placements: { "in-article": { format: "native-banner" } } },
    });
    expect(result.errors).toEqual([]);
    expect(result.config).toMatchObject({
      domain: "example.test",
      status: "pending_approval",
      adsterra: { domainId: null, placements: { "in-article": { placementId: null, format: "native-banner" } } },
      slots: {},
    });
  });

  it("reports schema errors with paths", () => {
    const bad = normalizeSiteConfig({
      domain: "",
      status: "live",
      deployUrl: "ftp://example.test",
      adsterra: { domainId: 1.5, placements: { "in-article": { placementId: "123" } } },
    });
    expect(bad.config).toBeNull();
    expect(bad.errors.length).toBeGreaterThanOrEqual(4);
    expect(bad.errors.every((e) => e.severity === "error" && e.code === "config_schema")).toBe(true);
    expect(bad.errors.map((e) => e.path)).toEqual(
      expect.arrayContaining(["domain", "status", "deployUrl"]),
    );
  });

  it("rejects missing adsterra block or non-object input", () => {
    expect(normalizeSiteConfig({ domain: "example.test", status: "active" }).config).toBeNull();
    expect(normalizeSiteConfig(null).config).toBeNull();
    expect(normalizeSiteConfig([]).config).toBeNull();
  });
});

describe("validateSiteConfig — active site contract", () => {
  it("accepts a complete active configuration", () => {
    expect(validateSiteConfig(baseConfig(), { registryDir })).toEqual([]);
  });

  it("requires domainId, placementId, and a valid registry snippet for every enabled slot", () => {
    const missingDomain = validateSiteConfig(
      baseConfig({ adsterra: { domainId: null, placements: { "in-article": { placementId: 111 } } } }),
      { registryDir },
    );
    expect(codes(missingDomain, "error")).toContain("missing_domain_id");

    const missingPlacement = validateSiteConfig(
      baseConfig({
        slots: { "in-article": { enabled: true }, sidebar: { enabled: true } },
        adsterra: { domainId: 10, placements: { "in-article": { placementId: 111 } } },
      }),
      { registryDir },
    );
    expect(codes(missingPlacement, "error")).toEqual(["missing_placement"]);

    const missingSnippet = validateSiteConfig(
      baseConfig({ adsterra: { domainId: 10, placements: { "in-article": { placementId: 999 } } } }),
      { registryDir },
    );
    expect(codes(missingSnippet, "error")).toEqual(["snippet_missing"]);

    // Snippet file without a <script> tag is rejected.
    writeFileSync(path.join(registryDir, "444.html"), "<div>not a script</div>", "utf8");
    const invalidSnippet = validateSiteConfig(
      baseConfig({ adsterra: { domainId: 10, placements: { "in-article": { placementId: 444 } } } }),
      { registryDir },
    );
    expect(codes(invalidSnippet, "error")).toEqual(["snippet_invalid"]);
  });

  it("rejects unknown slots, invalid domains, and duplicate placementIds", () => {
    const unknown = validateSiteConfig(
      baseConfig({
        slots: { "in-article": { enabled: true }, "footer-banner": { enabled: true } },
        adsterra: {
          domainId: 10,
          placements: {
            "in-article": { placementId: 111 },
            "footer-banner": { placementId: 222 },
          },
        },
      }),
      { registryDir },
    );
    expect(codes(unknown, "error").filter((c) => c === "unknown_slot").length).toBeGreaterThanOrEqual(1);

    const badDomain = validateSiteConfig(baseConfig({ domain: "not a domain" }), { registryDir });
    expect(codes(badDomain, "error")).toContain("invalid_domain");

    const duplicate = validateSiteConfig(
      baseConfig({
        slots: { "in-article": { enabled: true }, popunder: { enabled: true } },
        adsterra: {
          domainId: 10,
          placements: {
            "in-article": { placementId: 111 },
            popunder: { placementId: 111 },
          },
        },
      }),
      { registryDir },
    );
    expect(codes(duplicate, "error")).toEqual(["duplicate_placement"]);
  });

  it("warns about placements on disabled slots", () => {
    const issues = validateSiteConfig(
      baseConfig({
        slots: { "in-article": { enabled: true }, sidebar: { enabled: false } },
        adsterra: {
          domainId: 10,
          placements: { "in-article": { placementId: 111 }, sidebar: { placementId: 222 } },
        },
      }),
      { registryDir },
    );
    expect(codes(issues, "error")).toEqual([]);
    expect(codes(issues, "warning")).toContain("placement_for_disabled_slot");
  });
});

describe("validateSiteConfig — pending/paused sites", () => {
  it("does not require domainId or placementIds but warns about configured missing snippets", () => {
    const pending = validateSiteConfig(
      {
        domain: "pending.test",
        status: "pending_approval",
        adsterra: {
          domainId: null,
          placements: { "in-article": { placementId: null }, sidebar: { placementId: 999 } },
        },
        slots: { "in-article": { enabled: true }, sidebar: { enabled: true } },
      },
      { registryDir },
    );
    expect(codes(pending, "error")).toEqual([]);
    expect(codes(pending, "warning")).toContain("snippet_missing_inactive");
  });

  it("warns when no slot is enabled", () => {
    const issues = validateSiteConfig(
      { domain: "empty.test", status: "paused", adsterra: { domainId: null, placements: {} }, slots: {} },
      { registryDir },
    );
    expect(codes(issues, "error")).toEqual([]);
    expect(codes(issues, "warning")).toContain("no_enabled_slots");
  });
});

describe("loadSite / validateAllSites", () => {
  it("validates the bundled sample sites cleanly", () => {
    const summary = validateAllSites("sites", {
      registryDir: SAMPLE_REGISTRY_DIR,
      checkContent: true,
    });
    expect(summary.ok).toBe(true);
    expect(summary.sites.map((s) => s.config?.domain).sort()).toEqual([
      "example-life.com",
      "example-tech.com",
    ]);
    for (const entry of summary.sites) {
      expect(errorsOf(entry)).toEqual([]);
      expect(isEntryOk(entry)).toBe(true);
    }
    expect(registryDir).not.toBe(SAMPLE_REGISTRY_DIR);
  });

  it("reports missing config, invalid JSON, content errors, and missing posts", () => {
    const sitesRoot = path.join(root, "sites");
    mkdirSync(path.join(sitesRoot, "no-config"), { recursive: true });
    expect(errorsOf(loadSite(path.join(sitesRoot, "no-config"), { registryDir }))[0]!.code).toBe(
      "config_missing",
    );

    writeText(sitesRoot, "bad-json/site.config.json", "{ not json");
    expect(errorsOf(loadSite(path.join(sitesRoot, "bad-json"), { registryDir }))[0]!.code).toBe(
      "config_invalid_json",
    );

    // Active site with zero posts -> error no_content.
    const activeNoContent = writeTempSite(sitesRoot, {
      domain: "active-empty.test",
      status: "active",
      domainId: 10,
      slots: { "in-article": { enabled: true } },
      placements: { "in-article": { placementId: 111 } },
      posts: [],
    });
    // writeTempSite creates a default post when posts is omitted; remove it.
    cleanupDir(path.join(activeNoContent, "content"));
    const activeEntry = loadSite(activeNoContent, { registryDir });
    expect(codes(activeEntry.issues, "error")).toContain("no_content");

    // Pending site with zero posts -> warning only.
    const pendingNoContent = writeTempSite(sitesRoot, {
      domain: "pending-empty.test",
      status: "pending_approval",
      posts: [],
    });
    cleanupDir(path.join(pendingNoContent, "content"));
    const pendingEntry = loadSite(pendingNoContent, { registryDir });
    expect(codes(pendingEntry.issues, "error")).toEqual([]);
    expect(codes(pendingEntry.issues, "warning")).toContain("no_content_pending");

    // Invalid frontmatter -> content_invalid.
    const badContent = writeTempSite(sitesRoot, {
      domain: "bad-content.test",
      status: "pending_approval",
      posts: [{ slug: "rusak", markdown: "---\ntitle: x\n---\n\nIsi tanpa description & date." }],
    });
    const badEntry = loadSite(badContent, { registryDir });
    expect(codes(badEntry.issues, "error")).toContain("content_invalid");
  });

  it("flags duplicate domains across site folders", () => {
    const sitesRoot = path.join(root, "dup-sites");
    writeTempSite(sitesRoot, { folder: "a", domain: "same.test", status: "pending_approval" });
    writeTempSite(sitesRoot, { folder: "b", domain: "same.test", status: "pending_approval" });
    const summary = validateAllSites(sitesRoot, { registryDir });
    expect(summary.ok).toBe(false);
    expect(summary.duplicateDomains).toEqual(["same.test"]);
    expect(summary.sites.every((s) => codes(s.issues, "error").includes("duplicate_domain"))).toBe(
      true,
    );
  });
});

describe("scaffoldSite", () => {
  it("scaffolds a pending_approval site with a draft article and no ad IDs/snippets", () => {
    const sitesRoot = path.join(root, "sites");
    const result = scaffoldSite({
      sitesDir: sitesRoot,
      domain: "NewSite.Example",
      title: "New Site",
      description: "Deskripsi situs baru",
      category: "Lifestyle",
      now: new Date("2027-01-02T03:00:00.000Z"),
    });
    expect(result.domain).toBe("newsite.example");
    expect(existsSync(result.configPath)).toBe(true);
    expect(existsSync(result.articlePath)).toBe(true);
    const raw = JSON.parse(readFileSync(result.configPath, "utf8")) as SiteConfig;
    expect(raw).toMatchObject({
      domain: "newsite.example",
      demo: false,
      status: "pending_approval",
      title: "New Site",
      description: "Deskripsi situs baru",
      category: "Lifestyle",
      adsterra: {
        domainId: null,
        placements: { "in-article": { placementId: null, format: "native-banner" } },
      },
      slots: { "in-article": { enabled: true } },
    });
    const article = readFileSync(result.articlePath, "utf8");
    expect(article).toContain("date: 2027-01-02");
    expect(article).toContain("draft: true");
    const entry = loadSite(result.dir, { registryDir, checkContent: true });
    expect(errorsOf(entry)).toEqual([]);
    expect(warningsOf(entry).map((issue) => issue.code)).toContain("no_content_pending");

    expect(() => scaffoldSite({ sitesDir: sitesRoot, domain: "newsite.example" })).toThrow(
      SiteConfigError,
    );
    expect(() => scaffoldSite({ sitesDir: sitesRoot, domain: "bukan domain" })).toThrow(
      SiteConfigError,
    );
  });
});

describe("activateSite / deactivateSite", () => {
  it("activates a pending site only when every enabled slot has a placement + snippet", () => {
    const sitesRoot = path.join(root, "sites");
    const siteDir = writeTempSite(sitesRoot, {
      domain: "pending.test",
      status: "pending_approval",
      slots: { "in-article": { enabled: true }, sidebar: { enabled: true } },
      placements: { "in-article": { placementId: null }, sidebar: { placementId: null } },
    });
    const configPath = path.join(siteDir, "site.config.json");
    const before = readFileSync(configPath, "utf8");

    // Missing sidebar placement -> refuses and leaves the file untouched.
    expect(() =>
      activateSite({
        sitesDir: sitesRoot,
        registryDir,
        domain: "pending.test",
        domainId: 55,
        placements: [{ slot: "in-article", placementId: 111 }],
      }),
    ).toThrow(SiteValidationError);
    expect(readFileSync(configPath, "utf8")).toBe(before);

    // Unknown slot -> SiteConfigError.
    expect(() =>
      activateSite({
        sitesDir: sitesRoot,
        registryDir,
        domain: "pending.test",
        domainId: 55,
        placements: [
          { slot: "in-article", placementId: 111 },
          { slot: "sidebar", placementId: 222 },
          { slot: "footer-banner", placementId: 333 },
        ],
      }),
    ).toThrow(SiteConfigError);

    // Missing registry snippet -> SiteValidationError mentioning snippet_missing.
    try {
      activateSite({
        sitesDir: sitesRoot,
        registryDir,
        domain: "pending.test",
        domainId: 55,
        placements: [
          { slot: "in-article", placementId: 999 },
          { slot: "sidebar", placementId: 222 },
        ],
      });
      throw new Error("expected activation to fail");
    } catch (err) {
      expect(err).toBeInstanceOf(SiteValidationError);
      expect((err as SiteValidationError).issues.map((i) => i.code)).toContain("snippet_missing");
    }
    expect(readFileSync(configPath, "utf8")).toBe(before);

    // Valid activation writes domainId + placement ids + status=active.
    const result = activateSite({
      sitesDir: sitesRoot,
      registryDir,
      domain: "pending.test",
      domainId: 55,
      placements: [
        { slot: "in-article", placementId: 111 },
        { slot: "sidebar", placementId: 222 },
      ],
    });
    expect(result.config.status).toBe("active");
    expect(result.config.adsterra.domainId).toBe(55);
    expect(result.config.adsterra.placements["in-article"]!.placementId).toBe(111);
    expect(result.config.adsterra.placements.sidebar!.placementId).toBe(222);
    expect(result.entry.config?.status).toBe("active");
    const rawAfter = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
    expect(rawAfter.status).toBe("active");
    expect((rawAfter.adsterra as { domainId: number }).domainId).toBe(55);
  });

  it("deactivateSite pauses the site but keeps placement IDs", () => {
    const sitesRoot = path.join(root, "sites");
    writeTempSite(sitesRoot, {
      domain: "active.test",
      status: "active",
      domainId: 10,
      slots: { "in-article": { enabled: true } },
      placements: { "in-article": { placementId: 111 } },
    });
    const result = deactivateSite({ sitesDir: sitesRoot, registryDir, domain: "active.test" });
    expect(result.config.status).toBe("paused");
    expect(result.config.adsterra.placements["in-article"]!.placementId).toBe(111);
    expect(result.entry.config?.status).toBe("paused");
    expect(errorsOf(result.entry)).toEqual([]);
    expect(warningsOf(result.entry)).toEqual([]);

    expect(() =>
      deactivateSite({ sitesDir: sitesRoot, registryDir, domain: "missing.test" }),
    ).toThrow(SiteConfigError);
  });
});

describe("registry helpers", () => {
  it("lists, scans, reads, and validates snippets", () => {
    const ids = listRegistryPlacementIds(SAMPLE_REGISTRY_DIR);
    expect(ids).toEqual([34845646, 34854561, 34895644, 34899999, 34900001]);
    const entries = scanRegistry(SAMPLE_REGISTRY_DIR);
    expect(entries).toHaveLength(5);
    const first = entries[0]!;
    expect(first.placementId).toBe(34845646);
    expect(first.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(first.bytes).toBeGreaterThan(20);
    expect(first.html).toContain("<script");
    expect(readSnippet(registryDir, 111)).toBe(fixtureSnippet(111));
    expect(readSnippet(registryDir, 404)).toBeNull();
    expect(listRegistryPlacementIds(path.join(root, "nope"))).toEqual([]);
    expect(scanRegistry(path.join(root, "nope"))).toEqual([]);
    expect(isValidSnippet("<script src='//x'></script>")).toBe(true);
    expect(isValidSnippet("   ")).toBe(false);
    expect(isValidSnippet("<div>ad</div>")).toBe(false);
  });

  it("only reads numeric .html files as registry entries", () => {
    writeFileSync(path.join(registryDir, "README.md"), "# docs", "utf8");
    writeFileSync(path.join(registryDir, "abc.html"), "<script></script>", "utf8");
    expect(listRegistryPlacementIds(registryDir)).toEqual([111, 222, 333]);
    expect(existsSync(path.join(registryDir, "111.html"))).toBe(true);
  });
});
