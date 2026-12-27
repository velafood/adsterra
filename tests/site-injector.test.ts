import { writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AD_SLOT_MARKER_RE,
  adSlotMarker,
  injectAds,
  renderAdSlot,
} from "../src/site/injector.js";
import {
  cleanupDir,
  fixtureSnippet,
  makeRegistry,
  makeTempDir,
} from "./site-helpers.js";

let root: string;
let registryDir: string;

beforeEach(() => {
  root = makeTempDir("adsterra-injector-");
  registryDir = makeRegistry(root, [111, 222, 333]);
});

afterEach(() => {
  cleanupDir(root);
});

const ACTIVE_PLACEMENTS = {
  "header-banner": { placementId: 111 },
  "in-article": { placementId: 222 },
  popunder: { placementId: 333 },
};

describe("injectAds", () => {
  it("replaces every marker with a verifiable wrapper containing the registry snippet when active", () => {
    const html = [
      "<html><body>",
      adSlotMarker("header-banner"),
      "<main><p>Artikel.</p>",
      adSlotMarker("in-article"),
      "</main>",
      adSlotMarker("popunder"),
      "</body></html>",
    ].join("\n");

    const result = injectAds(html, {
      status: "active",
      placements: ACTIVE_PLACEMENTS,
      registryDir,
    });

    expect(result.removed).toEqual([]);
    expect(result.missing).toEqual([]);
    expect(result.injected).toEqual([
      { slot: "header-banner", placementId: 111 },
      { slot: "in-article", placementId: 222 },
      { slot: "popunder", placementId: 333 },
    ]);
    expect(result.html).toContain(
      '<div class="ad-slot" data-ad-slot="header-banner" data-placement-id="111">',
    );
    expect(result.html).toContain(
      '<div class="ad-slot" data-ad-slot="in-article" data-placement-id="222">',
    );
    expect(result.html).toContain(
      '<div class="ad-slot" data-ad-slot="popunder" data-placement-id="333">',
    );
    expect(result.html).toContain(fixtureSnippet(111).trim());
    expect(result.html).not.toMatch(AD_SLOT_MARKER_RE);
    // Snippets keep their relative order around the content.
    expect(result.html.indexOf('data-ad-slot="header-banner"')).toBeLessThan(
      result.html.indexOf("<main>"),
    );
    expect(result.html.indexOf('data-ad-slot="in-article"')).toBeGreaterThan(
      result.html.indexOf("<main>"),
    );
  });

  it("is idempotent: injecting an already injected document changes nothing", () => {
    const html = `<body>${adSlotMarker("in-article")}</body>`;
    const first = injectAds(html, {
      status: "active",
      placements: ACTIVE_PLACEMENTS,
      registryDir,
    });
    const second = injectAds(first.html, {
      status: "active",
      placements: ACTIVE_PLACEMENTS,
      registryDir,
    });
    expect(second.html).toBe(first.html);
    expect(second.injected).toEqual([]);
    expect(second.removed).toEqual([]);
  });

  it("removes all markers and injects nothing when pending or paused", () => {
    const html = `<body>${adSlotMarker("in-article")}${adSlotMarker("popunder")}</body>`;
    for (const status of ["pending_approval", "paused"] as const) {
      const result = injectAds(html, { status, placements: ACTIVE_PLACEMENTS, registryDir });
      expect(result.injected).toEqual([]);
      expect(result.html).toBe("<body></body>");
      expect(result.removed).toEqual(["in-article", "popunder"]);
    }
  });

  it("records and removes markers whose snippet or placement is missing, and unknown slots", () => {
    const html = `${adSlotMarker("in-article")}${adSlotMarker("sidebar")}${adSlotMarker("footer-banner")}`;
    const result = injectAds(html, {
      status: "active",
      placements: {
        "in-article": { placementId: 999 }, // no snippet in registry
        sidebar: { placementId: null }, // enabled but not mapped
        // footer-banner: not a known slot at all
      },
      registryDir,
    });
    expect(result.injected).toEqual([]);
    expect(result.missing).toEqual(["in-article"]);
    expect(result.removed).toEqual(["in-article", "sidebar", "footer-banner"]);
    expect(result.html).toBe("");
  });

  it("preserves dollar signs in snippets (no String.replace $ patterns)", () => {
    const tricky = `<script>var price = "$& $1 $$ $'";</script>`;
    const customDir = makeRegistry(`${root}/dollar`, [777]);
    // Overwrite the snippet with content containing String.replace special patterns.
    writeFileSync(`${customDir}/777.html`, tricky, "utf8");

    const result = injectAds(`<div>${adSlotMarker("in-article")}</div>`, {
      status: "active",
      placements: { "in-article": { placementId: 777 } },
      registryDir: customDir,
    });
    expect(result.html).toContain(tricky);
  });

  it("replaces duplicate markers for the same slot everywhere", () => {
    const html = `<p>a</p>${adSlotMarker("in-article")}<p>b</p>${adSlotMarker("in-article")}`;
    const result = injectAds(html, {
      status: "active",
      placements: { "in-article": { placementId: 222 } },
      registryDir,
    });
    expect(result.injected).toHaveLength(2);
    expect(result.html.match(/data-ad-slot="in-article"/g)).toHaveLength(2);
    expect(result.html).not.toContain("<!-- ad-slot:");
  });

  it("renders a safe wrapper via renderAdSlot", () => {
    expect(renderAdSlot("in-article", 222, "  <script>x</script>\n")).toBe(
      '<div class="ad-slot" data-ad-slot="in-article" data-placement-id="222">\n<script>x</script>\n</div>',
    );
  });
});
