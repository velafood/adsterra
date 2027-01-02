import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { isValidDateString } from "../util/dates.js";
import { escapeAttr, escapeHtml } from "./html.js";

export interface ParsedFrontmatter {
  data: Record<string, unknown>;
  body: string;
  error?: string;
}

/**
 * Minimal YAML-ish frontmatter parser (no dependencies):
 * supports `key: value`, quoted strings, `[a, b]` arrays, booleans, comments.
 */
export function parseFrontmatter(source: string): ParsedFrontmatter {
  const text = source.replace(/\r\n/g, "\n");
  if (!text.startsWith("---\n")) return { data: {}, body: text };
  const lines = text.split("\n");
  let end = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i]!.trim() === "---") {
      end = i;
      break;
    }
  }
  if (end === -1) return { data: {}, body: "", error: "Frontmatter tidak ditutup dengan ---" };
  const data: Record<string, unknown> = {};
  for (let i = 1; i < end; i += 1) {
    const line = lines[i]!;
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!match) {
      return { data, body: "", error: `Baris frontmatter tidak valid (baris ${i + 1}): ${line}` };
    }
    data[match[1]!] = parseScalar(match[2]!);
  }
  const body = lines
    .slice(end + 1)
    .join("\n")
    .replace(/^\n+/, "");
  return { data, body };
}

function parseScalar(raw: string): unknown {
  const value = raw.trim();
  if (value === "") return "";
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value) as string;
    } catch {
      return value.slice(1, -1).replace(/\\"/g, '"');
    }
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (value.startsWith("[") && value.endsWith("]")) {
    return parseArray(value.slice(1, -1));
  }
  if (value === "true") return true;
  if (value === "false") return false;
  return value;
}

function parseArray(inner: string): string[] {
  const items: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (const ch of inner) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ",") {
      if (current.trim()) items.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) items.push(current.trim());
  return items;
}

export interface PostFrontmatter {
  title: string;
  description: string;
  date: string;
  tags: string[];
  draft: boolean;
}

export interface ParsedPost {
  slug: string;
  file: string;
  frontmatter: PostFrontmatter;
  body: string;
}

export interface AboutPage {
  frontmatter: { title: string; description: string };
  body: string;
  file: string;
}

export interface ContentLoadResult {
  posts: ParsedPost[];
  about: AboutPage | null;
  privacy: AboutPage | null;
  errors: string[];
}

function requiredString(data: Record<string, unknown>, key: string, file: string): string | null {
  const value = data[key];
  if (typeof value !== "string" || value.trim() === "") return null;
  return value.trim();
}

export function parsePostSource(
  slug: string,
  file: string,
  source: string,
): { post?: ParsedPost; errors: string[] } {
  const errors: string[] = [];
  const parsed = parseFrontmatter(source);
  if (parsed.error) {
    return { errors: [`${file}: ${parsed.error}`] };
  }
  const title = requiredString(parsed.data, "title", file);
  const description = requiredString(parsed.data, "description", file);
  if (!title) errors.push(`${file}: frontmatter "title" wajib diisi`);
  if (!description) errors.push(`${file}: frontmatter "description" wajib diisi`);

  let date = "";
  if (typeof parsed.data.date === "string" && isValidDateString(parsed.data.date)) {
    date = parsed.data.date;
  } else {
    errors.push(`${file}: frontmatter "date" wajib berformat YYYY-MM-DD`);
  }

  let tags: string[] = [];
  const rawTags = parsed.data.tags;
  if (Array.isArray(rawTags)) {
    tags = rawTags.map((t) => String(t).trim()).filter(Boolean);
  } else if (typeof rawTags === "string") {
    tags = rawTags
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
  }

  let draft = false;
  if (parsed.data.draft !== undefined) {
    if (typeof parsed.data.draft !== "boolean") {
      errors.push(`${file}: frontmatter "draft" harus true atau false`);
    } else {
      draft = parsed.data.draft;
    }
  }

  if (errors.length > 0 || !title || !description) return { errors };
  return {
    post: {
      slug,
      file,
      frontmatter: { title, description, date, tags, draft },
      body: parsed.body,
    },
    errors: [],
  };
}

function parseAboutSource(
  file: string,
  source: string,
): { about?: AboutPage; errors: string[] } {
  const parsed = parseFrontmatter(source);
  if (parsed.error) return { errors: [`${file}: ${parsed.error}`] };
  const title = requiredString(parsed.data, "title", file);
  const description = requiredString(parsed.data, "description", file);
  const errors: string[] = [];
  if (!title) errors.push(`${file}: frontmatter "title" wajib diisi`);
  if (!description) errors.push(`${file}: frontmatter "description" wajib diisi`);
  if (errors.length > 0 || !title || !description) return { errors };
  return { about: { frontmatter: { title, description }, body: parsed.body, file }, errors: [] };
}

/** Loads content/posts/*.md and optional content/about.md + content/privacy.md. */
export function loadContent(siteDir: string): ContentLoadResult {
  const errors: string[] = [];
  const posts: ParsedPost[] = [];
  const postsDir = path.join(siteDir, "content", "posts");
  if (existsSync(postsDir)) {
    const files = readdirSync(postsDir)
      .filter((name) => name.endsWith(".md"))
      .sort();
    for (const file of files) {
      const fullPath = path.join(postsDir, file);
      const slug = file.replace(/\.md$/, "");
      const parsed = parsePostSource(slug, fullPath, readFileSync(fullPath, "utf8"));
      errors.push(...parsed.errors);
      if (parsed.post) posts.push(parsed.post);
    }
  }
  posts.sort((a, b) => {
    const byDate = b.frontmatter.date.localeCompare(a.frontmatter.date);
    return byDate !== 0 ? byDate : a.slug.localeCompare(b.slug);
  });

  let about: AboutPage | null = null;
  const aboutFile = path.join(siteDir, "content", "about.md");
  if (existsSync(aboutFile)) {
    const parsed = parseAboutSource(aboutFile, readFileSync(aboutFile, "utf8"));
    errors.push(...parsed.errors);
    if (parsed.about) about = parsed.about;
  }

  let privacy: AboutPage | null = null;
  const privacyFile = path.join(siteDir, "content", "privacy.md");
  if (existsSync(privacyFile)) {
    const parsed = parseAboutSource(privacyFile, readFileSync(privacyFile, "utf8"));
    errors.push(...parsed.errors);
    if (parsed.about) privacy = parsed.about;
  }
  return { posts, about, privacy, errors };
}

// ---------------------------------------------------------------------------
// Markdown renderer (safe subset, HTML is escaped)
// ---------------------------------------------------------------------------

export function renderMarkdown(markdown: string): string {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const blocks: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim() === "") {
      i += 1;
      continue;
    }

    const fence = /^```(\w+)?\s*$/.exec(line);
    if (fence) {
      const lang = fence[1] ?? "";
      const code: string[] = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i]!)) {
        code.push(lines[i]!);
        i += 1;
      }
      i += 1; // closing fence (tolerates EOF without it)
      blocks.push(
        `<pre><code${lang ? ` class="language-${escapeAttr(lang)}"` : ""}>${escapeHtml(code.join("\n"))}</code></pre>`,
      );
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const level = heading[1]!.length;
      blocks.push(`<h${level}>${renderInline(heading[2]!.trim())}</h${level}>`);
      i += 1;
      continue;
    }

    if (/^(-{3,}|\*{3,})\s*$/.test(line)) {
      blocks.push("<hr>");
      i += 1;
      continue;
    }

    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i]!)) {
        items.push(`<li>${renderInline(lines[i]!.replace(/^\s*[-*]\s+/, ""))}</li>`);
        i += 1;
      }
      blocks.push(`<ul>\n${items.join("\n")}\n</ul>`);
      continue;
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i]!)) {
        items.push(`<li>${renderInline(lines[i]!.replace(/^\s*\d+\.\s+/, ""))}</li>`);
        i += 1;
      }
      blocks.push(`<ol>\n${items.join("\n")}\n</ol>`);
      continue;
    }

    if (/^>\s?/.test(line)) {
      const quote: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i]!)) {
        quote.push(lines[i]!.replace(/^>\s?/, ""));
        i += 1;
      }
      blocks.push(`<blockquote><p>${renderInline(quote.join(" "))}</p></blockquote>`);
      continue;
    }

    const paragraph: string[] = [];
    while (i < lines.length && lines[i]!.trim() !== "" && !isBlockStart(lines[i]!)) {
      paragraph.push(lines[i]!.trim());
      i += 1;
    }
    blocks.push(`<p>${renderInline(paragraph.join(" "))}</p>`);
  }
  return blocks.join("\n");
}

function isBlockStart(line: string): boolean {
  return (
    /^```/.test(line) ||
    /^(#{1,6})\s+/.test(line) ||
    /^(-{3,}|\*{3,})\s*$/.test(line) ||
    /^\s*[-*]\s+/.test(line) ||
    /^\s*\d+\.\s+/.test(line) ||
    /^>\s?/.test(line)
  );
}

function renderInline(text: string): string {
  const parts = text.split(/(`[^`]+`)/g);
  return parts
    .map((part) => {
      if (/^`[^`]+`$/.test(part)) return `<code>${escapeHtml(part.slice(1, -1))}</code>`;
      let out = escapeHtml(part);
      out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_match, label: string, url: string) => {
        const safe = sanitizeUrl(url);
        return safe ? `<a href="${safe}">${label}</a>` : label;
      });
      out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
      out = out.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
      return out;
    })
    .join("");
}

/** Only allows http(s), mailto, root-relative and anchor URLs (already HTML-escaped). */
function sanitizeUrl(url: string): string | null {
  const candidate = url.replaceAll("&amp;", "&").trim();
  if (/^(https?:\/\/|mailto:|\/|#)/i.test(candidate)) return url;
  return null;
}
