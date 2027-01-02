# AGENTS.md

Repo-specific instructions for coding sessions. Read before changing code. Detailed design lives in `docs/architecture.md`, `docs/ad-injection.md`, `docs/implementation-history.md` (dated decisions/backlog), `docs/backup-restore.md`, `docs/deploy-vps.md`, `docs/oracle-always-free.md`, and `docs/adsterra-publishers-api.yml`. README can lag code/workflows; trust code, tests, and workflows when they disagree.

## Runtime & commands (critical)

- Single-package Node.js + TypeScript ESM (`engines: >=22.12`), strict TS, built-in `node:sqlite`, no framework. Main entrypoint: `src/cli.ts` (commander). Run from repo root (`fixtures/`, `sites/`, `data/`, `.env` are relative to CWD).
- **Node version trap on this VPS:** `/usr/bin/node` is Node 20 for existing QILAT/other services. Adsterra requires Node 26 side-by-side at `/home/adsterra/.local/node26/bin/node`; never replace/change system Node or GitHub Actions/unit paths to `/usr/bin/node`. Prefix shell commands:
  ```bash
  export PATH=/home/adsterra/.local/node26/bin:$PATH
  ```
- Commands:
  ```bash
  npm ci
  npm run typecheck                    # tsc includes tests/scripts
  npm test                             # full vitest suite (~15-40s; Chromium test auto-skips if absent)
  npx vitest run tests/<name>.test.ts  # focused test
  npm run build                        # tsc -p tsconfig.build.json -> dist/ (src only)
  npx tsx src/cli.ts --help
  bash -n deploy/*.sh
  node --check scripts/oracle-grab.mjs
  ```
- `npm run demo`, `demo:phase1/2/3` overwrite `data/demo*.db` / `data/demo-phase*/`. `demo:phase3` writes `data/demo-phase3/adsterra.db` with fixed fixture dates 2026-12-20..26 and `DEMO_NOW=2026-12-27T10:00:00Z`; Pages export depends on those fixed dates.
- Live VPS layout: app `/home/adsterra/projects/adsterra`; Node `/home/adsterra/.local/node26/bin/node`; Playwright browsers `/home/adsterra/.cache/ms-playwright`; backups `/home/adsterra/backups`; live DB `data/adsterra.db`. Repo `deploy/*.service` paths match the installed VPS units. Do not run `deploy/setup-vps.sh` default on the shared Contabo VPS: it runs `apt upgrade` and installs global Node 26 potentially breaking QILAT/other services.

## Environment, secrets, live API

- Repo is public (`velafood/adsterra`). Never print/commit `.env`, `.env.save` (root-owned untracked backup), API/Telegram/Cloudflare/OCI secrets, or credentials. `.env`, `data/`, `dist-sites/`, `node_modules/`, `dist/` are gitignored.
- Only `src/cli.ts` loads `.env` (`process.loadEnvFile`); tests/scripts/export do not auto-load it. Existing env vars override `.env`. Systemd units load `.env` via `EnvironmentFile`.
- Adsterra Publisher API v3 is **GET-only**: domains/placements/smart-links/stats. Adding domains/placements, copying real snippets, settings/payout are manual Adsterra dashboard actions. Fixture transport ignores date filters and serves 2026-12-20..26.
- Local/VPS `.env` is configured live with a real Adsterra key; live DB is real data, not demo. Do **not** run live sync/worker against the real account unless the task asks; for checks use `--db /tmp/...` or read-only queries, and never overwrite `data/adsterra.db`. Tests use mocks/fixtures and need no network.
- Do not add workflows using `pull_request_target` or expose secrets to forks.

## Workflows & deploy

- `.github/workflows/ci.yml`: push/PR -> `npm ci`, typecheck, test, build, `bash -n deploy/*.sh`. Keep it green.
- `.github/workflows/deploy-dashboard-pages.yml`: path-triggered on dashboard/analytics/export/scripts/fixtures changes and daily 23:00 UTC; publishes **static fixture/demo snapshot** to GitHub Pages (`https://velafood.github.io/adsterra/`). Never put live revenue there. Concurrency group cancels older runs; scheduled/push races are expected.
- `.github/workflows/deploy-sites.yml`: **manual `workflow_dispatch` only** (push trigger disabled 2026-01-02: Cloudflare token lacks Pages:Edit; sites in repo are demo). Do not restore push trigger without a valid `CLOUDFLARE_API_TOKEN`/`CLOUDFLARE_ACCOUNT_ID` and real production sites. It validates/builds then deploys all `dist-sites/*/` via `wrangler@4`.
- `.github/workflows/oracle-grab.yml`: triggered every 5 min by cron-job.org `workflow_dispatch`; schedule `17 */6 * * *` is only fallback. Keep `scripts/oracle-grab.mjs` (direct OCI REST RSA signing, 1 attempt/run, rotate candidates, stop on 429) and manual `scripts/oracle-grab.sh` (`--no-retry`, short timeouts) aligned with `tests/oracle-grab-mjs.test.ts` and `tests/oracle-grab.test.ts`.
- Dashboard live runs on VPS `adsterra-dashboard.service` (`127.0.0.1:8787`); internal access is Tailscale Serve port **8446** (`https://ruang-vps.tail3da299.ts.net:8446/`) + node sharing/ACL; do not open publicly or run `tailscale serve reset` (other service ports exist). After dashboard code changes, restart `adsterra-dashboard.service` and check `127.0.0.1:8787/api/health` (Basic Auth). Worker is `adsterra-worker.service`.
- Backup timers installed: `adsterra-backup-verify.timer` (weekly non-destructive verify) and `adsterra-backup-offsite.timer` (daily R2 upload; SKIPs safely until `rclone` + `R2_*` env are configured).

## Dashboard

- Read-only GET/HEAD, server-rendered HTML/CSS/SVG, **no client JS** (strict CSP). `src/dashboard/server.ts` + `render.ts` + `ops.ts`; repository queries in `src/db/repository.ts`; analytics in `src/analytics/`.
- Auth: `DASHBOARD_USERS="user1:pass1,user2:pass2"` (comma/newline separated, password may contain `:`) overrides legacy `DASHBOARD_USER`/`DASHBOARD_PASSWORD`. `timingSafeEqual`; failed auth rate limit is per attempted username + client address (HTTP 429 + `Retry-After`). `--no-auth` disables auth only deliberately.
- MFA Google Authenticator: `DASHBOARD_TOTP_SECRETS="user1:BASE32,user2:BASE32"` (must cover every effective user; lowercase lookup) + required `DASHBOARD_SESSION_SECRET` switches auth from Basic to login-page session mode: `POST /login` (username/password/6-digit TOTP; `src/auth/totp.ts`, ±1 30s window), signed HMAC cookie `adsterra_session` 12h `HttpOnly; SameSite=Lax` (+Secure outside localhost), `/logout`, API without session 401 JSON, HTML redirects to `/login?next=...`. `npx tsx src/cli.ts totp generate <username>` makes secrets/otpauth URIs. If MFA env unset, Basic Auth remains active.
- MFA sessions are server-side in `dashboard_sessions` (cookie carries signed `sid`; revoked/expired sessions rejected), auth events audited in `auth_events` (`login_success`, `login_failure`, `login_locked`, `logout`, `session_revoked`). `/status` shows active sessions + recent auth events and warns `auth_failures` at >=10 failures/24h. Revoke sessions with `npx tsx src/cli.ts sessions revoke <username|all>` / inspect with `sessions list`. `prune` deletes expired sessions and auth events >180d.
- Key routes: `/login`, `/logout`, `/`, `/sites`, `/sites/<domain>`, `/placements/<id>`, `/readiness`, `/deployments`, `/alerts`, `/changes`, `/api-log`, `/status`; JSON `/api/health`, `/api/status`, `/api/portfolio` (`domain=`, `placement=`), `/api/alerts`, `/api/changes`, `/api/api-log`; CSV `/export.csv` (`dataset=`, `domain=`, `placement=`).
- Query UX: date range form + `?days=`/`?start=&end=`; table `?sort=revenue|impressions|cpm|ctr&dir=asc|desc&traffic=all|has|none`; optional `?refresh=15..3600` (meta refresh, off by default).
- LIVE/DEMO clarity: topbar badge `LIVE` or `DEMO/FIXTURE` from runtime transport; fixture mode shows warning banner. Site configs with `demo: true` (`sites/example-*`) are hidden from live `/sites` and `/readiness` and shown with `DEMO` badge in fixture/static Pages. Don't mix demo rows into live account views.
- Zero-traffic placements are still listed (from DB `placements` table) with badge + age from `first_seen`; `/sites` and site detail show placement coverage (`X/Y traffic`). `/placements/<id>` works even with no stats. Analytics `buildPortfolioReport` itself stays stats-based; dashboard server merges account placements for display only.
- `/status` includes health checks (job error, sync stale, token expiry, API 401/403/errors, no domains, backup local/verify/offsite, low disk <10% or <5 GB), runtime non-secret config (transport, API key configured boolean, Telegram, quiet hours, concurrency, USD_IDR rate), worker jobs/locks, API summary/log, backup sidecars (`last-backup.json`, `last-verify.json`, `last-offsite.json` in `/home/adsterra/backups`), disk usage, target + month-end run-rate projection. `USD_IDR_RATE` is display-only.
- If dashboard routes/links/controls change, update `scripts/export-dashboard-pages.ts` (link rewrite + strip server-only forms/csv/table controls) and `tests/dashboard-export.test.ts`; test static export to a temp directory. Keep live revenue behind VPS auth, not public GitHub Pages.

## Backup & restore

- `deploy/backup-db.sh` (installed as `/usr/local/bin/adsterra-backup-db`): cron 03:30 UTC, `sqlite3 .backup` + gzip, local retention 14 days, writes `last-backup.json`.
- `deploy/verify-backup.sh`: non-destructive (gzip test, temp extract, `PRAGMA integrity_check`, table counts), writes `last-verify.json`, Telegram alert on failure when env configured. Never overwrite live DB for a test.
- `deploy/backup-offsite.sh`: uploads latest backup to Cloudflare R2 via `rclone` using `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET` (+ optional `R2_PREFIX`, `R2_KEEP_DAYS`), writes `last-offsite.json`; prints `SKIP`/exit 0 if R2 env absent. Until `rclone` + `R2_*` are configured, `/status` health warning `backup_offsite_missing` is expected. Runbook/checklist: `docs/backup-restore.md`.

## Site factory & ad contract

- Site config `sites/<domain>/site.config.json`; articles `content/posts/*.md` (required frontmatter `title`, `description`, `date: YYYY-MM-DD`; optional `tags`, `draft`); optional `content/about.md` and `content/privacy.md` (both require `title`, `description`).
- Allowed slots: `header-banner`, `in-article`, `sidebar`, `popunder`, `social-bar`.
- Guardrails: agents may create/edit configs as `pending_approval` (`demo: false`) and write content, but must **not** edit `ads/registry/adsterra/*.html`, set `active`, fill `domainId`/`placementId`, or register sites in Adsterra. Those need human dashboard steps and real `<script>` snippets. Current registry snippets are still fixtures.
- `active` requires `adsterra.domainId`, `placementId` + valid registry snippet per enabled slot, and >=1 non-draft article. `pending_approval`/`paused` render zero ad code. Run `site validate` before `site build`; outputs `dist-sites/<domain>/` incl `manifest.json` (read by `/readiness`), `feed.xml` (Atom), `sitemap.xml`, `robots.txt`. Article pages have OG/Twitter meta + JSON-LD Article; privacy builds `/privacy/`.
- `npx tsx src/cli.ts site new <domain> [--title/--description/--category/--language]` scaffolds pending config + draft starter article only (no snippets/IDs/activation).
- Chromium lookup: `PLAYWRIGHT_CHROMIUM_EXECUTABLE` -> `~/.cache/ms-playwright/chromium-*` -> system paths. `site verify --local` needs Chromium; remote/site verify needs `deployUrl`.

## Database & worker

- `src/db/database.ts` uses `CREATE TABLE IF NOT EXISTS`; no migration framework. Adding/changing columns requires explicit migration handling for existing DB files (live DB exists). File DBs use WAL.
- `stats_daily(date, placement_id, country, sub_id)` grain: canonical totals `WHERE sub_id = ''`; SmartLink sub-id rows `WHERE country = '' AND sub_id != ''`. Do not mix both grains in totals.
- Worker schedules use persisted `job_runs`/`job_locks` (lease/catch-up/retry); quiet hours default 22:00–07:00 WIB (`warning`/`info` deferred, `critical` immediate). Health stale threshold for `sync-stats`: max(90 min, 3× interval).
- Proactive `system-health` worker job (default on in `createWorkerRuntime`; `systemHealth:false` disables it, e.g. deterministic tests) runs hourly and alerts Telegram for low disk, backup local/verify/offsite issues (sidecar `/home/adsterra/backups`, env `BACKUP_DIR`), job errors, and stale `sync-stats`; dedupe is per issue per UTC day via `alerts_sent`. `/status` `EXPECTED_WORKER_JOBS` includes it.

## Verification checklist

- Code changes: `npm run typecheck && npm test`; run `npm run build` if build/imports touched; run `bash -n deploy/*.sh` for deploy scripts; CI mirrors typecheck/test/build/shell-check.
- Dashboard/export changes: focused dashboard tests + local export to temp dir; never commit `data/`, `dist-sites/`, temp dashboards.
- Site/content changes: `site validate` then `site build` (or `--site <domain>`); never commit generated output.
- Live VPS changes: do not disturb QILAT/nginx/Docker/PM2/Postgres/other Tailscale Serve ports; keep `.env` mode 600 `adsterra:adsterra`; verify systemd units use `/home/adsterra/.local/node26/bin/node`; restart only relevant Adsterra service; keep secrets out of logs/tests.
