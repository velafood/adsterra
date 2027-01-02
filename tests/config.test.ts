import { describe, expect, it } from "vitest";
import { assertLiveReady, loadConfig } from "../src/config.js";
import { AdsterraConfigError } from "../src/adsterra/errors.js";
import { generateTotpSecret } from "../src/auth/totp.js";

describe("loadConfig", () => {
  it("defaults to fixture mode when no API key is configured", () => {
    const config = loadConfig({});
    expect(config.transport).toBe("fixture");
    expect(config.apiKey).toBeUndefined();
    expect(config.baseUrl).toBe("https://api3.adsterratools.com/publisher");
    expect(config.requestsPerMinute).toBe(1200);
    expect(config.maxConcurrentStats).toBe(5);
    expect(config.cacheTtlMs).toBe(60_000);
  });

  it("switches to live mode automatically when an API key is present", () => {
    const config = loadConfig({ ADSTERRA_API_KEY: "secret-token" });
    expect(config.transport).toBe("live");
    expect(config.apiKey).toBe("secret-token");
    expect(() => assertLiveReady(config)).not.toThrow();
  });

  it("lets ADSTERRA_TRANSPORT override the automatic default", () => {
    const config = loadConfig({ ADSTERRA_API_KEY: "secret-token", ADSTERRA_TRANSPORT: "fixture" });
    expect(config.transport).toBe("fixture");
  });

  it("rejects invalid transport and numeric settings", () => {
    expect(() => loadConfig({ ADSTERRA_TRANSPORT: "bogus" })).toThrow(AdsterraConfigError);
    expect(() => loadConfig({ ADSTERRA_REQUESTS_PER_MINUTE: "0" })).toThrow(AdsterraConfigError);
    expect(() => loadConfig({ ADSTERRA_MAX_CONCURRENT_STATS: "abc" })).toThrow(AdsterraConfigError);
  });

  it("requires an API key for live mode", () => {
    const config = loadConfig({ ADSTERRA_TRANSPORT: "live" });
    expect(() => assertLiveReady(config)).toThrow(/ADSTERRA_API_KEY/);
  });

  it("parses worker settings with safe defaults", () => {
    const defaults = loadConfig({});
    expect(defaults.workerTickMs).toBe(30_000);
    expect(defaults.statsSyncIntervalMinutes).toBe(30);
    expect(defaults.workerRetryDelayMs).toBe(300_000);

    const custom = loadConfig({
      WORKER_TICK_MS: "5000",
      WORKER_SYNC_STATS_MINUTES: "15",
      WORKER_RETRY_DELAY_MS: "60000",
    });
    expect(custom.workerTickMs).toBe(5000);
    expect(custom.statsSyncIntervalMinutes).toBe(15);
    expect(custom.workerRetryDelayMs).toBe(60000);

    expect(() => loadConfig({ WORKER_SYNC_STATS_MINUTES: "0" })).toThrow(AdsterraConfigError);
  });

  it("adds Phase 2 site factory directories with defaults and env overrides", () => {
    const defaults = loadConfig({});
    expect(defaults.sitesDir).toBe("sites");
    expect(defaults.adsRegistryDir).toBe("ads/registry/adsterra");
    expect(defaults.siteDistDir).toBe("dist-sites");

    const custom = loadConfig({
      SITES_DIR: "/srv/sites",
      ADS_REGISTRY_DIR: "/srv/ads",
      SITE_DIST_DIR: "/srv/dist",
    });
    expect(custom.sitesDir).toBe("/srv/sites");
    expect(custom.adsRegistryDir).toBe("/srv/ads");
    expect(custom.siteDistDir).toBe("/srv/dist");
  });

  it("adds Phase 3 dashboard and quiet-hours settings with validation", () => {
    const defaults = loadConfig({});
    expect(defaults.alertQuietHours).toBe("22:00-07:00");
    expect(defaults.alertUtcOffsetMinutes).toBe(420);
    expect(defaults.dashboardHost).toBe("127.0.0.1");
    expect(defaults.dashboardPort).toBe(8787);
    expect(defaults.dashboardUser).toBeUndefined();
    expect(defaults.dashboardPassword).toBeUndefined();

    const custom = loadConfig({
      ALERT_QUIET_HOURS: "23:30-06:15",
      ALERT_UTC_OFFSET_MINUTES: "0",
      DASHBOARD_HOST: "0.0.0.0",
      DASHBOARD_PORT: "9000",
      DASHBOARD_USER: "admin",
      DASHBOARD_PASSWORD: "secret",
    });
    expect(custom.alertQuietHours).toBe("23:30-06:15");
    expect(custom.alertUtcOffsetMinutes).toBe(0);
    expect(custom.dashboardHost).toBe("0.0.0.0");
    expect(custom.dashboardPort).toBe(9000);
    expect(custom.dashboardUser).toBe("admin");
    expect(custom.dashboardPassword).toBe("secret");

    const disabled = loadConfig({ ALERT_QUIET_HOURS: "off" });
    expect(disabled.alertQuietHours).toBeUndefined();

    expect(() => loadConfig({ ALERT_QUIET_HOURS: "22-07" })).toThrow(AdsterraConfigError);
    expect(() => loadConfig({ ALERT_QUIET_HOURS: "25:00-07:00" })).toThrow(AdsterraConfigError);
    expect(() => loadConfig({ ALERT_UTC_OFFSET_MINUTES: "abc" })).toThrow(AdsterraConfigError);
    expect(() => loadConfig({ ALERT_UTC_OFFSET_MINUTES: "900" })).toThrow(AdsterraConfigError);
    expect(() => loadConfig({ DASHBOARD_PORT: "0" })).toThrow(AdsterraConfigError);
  });

  it("parses optional DASHBOARD_USERS multi-user credentials", () => {
    expect(loadConfig({}).dashboardUsers).toBeUndefined();
    expect(loadConfig({ DASHBOARD_USERS: "  " }).dashboardUsers).toBeUndefined();
    expect(
      loadConfig({
        DASHBOARD_USERS: "alice:secret1, bob:sec:ret2\ncarol:pass3",
      }).dashboardUsers,
    ).toEqual([
      { username: "alice", password: "secret1" },
      { username: "bob", password: "sec:ret2" },
      { username: "carol", password: "pass3" },
    ]);
    expect(() => loadConfig({ DASHBOARD_USERS: "alice" })).toThrow(AdsterraConfigError);
    expect(() => loadConfig({ DASHBOARD_USERS: "alice:" })).toThrow(AdsterraConfigError);
    expect(() => loadConfig({ DASHBOARD_USERS: ":pass" })).toThrow(AdsterraConfigError);
    expect(() => loadConfig({ DASHBOARD_USERS: "alice:a,Alice:b" })).toThrow(AdsterraConfigError);
  });

  it("parses MFA TOTP secrets and requires session secret + matching users", () => {
    const secretA = generateTotpSecret();
    const secretB = generateTotpSecret();
    const config = loadConfig({
      DASHBOARD_USERS: "alice:pw1,bob:pw2",
      DASHBOARD_TOTP_SECRETS: `alice:${secretA},bob:${secretB}`,
      DASHBOARD_SESSION_SECRET: "session-secret",
    });
    expect(config.dashboardTotpSecrets).toEqual({ alice: secretA, bob: secretB });
    expect(config.dashboardSessionSecret).toBe("session-secret");

    const single = loadConfig({
      DASHBOARD_USER: "owner",
      DASHBOARD_PASSWORD: "pw",
      DASHBOARD_TOTP_SECRETS: `owner:${secretA}`,
      DASHBOARD_SESSION_SECRET: "session-secret",
    });
    expect(single.dashboardTotpSecrets).toEqual({ owner: secretA });

    expect(() =>
      loadConfig({
        DASHBOARD_USERS: "alice:pw1",
        DASHBOARD_TOTP_SECRETS: `alice:${secretA}`,
      }),
    ).toThrow(/DASHBOARD_SESSION_SECRET/);
    expect(() =>
      loadConfig({
        DASHBOARD_USERS: "alice:pw1,bob:pw2",
        DASHBOARD_TOTP_SECRETS: `alice:${secretA}`,
        DASHBOARD_SESSION_SECRET: "s",
      }),
    ).toThrow(/tidak memiliki secret/);
    expect(() =>
      loadConfig({
        DASHBOARD_USERS: "alice:pw1",
        DASHBOARD_TOTP_SECRETS: `alice:${secretA},bob:${secretB}`,
        DASHBOARD_SESSION_SECRET: "s",
      }),
    ).toThrow(/tidak ada/);
    expect(() =>
      loadConfig({
        DASHBOARD_USERS: "alice:pw1",
        DASHBOARD_TOTP_SECRETS: "alice:not-base32!",
        DASHBOARD_SESSION_SECRET: "s",
      }),
    ).toThrow(/tidak valid/);
  });

  it("parses optional USD_IDR_RATE with validation", () => {
    expect(loadConfig({}).usdIdrRate).toBeUndefined();
    expect(loadConfig({ USD_IDR_RATE: "16000" }).usdIdrRate).toBe(16000);
    expect(loadConfig({ USD_IDR_RATE: "15500.5" }).usdIdrRate).toBe(15500.5);
    expect(() => loadConfig({ USD_IDR_RATE: "0" })).toThrow(AdsterraConfigError);
    expect(() => loadConfig({ USD_IDR_RATE: "-1" })).toThrow(AdsterraConfigError);
    expect(() => loadConfig({ USD_IDR_RATE: "abc" })).toThrow(AdsterraConfigError);
  });

  it("adds verification concurrency with bounds (1..16, default 3)", () => {
    expect(loadConfig({}).verifyConcurrency).toBe(3);
    expect(loadConfig({ VERIFY_CONCURRENCY: "6" }).verifyConcurrency).toBe(6);
    expect(() => loadConfig({ VERIFY_CONCURRENCY: "0" })).toThrow(AdsterraConfigError);
    expect(() => loadConfig({ VERIFY_CONCURRENCY: "17" })).toThrow(AdsterraConfigError);
    expect(() => loadConfig({ VERIFY_CONCURRENCY: "abc" })).toThrow(AdsterraConfigError);
  });
});
