# Riwayat Implementasi Adsterra Publisher Automation

Catatan kronologis perubahan besar agar konteks dan keputusan mudah dilacak. Detail teknis ada di [`architecture.md`](architecture.md), kontrak iklan di [`ad-injection.md`](ad-injection.md), dan operasional VPS di [`deploy-vps.md`](deploy-vps.md).

## 2026-12-29 — Migrasi VPS Contabo & akses dashboard

- Kode Adsterra dipindahkan ke `/home/adsterra/projects/adsterra`; Node 26 dipasang **side-by-side** di `/home/adsterra/.local/node26` tanpa mengubah Node 20 sistem.
- `adsterra-worker.service` dan `adsterra-dashboard.service` aktif (bind `127.0.0.1:8787`, Basic Auth).
- Chromium Playwright tersedia di `/home/adsterra/.cache/ms-playwright`.
- Backup SQLite harian via `/etc/cron.d/adsterra-backup` (03:30 UTC) ke `/home/adsterra/backups/`.
- Dashboard diakses lewat Tailscale Serve port 8446 (`https://ruang-vps.tail3da299.ts.net:8446/`), bukan publik.
- Detail: [`handoff-dashboard-adsterra.md`](handoff-dashboard-adsterra.md), [`migrate-contabo-vps.md`](migrate-contabo-vps.md), [`tailscale-dashboard-access.md`](tailscale-dashboard-access.md).

## 2027-01-01 — Dashboard operasional lengkap (`4b9795f`)

- Route baru:
  - `/status` + `/api/status`: status 7 job worker, `job_locks`, token expiry, ringkasan `api_call_log` 24 jam, freshness `stats_daily`, jumlah baris tabel, progres target bulanan (`monthly_revenue_target_usd`).
  - `/alerts`, `/changes`, `/api-log` (`?errors=1`): riwayat alert, perubahan inventory, audit panggilan API.
  - `/readiness`: action center situs dari `sites/` + registry + `deployments` (checklist config, domainId, placement/snippet, konten, deployUrl, verifikasi, langkah manual berikutnya).
  - `/placements/<id>`: drill-down satu placement (KPI, tren, negara, sub-id).
- Analytics: form rentang tanggal GET tanpa JS di Overview/Sites/Site Detail, proyeksi 7 hari moving average, filter metrik per placement di `buildPortfolioReport`.
- Export statis GitHub Pages ikut mengekspor halaman/route baru; form server-only di-strip dari snapshot.
- Verifikasi: `typecheck`, **221 test**, build, export demo, restart service VPS, deploy Pages sukses.
- Detail: [`architecture.md`](architecture.md).

## 2027-01-01 — Health warning, runtime info, export & JSON API (`7085974`)

- `/status` + `/api/status`:
  - Health checks: job error, sync-stats stale/belum jalan, token expiry, error API 401/403, error API umum, belum ada domain, mode live tanpa API key.
  - Runtime non-rahasia: transport `live`/`fixture`, status API key (boolean), base URL, Telegram terkonfigurasi, quiet hours, `VERIFY_CONCURRENCY`, interval sync, retry delay.
- Export & integrasi:
  - `/export.csv` mendukung `domain=` dan `placement=`; link export CSV terfilter di halaman Overview/Sites/Site Detail/Placement Detail.
  - `/api/portfolio` mendukung `placement=`.
  - Endpoint JSON baru: `/api/alerts`, `/api/changes`, `/api/api-log` (`?limit=&errors=1`), ikut diekspor ke GitHub Pages.
- Verifikasi: `typecheck`, **221 test**, build, export demo, service VPS restart, deploy Pages sukses (`run 53177155975`).

## 2027-01-01 — Proyeksi bulanan, hardening auth & operasional (#3 + #5)

### Analytics & target
- `RevenueTargetStatus` kini menghitung `daysElapsed`, `daysInMonth`, `projectedMonthEndRevenue` (run-rate `MTD / hari berjalan × hari dalam bulan`), `projectedVsTargetUsd`, dan `onTrack`.
- Ditampilkan di `/status` dan ringkasan Overview (`Target Bulanan`): progres, proyeksi akhir bulan, status on-track/di bawah target, surplus/kurang terhadap target.
- Env opsional `USD_IDR_RATE`: estimasi Rupiah display-only untuk MTD & proyeksi akhir bulan (tanpa call API kurs eksternal); nilai kurs juga tampil di Runtime & Konfigurasi.

### Hardening operasional & keamanan
- **Rate limit Basic Auth**: default maksimal 10 kegagalan per 5 menit per alamat klien → lockout 5 menit, respons HTTP 429 + `Retry-After`; login sukses mereset counter. Dapat dikonfigurasi lewat opsi `authRateLimit` di server (untuk test).
- **Unit systemd repo disamakan dengan VPS**: `deploy/adsterra-worker.service` & `deploy/adsterra-dashboard.service` memakai `/home/adsterra/projects/adsterra`, Node `/home/adsterra/.local/node26/bin/node`, `PLAYWRIGHT_BROWSERS_PATH`.
- `deploy/setup-vps.sh`: default `APP_DIR=/home/${APP_USER}/projects/adsterra`, membuat symlink Node 26 untuk path unit, dan menyesuaikan path saat instalasi unit/backup.
- `deploy/backup-db.sh`: default `APP_DIR=/home/adsterra/projects/adsterra`.
- GitHub Actions dinaikkan ke versi yang tidak memakai Node 20 runtime: `actions/checkout@v7`, `actions/setup-node@v7`, `actions/configure-pages@v6`, `actions/upload-pages-artifact@v5`, `actions/deploy-pages@v5` (dashboard & sites workflow; oracle grabber checkout@v7).
- Runbook baru [`backup-restore.md`](backup-restore.md): prosedur backup, checklist uji restore non-destruktif, prosedur restore penuh, dan status penundaan uji restore sampai data live masuk.
- Dokumentasi path VPS diselaraskan (`deploy-vps.md`, `oracle-always-free.md`, README, architecture).
- Verifikasi: `bash -n deploy/setup-vps.sh deploy/backup-db.sh`, `node --check scripts/oracle-grab.mjs`, `npm run typecheck`, **223 test**, `npm run build`, export statis demo, restart dashboard VPS, deploy GitHub Pages.

### Status saat ini
- Akun Adsterra live terhubung (`ADSTERRA_API_KEY` terkonfigurasi) tetapi **0 domain approved**; dashboard live menampilkan health warning `no_domains` dan data revenue kosong.
- Backlog berikutnya: #4 site factory/publishing lanjutan (RSS/OG/JSON-LD, status build di readiness, `site new`), lalu #6 skala besar (multi-akun/Postgres) bila diperlukan.

## 2027-01-01 — Domain live pertama `mebeltech.com` masuk

- User menambahkan `mebeltech.com` di Adsterra (approved) dan placement:
  - `NativeBanner_1` (33241716), `468x60_1` (33241717), `160x600_1` (33241743), `300x250_1` (33242602).
- `doctor` live → `1 domain visible`; `sync inventory`, `sync stats`, dan `sync subids` dijalankan ke DB live.
- Statistik awal (1 Jan 2027 UTC): placement `300x250_1` 27 impressions, 1 click, CTR 3,70%, revenue $0.00, country ID.
- Dashboard live `/` menampilkan `mebeltech.com`; health dashboard berubah dari `warning no_domains` menjadi `ok`.

## 2027-01-02 — Verifikasi backup live + kejelasan LIVE/DEMO

### Keputusan
- Tetap memakai **VPS + SQLite** untuk Adsterra (tidak migrasi ke Supabase/Postgres saat ini); storage Adsterra ±1,1 GB dari 96 GB disk VPS, aman berdampingan dengan QILAT.
- Akses internal 3 user tetap lewat **Tailscale Serve + ACL port 8446 + Basic Auth**; tidak membuka dashboard ke publik.

### Implementasi
- **Verifikasi backup non-destruktif**:
  - Script baru `deploy/verify-backup.sh`: validasi `gzip -t`, extract ke direktori temp, `PRAGMA integrity_check`, tampilkan counts tabel inti; tidak menyentuh DB live.
  - Backup manual live dibuat dan diverifikasi: `/home/adsterra/backups/adsterra-20270101T234833Z.db.gz` (16 KB), integrity `ok`, counts `domains=1 placements=4 stats_daily=2 deployments=2 job_runs=7`.
  - Smoke test dashboard terhadap DB hasil restore (port 8799): `/api/health` OK, `/api/portfolio?days=7` menampilkan `mebeltech.com`.
- **Kejelasan LIVE vs DEMO di dashboard**:
  - Topbar menampilkan badge **LIVE** (hijau) untuk transport live atau **DEMO/FIXTURE** (kuning) untuk fixture; mode fixture juga menampilkan banner peringatan di atas konten.
  - Field opsional `demo: true` ditambahkan ke schema `site.config.json`; `sites/example-tech.com` dan `sites/example-life.com` ditandai `demo: true`.
  - Saat runtime live, `/sites` dan `/readiness` menyembunyikan folder situs `demo: true` sehingga data contoh tidak tercampur dengan akun asli; mode fixture/demo tetap menampilkannya (dengan badge DEMO) untuk test/static Pages.
- Dokumentasi diperbarui: `docs/backup-restore.md`, `docs/ad-injection.md`, `docs/architecture.md`, `README.md`, dan `docs/implementation-history.md`.
- Verifikasi: `npm run typecheck`, **225 test**, `npm run build`, export statis demo, restart `adsterra-dashboard`, cek live VPS.

### Rencana / backlog (dicatat 2 Jan 2027)
1. [x] **Verifikasi backup & uji restore non-destruktif** — selesai (script `deploy/verify-backup.sh` + smoke test restored DB). Restore penuh tetap hanya saat maintenance.
2. [x] **Badge LIVE/DEMO + sembunyikan demo sites dari live view** — selesai.
3. [ ] **Site factory & publishing lanjutan**: RSS/Atom feed, OpenGraph/Twitter Card, JSON-LD Article, halaman privacy opsional, status build `dist-sites/<domain>/manifest.json` di `/readiness`, CLI `site new <domain>`.
4. [ ] **Backup offsite murah**: salin backup `.db.gz` harian ke Cloudflare R2 (free tier) atau storage eksternal lain; tetap simpan backup lokal.
5. [ ] **Per-user auth (opsional)**: hanya jika butuh audit/revoke terpisah per orang; opsi Basic Auth multi-user sederhana atau Supabase Auth free tier.
6. [ ] **Skala besar (tunda)**: Supabase/Postgres, multi-akun, Cloudflare Workers + Hyperdrive — belum perlu untuk 1–10 domain internal di VPS.

## 2027-01-02 — Backup offsite + status backup + semua placement tampil

### Backup offsite & verifikasi otomatis
- `deploy/backup-db.sh` kini menulis sidecar `last-backup.json` (file, waktu selesai, ukuran byte) setelah backup sukses.
- Script baru `deploy/backup-offsite.sh`: upload backup `.db.gz` terbaru ke **Cloudflare R2** via `rclone` (env `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`, opsional `R2_PREFIX`, `R2_KEEP_DAYS`); mencetak `SKIP` dan exit 0 bila R2 belum dikonfigurasi, menghapus objek lama best-effort, menulis `last-offsite.json`.
- `deploy/verify-backup.sh` diperbarui: menulis `last-verify.json`, mengirim alert Telegram bila gagal (dan `TELEGRAM_*` tersedia), tetap non-destruktif.
- Unit systemd baru:
  - `adsterra-backup-offsite.service` + `.timer` — harian 03:45 UTC.
  - `adsterra-backup-verify.service` + `.timer` — mingguan Minggu 04:00 UTC.
  - Keduanya membaca `.env` lewat `EnvironmentFile`; `setup-vps.sh` menginstal & meng-enable timer.
- Dashboard `/status` + `/api/status` kini membaca sidecar backup dan menampilkan panel **Backup & Restore** (backup lokal terakhir, hasil verifikasi, upload offsite) plus health warning `backup_missing`, `backup_stale`, `backup_verify_failed`, `backup_verify_missing`, `backup_verify_stale`, `backup_offsite_missing`, `backup_offsite_stale`.
- Di VPS: `/usr/local/bin/adsterra-backup-db` diperbarui, timer di-enable, backup manual `adsterra-20270102T001056Z.db.gz` (13.346 byte) dibuat & diverifikasi (`integrity=ok`); `last-backup.json` + `last-verify.json` tertulis. R2 belum dikonfigurasi (`R2_*` kosong) sehingga `backup-offsite.sh` SKIP dan health dashboard menampilkan warning `backup_offsite_missing`.

### Kelengkapan placement di dashboard
- `/` dan `/sites/<domain>` menggabungkan placement dari tabel `placements` (akun Adsterra) dengan metrik rentang; placement tanpa traffic tetap tampil dengan badge `belum ada traffic` dan tetap bisa dibuka di `/placements/<id>`.
- Live `mebeltech.com` sekarang menampilkan keempat placement (`NativeBanner_1`, `468x60_1`, `160x600_1`, `300x250_1`), meskipun baru `300x250_1` yang punya statistik.

### Backlog terkini
1. [x] **Backup offsite + verifikasi otomatis + status backup**: kode, unit/timer, dan dashboard selesai; upload R2 aktif setelah `rclone` dipasang dan `R2_*` diisi di `.env`.
2. [x] **Semua placement tampil di dashboard (termasuk 0 traffic)**: selesai.
3. [ ] **Site factory & publishing lanjutan**: RSS/Atom feed, OpenGraph/Twitter Card, JSON-LD Article, halaman privacy opsional, status build `dist-sites/<domain>/manifest.json` di `/readiness`, CLI `site new <domain>`.
4. [ ] **Per-user auth (opsional)**: jika butuh audit/revoke per orang; Basic Auth multi-user sederhana atau Supabase Auth free tier.
5. [ ] **Skala besar (tunda)**: Supabase/Postgres, multi-akun, Cloudflare Workers + Hyperdrive.
- Verifikasi: `npm run typecheck`, **227 test**, `npm run build`, export statis demo, cek live VPS, `bash -n` script deploy.

## 2027-01-02 — Multi-user Basic Auth + CI workflow

### Multi-user Basic Auth
- Env baru `DASHBOARD_USERS` format `user1:pass1,user2:pass2` (boleh dipisah koma atau newline; password boleh mengandung `:`; username duplikat ditolak). Meng-override `DASHBOARD_USER`/`DASHBOARD_PASSWORD` bila diisi; fallback lama tetap didukung.
- `DashboardAuth` sekarang berisi daftar user; verifikasi password memakai `timingSafeEqual`.
- Rate limit Basic Auth dikunci per kombinasi **user yang dicoba + alamat klien**, sehingga lockout satu user tidak memblokir user lain.
- CLI `dashboard`/`resolveDashboardAuth` meneruskan `config.dashboardUsers`; test ditambahkan untuk parsing config, multi-user login, dan isolasi lockout per user.
- Di VPS tetap kompatibel dengan `DASHBOARD_USER`/`DASHBOARD_PASSWORD` yang ada; untuk 3 akun terpisah tinggal isi `DASHBOARD_USERS` di `.env` dan restart dashboard.

### CI GitHub Actions
- Workflow baru `.github/workflows/ci.yml`: `actions/checkout@v7`, `actions/setup-node@v7` (Node 26, cache npm), lalu `npm ci`, `npm run typecheck`, `npm test`, `npm run build`, dan `bash -n deploy/*.sh`; trigger push ke `main`, `pull_request`, dan `workflow_dispatch`.

### Backlog terkini
1. [x] **Multi-user Basic Auth per orang** — selesai; aktifkan dengan mengisi `DASHBOARD_USERS` di `.env` lalu restart dashboard.
2. [x] **CI GitHub Actions** — selesai.
3. [ ] **Site factory & publishing lanjutan**: RSS/Atom feed, OpenGraph/Twitter Card, JSON-LD Article, halaman privacy opsional, status build `dist-sites/<domain>/manifest.json` di `/readiness`, CLI `site new <domain>`.
4. [ ] **Backup offsite R2**: kode/timer siap; aktif setelah `rclone` dipasang dan `R2_*` diisi di `.env`.
5. [ ] **Per-user auth lanjutan** (opsional): audit akses/session penuh/Supabase Auth jika nanti dibutuhkan.
6. [ ] **Skala besar (tunda)**: Supabase/Postgres, multi-akun, Cloudflare Workers + Hyperdrive.
- Verifikasi: `npm run typecheck`, **229 test**, `npm run build`, `bash -n deploy/*.sh`, CI workflow.

## 2027-01-02 — Workflow deploy situs dijadikan manual

- Keputusan: **Cloudflare Pages tidak dibutuhkan saat ini**. Dashboard/worker/backup Adsterra berjalan di VPS; `mebeltech.com` adalah situs Next.js eksternal; situs di folder `sites/` masih contoh (`demo: true`) dengan snippet fixture.
- `.github/workflows/deploy-sites.yml` diubah: trigger `push` dihapus, tersisa **`workflow_dispatch` manual**. Auto-deploy push dihentikan sampai `CLOUDFLARE_API_TOKEN` memiliki izin Cloudflare Pages:Edit dan ada situs produksi nyata.
- CI (`ci.yml`), dashboard Pages (`deploy-dashboard-pages.yml`), dan Oracle grabber tetap berjalan normal.
- Dokumentasi diselaraskan: `README.md`, `docs/architecture.md`, `docs/ad-injection.md`, `docs/deploy-vps.md`, `docs/handoff-dashboard-adsterra.md`, `docs/implementation-history.md`.

## 2027-01-02 — #3 Site factory & publishing lanjutan

- **Feed Atom** `feed.xml` untuk artikel non-draft (title/subtitle/link/self/id/updated + entry published/updated/summary), link `rel="alternate" type="application/atom+xml"` di `<head>` semua halaman, dan link `Feed` di footer.
- **SEO/social metadata**: semua halaman memuat canonical, `og:title`, `og:description`, `og:type`, `og:url`, `og:site_name`, `og:locale`, `twitter:card`, `twitter:title`, `twitter:description`. Halaman artikel menambah `og:type=article`, `article:published_time`, `article:tag`, dan JSON-LD `Article` (aman dari `</script>` breaking via escape `<`, `>`, `&`).
- **Halaman privacy opsional**: `content/privacy.md` (frontmatter `title`, `description`) → `/privacy/`, masuk nav, sitemap, dan manifest; divalidasi sama seperti `about.md` (error konten masuk `loadContent`).
- **Status build di `/readiness`**: dashboard membaca `dist-sites/<domain>/manifest.json` dan menampilkan check `Build terakhir` (belum ada manifest / manifest tidak valid / waktu build · jumlah halaman · status situs). Server dashboard menerima `siteDistDir` dari CLI/export.
- **CLI `site new <domain>`**: scaffold `sites/<domain>/site.config.json` (`pending_approval`, `demo: false`, `domainId: null`, `placementId: null`) + `content/posts/artikel-perdana.md` draft; opsi `--title/--description/--category/--language`; menolak domain tidak valid/folder sudah ada; tidak menyentuh registry/ad snippet atau aktivasi.
- Test ditambahkan/diperbarui untuk `privacy` di `loadContent`, feed/meta/JSON-LD/privacy di builder, `scaffoldSite`, dan status build di readiness dashboard.
- Dokumentasi diperbarui: `README.md`, `docs/ad-injection.md`, `docs/architecture.md`, `docs/implementation-history.md`.

### Backlog terkini
1. [x] **Site factory & publishing lanjutan** — selesai (feed, metadata, JSON-LD, privacy, build status readiness, `site new`).
2. [ ] **Backup offsite R2** — kode/timer siap; aktif setelah `rclone` dipasang dan `R2_*` diisi di `.env`.
3. [ ] **Per-user auth lanjutan** — multi-user Basic Auth sudah selesai; session/audit/Supabase Auth opsional bila nanti dibutuhkan.
4. [ ] **Skala besar (tunda)** — Supabase/Postgres, multi-akun, Cloudflare Workers + Hyperdrive.
- Verifikasi: `npm run typecheck`, **232 test**, `npm run build`, `bash -n deploy/*.sh`, CI workflow.

## 2027-01-02 — Dashboard polish (disk health, umur 0 traffic, sort/filter, auto-refresh)

- **Disk/VPS health**: `readDiskUsage("/")` (via `statfsSync`) masuk `/api/status` + `/status`; panel **Disk VPS** menampilkan used/total/free, persentase, progress bar, dan health warning `disk_low_space` bila free <10% atau <5 GB.
- **Umur placement 0 traffic**: `getPlacementFirstSeen` + `withAccountPlacements` menghitung `zeroTrafficDays`; badge menjadi `belum ada traffic · terdaftar X hari` (atau `baru terdaftar`).
- **Coverage per domain**: repository `getPlacementCoverage` menghitung placement total vs yang pernah punya traffic kanonik; `/sites` menambah kolom `Placements` (`X/Y traffic`) dan detail situs menampilkan `total placement · sudah traffic · belum`.
- **Sort/filter GET**: tabel placement/negara di Overview, Site Detail, dan Placement Detail bisa diurutkan via `?sort=revenue|impressions|cpm|ctr&dir=asc|desc`; tabel placement bisa difilter `?traffic=all|has|none`. Kontrol berupa link GET tanpa JS dan di-strip dari snapshot statis GitHub Pages.
- **Auto-refresh opsional**: query `?refresh=N` (15–3600 detik) menyisipkan `<meta http-equiv="refresh" content="N">` pada respons HTML 200; default nonaktif.
- Test ditambahkan untuk disk low-space warning, umur 0 traffic + coverage, sort GET, filter traffic, dan auto-refresh.
- Dokumentasi diperbarui: `README.md`, `docs/architecture.md`, `docs/implementation-history.md`.

### Backlog terkini
1. [x] **Dashboard polish** — selesai (disk health, umur 0 traffic, coverage, sort/filter, auto-refresh).
2. [ ] **Backup offsite R2** — kode/timer siap; aktif setelah `rclone` dipasang dan `R2_*` diisi di `.env`.
3. [ ] **Per-user auth lanjutan** — multi-user Basic Auth sudah aktif opsional; session/audit/Supabase Auth bila dibutuhkan.
4. [ ] **Skala besar (tunda)** — Supabase/Postgres, multi-akun, Cloudflare Workers + Hyperdrive.
- Verifikasi: `npm run typecheck`, **234 test**, `npm run build`, export statis demo, restart dashboard VPS.

## 2027-01-02 — Proactive system-health alerts via Telegram

- New evaluator `src/alerts/system-health.ts` (`evaluateSystemHealthAlerts`) + worker job `system-health` (interval default 60 menit, enabled by default di `createWorkerRuntime`; `systemHealth:false` hanya untuk test):
  - disk VPS: warning <10% atau <5 GB; critical <5% atau <2 GB.
  - backup lokal: missing/stale >26 jam; verifikasi backup failed (critical)/missing/stale >8 hari; offsite R2 missing/stale >26 jam.
  - worker jobs: `lastStatus = error` (critical) dan `sync-stats` stale > max(90 menit, 3× interval).
  - alert dikirim via `dispatchAlerts` (Telegram/console) dengan dedupe `alerts_sent` per isu per hari UTC dan mengikuti quiet hours.
- `BACKUP_DIR` env dibaca worker (default `/home/adsterra/backups`); dashboard `EXPECTED_WORKER_JOBS` mencakup `system-health`.
- Test baru `tests/system-health.test.ts` untuk disk thresholds, backup sidecars, job/sync stale, dispatch+dedupe; test dashboard/worker disesuaikan.
- Dokumentasi diperbarui: `README.md`, `docs/architecture.md`, `.env.example`, `docs/implementation-history.md`, `AGENTS.md`.

### Backlog terkini
1. [x] **Proactive system-health alerts Telegram** — selesai.
2. [ ] **Backup offsite R2** — kode/timer siap; aktif setelah `rclone` dipasang dan `R2_*` diisi di `.env`.
3. [ ] **Per-user auth lanjutan** — multi-user Basic Auth sudah ada; session/audit/Supabase Auth opsional.
4. [ ] **Monthly report / audit login / site factory lanjutan** — opsional sesuai kebutuhan.
5. [ ] **Skala besar (tunda)** — Supabase/Postgres, multi-akun, Cloudflare Workers + Hyperdrive.
- Verifikasi: `npm run typecheck`, **239 test**, `npm run build`, restart worker VPS.

## 2027-01-02 — MFA Google Authenticator (TOTP) + session login dashboard

- `src/auth/totp.ts`: implementasi TOTP RFC 6238 (HMAC-SHA1, 6 digit, period 30s, window ±1), generate secret Base32, `otpauth://` URI builder, verifikasi `timingSafeEqual`.
- Config/env: `DASHBOARD_TOTP_SECRETS` (`user:BASE32,...`, username harus cocok dengan `DASHBOARD_USERS`/single user) + `DASHBOARD_SESSION_SECRET` wajib saat MFA aktif; `loadConfig` memvalidasi kelengkapan user/secret.
- CLI: `npx tsx src/cli.ts totp generate <username> [--issuer ...]` untuk membuat secret + otpauth URI per user.
- Server dashboard:
  - Saat MFA aktif: route publik `/login` (form GET/POST username+password+kode TOTP) dan `/logout`; request lain wajib cookie sesi HMAC-SHA256 (12 jam, HttpOnly, SameSite=Lax, Secure di HTTPS), API tanpa sesi → 401 JSON, halaman → 303 `/login?next=...`.
  - Rate limit login gagal per user+klien tetap berlaku untuk form MFA; pesan error tidak membedakan faktor yang salah; link Logout muncul di topbar; runtime info menampilkan status MFA.
  - Saat MFA belum dikonfigurasi, fallback Basic Auth lama tetap berjalan.
- `.env` VPS ditambahkan placeholder kosong `DASHBOARD_TOTP_SECRETS=` dan `DASHBOARD_SESSION_SECRET=` (service tetap Basic Auth sampai diisi); `.env.example` diperbarui.
- Test baru `tests/totp.test.ts` (vektor RFC 6238, window, Base32, URI), `tests/config.test.ts` (validasi MFA), `tests/dashboard.test.ts` (login MFA, cookie, expiry, rate limit, logout).
- Dokumentasi: `README.md`, `docs/architecture.md`, `docs/tailscale-dashboard-access.md`, `docs/implementation-history.md`, `AGENTS.md`.

### Backlog terkini
1. [ ] **Isi 3 akun + TOTP + session secret di `.env`**, restart `adsterra-dashboard`, uji login Android masing-masing user.
2. [ ] **Backup offsite R2** — kode/timer siap; aktif setelah `rclone` dipasang dan `R2_*` diisi di `.env`.
3. [ ] **Per-user audit log / session revocation** — opsional lanjutan.
4. [ ] **Skala besar (tunda)** — Supabase/Postgres, multi-akun, Cloudflare Workers + Hyperdrive.
- Verifikasi: `npm run typecheck`, **245 test**, `npm run build`, restart dashboard VPS (mode Basic Auth lama tetap jalan sampai MFA diisi).

## 2027-01-02 — Audit login & session revocation dashboard MFA

- Schema baru (`CREATE TABLE IF NOT EXISTS`, aman untuk DB lama): `dashboard_sessions(id PK, username, created_at, expires_at, revoked_at)` dan `auth_events(id PK, at, username, event, detail)` + index.
- Sesi MFA kini server-side: cookie membawa `sid` bertanda tangan HMAC; verifikasi mengecek signature, expiry, user masih ada, dan baris session belum revoked/expired. Logout me-revoke session.
- Audit event dicatat untuk login sukses/gagal/locked/logout; CLI baru:
  - `npx tsx src/cli.ts sessions list` — sesi aktif + 20 event terakhir.
  - `npx tsx src/cli.ts sessions revoke <username|all>` — cabut sesi user/all + catat event `session_revoked`.
- `/status` + `/api/status` menampilkan panel **Login & Sesi** (sesi aktif + audit event) dan health warning `auth_failures` bila ≥10 kegagalan login dalam 24 jam. Job `prune` membersihkan sesi kedaluwarsa/revoked dan `auth_events` >180 hari.
- Test ditambahkan untuk session revocation per user, audit event login/logout, dan penolakan cookie yang sudah dicabut.
- Dokumentasi diperbarui: `README.md`, `docs/architecture.md`, `docs/tailscale-dashboard-access.md`, `AGENTS.md`, `docs/implementation-history.md`.

### Backlog terkini
1. [x] **Isi 3 akun + TOTP + session secret di `.env`** — aktif 2 Jan 2027: akun `admin`, `dayat`, `vela`; `DASHBOARD_USERS` (dipindahkan dari baris `DASHBOARD_USER` yang salah tempat), `DASHBOARD_TOTP_SECRETS`, `DASHBOARD_SESSION_SECRET` terisi; `adsterra-dashboard` restart; login MFA terverifikasi untuk ketiga user, Basic Auth bypass 401. Enrollment Google Authenticator ditulis ke `data/mfa-enrollments.txt` (mode 600, gitignored; hapus setelah semua akun diimpor).
2. [ ] **Backup offsite R2** — kode/timer siap; aktif setelah `rclone` dipasang dan `R2_*` diisi.
3. [ ] **Monthly report / site factory lanjutan** — opsional.
4. [ ] **Skala besar (tunda)** — Supabase/Postgres, multi-akun, Cloudflare Workers + Hyperdrive.
- Verifikasi: `npm run typecheck`, **246 test**, `npm run build`, login MFA 3 user live.
