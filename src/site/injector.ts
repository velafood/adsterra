import { isSlotName, type PlacementConfig, type SiteStatus } from "./config.js";
import { escapeAttr } from "./html.js";
import { readSnippet } from "./registry.js";

/**
 * Build-time ad injector.
 *
 * Templates contain slot markers `<!-- ad-slot:<name> -->`. During build the
 * injector replaces each marker with the registry snippet wrapped in a
 * verifiable element when the site is active and the slot has a valid
 * placement + snippet. In every other case the marker is removed, so pending
 * sites and disabled slots never ship any ad code.
 */
export function adSlotMarker(slot: string): string {
  return `<!-- ad-slot:${slot} -->`;
}

export const AD_SLOT_MARKER_RE = /<!--\s*ad-slot:([a-z0-9-]+)\s*-->/g;

export interface InjectedSlot {
  slot: string;
  placementId: number;
}

export interface InjectAdsOptions {
  status: SiteStatus;
  registryDir: string;
  placements: Record<string, PlacementConfig>;
}

export interface InjectAdsResult {
  html: string;
  injected: InjectedSlot[];
  removed: string[];
  missing: string[];
}

export function renderAdSlot(slot: string, placementId: number, snippetHtml: string): string {
  return `<div class="ad-slot" data-ad-slot="${escapeAttr(slot)}" data-placement-id="${placementId}">\n${snippetHtml.trim()}\n</div>`;
}

export function injectAds(html: string, opts: InjectAdsOptions): InjectAdsResult {
  const injected: InjectedSlot[] = [];
  const removed: string[] = [];
  const missing: string[] = [];

  const out = html.replace(AD_SLOT_MARKER_RE, (_match: string, rawSlot: string) => {
    const placement = opts.placements[rawSlot];
    const placementId = placement?.placementId ?? null;
    const slotIsValid = isSlotName(rawSlot);
    if (
      opts.status === "active" &&
      slotIsValid &&
      placementId !== null &&
      Number.isInteger(placementId) &&
      placementId > 0
    ) {
      const snippet = readSnippet(opts.registryDir, placementId);
      if (snippet !== null && snippet.trim() !== "") {
        injected.push({ slot: rawSlot, placementId });
        return renderAdSlot(rawSlot, placementId, snippet);
      }
      missing.push(rawSlot);
    }
    removed.push(rawSlot);
    return "";
  });

  return { html: out, injected, removed, missing };
}
