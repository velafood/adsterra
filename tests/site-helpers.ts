import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const SAMPLE_REGISTRY_DIR = path.resolve("ads/registry/adsterra");

export function makeTempDir(prefix = "adsterra-test-"): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function cleanupDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

export function writeText(root: string, rel: string, content: string): string {
  const full = path.join(root, rel);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
  return full;
}

export function fixtureSnippet(placementId: number): string {
  return `<script data-adsterra-fixture="${placementId}">window.__fixture = ${placementId};</script>\n`;
}

export function makeRegistry(root: string, placementIds: number[]): string {
  const dir = path.join(root, "registry");
  mkdirSync(dir, { recursive: true });
  for (const id of placementIds) {
    writeFileSync(path.join(dir, `${id}.html`), fixtureSnippet(id), "utf8");
  }
  return dir;
}

export function postMarkdown(overrides: {
  title?: string;
  description?: string;
  date?: string;
  tags?: string;
  draft?: string;
  body?: string;
} = {}): string {
  const title = overrides.title ?? "Judul Artikel Uji";
  const description = overrides.description ?? "Deskripsi singkat artikel uji.";
  const date = overrides.date ?? "2026-12-20";
  const tags = overrides.tags ?? "[uji, contoh]";
  const draft = overrides.draft;
  const body =
    overrides.body ??
    "Paragraf pertama artikel uji.\n\n## Subjudul\n\nParagraf kedua dengan **tebal** dan *miring*.\n";
  return [
    "---",
    `title: "${title}"`,
    `description: "${description}"`,
    `date: ${date}`,
    `tags: ${tags}`,
    ...(draft !== undefined ? [`draft: ${draft}`] : []),
    "---",
    "",
    body,
  ].join("\n");
}

export interface TempSiteSpec {
  folder?: string;
  domain: string;
  status: "pending_approval" | "active" | "paused";
  domainId?: number | null;
  placements?: Record<string, { placementId: number | null; format?: string }>;
  slots?: Record<string, { enabled: boolean }>;
  deployUrl?: string;
  posts?: Array<{ slug: string; markdown: string }>;
  about?: string;
}

export function writeTempSite(sitesRoot: string, spec: TempSiteSpec): string {
  const dir = path.join(sitesRoot, spec.folder ?? spec.domain);
  const config: Record<string, unknown> = {
    domain: spec.domain,
    status: spec.status,
    title: spec.domain,
    description: `Situs uji ${spec.domain}`,
    adsterra: {
      domainId: spec.domainId ?? null,
      placements: spec.placements ?? {},
    },
    slots: spec.slots ?? {},
  };
  if (spec.deployUrl !== undefined) config.deployUrl = spec.deployUrl;
  writeText(dir, "site.config.json", `${JSON.stringify(config, null, 2)}\n`);
  const posts = spec.posts ?? [{ slug: "artikel-uji", markdown: postMarkdown() }];
  for (const post of posts) {
    writeText(dir, `content/posts/${post.slug}.md`, post.markdown);
  }
  if (spec.about !== undefined) {
    writeText(dir, "content/about.md", spec.about);
  }
  return dir;
}
