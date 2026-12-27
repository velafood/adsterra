import type { DatabaseSync } from "node:sqlite";
import type { AdsterraClient } from "../adsterra/client.js";
import { withTransaction } from "../db/database.js";
import {
  deletePlacements,
  listDomainIds,
  listPlacementsBasic,
  listSmartLinkIds,
  recordInventoryChanges,
  upsertDomains,
  upsertPlacements,
  upsertSmartLinks,
  type InventoryChangeRecord,
} from "../db/repository.js";

export interface InventoryChanges {
  /** True on the very first sync (everything is "new" — do not alert on baseline). */
  baseline: boolean;
  newDomains: Array<{ id: number; title: string }>;
  newPlacements: Array<{ id: number; title: string; domainId: number }>;
  removedPlacements: Array<{ id: number; title: string; domainId: number }>;
  newSmartLinks: Array<{ id: number; title: string }>;
}

export interface InventorySyncResult {
  domains: number;
  placements: number;
  smartLinks: number;
  syncedAt: string;
  changes: InventoryChanges;
}

type InventoryClient = Pick<AdsterraClient, "getDomains" | "getPlacements" | "getSmartLinks">;

export function hasInventoryChanges(changes: InventoryChanges): boolean {
  return (
    changes.newDomains.length > 0 ||
    changes.newPlacements.length > 0 ||
    changes.removedPlacements.length > 0 ||
    changes.newSmartLinks.length > 0
  );
}

/**
 * Pulls domains, placements, and SmartLinks and upserts them into SQLite.
 * Safe to run repeatedly: rows are matched by their Adsterra id. Diffs against
 * the previously stored inventory are returned (and persisted, except on the
 * initial baseline sync) so the worker can raise alerts for new/removed items.
 */
export async function syncInventory(
  client: InventoryClient,
  db: DatabaseSync,
  opts: { now?: Date } = {},
): Promise<InventorySyncResult> {
  const existingDomainIds = new Set(listDomainIds(db));
  const existingPlacements = new Map(listPlacementsBasic(db).map((p) => [p.id, p]));
  const existingSmartLinkIds = new Set(listSmartLinkIds(db));
  const baseline =
    existingDomainIds.size === 0 &&
    existingPlacements.size === 0 &&
    existingSmartLinkIds.size === 0;

  const [domains, placements, smartLinks] = await Promise.all([
    client.getDomains(),
    client.getPlacements(),
    client.getSmartLinks(),
  ]);
  const syncedAt = (opts.now ?? new Date()).toISOString();

  const incomingPlacementIds = new Set(placements.map((p) => p.id));

  const changes: InventoryChanges = {
    baseline,
    newDomains: domains
      .filter((d) => !existingDomainIds.has(d.id))
      .map((d) => ({ id: d.id, title: d.title })),
    newPlacements: placements
      .filter((p) => !existingPlacements.has(p.id))
      .map((p) => ({ id: p.id, title: p.title, domainId: p.domain_id })),
    removedPlacements: [...existingPlacements.values()].filter((p) => !incomingPlacementIds.has(p.id)),
    newSmartLinks: smartLinks
      .filter((s) => !existingSmartLinkIds.has(s.id))
      .map((s) => ({ id: s.id, title: s.title })),
  };
  // Guard against an API/transport glitch returning empty lists: only report
  // removals when we actually received placements.
  if (placements.length === 0) changes.removedPlacements = [];

  const records: InventoryChangeRecord[] = [];
  if (!baseline) {
    for (const d of changes.newDomains) {
      records.push({ kind: "new_domain", entityId: d.id, title: d.title });
    }
    for (const p of changes.newPlacements) {
      records.push({
        kind: "new_placement",
        entityId: p.id,
        title: p.title,
        details: JSON.stringify({ domainId: p.domainId }),
      });
    }
    for (const p of changes.removedPlacements) {
      records.push({
        kind: "removed_placement",
        entityId: p.id,
        title: p.title,
        details: JSON.stringify({ domainId: p.domainId }),
      });
    }
    for (const s of changes.newSmartLinks) {
      records.push({ kind: "new_smartlink", entityId: s.id, title: s.title });
    }
  }

  withTransaction(db, () => {
    upsertDomains(db, domains, syncedAt);
    upsertPlacements(db, placements, syncedAt);
    upsertSmartLinks(db, smartLinks, syncedAt);
    // Drop placements that no longer exist so removals are reported only once
    // (historical stats rows keep their metrics and stored domain_id).
    deletePlacements(
      db,
      changes.removedPlacements.map((p) => p.id),
    );
    if (records.length > 0) recordInventoryChanges(db, syncedAt, records);
  });

  return {
    domains: domains.length,
    placements: placements.length,
    smartLinks: smartLinks.length,
    syncedAt,
    changes,
  };
}
