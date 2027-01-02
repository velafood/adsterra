import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  loadContent,
  parseFrontmatter,
  parsePostSource,
  renderMarkdown,
} from "../src/site/content.js";
import {
  cleanupDir,
  makeTempDir,
  postMarkdown,
  writeText,
} from "./site-helpers.js";

let root: string;

beforeEach(() => {
  root = makeTempDir("adsterra-site-content-");
});

afterEach(() => {
  cleanupDir(root);
});

describe("parseFrontmatter", () => {
  it("parses quoted strings, arrays, booleans, comments, and CRLF", () => {
    const source = [
      "---",
      "# komentar",
      'title: "Judul: dengan titik dua"',
      "description: 'Halo ''dunia'''",
      "date: 2026-12-24",
      "tags: [ai, \"machine learning\", otomasi]",
      "draft: true",
      "---",
      "",
      "Isi artikel.",
    ].join("\r\n");
    const parsed = parseFrontmatter(source);
    expect(parsed.error).toBeUndefined();
    expect(parsed.body).toBe("Isi artikel.");
    expect(parsed.data).toEqual({
      title: "Judul: dengan titik dua",
      description: "Halo 'dunia'",
      date: "2026-12-24",
      tags: ["ai", "machine learning", "otomasi"],
      draft: true,
    });
  });

  it("returns the raw body when there is no frontmatter", () => {
    const parsed = parseFrontmatter("# Hanya markdown\n\nIsi.");
    expect(parsed.error).toBeUndefined();
    expect(parsed.data).toEqual({});
    expect(parsed.body).toBe("# Hanya markdown\n\nIsi.");
  });

  it("reports unterminated frontmatter and malformed lines", () => {
    expect(parseFrontmatter("---\ntitle: x\n").error).toContain("tidak ditutup");
    expect(parseFrontmatter("---\ntitle x\n---\nbody").error).toContain("tidak valid");
  });
});

describe("parsePostSource", () => {
  it("parses a valid post and normalizes comma-separated tags", () => {
    const source = postMarkdown({ tags: "satu, dua ,tiga", title: "Halo", date: "2026-12-01" });
    const { post, errors } = parsePostSource("halo", "/tmp/halo.md", source);
    expect(errors).toEqual([]);
    expect(post).toMatchObject({
      slug: "halo",
      frontmatter: { title: "Halo", date: "2026-12-01", tags: ["satu", "dua", "tiga"], draft: false },
    });
    expect(post!.body).toContain("Paragraf pertama");
  });

  it("defaults tags to [] and respects draft: true", () => {
    const noTags = "---\ntitle: A\ndescription: B\ndate: 2026-12-01\n---\n\nIsi";
    expect(parsePostSource("a", "a.md", noTags).post!.frontmatter.tags).toEqual([]);
    const draft = postMarkdown({ draft: "true" });
    expect(parsePostSource("d", "d.md", draft).post!.frontmatter.draft).toBe(true);
  });

  it("rejects missing fields, invalid dates, and non-boolean draft", () => {
    const missing = parsePostSource("x", "x.md", "---\ntitle: Hanya judul\n---\n\nIsi");
    expect(missing.post).toBeUndefined();
    expect(missing.errors.join(" ")).toContain('"description" wajib diisi');
    expect(missing.errors.join(" ")).toContain('"date" wajib');

    const badDate = parsePostSource("x", "x.md", postMarkdown({ date: "2026-02-30" }));
    expect(badDate.errors.join(" ")).toContain('"date" wajib berformat YYYY-MM-DD');

    const badDraft = parsePostSource("x", "x.md", postMarkdown({ draft: "maybe" }));
    expect(badDraft.errors.join(" ")).toContain('"draft" harus true atau false');
  });
});

describe("loadContent", () => {
  it("loads posts sorted by date desc, keeps drafts, and loads about.md + privacy.md", () => {
    const site = `${root}/site`;
    writeText(site, "content/posts/lama.md", postMarkdown({ title: "Lama", date: "2026-12-01" }));
    writeText(site, "content/posts/baru.md", postMarkdown({ title: "Baru", date: "2026-12-25" }));
    writeText(site, "content/posts/draf.md", postMarkdown({ title: "Draf", date: "2026-12-30", draft: "true" }));
    writeText(
      site,
      "content/about.md",
      "---\ntitle: Tentang\ndescription: Profil singkat\n---\n\nIsi tentang.",
    );
    writeText(
      site,
      "content/privacy.md",
      "---\ntitle: Kebijakan Privasi\ndescription: Cara kami menangani data\n---\n\nIsi privasi.",
    );

    const content = loadContent(site);
    expect(content.errors).toEqual([]);
    expect(content.posts.map((p) => p.slug)).toEqual(["draf", "baru", "lama"]);
    expect(content.posts.find((p) => p.slug === "draf")!.frontmatter.draft).toBe(true);
    expect(content.about).toMatchObject({
      frontmatter: { title: "Tentang", description: "Profil singkat" },
    });
    expect(content.about!.body).toContain("Isi tentang.");
    expect(content.privacy).toMatchObject({
      frontmatter: { title: "Kebijakan Privasi", description: "Cara kami menangani data" },
    });
    expect(content.privacy!.body).toContain("Isi privasi.");
  });

  it("collects errors for invalid post, about, and privacy files", () => {
    const site = `${root}/site`;
    writeText(site, "content/posts/rusak.md", "---\ntitle: X\n---\n\nIsi");
    writeText(site, "content/about.md", "---\ntitle: Tanpa deskripsi\n---\n\nIsi");
    writeText(site, "content/privacy.md", "---\ndescription: Tanpa judul\n---\n\nIsi");
    const content = loadContent(site);
    expect(content.posts).toEqual([]);
    expect(content.about).toBeNull();
    expect(content.privacy).toBeNull();
    expect(content.errors.length).toBeGreaterThanOrEqual(3);
  });

  it("returns empty content for a site without content files", () => {
    expect(loadContent(`${root}/empty`)).toEqual({
      posts: [],
      about: null,
      privacy: null,
      errors: [],
    });
  });
});

describe("renderMarkdown", () => {
  it("renders headings, paragraphs, lists, blockquotes, code blocks, and hr", () => {
    const html = renderMarkdown(
      [
        "# Judul",
        "",
        "Paragraf **tebal** dan *miring* serta `inline code`.",
        "",
        "- satu",
        "- dua",
        "",
        "1. pertama",
        "2. kedua",
        "",
        "> kutipan singkat",
        "",
        "```js",
        "const x = 1 < 2;",
        "```",
        "",
        "---",
      ].join("\n"),
    );
    expect(html).toContain("<h1>Judul</h1>");
    expect(html).toContain("<strong>tebal</strong>");
    expect(html).toContain("<em>miring</em>");
    expect(html).toContain("<code>inline code</code>");
    expect(html).toContain("<ul>\n<li>satu</li>\n<li>dua</li>\n</ul>");
    expect(html).toContain("<ol>\n<li>pertama</li>\n<li>kedua</li>\n</ol>");
    expect(html).toContain("<blockquote><p>kutipan singkat</p></blockquote>");
    expect(html).toContain('<pre><code class="language-js">const x = 1 &lt; 2;</code></pre>');
    expect(html).toContain("<hr>");
  });

  it("escapes raw HTML and sanitizes unsafe links", () => {
    const html = renderMarkdown(
      'Halo <script>alert("x")</script> [klik](https://example.com/a?b=1&c=2) [jahat](javascript:alert(1))',
    );
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain('<a href="https://example.com/a?b=1&amp;c=2">klik</a>');
    expect(html).not.toContain("javascript:alert");
    expect(html).not.toContain("[jahat](");
    expect(html).toContain("jahat");
  });
});
