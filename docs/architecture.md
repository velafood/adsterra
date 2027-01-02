# Arsitektur Sistem Otomasi Publisher Adsterra

Dokumen ini adalah catatan desain hidup untuk robot publisher Adsterra (kombinasi **a: monitoring/otomasi operasional** dan **b: auto-build banyak website konten**). **Phase 0, Phase 1, Phase 2, dan Phase 3 sudah diimplementasikan dan teruji (217 unit test).** Fitur lanjutan skala besar (Postgres, multi-akun, otomasi Cloudflare API) terdaftar sebagai opsional/berikutnya.

## 1. Prinsip & batasan

1. **API-first untuk data**: hanya Publishers API v3 resmi (GET-only). Tidak ada scraping dashboard atau pemakaian endpoint internal.
2. **Human-in-the-loop untuk langkah yang tidak ada di API**: signup, tambah domain, approval website, pembuatan ad unit & copy snippet, payout. Otomasi browser tidak dijadikan dependensi inti (rapuh & berisiko ToS).
3. **No fake traffic**: dilarang bot traffic, proxy/VPN/Tor, insentif, iframe, atau klik/impression buatan. Semua situs harus punya konten nyata dan audiens nyata.
4. **Kode iklan hanya dari registry manusia**: AI agent hanya memilih nama slot & mengisi placement ID lewat langkah aktivasi manusia; snippet asli Adsterra hanya ada di `ads/registry/adsterra/<placementId>.html`.
5. **Idempotent & auditable**: setiap sync/build aman diulang; panggilan API tercatat di `api_call_log`; verifikasi deploy tercatat di `deployments`.
6. **Fixture-first**: pengembangan & test berjalan tanpa token; mode live hanya beda transport + API key.

## 2. Komponen

```
Worker scheduler (Phase 1–2 ✅)              CLI (Phase 0–3 ✅)                Notifikasi
  ├─ sync-stats  (interval 30 mnt)            ├─ doctor / settings               ├─ Telegram (✅)
  ├─ sync-inventory (harian 00:10 UTC)        ├─ sync stats / subids / inventory  └─ console fallback
  ├─ daily-report  (harian 00:05 UTC)         ├─ report daily / weekly
  ├─ weekly-report (Senin 00:15 UTC)          ├─ alerts check
  ├─ token-check   (harian 00:20 UTC)         ├─ notify daily / weekly / test
  ├─ prune         (harian 00:30 UTC)         ├─ worker [--once]
  └─ verify-sites  (harian 00:45 UTC)         └─ site validate/list/build/activate/
              │                                    deactivate/verify/history
              ▼
      ┌──────────────────┐   X-API-Key    ┌──────────────────────────┐
      │ AdsterraClient    │───────────────▶│ api3.adsterratools.com   │
      │ - rate limiter    │◀───────────────│ /publisher/*.json        │
      │ - stats semaphore │                └──────────────────────────┘
      │ - retry/backoff   │
      │ - zod validation  │
      │ - cache 60 dtk    │
      └────────┬─────────┘
               │ typed data + onRequest → api_call_log
               ▼
      ┌──────────────────┐        ┌──────────────────────────────────────┐
      │ Sync layer        │───────▶│ SQLite (node:sqlite)                  │
      │ inventory + stats │        │ domains, placements, smartlinks,      │
      │ + sub-id + diffs  │        │ stats_daily, api_call_log,            │
      └──────────────────┘        │ alerts_sent, inventory_changes,       │
                                  │ kv_store, job_runs, job_locks,        │
                                  │ ad_code_registry, deployments         │
                                  └──────────────┬───────────────────────┘
                                                 ▼
                          Report builder (daily/weekly) + alert engine
                          ─────────────▶ CLI / Telegram / scheduler jobs

Site factory (Phase 2 ✅)
  sites/<domain>/site.config.json + content/posts/*.md
        │  validate (config, slot whitelist, registry snippets, konten)
        │  build   (static HTML + marker slot + inject ads dari registry) ──▶ dist-sites/<domain>/
        │                                                                      ├─ index.html, posts/*, about/
        │                                                                      ├─ styles.css, robots.txt, sitemap.xml
        │                                                                      └─ manifest.json (halaman + expected placements)
        ▼
  verify (site verify / worker verify-sites)
        ├─ local: static server 127.0.0.1 → Chromium headless (playwright-core)
        ├─ remote: fetch deployUrl halaman dari manifest
        └─ hasil → tabel deployments + alert critical bila gagal
```

File kunci:
- `src/adsterra/` — client, transport (Fetch/Fixture), limiter, types (Zod).
- `src/sync/` — `inventory.ts` (upsert + diff), `stats.ts` (`syncStats`, `syncSubIdStats`).
- `src/report/` — `daily.ts`, `weekly.ts`.
- `src/alerts/` — `engine.ts` (semua aturan alert), `dispatch.ts` (compose + dedupe + kirim).
- `src/worker/` — `scheduler.ts` (jadwal, retry, lease), `jobs.ts` (7 job), `main.ts`.
- `src/site/` — `config.ts` (schema + validasi + aktivasi), `registry.ts` (snippet), `content.ts` (frontmatter + Markdown), `injector.ts`, `builder.ts`, `static-server.ts`, `loader.ts`, `playwright-loader.ts`, `verifier.ts`, `verify-service.ts`.
- `src/alerts/quiet-hours.ts` — window quiet hours (default 22:00–07:00 WIB) untuk menunda alert non-critical.
- `src/analytics/` — `portfolio.ts` (laporan multi-situs + periode pembanding + scoping domain), `recommendations.ts` (rule engine rekomendasi), `csv.ts` (export CSV), `format.ts` (laporan teks).
- `src/dashboard/` — `render.ts` (HTML server-rendered + CSS inline + grafik SVG), `ops.ts` (snapshot operasional worker/API + checklist readiness situs), `server.ts` (`node:http`, Basic Auth opsional, route HTML/JSON/CSV).

## 3. Skema data (SQLite)

```sql
domains(domain_id PK, title, first_seen, last_seen)
placements(placement_id PK, domain_id, title, alias, direct_url, first_seen, last_seen)
smartlinks(smartlink_id PK, title, alias, url, traffic_type, status, synced_at)

-- Grain kanonik: tanggal (UTC) + placement + country, sub_id = ''
stats_daily(date, placement_id, country, sub_id DEFAULT '', domain_id,
            impressions, clicks, ctr, cpm, revenue,
            source_update_time, ingested_at,
            PRIMARY KEY(date, placement_id, country, sub_id))
-- Baris SmartLink: country = '', sub_id = placement_sub_id ('-' bila kosong)

api_call_log(id PK, url, method, status, attempt, from_cache, duration_ms, ok, called_at)
alerts_sent(key PK, sent_at, severity, message)
inventory_changes(id PK, detected_at, kind, entity_id, title, details)
kv_store(key PK, value, updated_at)               -- mis. api_token_expires_at
job_runs(job_name PK, last_run_at, last_status, last_error, last_duration_ms, updated_at)
job_locks(job_name PK, owner, acquired_at, expires_at)

-- Phase 2
ad_code_registry(placement_id PK, file_path, sha256, snippet_bytes, synced_at)
-- mirror file registry (di-refresh saat `site build`)
deployments(id PK, site_domain, target_url, checked_at, status,
            pages_checked, placements_expected, placements_found,
            issues_json, details_json)

-- Dashboard auth (MFA)
auth_events(id PK, at, username, event, detail)
dashboard_sessions(id PK, username, created_at, expires_at, revoked_at)
```

Aturan query penting:
- **Total kanonik** selalu `WHERE sub_id = ''`; **breakdown sub-id** memakai `WHERE country = '' AND sub_id != ''`.
- `alerts_sent.key` adalah dedupe key stabil.
- `placements` yang hilang dari API dihapus dari tabel (riwayatnya tercatat di `inventory_changes`) agar diff tidak berulang; baris `stats_daily` historis tetap menyimpan `domain_id`-nya.
- Semua tanggal mengikuti **UTC (GMT+0)**; label laporan menuliskan `(UTC)`.

## 4. Penanganan batas API

| Batas | Implementasi |
|---|---|
| 1200 req/menit/user | `SlidingWindowLimiter` 1200/60.000 ms (default) |
| Maks. 5 request `/stats` bersamaan → 429 | `Semaphore(5)` membungkus seluruh siklus retry `/stats` |
| Cache respons 60 detik | `TtlCache` per URL |
| Rentang stats ≤ 366 hari | `syncStats`/`syncSubIdStats` memecah otomatis per 366 hari inklusif |
| `group_by` 1–3 dimensi | Validasi lokal sebelum request |
| Retry | `429`, `5xx`, error jaringan → backoff eksponensial, `Retry-After` dihormati, maks. 3 retry; `401/403/404/422` tidak di-retry |
| Token 1 tahun / maks. 5 token | `settings set api_token_expires_at YYYY-MM-DD` + job `token-check` |
| Audit | hook `onRequest` → `api_call_log`; di-prune otomatis >14 hari |

## 5. Worker scheduler

| Job | Jadwal UTC | WIB | Fungsi |
|---|---|---|---|
| `sync-stats` | tiap `WORKER_SYNC_STATS_MINUTES` (default 30) | – | `syncStats` + `syncSubIdStats` trailing 7 hari |
| `daily-report` | harian 00:05 | 07:05 | Sync stats kemarin (UTC) → laporan harian + alert tambahan → kirim → tandai alert harian terkirim |
| `sync-inventory` | harian 00:10 | 07:10 | Sync inventory; bila bukan baseline & ada diff → alert `Inventory Adsterra` |
| `weekly-report` | Senin 00:15 | Senin 07:15 | Sync 7 hari terakhir + laporan mingguan WoW |
| `token-check` | harian 00:20 | 07:20 | `evaluateTokenExpiry` → dispatch alert (dedupe) |
| `prune` | harian 00:30 | 07:30 | Hapus `api_call_log` >14 hari, `alerts_sent` >180 hari |
| `verify-sites` | harian 00:45 | 07:45 | Verifikasi remote semua situs aktif ber-`deployUrl` (Chromium), catat `deployments`, alert critical bila gagal (dedupe per situs per hari). Tanpa `deployUrl` → skip tanpa membuat browser |
| `system-health` | interval 60 mnt | – | Cek disk VPS, backup lokal/verifikasi/offsite (sidecar `/home/adsterra/backups`), job error, dan `sync-stats` stale; kirim alert Telegram (dedupe per isu per hari, quiet hours) |

Mekanika `Scheduler` (`src/worker/scheduler.ts`):
- **Jenis jadwal**: interval, daily (HH:MM UTC), weekly (weekdayUtc 0=Minggu..6=Sabtu + HH:MM UTC).
- **Catch-up**: membandingkan `job_runs.last_run_at` dengan occurrence terjadwal terakhir.
- **Anti tumpang tindih**: `inFlight` map + lease `job_locks` (TTL 15 menit).
- **Kegagalan & retry**: `recordJobFailure` tanpa mengubah `last_run_at`; retry setelah `WORKER_RETRY_DELAY_MS`; `onJobError` mengirim alert critical dedupe per job per jam (401/403 → `api_auth_error`).
- **Loop CLI**: tick tiap `WORKER_TICK_MS`, guard `tickRunning`, SIGINT/SIGTERM menunggu job selesai.

## 6. Notifikasi & alert

**Kanal utama: Telegram Bot** (fallback console untuk lokal/fixture). Email/WhatsApp ditunda.

| Notifikasi / Alert | Pemicu | Severity | Status |
|---|---|---|---|
| Laporan harian | `daily-report` 00:05 UTC | info | ✅ |
| Revenue/impressions vs kemarin & rata-rata 7 hari | perubahan ≥ threshold (default 30%) | warning | ✅ |
| CTR spike total / per placement | CTR ≥ 3× rata-rata 7 hari (min. 1000/500 imp) | warning | ✅ |
| Placement 0 impressions | ada impressions 7 hari sebelumnya, 0 pada tanggal laporan | warning | ✅ |
| Inventory berubah | domain/placement/SmartLink baru / placement hilang | info/warning | ✅ |
| Token API ≤30 / ≤7 hari / expired | `token-check` harian | warning/critical | ✅ |
| Job gagal / auth API 401/403 | `onJobError` scheduler | critical | ✅ |
| Laporan mingguan | `weekly-report` Senin 00:15 UTC | info | ✅ |
| Verifikasi deploy gagal | `verify-sites` / `site verify --notify` | critical | ✅ |
| Kesehatan sistem | `system-health` (disk, backup, offsite, job, sync stale) | warning/critical | ✅ |
| Forward notifikasi domain Adsterra (Telegram/WhatsApp) | opsional | info | berikutnya (opsional) |

Aturan: dedupe via `alerts_sent`; `--dry-run` tidak menandai; daily digest menandai alert revenue/impressions yang sudah tampil di body laporan; pesan plain text diurutkan critical → warning → info.

**Quiet hours (Phase 3 ✅):** default `22:00–07:00 WIB` (`ALERT_QUIET_HOURS=22:00-07:00`, `ALERT_UTC_OFFSET_MINUTES=420`). Di dalam window, alert `warning`/`info` **ditunda** (`DispatchResult.deferred`) — tidak dikirim dan tidak ditandai di `alerts_sent`, sehingga dikirim pada run berikutnya di luar jam tenang; alert `critical` selalu dikirim langsung. Diterapkan di `dispatchAlerts` dan dipakai oleh `alerts check` CLI (bisa dilewati dengan `--ignore-quiet-hours`) serta job worker `sync-inventory`, `token-check`, `verify-sites`. `ALERT_QUIET_HOURS=off` menonaktifkan.

## 7. Phase 2 — Site factory & verifikasi deploy

### Alur human-in-the-loop
1. **Agent AI / manusia** membuat `sites/<domain>/site.config.json` (`status: pending_approval`, `placementId: null`) + artikel Markdown di `content/posts/`.
2. **Manusia** mendaftarkan domain di dashboard Adsterra, menunggu approval, membuat ad unit, menyalin snippet ke `ads/registry/adsterra/<placementId>.html`.
3. **Manusia** menjalankan `site activate <domain> --domain-id <id> --placement <slot>=<placementId> ...` (validator menolak bila ada slot aktif tanpa placement/snippet valid atau tanpa artikel).
4. `site build` membangun HTML statis ke `dist-sites/<domain>/` dan meng-inject snippet hanya untuk situs `active`.
5. Deploy (Cloudflare Pages via `.github/workflows/deploy-sites.yml` atau hosting statis lain).
6. `site verify --local` / `site verify --site <domain>` (atau worker job `verify-sites`) memeriksa setiap halaman dengan Chromium dan mencatat hasil ke `deployments`.

### Build & injector
- Template halaman memuat marker `<!-- ad-slot:<nama> -->` untuk tiap slot yang di-enable.
- `injectAds()` mengganti marker dengan `<div class="ad-slot" data-ad-slot="..." data-placement-id="...">` + snippet dari registry bila `status === "active"`, placement valid, dan snippet ada; selain itu marker dihapus (nol kode iklan pada situs pending/paused).
- Hasil build deterministik & idempotent; build menghapus output lama sehingga tidak ada halaman basi; menulis `manifest.json` berisi daftar halaman + expected placements (dibaca `/readiness` untuk status build: ada/belum, waktu build, jumlah halaman).
- Generator internal (tanpa framework berat): Markdown subset aman (HTML di-escape, link `javascript:` ditolak), layout responsif, canonical URL, `sitemap.xml`, `robots.txt`, `styles.css`, `feed.xml` (Atom), meta OpenGraph/Twitter Card, JSON-LD `Article` di halaman artikel, dan halaman `/privacy/` opsional dari `content/privacy.md`. Alasan memilih generator internal vs Astro: nol dependensi besar, cepat, deterministik, mudah diuji & dioperasikan AI agent; injector berbasis marker tetap bisa dipakai untuk output SSG lain.
- `site new <domain>` membuat scaffold `sites/<domain>/site.config.json` (`pending_approval`, `demo: false`, `domainId: null`, placement null) + artikel draft `content/posts/artikel-perdana.md`; tidak menulis snippet, tidak mengisi ID Adsterra, tidak aktivasi.

### Verifikasi deploy
- `verifyDeployments()` membaca manifest tiap situs, membuka setiap halaman via `PageLoader` (Playwright/Chromium di produksi; fake loader di test), membandingkan expected placements dengan elemen `[data-ad-slot][data-placement-id]` yang ada di DOM, dan mencatat `pages_checked`, `placements_expected`, `placements_found`, `issues`, `details` ke `deployments`.
- Mode `--local`: menyalakan static server sementara di `127.0.0.1` untuk `dist-sites/<domain>`. Mode remote (worker): memakai `deployUrl` di `site.config.json`; situs tanpa `deployUrl` dilewati.
- Kegagalan → `alertsFromDeploymentResults()` → alert `critical` dengan dedupe `deploy_verification_failed:<domain>:<date>`.
- Browser: `playwright-core` 1.64.0; executable dicari di `PLAYWRIGHT_CHROMIUM_EXECUTABLE`, cache `~/.cache/ms-playwright` (chromium-1248 cocok), lalu path sistem. Tidak ada unduhan browser saat runtime.
- Kinerja: navigasi `domcontentloaded` + settle 150 ms (tidak menunggu script iklan lambat), flag Chromium ringan (`--disable-gpu`, `--disable-background-networking`, `--mute-audio`, dll.), dan verifikasi halaman paralel per situs via `VERIFY_CONCURRENCY` (default 3; `site verify --concurrency N`; worker memakai nilai config). Hasil tetap terurut sesuai manifest.

### CI/CD
`.github/workflows/deploy-sites.yml`: `npm ci` → `site validate` → `site build` → deploy tiap folder `dist-sites/*/` ke Cloudflare Pages (`wrangler pages deploy`, project name = domain dengan titik diganti `-`). Butuh secrets `CLOUDFLARE_API_TOKEN` & `CLOUDFLARE_ACCOUNT_ID` dan project Pages yang sudah dibuat (atau dibuat otomatis oleh wrangler). **Saat ini trigger push dinonaktifkan** (hanya `workflow_dispatch` manual) karena token Pages belum valid dan situs repo masih demo.

## 8. Phase 3 — Analytics, rekomendasi & dashboard

### Analytics portofolio (`src/analytics/portfolio.ts`)
`buildPortfolioReport(db, {startDate?, endDate?, days?, now?, domainId?, sitesDir?})`:
- Rentang default 14 hari berakhir hari ini (UTC); bisa `--start/--end` atau `--days`; maksimal 366 hari; otomatis menghitung **periode pembanding** (rentang sama tepat sebelum periode berjalan).
- Menghasilkan: `totals` + `previousTotals` + `changes` (revenue/impressions/clicks/CPM % vs periode sebelumnya); `daily` (zero-filled untuk grafik); `sites` (per domain + `siteStatus` dari `site.config.json` bila `sitesDir` diberikan); `placements` (judul, domain, slot dari config, change %); `countries` (share revenue & impressions); `subIds` (breakdown range + domain); `recommendations`.
- `domainId` membatasi seluruh metrik ke satu situs (dipakai halaman detail situs & `analytics report --site`).
- Query baru di repository: `getDomainBreakdownRange`, `getSubIdBreakdownRange`, `getDailySeries`, `listDomains`, plus parameter opsional `domainId` pada `getRangeTotals`, `getPlacementBreakdownRange`, `getCountryBreakdownRange`.

### Rekomendasi optimasi (`src/analytics/recommendations.ts`)
Rule-based, deterministik, dengan ID stabil & prioritas (`high`/`medium`/`low`), threshold dapat di-override:
- `low_cpm_country:<CC>` / `high_cpm_country:<CC>` — CPM negara vs rata-rata portofolio (default <65% / ≥125%), share impressions ≥5%.
- `placement_low_cpm:<id>` — CPM placement <75% rata-rata (min. 2 placement, share ≥5%).
- `site_decline:<domain>` / `placement_decline:<id>` — revenue turun ≥30% vs periode sebelumnya.
- `ctr_review:<id>` — CTR placement ≥3× rata-rata portofolio (min. 1.000 impressions) → peringatan kualitas traffic/penempatan.
- `subid_optimize:<placementId>` — CPM `placement_sub_id` terbaik ≥1.3× terburuk → saran alokasi traffic/SmartLink.
- `tracking_subid_missing` — belum ada data sub-id → saran menambahkan parameter `placement_sub_id` & `sync subids`.

### Dashboard web read-only (`src/dashboard/`)
- Server `node:http` tanpa framework; HTML server-rendered, CSS inline, grafik SVG inline; **tanpa JavaScript klien** (CSP `default-src 'none'; style-src 'unsafe-inline'`), hanya GET/HEAD, header keamanan (`nosniff`, `no-referrer`, `no-store`).
- Bind default `127.0.0.1:8787` (`DASHBOARD_HOST`/`DASHBOARD_PORT`); auth mendukung Basic Auth opsional via `DASHBOARD_USERS` (`user1:pass1,user2:pass2`, meng-override `DASHBOARD_USER`/`DASHBOARD_PASSWORD` legacy; flag `--no-auth`) dengan **rate limit percobaan gagal per user+alamat klien** (default 10 kegagalan per 5 menit → lockout 5 menit, HTTP 429 + `Retry-After`; lockout satu user tidak memblokir user lain); perbandingan password memakai `timingSafeEqual`.
- **MFA Google Authenticator (TOTP):** bila `DASHBOARD_TOTP_SECRETS` (format `user:BASE32`, harus mencakup semua user) dan `DASHBOARD_SESSION_SECRET` diisi, akses memakai login page `/login` (POST username+password+kode 6 digit) → cookie sesi HMAC-SHA256 `HttpOnly; SameSite=Lax; Secure` (12 jam, `Max-Age`), route `/logout`, dan request tanpa sesi diarahkan ke `/login` (API mengembalikan 401 JSON). Kode TOTP diverifikasi dengan window ±1 step 30 detik; rate limit login tetap per user+klien; secret dihasilkan via `totp generate <username>`. Saat MFA nonaktif, fallback Basic Auth tetap berlaku. Untuk publik di belakang reverse proxy + HTTPS.
- **Audit login & session store:** tabel `dashboard_sessions(id, username, created_at, expires_at, revoked_at)` menyimpan sesi MFA; cookie membawa `sid` yang diverifikasi terhadap DB sehingga sesi dapat dicabut per user (`npx tsx src/cli.ts sessions revoke <username|all>`) atau saat logout. Tabel `auth_events` mencatat `login_success`, `login_failure`, `login_locked`, `logout`, `session_revoked`; `/status` menampilkan sesi aktif + 15 event terakhir dan health warning `auth_failures` bila ≥10 kegagalan login dalam 24 jam. Job `prune` membersihkan sesi kedaluwarsa dan `auth_events` >180 hari.
- Target bulanan (`monthly_revenue_target_usd` di `kv_store`) menampilkan progres + proyeksi akhir bulan run-rate (`MTD / hari berjalan × hari dalam bulan`) dan status on-track/behind. Estimasi Rupiah opsional memakai env `USD_IDR_RATE` (display-only, tanpa panggilan API eksternal) di `/status` dan Overview.
- Route: `/` (overview + range `?days=`/`?start=&end=` + form tanggal + proyeksi 7 hari), `/sites`, `/sites/<domain>`, `/placements/<id>`, `/readiness`, `/deployments`, `/alerts`, `/changes`, `/status`, `/api-log`, `/api/health`, `/api/status`, `/api/alerts`, `/api/changes`, `/api/api-log`, `/api/portfolio` (JSON; filter `domain=` dan `placement=`), `/export.csv?dataset=sites|placements|countries|subids|daily` (CSV via `src/analytics/csv.ts`, escaping RFC 4180; filter `domain=` dan `placement=`).
- Operasional & action center: `/status` merangkum `job_runs`, `job_locks`, token expiry, `api_call_log` 24 jam, freshness `stats_daily`, jumlah baris tabel, progres target revenue bulanan dari setting `monthly_revenue_target_usd`, runtime non-rahasia (transport, status API key/Telegram, quiet hours, concurrency, kurs USD/IDR), dan health warning (job gagal, sync stale, token expiry, error auth API, belum ada domain); `/readiness` membaca folder `sites/` + registry + `deployments` + `dist-sites/<domain>/manifest.json` untuk checklist (termasuk status build terakhir) dan langkah manual berikutnya. `/alerts`, `/changes`, dan `/api-log` menyediakan riwayat audit read-only; halaman detail situs/placement punya link export CSV terfilter.
- **Mode LIVE vs DEMO**: topbar menampilkan badge `LIVE` atau `DEMO/FIXTURE` berdasarkan runtime transport (mode fixture juga menampilkan banner peringatan). Saat transport `live`, site config dengan `demo: true` disembunyikan dari `/sites` dan `/readiness`; mode fixture/static Pages tetap menampilkannya dengan badge `DEMO`. Data akun Adsterra dari database tetap ditampilkan apa adanya.
- **Kelengkapan placement**: `/` dan `/sites/<domain>` menggabungkan placement dari akun (`placements` table) dengan metrik rentang; placement tanpa traffic tetap tampil dengan badge `belum ada traffic` + umur (`terdaftar X hari` dari `placements.first_seen` / `baru terdaftar`) dan tetap bisa dibuka lewat `/placements/<id>`. `/sites` menampilkan coverage placement per domain (`X/Y traffic`), dan detail situs menampilkan ringkasan `total placement · sudah traffic · belum`.
- **Sort/filter & refresh**: tabel placement/negara mendukung query GET `sort=revenue|impressions|cpm|ctr`, `dir=asc|desc`, `traffic=all|has|none` (filter placement) dengan link kontrol tanpa JS; `?refresh=15..3600` menyisipkan meta refresh opsional (nonaktif default).
- **Disk VPS**: `/status` menampilkan pemakaian disk `/` (used/total/free + progress bar); health warning `disk_low_space` muncul bila sisa <10% atau <5 GB. Berguna karena VPS dipakai bersama layanan lain.
- Data terbatas pada SQLite yang sudah tersinkron (tidak ada panggilan API Adsterra saat dashboard diakses); `site verify`/worker tetap sumber data tabel `deployments`.
- Export CSV juga tersedia via CLI `analytics export --dataset ... [--out file]`; laporan teks via `analytics report`.

## 9. Deployment

- **Worker**: 1 VPS kecil / Docker / pm2 / systemd, `npm run worker`; SQLite di `data/adsterra.db`; backup = copy file DB. Unit repo `deploy/adsterra-worker.service` & `deploy/adsterra-dashboard.service` mengikuti VPS Contabo saat ini: `WorkingDirectory=/home/adsterra/projects/adsterra`, Node 26 side-by-side `/home/adsterra/.local/node26/bin/node`, `PLAYWRIGHT_BROWSERS_PATH=/home/adsterra/.cache/ms-playwright`.
- **Dashboard**: `npx tsx src/cli.ts dashboard` (proses terpisah atau systemd unit sendiri), bind `127.0.0.1` + reverse proxy (Caddy/Nginx) atau Basic Auth; read-only sehingga aman dijalankan berdampingan dengan worker. Untuk pratinjau publik gratis, `scripts/export-dashboard-pages.ts` me-render server yang sama menjadi snapshot statis (HTML/JSON/CSV, link disesuaikan ke base path) dan workflow `.github/workflows/deploy-dashboard-pages.yml` men-deploy-nya ke GitHub Pages (`https://velafood.github.io/adsterra/`) — tanpa Basic Auth dan memakai data fixture/demo sampai API live tersambung di VPS.
- **Backup/restore**: cron 03:30 UTC + runbook & checklist uji restore ada di `docs/backup-restore.md`; verifikasi non-destruktif dijadwalkan mingguan lewat `adsterra-backup-verify.timer` (`deploy/verify-backup.sh`: gzip test, extract ke temp, `PRAGMA integrity_check`, counts tabel inti, alert Telegram saat gagal). Backup offsite harian ke Cloudflare R2 lewat `adsterra-backup-offsite.timer` (`deploy/backup-offsite.sh`, butuh `rclone` + env `R2_*`; skip aman bila belum dikonfigurasi). Sidecar `last-backup.json`, `last-verify.json`, `last-offsite.json` di `/home/adsterra/backups` dibaca `/status` + `/api/status` dan memicu health warning bila stale/gagal. Restore penuh (menimpa DB live) tetap hanya di jendela maintenance.
- **Situs**: build dari repo yang sama (atau CI), deploy ke Cloudflare Pages; `deployUrl` diisi di `site.config.json` agar worker bisa verifikasi live.
- Edit `site.config.json` (status/placementId/domainId) adalah langkah manusia; CLI `site activate` menulis file dengan validasi ketat.
- **Quiet hours**: atur `ALERT_QUIET_HOURS` (default `22:00-07:00` WIB, `off` untuk menonaktifkan); alert critical tetap dikirim 24 jam.

## 10. Roadmap detail — berikutnya (opsional)

- **Skala besar**: migrasi SQLite → Postgres, multi-akun/multi-token Adsterra, queue job terdistribusi, dashboard approval situs.
- **Integrasi Cloudflare API**: membuat project Pages & custom domain otomatis (saat ini deploy via `wrangler` di GitHub Actions).
- **Notifikasi lanjutan**: forward notifikasi domain Adsterra (Telegram/WhatsApp), laporan terjadwal tambahan, ringkasan rekomendasi ke Telegram.
- **Optimasi lanjutan**: forecast revenue sederhana, eksperimen A/B format iklan, tracking perubahan rekomendasi dari waktu ke waktu.

## 11. Keputusan yang masih terbuka
- Target jumlah website (5, 50, 500?) → menentukan perlu tidaknya generator/queue terdistribusi.
- Hosting final: Cloudflare Pages vs VPS sendiri.
- Apakah dashboard perlu multi-user/login penuh (saat ini Basic Auth + bind localhost) atau cukup di belakang VPN/reverse proxy.
- Apakah perlu alert critical dikirim juga via email/WhatsApp selain Telegram.
