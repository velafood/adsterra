# Adsterra Publisher Automation — Phase 0 + 1 + 2 + 3

Otomasi publisher Adsterra dengan **Adsterra Publisher API v3** + **SQLite** + **CLI + worker scheduler** + **static site factory dengan auto-inject kode iklan & verifikasi deploy** + **analytics, rekomendasi optimasi, dan dashboard web**, dibangun dengan **Node.js + TypeScript**.

Status: **Phase 0, 1, 2, dan 3 selesai** — API client, fixture mode (tanpa akun/token), sync inventory + stats + sub-id, laporan harian & mingguan, engine alert + dedupe + quiet hours, notifikasi Telegram, worker scheduler (retry/catch-up/lease), audit log API, site factory statis (validasi, build, inject iklan), aktivasi human-in-the-loop, verifikasi deploy berbasis browser (Playwright), riwayat deployment di SQLite, analytics portofolio multi-situs + rekomendasi optimasi + export CSV, dashboard web read-only, dan **217 unit test**. Belum ada panggilan ke API live karena token belum ada; semua perilaku diuji dengan mock + fixture (bentuk respons mengikuti `docs/adsterra-publishers-api.yml`).

> ⚠️ **Compliance:** sistem ini hanya mengotomasi operasional publisher (inventory, statistik, laporan, alert, konten situs, deploy kode iklan). Tidak boleh membuat traffic/impression/klik palsu (bot, proxy/VPN/Tor, insentif, iframe) — Adsterra melarangnya dan akun bisa di-ban. Snippet di `ads/registry/adsterra/` saat ini adalah **fixture** (bukan kode Adsterra asli); ganti dengan snippet dari dashboard sebelum produksi.

## Quickstart (tanpa akun Adsterra)

```bash
npm install
npm test                 # 217 tests
npm run demo             # Phase 0: sync + laporan harian -> data/demo.db
npm run demo:phase1      # Phase 1: worker tick + laporan harian/mingguan + alert -> data/demo-phase1.db
npm run demo:phase2      # Phase 2: validate -> build (inject iklan) -> verify (Chromium lokal) -> data/demo-phase2/
npm run demo:phase3      # Phase 3: analytics + rekomendasi + CSV + smoke test dashboard -> data/demo-phase3/
```

`demo:phase2` memvalidasi 2 situs contoh (`example-tech.com` aktif dengan iklan fixture, `example-life.com` pending tanpa iklan), mem-build HTML statis, lalu memverifikasi setiap halaman dengan server lokal + Chromium headless (fallback fetch bila browser tidak tersedia).

`demo:phase3` mengisi database demo (termasuk minggu sebelumnya sintetis agar perbandingan periode terlihat), mencetak laporan portofolio + rekomendasi, menulis `placements.csv`, lalu mengetes semua route dashboard lewat server sementara. Untuk membuka dashboard interaktif:

```bash
npx tsx src/cli.ts dashboard --db data/demo-phase3.db
# buka http://127.0.0.1:8787
```

## Alur kerja Phase 2 (site factory)

```
Agent AI / manusia                         Manusia (dashboard Adsterra)              Otomasi
─────────────────────                     ─────────────────────────────            ────────────────────────────────
1. Buat sites/<domain>/site.config.json  2. Add website (domain) di Adsterra      4. site build  → validasi + static HTML
   status: pending_approval                 tunggu approval, buat ad unit             + inject snippet dari registry
   placementId: null                        salin snippet ke registry:             5. deploy (Cloudflare Pages / CI)
3. Tulis content/posts/*.md                   ads/registry/adsterra/<id>.html      6. site verify → cek tiap halaman di
   (artikel non-draft)                   3. site activate <domain> --domain-id ...     browser + catat ke tabel deployments
                                             --placement in-article=<id>          7. worker job verify-sites harian + alert
```

### Perintah CLI site

```bash
npx tsx src/cli.ts site new <domain> [--title ...] # scaffold situs baru (pending_approval) + artikel draft, tanpa iklan
npx tsx src/cli.ts site validate [--json]          # validasi config, slot, snippet registry, konten
npx tsx src/cli.ts site list [--json]              # daftar situs, status, mapping slot
npx tsx src/cli.ts site build [--site <domain>]    # build ke dist-sites/, inject ads, mirror registry ke DB
npx tsx src/cli.ts site activate <domain> --domain-id 11104450 \
  --placement header-banner=34854561 --placement in-article=34845646 --placement popunder=34895644
npx tsx src/cli.ts site deactivate <domain>        # status paused, iklan tidak di-inject
npx tsx src/cli.ts site verify --local             # verifikasi hasil build lokal (server 127.0.0.1 + Chromium)
npx tsx src/cli.ts site verify --local --concurrency 4   # verifikasi paralel lebih cepat (butuh RAM/CPU lebih)
npx tsx src/cli.ts site verify --site <domain>     # verifikasi URL live (pakai deployUrl di site.config.json)
npx tsx src/cli.ts site verify --local --notify    # + kirim alert Telegram/console bila gagal
npx tsx src/cli.ts site history [--site <domain>]  # riwayat verifikasi (tabel deployments)
```

Aturan kontrak iklan:
- **Snippet hanya dari file registry** `ads/registry/adsterra/<placementId>.html`; AI agent tidak pernah menulis/mengarang snippet.
- `status: active` wajib punya `adsterra.domainId`, `placementId` untuk setiap slot yang di-enable, snippet valid (mengandung `<script>`), dan minimal 1 artikel non-draft; validator menolak build bila tidak terpenuhi.
- `pending_approval` / `paused` → semua marker slot dihapus, **nol kode iklan** di HTML.
- Slot yang diizinkan: `header-banner`, `in-article`, `sidebar`, `popunder`, `social-bar`.
- Build menulis wrapper `<div class="ad-slot" data-ad-slot="..." data-placement-id="...">` sehingga verifikasi deterministik; manifest build (`dist-sites/<domain>/manifest.json`) mendaftar halaman & placement yang diharapkan dan statusnya tampil di `/readiness`.
- Output publikasi: `feed.xml` (Atom), meta OpenGraph/Twitter Card, JSON-LD Article di halaman artikel, serta halaman `/privacy/` opsional dari `content/privacy.md`.

Detail lengkap: [`docs/ad-injection.md`](docs/ad-injection.md).

## Phase 3 — Analytics, rekomendasi & dashboard

```bash
npx tsx src/cli.ts analytics report --start 2026-12-20 --end 2026-12-26
npx tsx src/cli.ts analytics report --days 30 --site example-tech.com --json
npx tsx src/cli.ts analytics export --dataset placements --start 2026-12-20 --end 2026-12-26 --out placements.csv
npx tsx src/cli.ts analytics export --dataset countries --days 30        # CSV ke stdout
npx tsx src/cli.ts dashboard --port 8787                                 # dashboard read-only (127.0.0.1)
npx tsx src/cli.ts dashboard --host 0.0.0.0 --port 8787                  # untuk diakses via reverse proxy
npx tsx src/cli.ts alerts check --date 2026-12-26 --ignore-quiet-hours
```

### Dashboard web (`src/dashboard/`, zero-dependency, server-rendered)
Tidak butuh framework/JS klien — HTML + CSS inline + grafik SVG; hanya `node:http` dan database SQLite yang sudah ada.

**Online (snapshot statis):** https://velafood.github.io/adsterra/ — di-deploy otomatis oleh `.github/workflows/deploy-dashboard-pages.yml` dari `scripts/export-dashboard-pages.ts` (semua halaman + rentang 7/14/30/90 hari, JSON, dan CSV). Karena GitHub Pages hanya hosting statis, snapshot saat ini memakai data **fixture/demo** dan tidak memakai Basic Auth; dashboard live interaktif (Node + SQLite + Basic Auth) tetap dijalankan di VPS/Oracle lewat `docs/deploy-vps.md`.

| Route | Isi |
|---|---|
| `/` | Overview: KPI (revenue, impressions, clicks, CTR, CPM + perubahan vs periode sebelumnya), grafik revenue harian, proyeksi 7 hari (moving average), rekomendasi, tabel situs, top countries, top placements, top sub-id. Form rentang tanggal GET + query `?days=7|14|30|90` atau `?start=YYYY-MM-DD&end=YYYY-MM-DD`; sort/filter tabel `?sort=revenue|impressions|cpm|ctr&dir=asc|desc&traffic=all|has|none` |
| `/sites` | Semua situs (akun Adsterra + folder `sites/`), status, coverage placement (`X/Y traffic`), revenue, perubahan, verifikasi deploy terakhir |
| `/sites/<domain>` | Detail satu situs: KPI, tren, rekomendasi, placements (termasuk 0 traffic + umur terdaftar), coverage placement, negara, sub-id, verifikasi deploy terakhir |
| `/placements/<id>` | Drill-down satu placement: KPI, tren, proyeksi, rekomendasi, negara, sub-id |
| `/readiness` | Action center situs dari folder `sites/`: checklist config, domainId, placement/snippet, konten, deployUrl, verifikasi, dan langkah manual berikutnya |
| `/deployments` | Riwayat verifikasi deploy (tabel `deployments`) |
| `/alerts` | Riwayat alert terkirim (`alerts_sent`) |
| `/changes` | Riwayat perubahan inventory (`inventory_changes`) |
| `/status` | Operasional: health warning (job error, sync stale, token expiry, error API 401/403, belum ada domain, backup lokal/verifikasi/offsite, disk VPS low space), runtime info non-rahasia (transport live/fixture, API key terkonfigurasi ya/tidak, Telegram, quiet hours, concurrency, kurs USD/IDR), status 7 job worker, lease, token expiry, ringkasan API 24 jam, freshness data, progres target revenue bulanan (`monthly_revenue_target_usd`) + proyeksi akhir bulan run-rate + estimasi IDR opsional (`USD_IDR_RATE`), status Backup & Restore (backup lokal terakhir, verifikasi, upload offsite R2), pemakaian disk VPS |
| `/api-log` | Audit log panggilan API (`?errors=1` untuk hanya error) |
| `/login`, `/logout` | Login MFA (username + password + kode Google Authenticator) dan logout session (aktif saat `DASHBOARD_TOTP_SECRETS` diisi) |
| `/api/health` | JSON status server & jumlah baris DB |
| `/api/status` | JSON snapshot operasional (jobs, locks, token, API summary, counts, target, runtime, health) |
| `/api/alerts` | JSON riwayat alert terkirim (`?limit=`) |
| `/api/changes` | JSON riwayat perubahan inventory (`?limit=`) |
| `/api/api-log` | JSON audit panggilan API (`?limit=&errors=1`) |
| `/api/portfolio?...` | JSON laporan portofolio (parameter sama dengan `/`, plus `domain=` dan `placement=`) |
| `/export.csv?dataset=sites|placements|countries|subids|daily&...` | Download CSV; mendukung filter `domain=` dan `placement=` |

Keamanan: read-only (hanya GET/HEAD; POST hanya `/login` saat MFA aktif), bind default `127.0.0.1`, security headers + CSP tanpa JS. Auth mendukung:
- **Basic Auth multi-user** via `DASHBOARD_USERS` (format `user1:pass1,user2:pass2`; meng-override `DASHBOARD_USER`/`DASHBOARD_PASSWORD` legacy; flag `--no-auth` untuk menonaktifkan) — fallback jika MFA tidak dikonfigurasi.
- **MFA Google Authenticator (TOTP)** via `DASHBOARD_TOTP_SECRETS` + `DASHBOARD_SESSION_SECRET`: login page `/login` (username, password, kode 6 digit), session cookie HMAC `HttpOnly; SameSite=Lax; Secure` (12 jam) dengan session server-side yang bisa dicabut, `/logout`. Generate secret per user: `npx tsx src/cli.ts totp generate <username>`.
- **Audit & revoke sesi**: event `login_success`/`login_failure`/`login_locked`/`logout`/`session_revoked` dicatat di tabel `auth_events`; sesi aktif di `dashboard_sessions`; `/status` menampilkan panel **Login & Sesi**; cabut sesi via `npx tsx src/cli.ts sessions revoke <username|all>` (atau hapus user dari env + restart).
- **Rate limit percobaan login gagal per user** (default 10 kegagalan / 5 menit → lockout 5 menit, HTTP 429 + `Retry-After`).
Untuk akses publik gunakan reverse proxy (Nginx/Caddy) + HTTPS; untuk akses internal 3 user direkomendasikan Tailscale Serve.

**LIVE vs DEMO:** topbar menampilkan badge `LIVE` atau `DEMO/FIXTURE` sesuai transport runtime; mode fixture menampilkan banner peringatan. Situs dengan `demo: true` di `site.config.json` (`sites/example-*`) disembunyikan dari `/sites` dan `/readiness` saat dashboard live, sehingga data contoh tidak tercampur dengan akun Adsterra asli; mode fixture/static Pages tetap menampilkannya dengan badge `DEMO`.

**Auto-refresh opsional:** tambahkan `?refresh=60` (bilangan bulat 15–3600 detik) pada URL halaman live untuk menyisipkan `<meta http-equiv="refresh">`; nonaktif secara default.

### Rekomendasi optimasi (rule-based, `src/analytics/recommendations.ts`)
| Rule | Pemicu (default) | Prioritas |
|---|---|---|
| `low_cpm_country:<CC>` | CPM negara < 65% rata-rata portofolio & share impressions ≥ 5% | medium |
| `high_cpm_country:<CC>` | CPM negara ≥ 125% rata-rata & share impressions ≥ 5% | medium |
| `placement_low_cpm:<id>` | CPM placement < 75% rata-rata (min. 2 placement, share ≥ 5%) | medium |
| `site_decline:<domain>` | Revenue situs turun ≥ 30% vs periode sebelumnya | high |
| `placement_decline:<id>` | Revenue placement turun ≥ 30% vs periode sebelumnya | medium |
| `ctr_review:<id>` | CTR placement ≥ 3× rata-rata portofolio (min. 1.000 impressions) | high |
| `subid_optimize:<placementId>` | CPM sub-id terbaik ≥ 1.3× sub-id terburuk (min. 100 impressions) | medium |
| `tracking_subid_missing` | Belum ada data `placement_sub_id` (peluang tracking SmartLink) | low |

Semua threshold bisa di-override lewat `buildRecommendations(report, options)`.

### Quiet hours untuk alert
- Default **22:00–07:00 WIB** (`ALERT_QUIET_HOURS=22:00-07:00`, `ALERT_UTC_OFFSET_MINUTES=420`).
- Di dalam window: alert `warning`/`info` **ditunda** (tidak dikirim & tidak ditandai terkirim, akan dikirim pada run berikutnya di luar jam tenang); alert `critical` tetap dikirim langsung.
- Berlaku untuk `alerts check` (CLI), job worker `sync-inventory`, `token-check`, `verify-sites`; `--ignore-quiet-hours` atau `ALERT_QUIET_HOURS=off` menonaktifkan.

## Perintah CLI lainnya

| Command | Fungsi |
|---|---|
| `doctor` | Cek konfigurasi, koneksi (`GET /domains.json`), status token expiry, jumlah baris DB, ringkasan job terakhir |
| `sync inventory` | Upsert domains, placements, SmartLinks + deteksi diff & catat ke `inventory_changes` |
| `sync stats [--start --finish --lookback-days --placement-ids --country]` | Upsert statistik kanonik `date + placement + country` (UTC); rentang > 366 hari dipecah; default 7 hari terakhir |
| `sync subids [opsi sama]` | Upsert statistik `date + placement + placement_sub_id` (SmartLink tracking) |
| `report daily [--date --threshold --top]` | Laporan harian + anomali + top placements + top placement_sub_id |
| `report weekly [--end --threshold]` | Laporan 7 hari + perbandingan WoW + top/worst placements + top countries |
| `alerts check [--date --threshold --dry-run --force --skip-token]` | Evaluasi alert hari selesai + token expiry, kirim dengan dedupe `alerts_sent` |
| `settings list/get/set/unset` | Key/value setting di SQLite (mis. `api_token_expires_at`) |
| `notify daily/weekly/test [--dry-run]` | Kirim laporan/pesan ke Telegram (wajib konfigurasi Telegram kecuali `--dry-run`) |
| `worker [--once]` | Loop scheduler (sync stats, inventory, daily & weekly report, token check, prune, verify-sites) |
| `analytics report/export` | Laporan portofolio multi-situs + rekomendasi optimasi; export CSV per dataset |
| `dashboard` | Menjalankan dashboard web read-only (Phase 3) |
| `totp generate <username>` | Generate secret Base32 + otpauth URI Google Authenticator untuk user dashboard |
| `sessions list` | Tampilkan sesi MFA aktif + event login terbaru |
| `sessions revoke <username\|all>` | Cabut sesi MFA user tertentu atau semua |

## Worker scheduler

`npm run worker` / `npx tsx src/cli.ts worker` menjalankan loop yang mengecek job jatuh tempo tiap `WORKER_TICK_MS` (default 30 detik).

| Job | Jadwal UTC | WIB | Fungsi |
|---|---|---|---|
| `sync-stats` | tiap `WORKER_SYNC_STATS_MINUTES` (default 30 mnt) | – | Sync kanonik + sub-id, trailing 7 hari (idempotent, menangkap koreksi data) |
| `daily-report` | harian 00:05 | 07:05 | Sync stats kemarin (UTC), kirim laporan harian + alert tambahan (CTR spike, placement 0 impressions), tandai alert terkirim |
| `sync-inventory` | harian 00:10 | 07:10 | Sync inventory + alert bila ada domain/placement/SmartLink baru atau placement hilang |
| `weekly-report` | Senin 00:15 | 07:15 (Senin) | Sync 7 hari (Senin–Minggu) + laporan mingguan WoW |
| `token-check` | harian 00:20 | 07:20 | Alert bila `api_token_expires_at` ≤30 hari (warning) / ≤7 hari (critical) / sudah lewat |
| `prune` | harian 00:30 | 07:30 | Hapus `api_call_log` >14 hari dan `alerts_sent` >180 hari |
| `verify-sites` | harian 00:45 | 07:45 | Verifikasi semua situs aktif yang punya `deployUrl` dengan Chromium (Playwright); catat ke `deployments`; alert critical bila gagal (dedupe per situs per hari) |
| `system-health` | interval 60 mnt | – | Proactive health alert Telegram: disk VPS low (<10% / <5 GB; critical <5% / <2 GB), backup lokal stale/missing, verifikasi backup gagal/missing/stale, offsite R2 missing/stale, job error, `sync-stats` stale; dedupe per isu per hari UTC; mengikuti quiet hours (warning ditunda, critical langsung) |

Perilaku scheduler:
- **Persisten**: status tiap job di `job_runs`; restart tidak mengulang job yang sudah jalan.
- **Catch-up**: job harian/mingguan yang terlewat dijalankan begitu worker hidup; tidak diulang di periode yang sama.
- **Anti tumpang tindih**: flag in-flight per job + lease di `job_locks` (TTL 15 menit).
- **Retry**: job gagal dicoba ulang setelah `WORKER_RETRY_DELAY_MS` (default 5 menit); kegagalan mengirim alert `CRITICAL` (401/403 → pesan rotasi token), dedupe per jam.
- **Notifier**: Telegram bila `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID` diisi; jika tidak, pesan dicetak ke console.
- **Audit**: semua panggilan API dicatat ke `api_call_log`.

### Alert yang dideteksi

| Alert | Pemicu | Severity | Dedupe key |
|---|---|---|---|
| Revenue/impressions vs kemarin & rata-rata 7 hari | perubahan ≥ `--threshold` (default 30%) | warning | `<code>:<date>` |
| CTR spike total / per placement | CTR ≥ 3× rata-rata 7 hari (min. 1.000 imp total / 500 per placement) | warning | `ctr_spike:<date>` / `ctr_spike_placement:<date>:<id>` |
| Placement 0 impressions | ada traffic di 7 hari sebelumnya, 0 impressions pada tanggal laporan | warning | `placement_zero_impressions:<date>:<id>` |
| Inventory berubah | domain/placement/SmartLink baru (info), placement hilang (warning) | info/warning | `inventory:<kind>:<id>` |
| Token API | ≤30 hari (warning), ≤7 hari (critical), kedaluwarsa (critical) | warning/critical | `token_expiry:<tanggal>:<level>` |
| Job gagal | error job (401/403 → `api_auth_error`) | critical | per job per jam |
| Verifikasi deploy gagal | halaman/slot tidak ditemukan pada verifikasi situs | critical | `deploy_verification_failed:<domain>:<date>` |
| Kesehatan sistem | disk low/critical, backup lokal stale/missing, verifikasi backup gagal/missing/stale, backup offsite missing/stale, job error, sync-stats stale | warning/critical | `system_health:<issue>:<date>` |

## Konfigurasi environment

| Env | Default | Keterangan |
|---|---|---|
| `ADSTERRA_API_KEY` | – | Token publisher (wajib live) |
| `ADSTERRA_TRANSPORT` | otomatis (`live` bila API key ada, else `fixture`) | `live` / `fixture` |
| `ADSTERRA_BASE_URL` | `https://api3.adsterratools.com/publisher` | Base URL API |
| `ADSTERRA_FIXTURES_DIR` | `fixtures` | Folder fixture |
| `DATABASE_PATH` | `data/adsterra.db` | File SQLite |
| `ADSTERRA_REQUESTS_PER_MINUTE` | `1200` | Rate limit client |
| `ADSTERRA_MAX_CONCURRENT_STATS` | `5` | Semaphore `/stats` |
| `ADSTERRA_CACHE_TTL_MS` | `60000` | Cache respons per URL |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | – | Notifikasi Telegram |
| `WORKER_TICK_MS` | `30000` | Interval loop scheduler |
| `WORKER_SYNC_STATS_MINUTES` | `30` | Interval job `sync-stats` |
| `WORKER_RETRY_DELAY_MS` | `300000` | Jeda retry job gagal |
| `SITES_DIR` | `sites` | Folder situs (Phase 2) |
| `ADS_REGISTRY_DIR` | `ads/registry/adsterra` | Folder snippet iklan asli |
| `SITE_DIST_DIR` | `dist-sites` | Output build situs |
| `PLAYWRIGHT_CHROMIUM_EXECUTABLE` | auto-detect | Path Chromium untuk verifikasi |
| `VERIFY_CONCURRENCY` | `3` | Jumlah halaman diverifikasi paralel per situs (1–16); perkiraan: 1–2 vCPU/2 GB → 2–3, 2 vCPU/4 GB → 4–6, 4 vCPU/8 GB → 8–12 |
| `DASHBOARD_HOST` | `127.0.0.1` | Bind host dashboard |
| `DASHBOARD_PORT` | `8787` | Port dashboard |
| `DASHBOARD_USERS` | – | Akun dashboard `user1:pass1,user2:pass2` (opsional; meng-override `DASHBOARD_USER`/`DASHBOARD_PASSWORD`) |
| `DASHBOARD_TOTP_SECRETS` | – | Secret Google Authenticator per user `user1:BASE32,user2:BASE32`; mengaktifkan MFA + login page + session cookie; username harus cocok dengan `DASHBOARD_USERS` |
| `DASHBOARD_SESSION_SECRET` | – | Wajib saat `DASHBOARD_TOTP_SECRETS` aktif; kunci HMAC cookie sesi (mis. `openssl rand -hex 32`) |
| `DASHBOARD_USER`, `DASHBOARD_PASSWORD` | – | Auth satu user fallback lama bila `DASHBOARD_USERS` kosong |
| `USD_IDR_RATE` | – | Opsional; kurs display-only untuk estimasi Rupiah di dashboard (tanpa call API eksternal) |
| `BACKUP_DIR` | `/home/adsterra/backups` | Direktori sidecar backup yang dibaca job `system-health` (dan default script backup) |
| `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET` | – | Opsional; upload backup SQLite harian ke Cloudflare R2 via `rclone` |
| `R2_PREFIX`, `R2_KEEP_DAYS` | `adsterra`, `30` | Prefix objek dan retensi offsite di R2 |
| `ALERT_QUIET_HOURS` | `22:00-07:00` | Window quiet hours (`off` untuk menonaktifkan) |
| `ALERT_UTC_OFFSET_MINUTES` | `420` | Offset zona waktu quiet hours (WIB = UTC+7) |

## Mode live (setelah punya akun publisher)

1. Daftar publisher di Adsterra, tambahkan website (domain saja), tunggu approval.
2. Dashboard publisher → **Settings → API → Generate new token** (hanya tampil sekali; berlaku ±1 tahun).
3. Salin `.env.example` menjadi `.env`, isi `ADSTERRA_API_KEY`, `ADSTERRA_TRANSPORT=live`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`.
4. `npx tsx src/cli.ts settings set api_token_expires_at YYYY-MM-DD`.
5. Salin snippet asli dari dashboard ke `ads/registry/adsterra/<placementId>.html`, lalu aktifkan situs via `site activate ... --domain-id ... --placement slot=placementId`, `site build`, deploy, dan `site verify`.
6. Jalankan worker: `npm run worker` (disarankan lewat pm2/systemd/Docker).

## Yang dicakup Publishers API v3

Base URL: `https://api3.adsterratools.com/publisher` · Auth: header `X-API-Key` · Format: `.json` / `.xml` / `.csv`

| Endpoint | Method | Client |
|---|---|---|
| `/domains.{format}` | GET | `client.getDomains()` |
| `/domain/{domain_id}/placements.{format}` | GET | `client.getDomainPlacements(id)` |
| `/placements.{format}` | GET | `client.getPlacements()` |
| `/smart-links.{format}?status=&traffic_type=` | GET | `client.getSmartLinks()` (dinormalisasi dari `data.items`) |
| `/stats.{format}` | GET | `client.getStats()`; `getRaw()` untuk xml/csv |

Batasan yang ditangani client: rate limit 1200 req/menit, maks. 5 `/stats` bersamaan, cache 60 detik, retry backoff untuk 429/5xx/error jaringan (`Retry-After` dihormati), 401/403/404/422 langsung `AdsterraApiError`, validasi parameter stats, validasi respons dengan Zod.

**Tidak tersedia via API publisher (tetap manual):** tambah/hapus domain, buat/hapus placement, ambil kode iklan, ubah payout. API publisher hanya `GET`.

## Struktur proyek

```
src/
  adsterra/     client.ts, types.ts (Zod), transport.ts (Fetch + Fixture), limiter.ts, errors.ts, factory.ts
  db/           database.ts (schema SQLite via node:sqlite), repository.ts
  sync/         inventory.ts (+diff), stats.ts (syncStats + syncSubIdStats)
  report/       daily.ts, weekly.ts
  alerts/       engine.ts (rules, token expiry, inventory/job/deployment alerts), dispatch.ts, quiet-hours.ts
  analytics/    portfolio.ts (laporan multi-situs + periode pembanding), recommendations.ts (rule-based),
                csv.ts (export CSV), format.ts (laporan teks)
  dashboard/    render.ts (HTML + CSS + SVG chart), ops.ts (status worker/API + readiness), server.ts (node:http, Basic Auth, JSON/CSV API)
  notify/       telegram.ts
  worker/       scheduler.ts, jobs.ts (7 jobs), main.ts
  site/         config.ts (schema+validasi+aktivasi), registry.ts, content.ts (frontmatter+markdown),
                injector.ts, builder.ts, static-server.ts, loader.ts, playwright-loader.ts,
                verifier.ts, verify-service.ts, errors.ts, html.ts
  util/         dates.ts
  config.ts, cli.ts
ads/registry/adsterra/   snippet iklan (saat ini fixture) — hanya diubah manusia
sites/                   situs statis: example-tech.com (active), example-life.com (pending_approval)
fixtures/                data JSON deterministik untuk mode fixture
scripts/                 gen-fixtures.mjs, demo.ts, demo-phase1.ts, demo-phase2.ts, demo-phase3.ts, oracle-grab.sh
.github/workflows/       ci.yml (typecheck → test → build), deploy-sites.yml (manual workflow_dispatch: validate → build → deploy Cloudflare Pages),
                         deploy-dashboard-pages.yml, oracle-grab.yml
tests/                   217 unit test (vitest), termasuk test Playwright nyata (skip otomatis bila Chromium tidak ada)
deploy/                  setup-vps.sh, adsterra-worker.service, adsterra-dashboard.service,
                         adsterra-backup-offsite.{service,timer}, adsterra-backup-verify.{service,timer},
                         backup-db.sh, backup-offsite.sh, verify-backup.sh, Caddyfile.example
docs/
  adsterra-publishers-api.yml   spesifikasi OpenAPI resmi (v3.0.0)
  architecture.md               desain sistem, skema DB, worker, roadmap
  ad-injection.md               kontrak site factory + auto-inject iklan untuk AI agent
  deploy-vps.md                 panduan deploy VPS (Vultr Singapore) langkah demi langkah
  backup-restore.md             runbook backup & checklist uji restore SQLite
  implementation-history.md     riwayat implementasi per tanggal/commit
  oracle-always-free.md         bot retry VM.Standard.A1.Flex Always Free (Batam) via GitHub Actions
```

## Tech stack & alasan

- **Node.js 22+ + TypeScript** (runtime di sini Node 26): satu bahasa untuk API client, ETL, worker, site factory, dan verifikasi browser.
- **`node:sqlite`** bawaan Node: nol dependensi native, cukup untuk MVP → gampang dimigrasi ke Postgres saat multi-user.
- **Site factory tanpa framework berat** (generator HTML statis internal + Markdown renderer sendiri): ringan, deterministik, mudah diuji, dan ramah AI agent; injector berbasis marker HTML tetap framework-agnostic bila nanti mau memakai Astro/SSG lain.
- **`playwright-core` 1.64.0** untuk verifikasi browser nyata (browser tidak diunduh otomatis; memakai cache `~/.cache/ms-playwright` atau `PLAYWRIGHT_CHROMIUM_EXECUTABLE`).
- **Dashboard tanpa framework** (server-rendered HTML + inline CSS + SVG, `node:http`): cepat, aman (tanpa JS klien), tidak menambah dependensi.
- Runtime dependency: `commander`, `zod`, `playwright-core`.

## Roadmap / opsional berikutnya

- Migrasi SQLite → Postgres & multi-akun/multi-token untuk skala besar.
- Integrasi Cloudflare API untuk membuat project Pages otomatis (saat ini via `wrangler` di GitHub Actions).
- Forward notifikasi domain Adsterra (Telegram/WhatsApp) dan laporan terjadwal tambahan.
- Optimasi lanjutan: forecast revenue, eksperimen A/B format iklan, rekomendasi berbasis data historis lebih panjang.

Detail desain & skema: [`docs/architecture.md`](docs/architecture.md) · kontrak iklan: [`docs/ad-injection.md`](docs/ad-injection.md).
