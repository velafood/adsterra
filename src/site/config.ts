import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { loadContent } from "./content.js";
import { SiteConfigError, SiteValidationError } from "./errors.js";
import { isValidSnippet, readSnippet, snippetFilePath } from "./registry.js";

export const SITE_STATUSES = ["pending_approval", "active", "paused"] as const;
export type SiteStatus = (typeof SITE_STATUSES)[number];

/** Slot names an AI agent is allowed to reference from site.config.json / templates. */
export const ALLOWED_SLOTS = ["header-banner", "in-article", "sidebar", "popunder", "social-bar"] as const;
export type SlotName = (typeof ALLOWED_SLOTS)[number];

export interface PlacementConfig {
  placementId: number | null;
  format?: string;
}

export interface SlotSetting {
  enabled: boolean;
}

export interface SiteConfig {
  domain: string;
  status: SiteStatus;
  title?: string;
  description?: string;
  language?: string;
  category?: string;
  deployUrl?: string;
  /** Marks fixture/demo sites so live dashboards can exclude them. */
  demo?: boolean;
  adsterra: {
    domainId: number | null;
    placements: Record<string, PlacementConfig>;
  };
  slots: Record<string, SlotSetting>;
  [key: string]: unknown;
}

export interface SiteValidationIssue {
  severity: "error" | "warning";
  code: string;
  message: string;
  path?: string;
}

export interface SiteEntry {
  dir: string;
  dirName: string;
  configPath: string;
  raw: Record<string, unknown> | null;
  config: SiteConfig | null;
  issues: SiteValidationIssue[];
}

export interface SiteValidationSummary {
  ok: boolean;
  sites: SiteEntry[];
  duplicateDomains: string[];
}

export function isSlotName(value: string): value is SlotName {
  return (ALLOWED_SLOTS as readonly string[]).includes(value);
}

export function errorsOf(entry: SiteEntry): SiteValidationIssue[] {
  return entry.issues.filter((i) => i.severity === "error");
}

export function warningsOf(entry: SiteEntry): SiteValidationIssue[] {
  return entry.issues.filter((i) => i.severity === "warning");
}

export function isEntryOk(entry: SiteEntry): boolean {
  return errorsOf(entry).length === 0;
}

const rawSiteConfigSchema = z.looseObject({
  domain: z.string().min(1),
  status: z.enum(SITE_STATUSES),
  title: z.string().min(1).optional(),
  description: z.string().optional(),
  language: z.string().min(2).optional(),
  category: z.string().optional(),
  demo: z.boolean().optional(),
  deployUrl: z
    .string()
    .refine((value) => {
      try {
        const url = new URL(value);
        return url.protocol === "http:" || url.protocol === "https:";
      } catch {
        return false;
      }
    }, "deployUrl harus berupa URL http/https yang valid")
    .optional(),
  adsterra: z.looseObject({
    domainId: z.number().int().positive().nullable().optional(),
    placements: z
      .record(
        z.string(),
        z.looseObject({
          placementId: z.number().int().positive().nullable().optional(),
          format: z.string().min(1).optional(),
        }),
      )
      .optional(),
  }),
  slots: z.record(z.string(), z.looseObject({ enabled: z.boolean() })).optional(),
});

export function normalizeSiteConfig(raw: unknown): {
  config: SiteConfig | null;
  errors: SiteValidationIssue[];
} {
  const parsed = rawSiteConfigSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      config: null,
      errors: parsed.error.issues.map((issue) => ({
        severity: "error" as const,
        code: "config_schema",
        message: `${issue.path.join(".") || "(root)"}: ${issue.message}`,
        path: issue.path.join("."),
      })),
    };
  }
  const data = parsed.data;
  const placements: Record<string, PlacementConfig> = {};
  for (const [slot, placement] of Object.entries(data.adsterra.placements ?? {})) {
    placements[slot] = {
      placementId: placement.placementId ?? null,
      ...(placement.format !== undefined ? { format: placement.format } : {}),
    };
  }
  const slots: Record<string, SlotSetting> = {};
  for (const [slot, setting] of Object.entries(data.slots ?? {})) {
    slots[slot] = { enabled: setting.enabled };
  }
  return {
    config: {
      ...data,
      domain: data.domain,
      status: data.status,
      adsterra: { domainId: data.adsterra.domainId ?? null, placements },
      slots,
    },
    errors: [],
  };
}

const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

/**
 * Validates the ad configuration contract:
 * - active sites need adsterra.domainId, a placementId + valid registry snippet
 *   for every enabled slot, unique placement IDs, and known slot names;
 * - pending/paused sites render no ads and only get warnings for missing snippets.
 */
export function validateSiteConfig(
  config: SiteConfig,
  opts: { registryDir: string },
): SiteValidationIssue[] {
  const issues: SiteValidationIssue[] = [];
  const err = (code: string, message: string, issuePath?: string): void => {
    issues.push({ severity: "error", code, message, ...(issuePath ? { path: issuePath } : {}) });
  };
  const warn = (code: string, message: string, issuePath?: string): void => {
    issues.push({ severity: "warning", code, message, ...(issuePath ? { path: issuePath } : {}) });
  };

  if (!DOMAIN_RE.test(config.domain)) {
    err("invalid_domain", `Domain tidak valid: "${config.domain}"`, "domain");
  }

  const slotKeySet = new Set([...Object.keys(config.slots), ...Object.keys(config.adsterra.placements)]);
  for (const slot of slotKeySet) {
    if (!isSlotName(slot)) {
      err(
        "unknown_slot",
        `Slot tidak dikenal: "${slot}". Slot yang diizinkan: ${ALLOWED_SLOTS.join(", ")}`,
        `slots.${slot}`,
      );
    }
  }

  const enabledSlots = ALLOWED_SLOTS.filter((slot) => config.slots[slot]?.enabled === true);

  if (config.status === "active") {
    if (
      typeof config.adsterra.domainId !== "number" ||
      !Number.isInteger(config.adsterra.domainId) ||
      config.adsterra.domainId < 1
    ) {
      err(
        "missing_domain_id",
        "Status active membutuhkan adsterra.domainId (ID domain dari dashboard Adsterra).",
        "adsterra.domainId",
      );
    }
    const seen = new Map<number, SlotName>();
    for (const slot of enabledSlots) {
      const placementId = config.adsterra.placements[slot]?.placementId ?? null;
      if (placementId === null) {
        err(
          "missing_placement",
          `Slot "${slot}" aktif tetapi adsterra.placements.${slot}.placementId belum diisi.`,
          `adsterra.placements.${slot}`,
        );
        continue;
      }
      const otherSlot = seen.get(placementId);
      if (otherSlot) {
        err(
          "duplicate_placement",
          `placementId ${placementId} dipakai lebih dari satu slot ("${otherSlot}" dan "${slot}").`,
          `adsterra.placements.${slot}`,
        );
      } else {
        seen.set(placementId, slot);
      }
      const snippet = readSnippet(opts.registryDir, placementId);
      if (snippet === null) {
        err(
          "snippet_missing",
          `Snippet untuk placementId ${placementId} (slot "${slot}") tidak ditemukan di registry: ${snippetFilePath(opts.registryDir, placementId)}. Salin snippet dari dashboard Adsterra terlebih dahulu.`,
          `adsterra.placements.${slot}`,
        );
      } else if (!isValidSnippet(snippet)) {
        err(
          "snippet_invalid",
          `Snippet ${placementId}.html tidak valid (harus berisi tag <script> dari dashboard Adsterra).`,
          `adsterra.placements.${slot}`,
        );
      }
    }
    for (const [slot, setting] of Object.entries(config.slots)) {
      if (
        isSlotName(slot) &&
        setting.enabled === false &&
        config.adsterra.placements[slot]?.placementId !== null &&
        config.adsterra.placements[slot]?.placementId !== undefined
      ) {
        warn(
          "placement_for_disabled_slot",
          `Slot "${slot}" dinonaktifkan tetapi punya placementId; placement tersebut akan diabaikan.`,
          `adsterra.placements.${slot}`,
        );
      }
    }
  } else {
    for (const slot of enabledSlots) {
      const placementId = config.adsterra.placements[slot]?.placementId ?? null;
      if (placementId !== null) {
        const snippet = readSnippet(opts.registryDir, placementId);
        if (snippet === null) {
          warn(
            "snippet_missing_inactive",
            `Slot "${slot}" sudah mengisi placementId ${placementId}, tetapi snippet belum ada di registry (tidak di-inject selama status ${config.status}).`,
            `adsterra.placements.${slot}`,
          );
        }
      }
    }
    if (enabledSlots.length === 0) {
      warn(
        "no_enabled_slots",
        "Belum ada slot iklan yang di-enable; situs akan dibangun tanpa iklan.",
        "slots",
      );
    }
  }

  return issues;
}

function contentValidationIssues(siteDir: string, config: SiteConfig): SiteValidationIssue[] {
  const issues: SiteValidationIssue[] = [];
  const content = loadContent(siteDir);
  for (const error of content.errors) {
    issues.push({ severity: "error", code: "content_invalid", message: error });
  }
  const published = content.posts.filter((post) => !post.frontmatter.draft).length;
  if (config.status === "active" && published === 0) {
    issues.push({
      severity: "error",
      code: "no_content",
      message: "Situs active harus punya minimal 1 artikel non-draft di content/posts/.",
      path: "content/posts",
    });
  } else if (config.status !== "active" && published === 0) {
    issues.push({
      severity: "warning",
      code: "no_content_pending",
      message:
        "Belum ada artikel non-draft di content/posts/ (wajib ada sebelum situs diajukan/diaktifkan).",
      path: "content/posts",
    });
  }
  return issues;
}

export function loadSite(
  siteDir: string,
  opts: { registryDir: string; checkContent?: boolean },
): SiteEntry {
  const dir = path.resolve(siteDir);
  const dirName = path.basename(dir);
  const configPath = path.join(dir, "site.config.json");
  const base: Omit<SiteEntry, "issues" | "raw" | "config"> = { dir, dirName, configPath };
  const issues: SiteValidationIssue[] = [];

  if (!existsSync(configPath)) {
    issues.push({
      severity: "error",
      code: "config_missing",
      message: `site.config.json tidak ditemukan di ${dir}`,
      path: "site.config.json",
    });
    return { ...base, raw: null, config: null, issues };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(configPath, "utf8")) as unknown;
  } catch (err) {
    issues.push({
      severity: "error",
      code: "config_invalid_json",
      message: `site.config.json bukan JSON yang valid: ${err instanceof Error ? err.message : String(err)}`,
      path: "site.config.json",
    });
    return { ...base, raw: null, config: null, issues };
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    issues.push({
      severity: "error",
      code: "config_schema",
      message: "site.config.json harus berupa object JSON",
      path: "site.config.json",
    });
    return { ...base, raw: null, config: null, issues };
  }

  const normalized = normalizeSiteConfig(raw);
  if (!normalized.config) {
    return { ...base, raw: raw as Record<string, unknown>, config: null, issues: normalized.errors };
  }
  const config = normalized.config;
  issues.push(...validateSiteConfig(config, { registryDir: opts.registryDir }));
  if (opts.checkContent !== false) {
    issues.push(...contentValidationIssues(dir, config));
  }
  return { ...base, raw: raw as Record<string, unknown>, config, issues };
}

export function listSiteDirs(sitesDir: string): string[] {
  if (!existsSync(sitesDir)) return [];
  const root = path.resolve(sitesDir);
  return readdirSync(root)
    .filter((name) => !name.startsWith(".") && name !== "node_modules")
    .map((name) => path.join(root, name))
    .filter((full) => {
      try {
        return statSync(full).isDirectory();
      } catch {
        return false;
      }
    })
    .sort();
}

export function loadAllSites(
  sitesDir: string,
  opts: { registryDir: string; checkContent?: boolean },
): SiteEntry[] {
  return listSiteDirs(sitesDir).map((dir) => loadSite(dir, opts));
}

export function validateAllSites(
  sitesDir: string,
  opts: { registryDir: string; checkContent?: boolean },
): SiteValidationSummary {
  const sites = loadAllSites(sitesDir, opts);
  const byDomain = new Map<string, SiteEntry[]>();
  for (const entry of sites) {
    if (!entry.config) continue;
    const key = entry.config.domain.toLowerCase();
    const list = byDomain.get(key) ?? [];
    list.push(entry);
    byDomain.set(key, list);
  }
  const duplicateDomains: string[] = [];
  for (const [domain, entries] of byDomain) {
    if (entries.length > 1) {
      duplicateDomains.push(domain);
      const dirs = entries.map((e) => e.dirName).join(", ");
      for (const entry of entries) {
        entry.issues.push({
          severity: "error",
          code: "duplicate_domain",
          message: `Domain "${domain}" terdaftar di lebih dari satu folder situs: ${dirs}`,
          path: "domain",
        });
      }
    }
  }
  return { ok: sites.every((entry) => isEntryOk(entry)), sites, duplicateDomains };
}

export interface SiteScaffoldOptions {
  sitesDir: string;
  domain: string;
  title?: string;
  description?: string;
  category?: string;
  language?: string;
  now?: Date;
}

export interface SiteScaffoldResult {
  domain: string;
  dir: string;
  configPath: string;
  articlePath: string;
}

/**
 * Scaffolds a new site folder in `pending_approval` status with a draft starter
 * article. Never writes ad snippets, domain IDs, or placement IDs.
 */
export function scaffoldSite(opts: SiteScaffoldOptions): SiteScaffoldResult {
  const domain = opts.domain.trim().toLowerCase();
  if (!DOMAIN_RE.test(domain)) {
    throw new SiteConfigError(`Domain tidak valid: "${opts.domain}"`);
  }
  const dir = path.resolve(opts.sitesDir, domain);
  if (existsSync(dir)) {
    throw new SiteConfigError(`Folder situs sudah ada: ${dir}`);
  }
  const configPath = path.join(dir, "site.config.json");
  const title = opts.title?.trim() || domain;
  const description = opts.description?.trim() || `Catatan dan artikel dari ${domain}.`;
  const language = opts.language?.trim() || "id";
  const category = opts.category?.trim() || "General";
  const date = (opts.now ?? new Date()).toISOString().slice(0, 10);
  const config: SiteConfig = {
    domain,
    demo: false,
    status: "pending_approval",
    title,
    description,
    language,
    category,
    adsterra: {
      domainId: null,
      placements: {
        "in-article": { placementId: null, format: "native-banner" },
      },
    },
    slots: {
      "in-article": { enabled: true },
    },
  };
  const contentDir = path.join(dir, "content", "posts");
  mkdirSync(contentDir, { recursive: true });
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  const articlePath = path.join(contentDir, "artikel-perdana.md");
  const article = [
    "---",
    "title: \"Artikel Perdana\"",
    `description: "Ringkasan singkat artikel perdana ${domain}."`,
    `date: ${date}`,
    "tags: [umum]",
    "draft: true",
    "---",
    "",
    "Tulis paragraf pembuka artikel di sini.",
    "",
    "## Subjudul",
    "",
    "Tambahkan isi artikel yang orisinal dan bermanfaat untuk pembaca.",
    "",
  ].join("\n");
  writeFileSync(articlePath, article, "utf8");
  return { domain, dir, configPath, articlePath };
}

// ---------------------------------------------------------------------------
// Human-in-the-loop activation helpers (site.config.json is updated on disk)
// ---------------------------------------------------------------------------

function readRawObject(configPath: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(configPath, "utf8")) as unknown;
  } catch (err) {
    throw new SiteConfigError(
      `Gagal membaca ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new SiteConfigError(`${configPath} harus berupa object JSON`);
  }
  return parsed as Record<string, unknown>;
}

function writeRawObject(configPath: string, raw: Record<string, unknown>): void {
  writeFileSync(configPath, `${JSON.stringify(raw, null, 2)}\n`, "utf8");
}

export function findSiteDir(sitesDir: string, domainOrDirName: string): string | null {
  const wanted = domainOrDirName.trim().toLowerCase();
  for (const dir of listSiteDirs(sitesDir)) {
    if (path.basename(dir).toLowerCase() === wanted) return dir;
    try {
      const raw = readRawObject(path.join(dir, "site.config.json"));
      if (typeof raw.domain === "string" && raw.domain.toLowerCase() === wanted) return dir;
    } catch {
      // ignore unreadable configs here; validation reports them separately
    }
  }
  return null;
}

export interface ActivateSiteOptions {
  sitesDir: string;
  registryDir: string;
  domain: string;
  domainId: number;
  placements: Array<{ slot: string; placementId: number }>;
}

export interface SiteMutationResult {
  entry: SiteEntry;
  config: SiteConfig;
  configPath: string;
}

/**
 * Human step after Adsterra approves the domain and the snippets are copied:
 * sets status=active, adsterra.domainId and placement IDs for the given slots.
 * Refuses to write anything when validation would fail.
 */
export function activateSite(opts: ActivateSiteOptions): SiteMutationResult {
  if (!Number.isInteger(opts.domainId) || opts.domainId < 1) {
    throw new SiteConfigError("domainId harus berupa bilangan bulat positif");
  }
  const dir = findSiteDir(opts.sitesDir, opts.domain);
  if (!dir) throw new SiteConfigError(`Site tidak ditemukan: ${opts.domain}`);
  const configPath = path.join(dir, "site.config.json");
  const raw = readRawObject(configPath);

  const adsterraRaw =
    typeof raw.adsterra === "object" && raw.adsterra !== null && !Array.isArray(raw.adsterra)
      ? { ...(raw.adsterra as Record<string, unknown>) }
      : {};
  const placementsRaw =
    typeof adsterraRaw.placements === "object" &&
    adsterraRaw.placements !== null &&
    !Array.isArray(adsterraRaw.placements)
      ? { ...(adsterraRaw.placements as Record<string, unknown>) }
      : {};

  for (const placement of opts.placements) {
    if (!isSlotName(placement.slot)) {
      throw new SiteConfigError(
        `Slot tidak dikenal: "${placement.slot}". Slot yang diizinkan: ${ALLOWED_SLOTS.join(", ")}`,
      );
    }
    if (!Number.isInteger(placement.placementId) || placement.placementId < 1) {
      throw new SiteConfigError(
        `placementId tidak valid untuk slot "${placement.slot}": ${String(placement.placementId)}`,
      );
    }
    const previous =
      typeof placementsRaw[placement.slot] === "object" &&
      placementsRaw[placement.slot] !== null &&
      !Array.isArray(placementsRaw[placement.slot])
        ? { ...(placementsRaw[placement.slot] as Record<string, unknown>) }
        : {};
    placementsRaw[placement.slot] = { ...previous, placementId: placement.placementId };
  }

  const updatedRaw: Record<string, unknown> = {
    ...raw,
    status: "active",
    adsterra: { ...adsterraRaw, domainId: opts.domainId, placements: placementsRaw },
  };

  const normalized = normalizeSiteConfig(updatedRaw);
  if (!normalized.config) {
    throw new SiteValidationError(
      `site.config.json ${opts.domain} tidak valid`,
      normalized.errors,
    );
  }
  const config = normalized.config;
  const issues = [
    ...validateSiteConfig(config, { registryDir: opts.registryDir }),
    ...contentValidationIssues(dir, config),
  ];
  const errors = issues.filter((issue) => issue.severity === "error");
  if (errors.length > 0) {
    throw new SiteValidationError(
      `Tidak bisa mengaktifkan ${opts.domain}: ${errors.map((e) => e.message).join(" | ")}`,
      issues,
    );
  }

  writeRawObject(configPath, updatedRaw);
  const entry = loadSite(dir, { registryDir: opts.registryDir, checkContent: true });
  return { entry, config, configPath };
}

export function deactivateSite(opts: {
  sitesDir: string;
  registryDir: string;
  domain: string;
  status?: "paused" | "pending_approval";
}): SiteMutationResult {
  const dir = findSiteDir(opts.sitesDir, opts.domain);
  if (!dir) throw new SiteConfigError(`Site tidak ditemukan: ${opts.domain}`);
  const configPath = path.join(dir, "site.config.json");
  const raw = readRawObject(configPath);
  const status = opts.status ?? "paused";
  const updatedRaw: Record<string, unknown> = { ...raw, status };
  const normalized = normalizeSiteConfig(updatedRaw);
  if (!normalized.config) {
    throw new SiteValidationError(`site.config.json ${opts.domain} tidak valid`, normalized.errors);
  }
  writeRawObject(configPath, updatedRaw);
  const entry = loadSite(dir, { registryDir: opts.registryDir, checkContent: true });
  return { entry, config: normalized.config, configPath };
}
