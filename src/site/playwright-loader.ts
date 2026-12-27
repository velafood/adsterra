import { existsSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LoadedPage, LoadedSlot, PageLoader } from "./loader.js";

/**
 * Finds a Chromium binary without downloading anything:
 * explicit path -> PLAYWRIGHT_CHROMIUM_EXECUTABLE -> Playwright browser cache
 * (~/.cache/ms-playwright) -> common system locations.
 */
export function findChromiumExecutable(explicit?: string): string | undefined {
  if (explicit && existsSync(explicit)) return explicit;
  const fromEnv = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  if (fromEnv && existsSync(fromEnv)) return fromEnv;

  const cacheDirs = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(os.homedir(), ".cache", "ms-playwright"),
  ].filter((dir): dir is string => typeof dir === "string" && dir.length > 0);

  const candidates: string[] = [];
  for (const cacheDir of cacheDirs) {
    if (!existsSync(cacheDir)) continue;
    let entries: string[] = [];
    try {
      entries = readdirSync(cacheDir);
    } catch {
      continue;
    }
    const chromiumDirs = entries
      .filter((name) => name.startsWith("chromium-"))
      .sort()
      .reverse();
    for (const dir of chromiumDirs) {
      candidates.push(path.join(cacheDir, dir, "chrome-linux64", "chrome"));
      candidates.push(path.join(cacheDir, dir, "chrome-linux", "chrome"));
      candidates.push(path.join(cacheDir, dir, "chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"));
    }
    const shellDirs = entries
      .filter((name) => name.startsWith("chromium_headless_shell-"))
      .sort()
      .reverse();
    for (const dir of shellDirs) {
      candidates.push(path.join(cacheDir, dir, "chrome-headless-shell-linux64", "chrome-headless-shell"));
      candidates.push(path.join(cacheDir, dir, "chrome-headless-shell-linux", "chrome-headless-shell"));
    }
  }
  candidates.push(
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
  );
  return candidates.find((candidate) => existsSync(candidate));
}

export interface PlaywrightLoaderOptions {
  executablePath?: string;
  timeoutMs?: number;
  /**
   * Navigation event to wait for. Default "domcontentloaded" (fast; the ad slot
   * wrappers are in the initial HTML, so slow third-party ad scripts never block).
   */
  waitUntil?: "domcontentloaded" | "load" | "networkidle";
  /** Extra settle time after navigation before reading the DOM. Default 150 ms. */
  settleMs?: number;
}

/**
 * Real browser loader built on playwright-core. The browser is launched lazily
 * when the loader is created; pages are loaded with waitUntil "load" so slow
 * third-party ad scripts never hang verification.
 */
export async function createPlaywrightLoader(
  opts: PlaywrightLoaderOptions = {},
): Promise<PageLoader> {
  const { chromium } = await import("playwright-core");
  const executablePath = findChromiumExecutable(opts.executablePath) ?? opts.executablePath;
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
      args: [
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--disable-gpu",
        "--disable-extensions",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-default-apps",
        "--disable-sync",
        "--mute-audio",
        "--no-first-run",
      ],
    });
  } catch (err) {
    throw new Error(
      `Gagal menjalankan Chromium untuk verifikasi: ${err instanceof Error ? err.message : String(err)}. Jalankan "npx playwright-core install chromium" atau set PLAYWRIGHT_CHROMIUM_EXECUTABLE.`,
    );
  }
  const context = await browser.newContext();
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const settleMs = opts.settleMs ?? 150;
  const waitUntil = opts.waitUntil ?? "domcontentloaded";

  return {
    async load(url: string): Promise<LoadedPage> {
      const page = await context.newPage();
      const consoleErrors: string[] = [];
      const failedRequests: string[] = [];
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });
      page.on("pageerror", (err) => {
        consoleErrors.push(err.message);
      });
      page.on("requestfailed", (req) => {
        failedRequests.push(
          `${req.method()} ${req.url()} (${req.failure()?.errorText ?? "failed"})`,
        );
      });
      try {
        const response = await page.goto(url, { waitUntil, timeout: timeoutMs });
        if (settleMs > 0) await page.waitForTimeout(settleMs);
        const rawSlots = await page.evaluate(() =>
          Array.from(document.querySelectorAll("[data-ad-slot][data-placement-id]")).map((el) => ({
            slot: el.getAttribute("data-ad-slot") ?? "",
            placementId: Number(el.getAttribute("data-placement-id")),
          })),
        );
        const slots: LoadedSlot[] = rawSlots.filter(
          (slot) => slot.slot !== "" && Number.isFinite(slot.placementId),
        );
        return {
          url,
          finalUrl: page.url(),
          status: response ? response.status() : null,
          slots,
          consoleErrors,
          failedRequests,
        };
      } finally {
        await page.close();
      }
    },
    async close(): Promise<void> {
      await browser.close();
    },
  };
}
