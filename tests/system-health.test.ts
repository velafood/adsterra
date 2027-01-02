import { describe, expect, it } from "vitest";
import { evaluateSystemHealthAlerts } from "../src/alerts/system-health.js";
import { openDatabase } from "../src/db/database.js";
import {
  countRows,
  recordJobFailure,
  recordJobSuccess,
} from "../src/db/repository.js";
import { createWorkerJobs } from "../src/worker/jobs.js";
import { fixtureClient } from "./helpers.js";
import { cleanupDir, makeTempDir, writeText } from "./site-helpers.js";

const NOW = new Date("2027-01-02T03:00:00.000Z");

const healthyDisk = {
  path: "/",
  totalBytes: 100 * 1024 ** 3,
  freeBytes: 50 * 1024 ** 3,
  usedBytes: 50 * 1024 ** 3,
  usedPct: 50,
  freePct: 50,
  lowSpace: false,
};

describe("evaluateSystemHealthAlerts", () => {
  it("warns/crits on low disk and stays quiet when disk is healthy", () => {
    const db = openDatabase(":memory:");
    try {
      const warning = evaluateSystemHealthAlerts(db, {
        now: NOW,
        diskUsage: { ...healthyDisk, freeBytes: 9 * 1024 ** 3, freePct: 9, lowSpace: true },
        backupStatus: null,
      });
      expect(warning).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: "system_health_disk_warning",
            severity: "warning",
            key: "system_health:disk:2027-01-02",
          }),
        ]),
      );

      const critical = evaluateSystemHealthAlerts(db, {
        now: NOW,
        diskUsage: {
          ...healthyDisk,
          freeBytes: 4 * 1024 ** 3,
          freePct: 4,
          usedBytes: 96 * 1024 ** 3,
          usedPct: 96,
          lowSpace: true,
        },
        backupStatus: null,
      });
      expect(critical.map((alert) => alert.code)).toContain("system_health_disk_critical");
      expect(
        critical.find((alert) => alert.code === "system_health_disk_critical")!.severity,
      ).toBe("critical");

      const ok = evaluateSystemHealthAlerts(db, {
        now: NOW,
        diskUsage: healthyDisk,
        backupStatus: null,
      });
      expect(ok).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("reads backup sidecars and reports stale/failed/offsite-missing states", () => {
    const dir = makeTempDir("adsterra-health-backup-");
    const db = openDatabase(":memory:");
    try {
      writeText(
        dir,
        "last-backup.json",
        JSON.stringify({
          file: `${dir}/adsterra-old.db.gz`,
          completedAt: "2027-01-01T00:00:00.000Z",
          bytes: 1000,
        }),
      );
      writeText(
        dir,
        "last-verify.json",
        JSON.stringify({
          ok: false,
          verifiedAt: "2027-01-02T02:00:00.000Z",
          file: "adsterra-old.db.gz",
          integrity: "error",
          counts: "",
        }),
      );
      const alerts = evaluateSystemHealthAlerts(db, {
        now: NOW,
        diskUsage: healthyDisk,
        backupDir: dir,
      });
      const codes = alerts.map((alert) => alert.code);
      expect(codes).toEqual(
        expect.arrayContaining([
          "system_health_backup_stale",
          "system_health_backup_verify_failed",
          "system_health_backup_offsite_missing",
        ]),
      );
      expect(
        alerts.find((alert) => alert.code === "system_health_backup_verify_failed")!.severity,
      ).toBe("critical");

      const noOffsite = evaluateSystemHealthAlerts(db, {
        now: NOW,
        diskUsage: healthyDisk,
        backupDir: dir,
        includeOffsite: false,
      });
      expect(noOffsite.map((alert) => alert.code)).not.toContain(
        "system_health_backup_offsite_missing",
      );
    } finally {
      cleanupDir(dir);
      db.close();
    }
  });

  it("reports healthy backup sidecars without backup alerts", () => {
    const dir = makeTempDir("adsterra-health-backup-ok-");
    const db = openDatabase(":memory:");
    try {
      writeText(
        dir,
        "last-backup.json",
        JSON.stringify({
          file: `${dir}/adsterra-new.db.gz`,
          completedAt: "2027-01-02T01:00:00.000Z",
          bytes: 1000,
        }),
      );
      writeText(
        dir,
        "last-verify.json",
        JSON.stringify({
          ok: true,
          verifiedAt: "2027-01-02T01:10:00.000Z",
          file: "adsterra-new.db.gz",
          integrity: "ok",
          counts: "domains=1",
        }),
      );
      writeText(
        dir,
        "last-offsite.json",
        JSON.stringify({
          file: "adsterra-new.db.gz",
          bucket: "bucket",
          key: "adsterra/adsterra-new.db.gz",
          uploadedAt: "2027-01-02T01:15:00.000Z",
          bytes: 1000,
        }),
      );
      const alerts = evaluateSystemHealthAlerts(db, {
        now: NOW,
        diskUsage: healthyDisk,
        backupDir: dir,
      });
      expect(alerts).toEqual([]);
    } finally {
      cleanupDir(dir);
      db.close();
    }
  });

  it("flags failed jobs and stale sync-stats", () => {
    const db = openDatabase(":memory:");
    try {
      recordJobSuccess(db, {
        jobName: "sync-stats",
        runAt: "2027-01-01T20:00:00.000Z",
        durationMs: 10,
      });
      recordJobFailure(db, {
        jobName: "verify-sites",
        error: "browser crash",
        updatedAt: "2027-01-02T00:45:00.000Z",
      });
      const alerts = evaluateSystemHealthAlerts(db, {
        now: NOW,
        diskUsage: healthyDisk,
        backupStatus: null,
        statsSyncIntervalMinutes: 30,
      });
      expect(alerts.map((alert) => alert.code)).toEqual(
        expect.arrayContaining(["system_health_job_error", "system_health_sync_stale"]),
      );
      expect(
        alerts.find((alert) => alert.code === "system_health_job_error")!.severity,
      ).toBe("critical");
    } finally {
      db.close();
    }
  });

  it("worker system-health job dispatches once per day and dedupes repeats", async () => {
    const dir = makeTempDir("adsterra-health-job-");
    const db = openDatabase(":memory:");
    try {
      writeText(
        dir,
        "last-backup.json",
        JSON.stringify({
          file: `${dir}/adsterra-old.db.gz`,
          completedAt: "2027-01-01T00:00:00.000Z",
          bytes: 1000,
        }),
      );
      writeText(
        dir,
        "last-verify.json",
        JSON.stringify({
          ok: false,
          verifiedAt: "2027-01-02T02:00:00.000Z",
          file: "adsterra-old.db.gz",
          integrity: "error",
          counts: "",
        }),
      );
      const messages: string[] = [];
      const notify = async (text: string): Promise<void> => {
        messages.push(text);
      };
      const jobs = createWorkerJobs({
        db,
        client: fixtureClient(),
        notify,
        now: () => NOW,
        systemHealth: { backupDir: dir, diskPath: "/", intervalMinutes: 5 },
      });
      const healthJob = jobs.find((job) => job.name === "system-health")!;
      expect(healthJob.schedule).toEqual({ kind: "interval", everyMs: 5 * 60_000 });
      await healthJob.run();
      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain("Kesehatan Sistem Adsterra");
      expect(messages[0]).toContain("Backup lokal terakhir");
      expect(messages[0]).toContain("Verifikasi backup terakhir gagal");
      expect(messages[0]).toContain("Belum ada upload backup offsite");
      expect(countRows(db, "alerts_sent")).toBeGreaterThanOrEqual(3);

      await healthJob.run();
      expect(messages).toHaveLength(1);
    } finally {
      cleanupDir(dir);
      db.close();
    }
  });
});
