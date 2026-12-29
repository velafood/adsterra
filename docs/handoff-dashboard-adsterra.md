# Handoff Agent AI — Lanjut Implementasi Dashboard Adsterra di VPS Contabo

Ringkasan konteks dan status terbaru untuk agent AI yang bekerja di VPS Contabo. **Jangan menyalin/menampilkan credential apa pun dari `.env`.** Baca juga `AGENTS.md`, `docs/migrate-contabo-vps.md`, `docs/tailscale-dashboard-access.md`, `docs/architecture.md`, `docs/ad-injection.md`, `docs/oracle-always-free.md`.

## 1. Ringkasan proyek

- Repo GitHub public: `https://github.com/velafood/adsterra.git` (branch `main`).
- Aplikasi: otomasi publisher Adsterra — Adsterra Publisher API v3 client (GET-only), SQLite (`node:sqlite`), CLI/worker scheduler, sync inventory/stats/sub-id, report/alert Telegram, analytics + rekomendasi + CSV, site factory statis + injeksi iklan + verifikasi Chromium, dashboard web read-only (Basic Auth).
- Situs publik di-deploy ke Cloudflare Pages lewat `.github/workflows/deploy-sites.yml`; dashboard live berjalan di VPS; GitHub Pages adalah snapshot statis fixture/demo.
- Credential ada di `.env` (lokal & VPS), GitHub Secrets, dan cron-job.org. **Jangan pernah mencetak, menyalin ke chat, atau commit nilai secret.**

## 2. Status VPS Contabo saat ini (29 Des 2026)

- OS: Ubuntu 24.04.5 LTS x86_64; 4 CPU; ±8 GB RAM; swap 4 GB; disk 96 GB (sisa ±37 GB).
- **Layanan existing yang tidak boleh diganggu:** Docker (port 3000), nginx (port 80/443), PM2, PostgreSQL 17, Tailscale (`ruang-vps`), project lain di `/root/projects`.
- Node sistem tetap **v20.20.2** di `/usr/bin/node`. Jangan menjalankan `deploy/setup-vps.sh` default karena akan `apt upgrade` dan memasang Node 26 global yang bisa merusak layanan existing.
- Adsterra memakai **Node 26.15.1 side-by-side** di `/home/adsterra/.local/node26`.
- User service: `adsterra`; direktori app: `/home/adsterra/projects/adsterra`; symlink: `/root/projects/adsterra` → direktori app.
- Chromium Playwright 1.64.0 ada di `/home/adsterra/.cache/ms-playwright` (sudah diuji launch).
- Systemd:
  - `adsterra-worker.service` — `active (running)`, enabled
  - `adsterra-dashboard.service` — `active (running)`, enabled, bind `127.0.0.1:8787`
- `.env` VPS: lokasi `/home/adsterra/projects/adsterra/.env`, sudah salin lengkap dari lokal, mode `600`, owner `adsterra:adsterra`. Jangan echo isinya. Untuk worker/dashboard, key penting: Adsterra API, transport (`live`), Telegram, dashboard user/password, database path, verify concurrency.
- Database SQLite: mulai **fresh** di `/home/adsterra/projects/adsterra/data/adsterra.db` (data lokal lama campuran fixture/demo tidak dimigrasikan).
- Backup: `/usr/local/bin/adsterra-backup-db`, cron `/etc/cron.d/adsterra-backup` (03:30 UTC), output `/home/adsterra/backups/`; sudah diuji dan berhasil. Script sudah ditambah `cd /` agar aman dipanggil dari cwd `/root`.
- Status Adsterra live: API key valid, `doctor` → `Connection OK — 0 domains visible` (akun belum punya domain approved; ini normal). `api_token_expires_at` diset `2027-12-27`. `notify test` pernah sukses.
- Site factory: `site validate`, `site build`, `site verify --local --concurrency 8` lulus untuk situs demo `example-tech.com` / `example-life.com`. Snippet di `ads/registry/adsterra/` masih fixture; jangan dianggap production.

## 3. Akses dashboard

- Lokal VPS: `http://127.0.0.1:8787` (Basic Auth aktif; username/password ada di `.env`, jangan dicetak).
- Tailscale Serve sudah aktif:
  - URL: `https://ruang-vps.tail3da299.ts.net:8446/`
  - Proxy ke `http://127.0.0.1:8787`
  - Mapping Serve lain di port `443`, `5173`, `8088`, `8443`, `8444`, `8445` adalah service existing — **jangan jalankan `tailscale serve reset`**.
- Sharing ke 3 user total (pemilik + 2 teman): pakai **node sharing** mesin `ruang-vps` di Tailscale Admin Console; batasi ACL `autogroup:shared` hanya port `8446` (lihat `docs/tailscale-dashboard-access.md`). Teman perlu install Tailscale + akun sendiri + Basic Auth dashboard.
- GitHub Pages dashboard `https://velafood.github.io/adsterra/` adalah snapshot statis demo/fixture (dibuat ulang oleh workflow `deploy-dashboard-pages.yml`), bukan data live VPS.

## 4. Cron & Oracle (tidak berada di VPS Adsterra)

- GitHub Actions `oracle-grab.yml` dipicu **cron-job.org job `9181982` tiap 5 menit** via `workflow_dispatch`; sudah terverifikasi HTTP 204 dan run GitHub sukses tiap 5 menit. `schedule` bawaan GitHub hanya cadangan `17 */6 * * *` (scheduler GitHub di-throttle untuk repo public).
- Repo dipertahankan **public** agar menit Actions gratis; kalau private, kuota 2.000 menit/bulan akun akan habis <1 hari dan GitHub Pages private butuh plan berbayar.
- Oracle Always Free: tenancy lama region Batam masih aktif, 0 instance; slot masih `Out of host capacity`. Akun baru ditolak karena Oracle satu promosi per orang. Alternatif: retry terus atau upgrade akun lama ke PAYG. Jangan membuat akun Oracle ganda/fake.

## 5. Batasan & guardrail penting

- **Adsterra Publisher API GET-only**: tidak bisa tambah domain, buat placement, ambil snippet, ubah setting/payout. Semua itu manual di dashboard Adsterra oleh manusia.
- Jangan mengarang/mengubah `ads/registry/adsterra/*.html`; snippet asli hanya disalin manusia dari dashboard Adsterra setelah domain approved.
- Situs `active` wajib punya `adsterra.domainId`, `placementId` per slot enabled, snippet valid berisi `<script>`, dan minimal 1 artikel non-draft. Jangan set `active`/domainId/placementId tanpa langkah manusia.
- Jangan menampilkan/menulis secret; jangan commit `.env`, `data/`, backup, token, private key. `.env` harus `600`.
- Jangan ganggu nginx/Docker/PM2/PostgreSQL/Tailscale/Node 20 existing.
- QILAT **tidak** dipasang di VPS ini sekarang. Jika nanti, production QILAT tetap Cloudflare + Supabase; VPS hanya backup/audit/dev/OpenCode; gunakan Node 20 via nvm/Volta terpisah, jangan menimpa Node 26 Adsterra.

## 6. Yang sudah selesai

- [x] Migrasi kode Adsterra ke VPS (clone repo commit terbaru, symlink `~/projects/adsterra`).
- [x] Node 26 side-by-side + `npm ci`.
- [x] Chromium Playwright disiapkan dan diuji.
- [x] `.env` lengkap disalin (mode 600, owner adsterra) dan diverifikasi SHA-256 sama dengan lokal.
- [x] `doctor`, token expiry, `notify test`.
- [x] `site validate`, `site build`, `site verify --local`.
- [x] `adsterra-worker` & `adsterra-dashboard` aktif + enabled; health dashboard HTTP 200.
- [x] Backup cron + uji backup manual.
- [x] Tailscale Serve port 8446 aktif + dokumentasi sharing/ACL.
- [x] Perbaikan password dashboard: setelah edit `.env` VPS, lakukan `chown adsterra:adsterra`, `chmod 600`, lalu `systemctl restart adsterra-dashboard`; verifikasi file creds == process creds dan health HTTP 200. Browser perlu incognito/clear cache Basic Auth lama.

## 7. Pekerjaan berikutnya / acuan lanjut

1. **Rutin cek kesehatan**:
   ```bash
   systemctl is-active adsterra-worker adsterra-dashboard
   journalctl -u adsterra-worker -n 50 --no-pager
   journalctl -u adsterra-dashboard -n 30 --no-pager
   tailscale serve status
   ```
2. **Tunggu domain Adsterra approved**: setelah user punya domain/placement asli, bantu isi `sites/<domain>/site.config.json`, konten `content/posts/*.md`, minta user menyalin snippet asli ke registry, lalu `site validate`, `site build`, `site activate`, push (GitHub Actions deploy Cloudflare Pages), dan `site verify --site <domain>`.
3. **Sinkronisasi data live** setelah ada domain/placement: `sync inventory`, `sync stats`, `sync subids`, lalu cek laporan/analytics/dashboard worker. API key sudah live; saat ini 0 domains.
4. **Opsional publik dashboard via domain + Caddy/HTTPS**: belum dikerjakan; Tailscale Serve sudah dipakai. Jika user minta domain publik, koordinasi dengan nginx existing (port 80/443), jangan merusak site lain, tetap Basic Auth, jangan buka port 8787 publik.
5. **Backup/restore**: backup harian sudah berjalan; bisa lakukan uji restore periodik (stop service sementara bila perlu) dan monitor disk.
6. **QILAT nanti (di luar scope sekarang)**: siapkan Node 20 terpisah, PostgreSQL client 17, Python boto3, rclone, cron backup/audit QILAT terpisah; production QILAT tetap Cloudflare + Supabase.
7. **Oracle**: lanjutkan cron-job.org; jika slot dapat, migrasikan worker/dashboard/backup Adsterra ke Oracle dan pertimbangkan mematikan VPS berbayar jika tidak dipakai layanan lain.

## 8. Pertanyaan konfirmasi sebelum aksi lanjutan

- Apakah user ingin dashboard live publik via domain + HTTPS (Caddy/nginx/Cloudflare Tunnel), atau cukup Tailscale Serve? Jika publik, domain/subdomain apa dan dikelola DNS di mana?
- Apakah user sudah punya domain/placement Adsterra yang approved? Diperlukan `domainId`, `placementId` per slot, dan snippet asli dari dashboard Adsterra.
- Apakah perlu uji restore backup SQLite sekarang atau nanti saat data live sudah masuk?
- Apakah QILAT tetap ditunda sampai Adsterra live berjalan stabil?
