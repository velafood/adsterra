import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * File-based Adsterra ad-code registry.
 *
 * Each placement snippet lives in `<registryDir>/<placementId>.html` and is
 * copied verbatim from the Adsterra dashboard by a human (AI agents must never
 * create or edit these files). The registry directory is the source of truth;
 * its entries are mirrored into the `ad_code_registry` SQLite table on build.
 */

export interface RegistrySnippet {
  placementId: number;
  filePath: string;
  html: string;
  sha256: string;
  bytes: number;
}

export function snippetFilePath(registryDir: string, placementId: number): string {
  return path.join(registryDir, `${placementId}.html`);
}

export function readSnippet(registryDir: string, placementId: number): string | null {
  try {
    return readFileSync(snippetFilePath(registryDir, placementId), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** A valid Adsterra snippet must be non-empty and contain a <script> tag. */
export function isValidSnippet(html: string): boolean {
  return html.trim().length > 0 && /<script\b/i.test(html);
}

export function listRegistryPlacementIds(registryDir: string): number[] {
  if (!existsSync(registryDir)) return [];
  return readdirSync(registryDir)
    .map((name) => /^(\d+)\.html$/.exec(name))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => Number(m[1]))
    .filter((id) => Number.isInteger(id) && id > 0)
    .sort((a, b) => a - b);
}

export function scanRegistry(registryDir: string): RegistrySnippet[] {
  const entries: RegistrySnippet[] = [];
  for (const placementId of listRegistryPlacementIds(registryDir)) {
    const filePath = snippetFilePath(registryDir, placementId);
    const html = readFileSync(filePath, "utf8");
    entries.push({
      placementId,
      filePath,
      html,
      sha256: createHash("sha256").update(html).digest("hex"),
      bytes: Buffer.byteLength(html, "utf8"),
    });
  }
  return entries;
}
