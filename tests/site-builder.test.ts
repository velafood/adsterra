import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildAllSites, buildSite, type BuildManifest } from "../src/site/builder.js";
import { SiteBuildError } from "../src/site/errors.js";
import {
  cleanupDir,
  makeRegistry,
  makeTempDir,
  postMarkdown,
  SAMPLE_REGISTRY_DIR,
  writeTempSite,
  writeText,
} from "./site-helpers.js";

let root: string;
let distDir: string;

beforeEach(() => {
  root = makeTempDir("adsterra-builder-");
  distDir = path.join(root, "dist");
});

afterEach(() => {
  cleanupDir(root);
});

function read(file: string): string {
  return readFileSync(file, "utf8");
}

function readManifest(domain: string): BuildManifest {
  return JSON.parse(read(path.join(distDir, domain, "manifest.json"))) as BuildManifest;
}

describe("buildAllSites — bundled sample sites", () => {
  it("builds the active site with ads injected and the pending site without any ad code", () => {
    const result = buildAllSites({
      sitesDir: "sites",
      registryDir: SAMPLE_REGISTRY_DIR,
      distDir,
      now: new Date("2026-12-27T00:00:00.000Z"),
    });
    expect(result.builtAt).toBe("2026-12-27T00:00:00.000Z");
    expect(result.sites.map((s) => s.domain).sort()).toEqual([
      "example-life.com",
      "example-tech.com",
    ]);

    const tech = result.sites.find((s) => s.domain === "example-tech.com")!;
    expect(tech.status).toBe("active");
    expect(tech.pages).toEqual([
      "/",
      "/posts/checklist-sebelum-menambah-iklan/",
      "/posts/memahami-cpm-dan-ctr-untuk-pemula/",
      "/posts/otomasi-publisher-dengan-ai-agent/",
      "/about/",
    ]);
    expect(tech.adsInjected).toBe(13); // home 2 + 3 articles x 3 + about 2
    expect(tech.placements).toHaveLength(3);
    expect(tech.placements).toEqual(
      expect.arrayContaining([
        { slot: "header-banner", placementId: 34854561 },
        { slot: "in-article", placementId: 34845646 },
        { slot: "popunder", placementId: 34895644 },
      ]),
    );

    const out = path.join(distDir, "example-tech.com");
    for (const rel of [
      "index.html",
      "about/index.html",
      "posts/otomasi-publisher-dengan-ai-agent/index.html",
      "posts/memahami-cpm-dan-ctr-untuk-pemula/index.html",
      "posts/checklist-sebelum-menambah-iklan/index.html",
      "styles.css",
      "robots.txt",
      "sitemap.xml",
      "feed.xml",
      "manifest.json",
    ]) {
      expect(existsSync(path.join(out, rel))).toBe(true);
    }

    const home = read(path.join(out, "index.html"));
    expect(home).toContain(
      '<div class="ad-slot" data-ad-slot="header-banner" data-placement-id="34854561">',
    );
    expect(home).toContain(
      '<div class="ad-slot" data-ad-slot="popunder" data-placement-id="34895644">',
    );
    expect(home).toContain('<script data-adsterra-fixture="34854561">');
    expect(home).not.toContain('data-ad-slot="sidebar"'); // disabled slot
    expect(home).not.toContain('data-ad-slot="social-bar"'); // disabled slot
    expect(home).not.toContain('data-ad-slot="in-article"'); // article-only slot
    expect(home).not.toContain("<!-- ad-slot:");
    expect(home).toContain('href="/posts/otomasi-publisher-dengan-ai-agent/"');
    expect(home).toContain("Otomasi Publisher dengan AI Agent");
    expect(home).toContain('<meta property="og:type" content="website">');
    expect(home).toContain('<meta property="og:url" content="https://example-tech.com/">');
    expect(home).toContain('<meta property="og:site_name" content="Example Tech">');
    expect(home).toContain('<meta property="og:locale" content="id_ID">');
    expect(home).toContain(
      '<link rel="alternate" type="application/atom+xml" title="Example Tech Atom Feed" href="https://example-tech.com/feed.xml">',
    );
    expect(home).toContain('<meta name="twitter:card" content="summary">');
    expect(home).not.toContain("application/ld+json");

    const article = read(path.join(out, "posts/otomasi-publisher-dengan-ai-agent/index.html"));
    expect(article).toContain(
      '<div class="ad-slot" data-ad-slot="in-article" data-placement-id="34845646">',
    );
    expect(article).toContain('data-ad-slot="header-banner"');
    expect(article).toContain('data-ad-slot="popunder"');
    expect(article).not.toContain("<!-- ad-slot:");
    // in-article slot sits after the first rendered paragraph, before the next heading.
    const firstParagraphEnd = article.indexOf("sebelum terbit.");
    const inArticlePos = article.indexOf('data-ad-slot="in-article"');
    const nextHeading = article.indexOf("Tiga lapisan");
    expect(firstParagraphEnd).toBeGreaterThan(-1);
    expect(inArticlePos).toBeGreaterThan(firstParagraphEnd);
    expect(inArticlePos).toBeLessThan(nextHeading);
    expect(article).toContain('<meta property="og:type" content="article">');
    expect(article).toContain(
      '<meta property="og:url" content="https://example-tech.com/posts/otomasi-publisher-dengan-ai-agent/">',
    );
    expect(article).toContain(
      '<meta property="article:published_time" content="2026-12-22T00:00:00.000Z">',
    );
    expect(article).toContain('<meta property="article:tag" content="otomasi">');
    expect(article).toContain('<meta property="article:tag" content="ai-agent">');
    const jsonLdMatch = /<script type="application\/ld\+json">([^<]+)<\/script>/.exec(article);
    expect(jsonLdMatch).not.toBeNull();
    const jsonLd = JSON.parse(jsonLdMatch![1]!) as Record<string, unknown>;
    expect(jsonLd).toMatchObject({
      "@context": "https://schema.org",
      "@type": "Article",
      headline: "Otomasi Publisher dengan AI Agent: Mulai dari Mana?",
      datePublished: "2026-12-22",
      mainEntityOfPage: {
        "@type": "WebPage",
        "@id": "https://example-tech.com/posts/otomasi-publisher-dengan-ai-agent/",
      },
      keywords: "otomasi, ai-agent, publisher",
    });

    const feed = read(path.join(out, "feed.xml"));
    expect(feed).toContain('<feed xmlns="http://www.w3.org/2005/Atom">');
    expect(feed).toContain("<title>Example Tech</title>");
    expect(feed).toContain("<link href=\"https://example-tech.com/\" rel=\"alternate\"/>");
    expect(feed).toContain("<link href=\"https://example-tech.com/feed.xml\" rel=\"self\"/>");
    expect(feed).toContain("<id>https://example-tech.com/posts/otomasi-publisher-dengan-ai-agent/</id>");
    expect(feed).toContain("<summary>Panduan praktis menyusun alur kerja publisher");
    expect(feed).not.toContain("<!-- ad-slot:");

    const about = read(path.join(out, "about/index.html"));
    expect(about).toContain('data-ad-slot="header-banner"');
    expect(about).toContain('data-ad-slot="popunder"');
    expect(about).not.toContain('data-ad-slot="in-article"');

    const sitemap = read(path.join(out, "sitemap.xml"));
    expect(sitemap).toContain("<loc>https://example-tech.com/</loc>");
    expect(sitemap).toContain(
      "<loc>https://example-tech.com/posts/otomasi-publisher-dengan-ai-agent/</loc>",
    );
    expect(sitemap).toContain("<lastmod>2026-12-22</lastmod>");
    expect(read(path.join(out, "robots.txt"))).toContain("Allow: /");
    expect(read(path.join(out, "styles.css")).length).toBeGreaterThan(100);

    const techManifest = readManifest("example-tech.com");
    expect(techManifest.status).toBe("active");
    expect(techManifest.pages).toHaveLength(5);
    expect(techManifest.placements).toHaveLength(3);
    const expectedTotal = techManifest.pages.reduce(
      (sum, page) => sum + page.expectedPlacements.length,
      0,
    );
    expect(expectedTotal).toBe(tech.adsInjected);
    expect(techManifest.pages.find((p) => p.path === "/")!.expectedPlacements.map((p) => p.slot)).toEqual([
      "header-banner",
      "popunder",
    ]);
    expect(
      techManifest.pages
        .find((p) => p.path === "/posts/otomasi-publisher-dengan-ai-agent/")!
        .expectedPlacements.map((p) => p.slot),
    ).toEqual(["header-banner", "in-article", "popunder"]);

    // Pending site: pages built, zero ad code, empty expected placements.
    const life = result.sites.find((s) => s.domain === "example-life.com")!;
    expect(life.status).toBe("pending_approval");
    expect(life.adsInjected).toBe(0);
    expect(life.placements).toEqual([]);
    expect(life.pages).toEqual([
      "/",
      "/posts/tips-mengatur-anggaran-bulanan/",
      "/posts/rutinitas-pagi-sederhana/",
    ]);
    for (const page of life.pages) {
      const rel =
        page === "/" ? "index.html" : path.join(page.replace(/^\/+|\/+$/g, ""), "index.html");
      const html = read(path.join(distDir, "example-life.com", rel));
      expect(html).not.toContain("data-ad-slot");
      expect(html).not.toContain("data-adsterra-fixture");
      expect(html).not.toContain("<!-- ad-slot:");
    }
    const lifeManifest = readManifest("example-life.com");
    expect(lifeManifest.pages.every((p) => p.expectedPlacements.length === 0)).toBe(true);
    expect(lifeManifest.placements).toEqual([]);
    expect(read(path.join(distDir, "example-life.com", "sitemap.xml"))).toContain(
      "<loc>https://example-life.com/</loc>",
    );
  });

  it("builds a single site with --site and removes stale files on rebuild", () => {
    const single = buildAllSites({
      sitesDir: "sites",
      registryDir: SAMPLE_REGISTRY_DIR,
      distDir,
      only: "example-life.com",
    });
    expect(single.sites).toHaveLength(1);
    expect(single.sites[0]!.domain).toBe("example-life.com");
    expect(existsSync(path.join(distDir, "example-tech.com"))).toBe(false);

    const out = path.join(distDir, "example-life.com");
    writeFileSync(path.join(out, "stale.html"), "old", "utf8");
    buildSite(path.resolve("sites/example-life.com"), {
      registryDir: SAMPLE_REGISTRY_DIR,
      distDir,
    });
    expect(existsSync(path.join(out, "stale.html"))).toBe(false);
  });

  it("builds an optional privacy page, nav link, sitemap entry, and manifest page", () => {
    const sitesRoot = path.join(root, "sites");
    const registryDir = makeRegistry(root, [111]);
    const siteDir = writeTempSite(sitesRoot, {
      domain: "privacy.test",
      status: "pending_approval",
      posts: [
        {
          slug: "artikel",
          markdown: postMarkdown({
            title: "Artikel & <Uji>",
            description: "Deskripsi dengan & dan <tag>.",
            date: "2027-01-02",
          }),
        },
      ],
    });
    writeText(
      siteDir,
      "content/privacy.md",
      "---\ntitle: Kebijakan Privasi\ndescription: Cara kami menangani data\n---\n\nIsi kebijakan privasi.",
    );
    const built = buildSite(siteDir, {
      registryDir,
      distDir,
      now: new Date("2027-01-02T03:00:00.000Z"),
    });
    expect(built.pages).toEqual(["/", "/posts/artikel/", "/privacy/"]);
    const out = path.join(distDir, "privacy.test");
    const privacy = read(path.join(out, "privacy", "index.html"));
    expect(privacy).toContain("<h1>Kebijakan Privasi</h1>");
    expect(privacy).toContain("Isi kebijakan privasi.");
    expect(privacy).toContain('<a href="/privacy/">Privacy</a>');
    expect(privacy).toContain('<a href="/feed.xml">Feed</a>');
    expect(read(path.join(out, "sitemap.xml"))).toContain(
      "<loc>https://privacy.test/privacy/</loc>",
    );
    const manifest = readManifest("privacy.test");
    expect(manifest.pages.map((page) => page.path)).toEqual(["/", "/posts/artikel/", "/privacy/"]);
    const feed = read(path.join(out, "feed.xml"));
    expect(feed).toContain("<title>Artikel &amp; &lt;Uji&gt;</title>");
    expect(feed).toContain("<summary>Deskripsi dengan &amp; dan &lt;tag&gt;.</summary>");
    const article = read(path.join(out, "posts", "artikel", "index.html"));
    expect(article).toContain("\\u003cUji\\u003e");
  });

  it("rejects unknown sites and empty sites directories", () => {
    expect(() =>
      buildAllSites({
        sitesDir: "sites",
        registryDir: SAMPLE_REGISTRY_DIR,
        distDir,
        only: "unknown.example",
      }),
    ).toThrow(SiteBuildError);
    expect(() =>
      buildAllSites({ sitesDir: path.join(root, "empty"), registryDir: SAMPLE_REGISTRY_DIR, distDir }),
    ).toThrow(SiteBuildError);
  });
});

describe("buildAllSites — validation and content edge cases", () => {
  it("refuses to build an invalid active site and leaves no output behind", () => {
    const sitesRoot = path.join(root, "sites");
    const registryDir = makeRegistry(root, [111]);
    writeTempSite(sitesRoot, {
      domain: "broken.test",
      status: "active",
      domainId: 10,
      slots: { "in-article": { enabled: true } },
      placements: { "in-article": { placementId: 999 } }, // snippet not in registry
    });

    try {
      buildAllSites({ sitesDir: sitesRoot, registryDir, distDir });
      throw new Error("expected build to fail");
    } catch (err) {
      expect(err).toBeInstanceOf(SiteBuildError);
      expect((err as SiteBuildError).issues.map((i) => i.code)).toContain("snippet_missing");
    }
    expect(existsSync(path.join(distDir, "broken.test"))).toBe(false);
  });

  it("refuses to build when content frontmatter is invalid", () => {
    const sitesRoot = path.join(root, "sites");
    const registryDir = makeRegistry(root, [111]);
    writeTempSite(sitesRoot, {
      domain: "badcontent.test",
      status: "pending_approval",
      posts: [{ slug: "rusak", markdown: "---\ntitle: X\n---\n\nIsi tanpa deskripsi." }],
    });
    try {
      buildAllSites({ sitesDir: sitesRoot, registryDir, distDir });
      throw new Error("expected build to fail");
    } catch (err) {
      expect(err).toBeInstanceOf(SiteBuildError);
      expect((err as SiteBuildError).issues.map((i) => i.code)).toContain("content_invalid");
      expect((err as SiteBuildError).message).toContain("Validasi situs gagal");
    }
  });

  it("skips draft posts and builds only published content", () => {
    const sitesRoot = path.join(root, "sites");
    const registryDir = makeRegistry(root, [111]);
    writeTempSite(sitesRoot, {
      domain: "draft.test",
      status: "active",
      domainId: 10,
      slots: { "in-article": { enabled: true } },
      placements: { "in-article": { placementId: 111 } },
      posts: [
        { slug: "terbit", markdown: postMarkdown({ title: "Artikel Terbit", date: "2026-12-20" }) },
        {
          slug: "draf",
          markdown: postMarkdown({ title: "Masih Draf", date: "2026-12-25", draft: "true" }),
        },
      ],
      about:
        "---\ntitle: Tentang Uji\ndescription: Halaman tentang situs uji.\n---\n\nIsi tentang.",
    });

    const result = buildAllSites({ sitesDir: sitesRoot, registryDir, distDir });
    const built = result.sites[0]!;
    expect(built.domain).toBe("draft.test");
    expect(built.pages).toEqual(["/", "/posts/terbit/", "/about/"]);
    expect(existsSync(path.join(distDir, "draft.test/posts/terbit/index.html"))).toBe(true);
    expect(existsSync(path.join(distDir, "draft.test/posts/draf/index.html"))).toBe(false);
    const home = read(path.join(distDir, "draft.test/index.html"));
    expect(home).toContain("Artikel Terbit");
    expect(home).not.toContain("Masih Draf");
    expect(home).toContain('href="/about/"');

    const article = read(path.join(distDir, "draft.test/posts/terbit/index.html"));
    expect(article).toContain('data-ad-slot="in-article" data-placement-id="111"');
    // header-banner is not enabled for this site; only in-article is injected.
    expect(article).not.toContain('data-ad-slot="header-banner"');
    expect(built.manifest.pages.find((p) => p.path === "/posts/terbit/")!.expectedPlacements).toEqual([
      { slot: "in-article", placementId: 111 },
    ]);
  });

  it("uses deployUrl for canonical URLs and sitemap when configured", () => {
    const sitesRoot = path.join(root, "sites");
    const registryDir = makeRegistry(root, [111]);
    writeTempSite(sitesRoot, {
      domain: "deploy.test",
      status: "pending_approval",
      deployUrl: "https://www.deploy.test/blog/",
    });
    writeText(
      path.join(sitesRoot, "deploy.test"),
      "content/posts/artikel-uji.md",
      postMarkdown(),
    );
    const result = buildAllSites({ sitesDir: sitesRoot, registryDir, distDir });
    expect(result.sites[0]!.domain).toBe("deploy.test");
    const html = read(path.join(distDir, "deploy.test/index.html"));
    expect(html).toContain('<link rel="canonical" href="https://www.deploy.test/blog/">');
    expect(read(path.join(distDir, "deploy.test/sitemap.xml"))).toContain(
      "<loc>https://www.deploy.test/blog/</loc>",
    );
  });
});
