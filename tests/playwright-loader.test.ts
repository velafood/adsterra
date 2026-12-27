import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../src/db/database.js";
import { getLatestDeployment } from "../src/db/repository.js";
import { buildAllSites } from "../src/site/builder.js";
import { findChromiumExecutable } from "../src/site/playwright-loader.js";
import { verifyDeployments } from "../src/site/verify-service.js";
import { cleanupDir, makeTempDir, SAMPLE_REGISTRY_DIR } from "./site-helpers.js";

const executable = findChromiumExecutable();

describe.skipIf(!executable)("Playwright loader (real Chromium)", () => {
  it("verifies built sample sites in a real headless browser", async () => {
    const root = makeTempDir("adsterra-pw-");
    const distDir = path.join(root, "dist");
    const db = openDatabase(":memory:");
    try {
      buildAllSites({
        sitesDir: "sites",
        registryDir: SAMPLE_REGISTRY_DIR,
        distDir,
        now: new Date("2026-12-27T00:00:00.000Z"),
      });
      const outcome = await verifyDeployments({
        db,
        sitesDir: "sites",
        distDir,
        registryDir: SAMPLE_REGISTRY_DIR,
        local: true,
        now: new Date("2026-12-27T01:30:00.000Z"),
      });

      expect(outcome.results).toHaveLength(2);
      const tech = outcome.results.find((r) => r.domain === "example-tech.com")!;
      expect(tech.ok).toBe(true);
      expect(tech.issues).toEqual([]);
      expect(tech.pagesChecked).toBe(5);
      expect(tech.placementsExpected).toBe(13);
      expect(tech.placementsFound).toBe(13);

      const life = outcome.results.find((r) => r.domain === "example-life.com")!;
      expect(life.ok).toBe(true);
      expect(life.placementsExpected).toBe(0);

      const latest = getLatestDeployment(db, "example-tech.com")!;
      expect(latest.ok).toBe(true);
      expect(latest.placementsFound).toBe(13);
      expect(existsSync(executable!)).toBe(true);
    } finally {
      db.close();
      cleanupDir(root);
    }
  }, 60_000);
});
