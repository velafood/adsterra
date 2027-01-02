import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  ALLOWED_SLOTS,
  errorsOf,
  loadSite,
  validateAllSites,
  type SiteConfig,
  type SiteStatus,
  type SlotName,
} from "./config.js";
import { loadContent, renderMarkdown, type ParsedPost } from "./content.js";
import { SiteBuildError } from "./errors.js";
import { escapeHtml } from "./html.js";
import { adSlotMarker, injectAds, type InjectedSlot } from "./injector.js";

export interface ManifestPlacement {
  slot: string;
  placementId: number;
}

export interface ManifestPage {
  path: string;
  title: string;
  expectedPlacements: ManifestPlacement[];
}

export interface BuildManifest {
  domain: string;
  status: SiteStatus;
  builtAt: string;
  pages: ManifestPage[];
  placements: ManifestPlacement[];
}

export interface BuiltSiteInfo {
  domain: string;
  status: SiteStatus;
  outDir: string;
  pages: string[];
  placements: ManifestPlacement[];
  adsInjected: number;
  manifest: BuildManifest;
}

export interface BuildAllSitesResult {
  builtAt: string;
  distDir: string;
  sites: BuiltSiteInfo[];
}

export interface BuildAllSitesOptions {
  sitesDir: string;
  registryDir: string;
  distDir: string;
  only?: string;
  now?: Date;
}

const THEME_CSS = `:root { color-scheme: light dark; --fg: #1b1f24; --bg: #ffffff; --muted: #5b6570; --accent: #0f6fff; --card: #f5f7fa; --border: #e3e8ee; }
@media (prefers-color-scheme: dark) { :root { --fg: #e8ecf1; --bg: #0f1216; --muted: #9aa5b1; --accent: #6ea8ff; --card: #161b22; --border: #26303a; } }
* { box-sizing: border-box; }
body { margin: 0; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; line-height: 1.65; color: var(--fg); background: var(--bg); }
a { color: var(--accent); }
.site-header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .75rem; padding: 1rem 1.25rem; border-bottom: 1px solid var(--border); }
.site-header .brand { font-weight: 700; font-size: 1.15rem; text-decoration: none; color: var(--fg); }
.site-header nav { display: flex; gap: 1rem; }
.layout { max-width: 1080px; margin: 0 auto; padding: 1.5rem 1.25rem; display: grid; grid-template-columns: minmax(0, 1fr); gap: 2rem; }
.layout.has-sidebar { grid-template-columns: minmax(0, 1fr) 300px; }
@media (max-width: 800px) { .layout.has-sidebar { grid-template-columns: minmax(0, 1fr); } }
main { min-width: 0; }
.hero h1 { margin-top: .5rem; }
.post-card, .post, .page { border: 1px solid var(--border); border-radius: 12px; padding: 1.25rem; background: var(--bg); margin-bottom: 1.25rem; }
.post-card h2 { margin: 0 0 .35rem; font-size: 1.25rem; }
.meta { color: var(--muted); font-size: .9rem; margin: .25rem 0 .6rem; }
.post-body h2, .post-body h3 { margin-top: 1.8rem; }
.post-body pre { background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 1rem; overflow-x: auto; }
.post-body code { background: var(--card); padding: .1rem .3rem; border-radius: 4px; }
.post-body pre code { background: transparent; padding: 0; }
.post-body blockquote { margin: 1rem 0; padding: .5rem 1rem; border-left: 3px solid var(--accent); color: var(--muted); }
.tags { display: flex; flex-wrap: wrap; gap: .4rem; list-style: none; padding: 0; margin: .5rem 0 0; }
.tags li { font-size: .78rem; background: var(--card); border: 1px solid var(--border); border-radius: 999px; padding: .1rem .55rem; color: var(--muted); }
.ad-slot { margin: 1.25rem 0; }
.sidebar { min-width: 0; }
.site-footer { border-top: 1px solid var(--border); padding: 1.25rem; text-align: center; color: var(--muted); font-size: .9rem; }
`;

function enabledSlots(config: SiteConfig): SlotName[] {
  return ALLOWED_SLOTS.filter((slot) => config.slots[slot]?.enabled === true);
}

function baseUrlFor(config: SiteConfig): string {
  return (config.deployUrl ?? `https://${config.domain}`).replace(/\/+$/, "");
}

function siteTitleFor(config: SiteConfig): string {
  return config.title ?? config.domain;
}

function ogLocaleFor(language: string): string {
  const normalized = language.trim().replace("-", "_");
  if (normalized.toLowerCase() === "id") return "id_ID";
  if (normalized.toLowerCase() === "en") return "en_US";
  return normalized || "id_ID";
}

function safeJsonLd(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026");
}

function renderAtomFeed(
  config: SiteConfig,
  posts: ParsedPost[],
  baseUrl: string,
  builtAt: string,
): string {
  const siteTitle = siteTitleFor(config);
  const latestPostDate = posts[0]?.frontmatter.date;
  const updated = latestPostDate ? `${latestPostDate}T00:00:00.000Z` : builtAt;
  const entries = posts
    .map((post) => {
      const url = `${baseUrl}/posts/${post.slug}/`;
      const published = `${post.frontmatter.date}T00:00:00.000Z`;
      return [
        `  <entry>`,
        `    <title>${escapeHtml(post.frontmatter.title)}</title>`,
        `    <link href="${escapeHtml(url)}" rel="alternate"/>`,
        `    <id>${escapeHtml(url)}</id>`,
        `    <published>${published}</published>`,
        `    <updated>${published}</updated>`,
        `    <summary>${escapeHtml(post.frontmatter.description)}</summary>`,
        `  </entry>`,
      ].join("\n");
    })
    .join("\n");
  return [
    `<?xml version="1.0" encoding="utf-8"?>`,
    `<feed xmlns="http://www.w3.org/2005/Atom">`,
    `  <title>${escapeHtml(siteTitle)}</title>`,
    `  <subtitle>${escapeHtml(config.description ?? siteTitle)}</subtitle>`,
    `  <link href="${escapeHtml(`${baseUrl}/`)}" rel="alternate"/>`,
    `  <link href="${escapeHtml(`${baseUrl}/feed.xml`)}" rel="self"/>`,
    `  <id>${escapeHtml(`${baseUrl}/`)}</id>`,
    `  <updated>${updated}</updated>`,
    ...(entries ? [entries] : []),
    `</feed>`,
    ``,
  ].join("\n");
}

interface LayoutOptions {
  config: SiteConfig;
  hasAbout: boolean;
  hasPrivacy: boolean;
  ogType: "website" | "article";
  articleMeta?: { publishedTime: string; tags: string[] };
  jsonLd?: unknown;
  title: string;
  description: string;
  canonicalUrl: string;
  bodyHtml: string;
}

function renderLayout(opts: LayoutOptions): string {
  const {
    config,
    hasAbout,
    hasPrivacy,
    ogType,
    articleMeta,
    jsonLd,
    title,
    description,
    canonicalUrl,
    bodyHtml,
  } = opts;
  const siteTitle = siteTitleFor(config);
  const baseUrl = baseUrlFor(config);
  const on = (slot: SlotName): boolean => config.slots[slot]?.enabled === true;
  const slotOn = (slot: SlotName): string => (on(slot) ? adSlotMarker(slot) : "");
  const sidebarEnabled = on("sidebar");
  const fullTitle = title === siteTitle ? siteTitle : `${title} | ${siteTitle}`;
  const nav = [
    `<a href="/">Home</a>`,
    hasAbout ? `<a href="/about/">About</a>` : "",
    hasPrivacy ? `<a href="/privacy/">Privacy</a>` : "",
  ]
    .filter(Boolean)
    .join("\n        ");
  const articleMetaHtml = articleMeta
    ? [
        `<meta property="article:published_time" content="${escapeHtml(articleMeta.publishedTime)}">`,
        ...articleMeta.tags.map(
          (tag) => `<meta property="article:tag" content="${escapeHtml(tag)}">`,
        ),
      ].join("\n  ")
    : "";
  const jsonLdHtml = jsonLd
    ? `\n  <script type="application/ld+json">${safeJsonLd(jsonLd)}</script>`
    : "";

  return `<!doctype html>
<html lang="${escapeHtml(config.language ?? "id")}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(fullTitle)}</title>
  <meta name="description" content="${escapeHtml(description)}">
  <link rel="canonical" href="${escapeHtml(canonicalUrl)}">
  <link rel="alternate" type="application/atom+xml" title="${escapeHtml(siteTitle)} Atom Feed" href="${escapeHtml(`${baseUrl}/feed.xml`)}">
  <meta property="og:title" content="${escapeHtml(fullTitle)}">
  <meta property="og:description" content="${escapeHtml(description)}">
  <meta property="og:type" content="${ogType}">
  <meta property="og:url" content="${escapeHtml(canonicalUrl)}">
  <meta property="og:site_name" content="${escapeHtml(siteTitle)}">
  <meta property="og:locale" content="${escapeHtml(ogLocaleFor(config.language ?? "id"))}">
  <meta name="twitter:card" content="summary">
  <meta name="twitter:title" content="${escapeHtml(fullTitle)}">
  <meta name="twitter:description" content="${escapeHtml(description)}">
  ${articleMetaHtml}${jsonLdHtml}
  <link rel="stylesheet" href="/styles.css">
</head>
<body>
  <header class="site-header">
    <a class="brand" href="/">${escapeHtml(siteTitle)}</a>
    <nav>
        ${nav}
    </nav>
  </header>
  ${slotOn("header-banner")}
  <div class="layout${sidebarEnabled ? " has-sidebar" : ""}">
    <main>
${bodyHtml}
    </main>
    ${sidebarEnabled ? `<aside class="sidebar">\n${adSlotMarker("sidebar")}\n      </aside>` : ""}
  </div>
  <footer class="site-footer">
    <p>&copy; ${escapeHtml(siteTitle)} · <a href="/sitemap.xml">Sitemap</a> · <a href="/feed.xml">Feed</a></p>
  </footer>
  ${slotOn("popunder")}
  ${slotOn("social-bar")}
</body>
</html>
`;
}

function renderPostCard(post: ParsedPost): string {
  const tags = post.frontmatter.tags.length
    ? `<ul class="tags">${post.frontmatter.tags.map((tag) => `<li>${escapeHtml(tag)}</li>`).join("")}</ul>`
    : "";
  return `<article class="post-card">
        <h2><a href="/posts/${escapeHtml(post.slug)}/">${escapeHtml(post.frontmatter.title)}</a></h2>
        <p class="meta"><time datetime="${escapeHtml(post.frontmatter.date)}">${escapeHtml(post.frontmatter.date)}</time></p>
        <p>${escapeHtml(post.frontmatter.description)}</p>
        ${tags}
      </article>`;
}

function renderArticleBody(html: string, injectInArticle: boolean): string {
  if (!injectInArticle) return html;
  const marker = adSlotMarker("in-article");
  const firstParagraphEnd = html.indexOf("</p>");
  if (firstParagraphEnd === -1) return `${marker}\n${html}`;
  const cut = firstParagraphEnd + "</p>".length;
  return `${html.slice(0, cut)}\n${marker}\n${html.slice(cut)}`;
}

interface PageBuildInput {
  config: SiteConfig;
  hasAbout: boolean;
  hasPrivacy: boolean;
  ogType?: "website" | "article";
  articleMeta?: { publishedTime: string; tags: string[] };
  jsonLd?: unknown;
  pagePath: string;
  title: string;
  description: string;
  bodyHtml: string;
  expectedSlots: SlotName[];
}

function buildPage(input: PageBuildInput, opts: { registryDir: string }): {
  html: string;
  injected: InjectedSlot[];
  expectedPlacements: ManifestPlacement[];
} {
  const { config } = input;
  const canonicalUrl = `${baseUrlFor(config)}${input.pagePath}`;
  const layout = renderLayout({
    config,
    hasAbout: input.hasAbout,
    hasPrivacy: input.hasPrivacy,
    ogType: input.ogType ?? "website",
    ...(input.articleMeta !== undefined ? { articleMeta: input.articleMeta } : {}),
    ...(input.jsonLd !== undefined ? { jsonLd: input.jsonLd } : {}),
    title: input.title,
    description: input.description,
    canonicalUrl,
    bodyHtml: input.bodyHtml,
  });
  const result = injectAds(layout, {
    status: config.status,
    placements: config.adsterra.placements,
    registryDir: opts.registryDir,
  });

  const expectedPlacements: ManifestPlacement[] = [];
  if (config.status === "active") {
    const injectedSlots = new Set(result.injected.map((slot) => slot.slot));
    const missingSlots = input.expectedSlots.filter((slot) => !injectedSlots.has(slot));
    if (missingSlots.length > 0) {
      throw new SiteBuildError(
        `Slot berikut gagal di-inject pada ${input.pagePath} (${config.domain}): ${missingSlots.join(", ")}`,
        missingSlots.map((slot) => ({
          severity: "error" as const,
          code: "slot_not_injected",
          message: `Slot "${slot}" tidak ditemukan/di-inject pada halaman ${input.pagePath}`,
        })),
      );
    }
    for (const slot of input.expectedSlots) {
      const placementId = config.adsterra.placements[slot]?.placementId;
      if (typeof placementId === "number") expectedPlacements.push({ slot, placementId });
    }
  }
  return { html: result.html, injected: result.injected, expectedPlacements };
}

/**
 * Builds one static site from `<siteDir>` into `<distDir>/<domain>/`:
 * markdown content -> HTML pages, ad injection, CSS, robots.txt, sitemap.xml
 * and build manifest (used by deployment verification).
 */
export function buildSite(
  siteDir: string,
  opts: { registryDir: string; distDir: string; now?: Date },
): BuiltSiteInfo {
  const entry = loadSite(siteDir, { registryDir: opts.registryDir, checkContent: true });
  const errors = errorsOf(entry);
  if (!entry.config || errors.length > 0) {
    throw new SiteBuildError(
      `Site ${entry.config?.domain ?? entry.dirName} tidak valid: ${errors.map((e) => e.message).join(" | ")}`,
      errors,
    );
  }
  const config = entry.config;
  const content = loadContent(siteDir);
  if (content.errors.length > 0) {
    throw new SiteBuildError(
      `Konten ${config.domain} tidak valid: ${content.errors.join(" | ")}`,
      content.errors.map((message) => ({
        severity: "error" as const,
        code: "content_invalid",
        message,
      })),
    );
  }

  const builtAt = (opts.now ?? new Date()).toISOString();
  const outDir = path.join(opts.distDir, config.domain);
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  const posts = content.posts.filter((post) => !post.frontmatter.draft);
  const about = content.about;
  const privacy = content.privacy;
  const hasAbout = about !== null;
  const hasPrivacy = privacy !== null;
  const slots = enabledSlots(config);
  const layoutSlots = slots.filter((slot) => slot !== "in-article");
  const siteTitle = siteTitleFor(config);
  const allInjected: InjectedSlot[] = [];
  const manifestPages: ManifestPage[] = [];
  const sitemapPaths: Array<{ path: string; lastmod?: string }> = [];

  const writePage = (pagePath: string, html: string): void => {
    const rel = pagePath === "/" ? "index.html" : path.join(pagePath.replace(/^\/+|\/+$/g, ""), "index.html");
    const filePath = path.join(outDir, rel);
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, html, "utf8");
  };

  // --- Home page -----------------------------------------------------------
  const homeBody = [
    `<section class="hero">`,
    `        <h1>${escapeHtml(siteTitle)}</h1>`,
    config.description ? `        <p>${escapeHtml(config.description)}</p>` : "",
    `      </section>`,
    `<section class="post-list">`,
    posts.length > 0
      ? posts.map((post) => renderPostCard(post)).join("\n      ")
      : `        <p>Belum ada artikel.</p>`,
    `      </section>`,
  ]
    .filter(Boolean)
    .join("\n      ");
  const home = buildPage(
    {
      config,
      hasAbout,
      hasPrivacy,
      pagePath: "/",
      title: siteTitle,
      description: config.description ?? siteTitle,
      bodyHtml: homeBody,
      expectedSlots: layoutSlots,
    },
    { registryDir: opts.registryDir },
  );
  writePage("/", home.html);
  allInjected.push(...home.injected);
  manifestPages.push({ path: "/", title: siteTitle, expectedPlacements: home.expectedPlacements });
  sitemapPaths.push({ path: "/" });

  // --- Article pages -------------------------------------------------------
  for (const post of posts) {
    const contentHtml = renderMarkdown(post.body);
    const bodyWithSlot = renderArticleBody(contentHtml, slots.includes("in-article"));
    const bodyHtml = `<article class="post">
        <header>
          <h1>${escapeHtml(post.frontmatter.title)}</h1>
          <p class="meta"><time datetime="${escapeHtml(post.frontmatter.date)}">${escapeHtml(post.frontmatter.date)}</time>${post.frontmatter.tags.length ? ` · ${post.frontmatter.tags.map((t) => escapeHtml(t)).join(", ")}` : ""}</p>
        </header>
        <div class="post-body">
${bodyWithSlot}
        </div>
      </article>`;
    const pagePath = `/posts/${post.slug}/`;
    const canonicalPostUrl = `${baseUrlFor(config)}${pagePath}`;
    const jsonLd = {
      "@context": "https://schema.org",
      "@type": "Article",
      headline: post.frontmatter.title,
      description: post.frontmatter.description,
      datePublished: post.frontmatter.date,
      dateModified: post.frontmatter.date,
      author: { "@type": "Organization", name: siteTitle },
      publisher: { "@type": "Organization", name: siteTitle },
      mainEntityOfPage: { "@type": "WebPage", "@id": canonicalPostUrl },
      url: canonicalPostUrl,
      ...(post.frontmatter.tags.length > 0
        ? { keywords: post.frontmatter.tags.join(", ") }
        : {}),
    };
    const page = buildPage(
      {
        config,
        hasAbout,
        hasPrivacy,
        ogType: "article",
        articleMeta: {
          publishedTime: `${post.frontmatter.date}T00:00:00.000Z`,
          tags: post.frontmatter.tags,
        },
        jsonLd,
        pagePath,
        title: post.frontmatter.title,
        description: post.frontmatter.description,
        bodyHtml,
        expectedSlots: slots,
      },
      { registryDir: opts.registryDir },
    );
    writePage(pagePath, page.html);
    allInjected.push(...page.injected);
    manifestPages.push({
      path: pagePath,
      title: post.frontmatter.title,
      expectedPlacements: page.expectedPlacements,
    });
    sitemapPaths.push({ path: pagePath, lastmod: post.frontmatter.date });
  }

  // --- About page ----------------------------------------------------------
  if (about) {
    const bodyHtml = `<article class="page">
        <h1>${escapeHtml(about.frontmatter.title)}</h1>
        <div class="post-body">
${renderMarkdown(about.body)}
        </div>
      </article>`;
    const page = buildPage(
      {
        config,
        hasAbout,
        hasPrivacy,
        pagePath: "/about/",
        title: about.frontmatter.title,
        description: about.frontmatter.description,
        bodyHtml,
        expectedSlots: layoutSlots,
      },
      { registryDir: opts.registryDir },
    );
    writePage("/about/", page.html);
    allInjected.push(...page.injected);
    manifestPages.push({
      path: "/about/",
      title: about.frontmatter.title,
      expectedPlacements: page.expectedPlacements,
    });
    sitemapPaths.push({ path: "/about/" });
  }

  // --- Privacy page --------------------------------------------------------
  if (privacy) {
    const bodyHtml = `<article class="page">
        <h1>${escapeHtml(privacy.frontmatter.title)}</h1>
        <div class="post-body">
${renderMarkdown(privacy.body)}
        </div>
      </article>`;
    const page = buildPage(
      {
        config,
        hasAbout,
        hasPrivacy,
        pagePath: "/privacy/",
        title: privacy.frontmatter.title,
        description: privacy.frontmatter.description,
        bodyHtml,
        expectedSlots: layoutSlots,
      },
      { registryDir: opts.registryDir },
    );
    writePage("/privacy/", page.html);
    allInjected.push(...page.injected);
    manifestPages.push({
      path: "/privacy/",
      title: privacy.frontmatter.title,
      expectedPlacements: page.expectedPlacements,
    });
    sitemapPaths.push({ path: "/privacy/" });
  }

  // --- Static assets / metadata -------------------------------------------
  writeFileSync(path.join(outDir, "styles.css"), THEME_CSS, "utf8");
  writeFileSync(path.join(outDir, "robots.txt"), "User-agent: *\nAllow: /\n", "utf8");
  const baseUrl = baseUrlFor(config);
  writeFileSync(
    path.join(outDir, "feed.xml"),
    renderAtomFeed(config, posts, baseUrl, builtAt),
    "utf8",
  );
  const sitemap =
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
    sitemapPaths
      .map(
        (p) =>
          `  <url><loc>${escapeHtml(`${baseUrl}${p.path}`)}</loc>${p.lastmod ? `<lastmod>${p.lastmod}</lastmod>` : ""}</url>`,
      )
      .join("\n") +
    `\n</urlset>\n`;
  writeFileSync(path.join(outDir, "sitemap.xml"), sitemap, "utf8");

  // --- Manifest ------------------------------------------------------------
  const placementMap = new Map<string, ManifestPlacement>();
  for (const injected of allInjected) {
    placementMap.set(`${injected.slot}:${injected.placementId}`, {
      slot: injected.slot,
      placementId: injected.placementId,
    });
  }
  const manifest: BuildManifest = {
    domain: config.domain,
    status: config.status,
    builtAt,
    pages: manifestPages,
    placements: [...placementMap.values()],
  };
  writeFileSync(path.join(outDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  return {
    domain: config.domain,
    status: config.status,
    outDir,
    pages: manifestPages.map((page) => page.path),
    placements: manifest.placements,
    adsInjected: allInjected.length,
    manifest,
  };
}

/**
 * Validates all selected sites first (aggregating issues) and builds them.
 * Throws SiteBuildError without writing partial output when validation fails.
 */
export function buildAllSites(opts: BuildAllSitesOptions): BuildAllSitesResult {
  const summary = validateAllSites(opts.sitesDir, {
    registryDir: opts.registryDir,
    checkContent: true,
  });
  const wanted = opts.only?.trim().toLowerCase();
  const selected = wanted
    ? summary.sites.filter(
        (entry) =>
          entry.config?.domain.toLowerCase() === wanted || entry.dirName.toLowerCase() === wanted,
      )
    : summary.sites;
  if (wanted && selected.length === 0) {
    throw new SiteBuildError(`Site tidak ditemukan: ${opts.only}`, []);
  }
  if (selected.length === 0) {
    throw new SiteBuildError(`Tidak ada situs ditemukan di ${opts.sitesDir}`, []);
  }
  const selectedErrors = selected.flatMap((entry) =>
    errorsOf(entry).map((issue) => ({
      ...issue,
      message: `[${entry.config?.domain ?? entry.dirName}] ${issue.message}`,
    })),
  );
  if (selectedErrors.length > 0) {
    throw new SiteBuildError(
      `Validasi situs gagal (${selectedErrors.length} error). Jalankan "site validate" untuk detail.`,
      selectedErrors,
    );
  }
  const now = opts.now ?? new Date();
  const builtAt = now.toISOString();
  const sites = selected.map((entry) =>
    buildSite(entry.dir, { registryDir: opts.registryDir, distDir: opts.distDir, now }),
  );
  return { builtAt, distDir: opts.distDir, sites };
}
