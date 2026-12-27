import { describe, expect, it } from "vitest";
import type { Domain, Placement, SmartLink } from "../src/adsterra/types.js";
import { openDatabase } from "../src/db/database.js";
import { countRows, listInventoryChanges } from "../src/db/repository.js";
import { hasInventoryChanges, syncInventory } from "../src/sync/inventory.js";
import { fixtureClient } from "./helpers.js";

interface StubData {
  domains: Domain[];
  placements: Placement[];
  smartLinks: SmartLink[];
}

function stubClient(data: StubData) {
  return {
    getDomains: async () => data.domains,
    getPlacements: async () => data.placements,
    getSmartLinks: async () => data.smartLinks,
  };
}

const BASE_DATA: StubData = {
  domains: [{ id: 100, title: "alpha.example" }],
  placements: [
    { id: 501, domain_id: 100, title: "Popunder_1", alias: "Popunder_1" },
    { id: 502, domain_id: 100, title: "Banner_1", alias: "Banner_1" },
  ],
  smartLinks: [
    { id: 900, title: "SmartLink_1", alias: "SmartLink_1", url: "https://example.com/a" },
  ],
};

describe("syncInventory diffs", () => {
  it("marks the very first sync as baseline and records no inventory changes", async () => {
    const db = openDatabase(":memory:");
    const result = await syncInventory(fixtureClient(), db, {
      now: new Date("2026-12-27T00:00:00Z"),
    });
    expect(result.changes.baseline).toBe(true);
    expect(result.changes.newDomains).toHaveLength(2);
    expect(result.changes.newPlacements).toHaveLength(5);
    expect(hasInventoryChanges(result.changes)).toBe(true);
    expect(countRows(db, "inventory_changes")).toBe(0);

    const second = await syncInventory(fixtureClient(), db, {
      now: new Date("2026-12-28T00:00:00Z"),
    });
    expect(second.changes.baseline).toBe(false);
    expect(hasInventoryChanges(second.changes)).toBe(false);
    expect(countRows(db, "inventory_changes")).toBe(0);
    db.close();
  });

  it("detects new domains, new/removed placements, and new SmartLinks and persists them", async () => {
    const db = openDatabase(":memory:");
    const data: StubData = {
      domains: [...BASE_DATA.domains],
      placements: BASE_DATA.placements.map((p) => ({ ...p })),
      smartLinks: BASE_DATA.smartLinks.map((s) => ({ ...s })),
    };
    const client = stubClient(data);

    const baseline = await syncInventory(client, db, { now: new Date("2026-12-26T00:00:00Z") });
    expect(baseline.changes.baseline).toBe(true);
    expect(countRows(db, "inventory_changes")).toBe(0);

    // Same inventory again: no changes.
    const unchanged = await syncInventory(client, db, { now: new Date("2026-12-26T06:00:00Z") });
    expect(unchanged.changes.baseline).toBe(false);
    expect(hasInventoryChanges(unchanged.changes)).toBe(false);

    // Mutate: add domain 200 + placement 601, remove placement 502, add SmartLink 901.
    data.domains.push({ id: 200, title: "beta.example" });
    data.placements = data.placements.filter((p) => p.id !== 502);
    data.placements.push({ id: 601, domain_id: 200, title: "SocialBar_1", alias: "SocialBar_1" });
    data.smartLinks.push({
      id: 901,
      title: "SmartLink_2",
      alias: "SmartLink_2",
      url: "https://example.com/b",
    });

    const changed = await syncInventory(client, db, { now: new Date("2026-12-27T00:10:00Z") });
    expect(changed.changes.baseline).toBe(false);
    expect(changed.changes.newDomains).toEqual([{ id: 200, title: "beta.example" }]);
    expect(changed.changes.newPlacements).toEqual([
      { id: 601, title: "SocialBar_1", domainId: 200 },
    ]);
    expect(changed.changes.removedPlacements).toEqual([
      { id: 502, title: "Banner_1", domainId: 100 },
    ]);
    expect(changed.changes.newSmartLinks).toEqual([{ id: 901, title: "SmartLink_2" }]);

    const history = listInventoryChanges(db, 10);
    expect(history.map((h) => h.kind).sort()).toEqual([
      "new_domain",
      "new_placement",
      "new_smartlink",
      "removed_placement",
    ]);
    expect(history.every((h) => h.detectedAt === "2026-12-27T00:10:00.000Z")).toBe(true);
    expect(countRows(db, "inventory_changes")).toBe(4);

    // Next sync with the new state: no further changes recorded.
    const steady = await syncInventory(client, db, { now: new Date("2026-12-28T00:10:00Z") });
    expect(hasInventoryChanges(steady.changes)).toBe(false);
    expect(countRows(db, "inventory_changes")).toBe(4);
    db.close();
  });

  it("does not report removals when the placements list comes back empty", async () => {
    const db = openDatabase(":memory:");
    const data: StubData = {
      domains: [...BASE_DATA.domains],
      placements: BASE_DATA.placements.map((p) => ({ ...p })),
      smartLinks: [...BASE_DATA.smartLinks],
    };
    const client = stubClient(data);
    await syncInventory(client, db, { now: new Date("2026-12-26T00:00:00Z") });

    data.placements = [];
    const result = await syncInventory(client, db, { now: new Date("2026-12-27T00:00:00Z") });
    expect(result.changes.removedPlacements).toEqual([]);
    db.close();
  });
});
