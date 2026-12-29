# AGENTS.md

Repo-specific instructions for future coding sessions. Read this before changing code; detailed design lives in `docs/architecture.md`, `docs/ad-injection.md`, `docs/deploy-vps.md`, `docs/oracle-always-free.md`, and `docs/adsterra-publishers-api.yml`.

## Project shape

- Single-package Node.js + TypeScript ESM (`engines: >=22.12`; CI/runtime uses Node 26), strict TS, built-in `node:sqlite`, no framework.
- Main entrypoint: `src/cli.ts` (commander). Run from repo root because `fixtures/`, `sites/`, `data/`, and `.env` are relative to CWD.
- Major areas:
  - `src/adsterra/` — Publisher API v3 client (Zod schemas), fetch/fixture transports, limiter.
  - `src/db/`, `src/sync/`, `src/report/`, `src/alerts/`, `src/worker/` — SQLite, sync, reports, alerts, scheduler.
  - `src/site/` + `sites/` + `ads/registry/adsterra/` — static site factory and ad-slot injection.
  - `src/analytics/`, `src/dashboard/` — portfolio reports/recommendations and read-only web dashboard.
  - `scripts/` — demos, dashboard Pages export, Oracle grabbers. `fixtures/` is committed fixture data; `data/` is ignored generated/runtime DB state.
- README can lag current state (e.g. it still says no live API calls, and its `demo:phase3` DB path is wrong: output is `data/demo-phase3/adsterra.db`). Trust code/workflows when they disagree.

## Commands

```bash
npm ci
npm run typecheck                    # tsc -p tsconfig.json --noEmit (includes tests/scripts)
npm test                             # full vitest suite (~27s; real-Chromium test auto-skips if no browser)
npx vitest run tests/<name>.test.ts  # focused test
npm run build                        # tsc -p tsconfig.build.json -> dist/ (src only)
npx tsx src/cli.ts --help
```

- `npm run demo`, `demo:phase1`, `demo:phase2`, `demo:phase3` overwrite `data/demo*.db` / `data/demo-phase*/`. `demo:phase3` uses fixed fixture dates 2026-12-20..26 and `DEMO_NOW = 2026-12-27T10:00:00Z`; the Pages workflow depends on those fixed dates.
- Demo/Pages export path: `data/demo-phase3/adsterra.db`.

## Environment, secrets, live API

- Repo is public (`velafood/adsterra`). Never print or commit `.env`, OCI private keys, API tokens, or Telegram tokens. `.env`, `data/`, `dist-sites/`, `node_modules/`, `dist/` are gitignored; credentials belong in local `.env` or GitHub Secrets.
- Only `src/cli.ts` calls `loadDotEnv()` (`process.loadEnvFile(".env")`); existing process env vars override `.env`, and other scripts/tests do not auto-load `.env`.
- Local `.env` may be configured `live` with a real Adsterra key. Do not run live sync/worker against the real account unless the task asks for it; use `--fixture` and a temp `--db /tmp/...` for safe local verification. Tests use mocks/fixtures and need no network.
- Adsterra Publisher API v3 is **GET-only**: read domains/placements/smart-links/stats, nothing else. Adding domains/placements, copying ad snippets, and settings/payout changes are manual Adsterra dashboard actions. Fixture transport ignores date filters and serves fixed dates 2026-12-20..26.
- Do not add workflows using `pull_request_target` or otherwise expose repository secrets to forks.

## Site factory and ad contract

- Site config: `sites/<domain>/site.config.json`; articles: `sites/<domain>/content/posts/*.md` (top-level only, required frontmatter `title`, `description`, `date: YYYY-MM-DD`; optional `tags`, `draft`); about page: `sites/<domain>/content/about.md`.
- Allowed slots: `header-banner`, `in-article`, `sidebar`, `popunder`, `social-bar`.
- Guardrails (see `docs/ad-injection.md`):
  - Agents may create/edit site configs as `pending_approval` and write content, but must not author/edit `ads/registry/adsterra/*.html`, set a site `active`, fill `domainId`/`placementId`, or register sites in Adsterra. Those require human dashboard steps and real `<script>` snippets from Adsterra.
  - Current `ads/registry/` snippets and `sites/example-*` are fixtures/demo, not production.
  - `active` requires `adsterra.domainId`, a `placementId` + valid registry snippet per enabled slot, and at least one non-draft article. `pending_approval`/`paused` render zero ad code.
- Run `site validate` before `site build`; build outputs `dist-sites/<domain>/` including `manifest.json`. Use `site verify --local` (needs Chromium) or `site verify --site <domain>` (requires `deployUrl`).
- Chromium is not downloaded by `playwright-core`: lookup is `PLAYWRIGHT_CHROMIUM_EXECUTABLE` → `~/.cache/ms-playwright/chromium-*` → system paths. If absent, browser verification fails/skips by design.
- `.github/workflows/deploy-sites.yml` runs validate → build → deploys **all** `dist-sites/*/` to Cloudflare Pages via `wrangler@4`, project name = domain with `.` → `-`. It does not run live browser verification. Cloudflare Pages Free limits: 100 projects/account, 100 custom domains/project.

## Dashboard (local/VPS vs GitHub Pages)

- Interactive dashboard (`npx tsx src/cli.ts dashboard`) is read-only (GET/HEAD), default `127.0.0.1:8787`; Basic Auth activates only when both `DASHBOARD_USER` and `DASHBOARD_PASSWORD` are set.
- GitHub Pages (`https://velafood.github.io/adsterra/`) is a **static fixture/demo snapshot**, not live data. `.github/workflows/deploy-dashboard-pages.yml` runs `demo:phase3`, then `scripts/export-dashboard-pages.ts --db data/demo-phase3/adsterra.db --base-path /<repo> --now 2026-12-27T10:00:00.000Z`.
- If dashboard routes/links change, update `scripts/export-dashboard-pages.ts` and `tests/dashboard-export.test.ts`; verify with `npm test` and a local export to a temp directory. Keep live revenue dashboard behind VPS + Basic Auth, not public Pages.

## Database and worker

- `src/db/database.ts` creates the schema with `CREATE TABLE IF NOT EXISTS`; there is no migration framework. Adding/changing columns requires explicit migration handling for existing DB files. File DBs use WAL.
- Canonical stats grain: `stats_daily(date, placement_id, country, sub_id)`; canonical totals use `sub_id = ''`, SmartLink sub-id rows use `country = '' AND sub_id != ''`.
- Worker uses persisted `job_runs` + `job_locks` (lease/catch-up/retry); alert quiet hours default 22:00–07:00 WIB, `warning`/`info` deferred, `critical` immediate. See README/docs for job schedule.

## Oracle Always Free grabber

- `node scripts/oracle-grab.mjs` runs on GitHub Actions, triggered **every 5 minutes by cron-job.org** via `workflow_dispatch` (GitHub's `schedule` event is heavily throttled on public repos since Aug 2026). The workflow's own `schedule` is only a low-frequency fallback (`17 */6 * * *`); do not restore `*/5` there or it can double-trigger when GitHub scheduling recovers. The script calls OCI REST directly with RSA-SHA256 signing from Node (no OCI CLI/Python), defaults to **1 launch attempt/run**, rotates candidates via run number, and stops immediately on HTTP 429. Do not replace it with OCI CLI in the workflow: CLI retries `Out of host capacity` for ~100s/call and blows the job timeout.
- `scripts/oracle-grab.sh` is the manual Cloud Shell/OCI-CLI version and must keep `--no-retry` + short timeouts.
- Keep both implementations aligned with `tests/oracle-grab-mjs.test.ts` and `tests/oracle-grab.test.ts`. Quick checks:
  ```bash
  node --check scripts/oracle-grab.mjs
  bash -n scripts/oracle-grab.sh
  npx vitest run tests/oracle-grab-mjs.test.ts tests/oracle-grab.test.ts
  ```

## Verification checklist

- Code changes: `npm run typecheck && npm test`; run `npm run build` if touching build/imports.
- Site/content changes: `npx tsx src/cli.ts site validate` then `npx tsx src/cli.ts site build --site <domain>` (or `site build`); never commit `dist-sites/`.
- Keep secrets out of logs/tests; don't commit generated `data/`, `.env`, or temp dashboards.
