# Migrasi Adsterra ke VPS Contabo — Runbook Eksekusi Agent

Dokumen ini dipakai agent AI untuk memindahkan aplikasi Adsterra dari lingkungan lokal/Cloud Shell (`/home/emeraldglobaltrading/adsterra`) ke VPS Contabo yang sudah aktif.

## Keputusan user (29 Des 2026)

- VPS Contabo aktif; **4 CPU / 8 GB RAM**.
- Akses VPS saat ini dari **Termux SSH Android**; jangan simpan IP/key di repo public.
- Path proyek di VPS: **`~/projects/adsterra`**. Path kanonik service: `/home/adsterra/projects/adsterra`, dengan symlink `~/projects/adsterra` untuk user SSH (lihat Langkah 1).
- Database SQLite: **fresh** (tidak memindahkan `data/adsterra.db` lokal; DB lokal masih campuran fixture/demo).
- **Hanya Adsterra** yang dipasang di VPS sekarang; QILAT tidak dipasang.
- `.env` di-paste sendiri oleh user ke `/home/adsterra/projects/adsterra/.env`.
- Dashboard sekarang diakses lewat **SSH tunnel** (`127.0.0.1:8787`). Akses publik via domain + Caddy/HTTPS **ditunda** dan dicatat sebagai pekerjaan lanjutan (lihat bagian akhir).

## Peringatan preflight (29 Des 2026): VPS TIDAK fresh

Hasil preflight VPS Contabo target menunjukkan layanan yang **sudah berjalan** dan tidak boleh diganggu:

- Docker (`docker.service`) — ada container di port 3000
- nginx (`nginx.service`) — port 80/443
- PM2 (`pm2-root.service`)
- PostgreSQL 17 (`postgresql@17-main.service`)
- Tailscale (`tailscaled.service`)
- Node.js sistem **v20.20.2**, `git`, `sqlite3`
- Direktori lama sudah ada antara lain `/root/projects`, `/root/VelaFood`, `/root/backups`
- Tidak ada `/root/adsterra` atau `/home/adsterra/projects/adsterra`; service `adsterra-*` belum aktif; port 8787 belum dipakai.

**JANGAN menjalankan `sudo bash deploy/setup-vps.sh` default di VPS ini.** Script tersebut menjalankan `apt-get upgrade -y` dan memasang Node.js 26 global di `/usr/bin/node`, yang berisiko mengganti Node 20 yang dipakai layanan yang sudah berjalan (PM2/Docker/ lainnya), serta mengubah UFW.

Gunakan **mode side-by-side**:

1. Jangan jalankan `apt-get upgrade`; jangan restart/ubah nginx, Docker, PM2, PostgreSQL, Tailscale.
2. Install Node.js 26 **khusus user `adsterra`** (mis. lewat nvm di `/home/adsterra/.nvm` atau binary terpisah di `/home/adsterra/.local`), jangan menimpa `/usr/bin/node` (Node 20).
3. Clone/copy repo ke `/home/adsterra/projects/adsterra` tanpa menyentuh `.env`/`data`/`node_modules` lama; buat symlink `/root/projects/adsterra` → `/home/adsterra/projects/adsterra` (cek dulu `/root/projects/adsterra` belum ada).
4. Jalankan `npm ci` dan Chromium Playwright memakai Node 26 milik user `adsterra`.
5. Buat systemd unit `adsterra-worker`/`adsterra-dashboard` dengan `ExecStart` menunjuk **path Node 26 milik adsterra** (bukan `/usr/bin/node`), `User=adsterra`, `WorkingDirectory=/home/adsterra/projects/adsterra`, `EnvironmentFile=.../.env`.
6. Backup script: copy `deploy/backup-db.sh` ke `/usr/local/bin/adsterra-backup-db`, ganti default `APP_DIR`/`BACKUP_DIR` ke `/home/adsterra/projects/adsterra` dan `/home/adsterra/backups`, lalu pasang `/etc/cron.d/adsterra-backup` (03:30 UTC).
7. Jangan reset UFW; cek `ufw status` dulu dan hanya pastikan 22/80/443 tidak diblokir (dashboard 8787 tetap localhost).
8. Uji `doctor`, `notify test`, `site verify --local`, systemd, backup sesuai Langkah 4–6 di bawah.

## Tujuan dan ruang lingkup

- Menjalankan **worker + dashboard + SQLite + Chromium** Adsterra di VPS Contabo.
- Situs statis tetap di-deploy ke Cloudflare Pages lewat GitHub Actions; tidak dipindah ke VPS.
- Cron-job.org dan GitHub Actions untuk Oracle grabber **tidak perlu dipindah**; tetap berjalan seperti sekarang (repo `velafood/adsterra` public).
- QILAT **tidak** dipindahkan sebagai production app ke VPS ini.

## Guardrail wajib

- **Jangan pernah menampilkan, mencetak, atau commit isi `.env`**, token, private key, password, atau OCID rahasia. Repo ini public.
- File `.env` diisi/di-copy paste **oleh user sendiri** ke `/home/adsterra/projects/adsterra/.env`; agent hanya boleh mengecek keberadaan, permission, dan status terisi/tidak (boolean) tanpa mencetak nilai.
- Jangan menimpa data lama di VPS tanpa cek dan konfirmasi. Jika `/home/adsterra/projects/adsterra`, `/root/adsterra`, database, backup, atau service Adsterra sudah ada, backup dulu dan laporkan.
- Jangan membuka port dashboard `8787` ke publik. Dashboard harus tetap bind `127.0.0.1:8787`; akses lewat SSH tunnel atau reverse proxy + Basic Auth.
- Jangan menjalankan live sync/worker terhadap API Adsterra jika user hanya minta uji fixture; untuk migrasi ini `.env` user memakai `ADSTERRA_TRANSPORT=live`.
- Jangan install Node 20 global di system yang sudah dipakai Node 26 untuk Adsterra; QILAT tidak dipasang sekarang.

## Pertanyaan konfirmasi yang masih perlu dicek saat eksekusi

1. **Jalankan preflight di VPS** untuk memastikan OS/arsitektur/disk, karena user hanya menyebut “pakai Linux”:
   ```bash
   whoami; echo "$HOME"
   lsb_release -a 2>/dev/null || cat /etc/os-release
   uname -m
   nproc
   free -h
   df -h
   ```
   Target: Debian/Ubuntu **x86_64**; script bootstrap dirancang untuk Ubuntu 24.04. Jika OS/arsitektur berbeda (mis. ARM64), berhenti dan konfirmasi ke user.
2. **Lokasi agent dieksekusi:** jika agent berjalan di Cloud Shell/luar VPS, pastikan ada akses SSH dari environment agent ke VPS (IP + key/password). Jika agent berjalan di VPS/Termux, jalankan langsung di VPS. Jangan menaruh IP/key di repo.
3. **Konfirmasi user sudah paste `.env`** setelah bootstrap; agent hanya cek status key (boolean), bukan nilainya.
4. Pastikan tidak ada service/data Adsterra lama di path target sebelum menimpa.

## Informasi lingkungan saat ini

- Repo: `https://github.com/velafood/adsterra.git` (public), branch `main`.
- Service user: `adsterra`; direktori kanonik: `/home/adsterra/projects/adsterra`.
- Node bootstrap: **Node.js 26** (NodeSource); aplikasi memakai `node:sqlite`.
- Chromium: `playwright-core@1.64.0`, cache di `/home/adsterra/.cache/ms-playwright`.
- Dashboard: `DASHBOARD_HOST=127.0.0.1`, `DASHBOARD_PORT=8787`, Basic Auth aktif jika `DASHBOARD_USER` + `DASHBOARD_PASSWORD` diisi.
- Akun Adsterra saat ini bisa mengembalikan **0 domains visible** (akun live belum punya domain approved); `doctor` dengan `Connection OK — 0 domains visible` adalah normal.
- `.env` lokal memuat key Adsterra/Telegram/Dashboard/Cloudflare/GitHub dispatch/cron-job. Untuk VPS worker/dashboard, minimal yang dibutuhkan: `ADSTERRA_API_KEY`, `ADSTERRA_TRANSPORT=live`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `DASHBOARD_USER`, `DASHBOARD_PASSWORD`, `DASHBOARD_HOST=127.0.0.1`, `DASHBOARD_PORT=8787`, `DATABASE_PATH=data/adsterra.db`, `VERIFY_CONCURRENCY=8`. Key OCI/GitHub dispatch/cron-job/Cloudflare **tidak dibutuhkan** oleh worker/dashboard di VPS ini.
- 4 CPU / 8 GB RAM → `VERIFY_CONCURRENCY=8` (default aman). Jika ternyata RAM lebih kecil, turunkan ke 4.

## Langkah 0 — Preflight di VPS

SSH ke VPS (dari Termux atau environment agent):

```bash
ssh <user>@<IP_VPS>
whoami; echo "$HOME"
lsb_release -a 2>/dev/null || cat /etc/os-release
uname -m
nproc
free -h
df -h
```

Cek artefak lama:

```bash
ls -la /root/adsterra /home/adsterra /home/adsterra/projects/adsterra 2>/dev/null || true
systemctl status adsterra-worker adsterra-dashboard --no-pager 2>/dev/null || true
ls -la /home/adsterra/backups /etc/cron.d/adsterra-backup 2>/dev/null || true
```

- Jika ada data/service lama, **backup dulu** dan laporkan ke user sebelum lanjut.
- Pastikan `git` tersedia: `sudo apt-get update && sudo apt-get install -y git` jika perlu.
- Pastikan SSH key untuk service user tersedia: `setup-vps.sh` menyalin dari `/root/.ssh/authorized_keys` atau `/home/ubuntu/.ssh/authorized_keys`. Jika login VPS hanya password dan belum ada authorized key, minta user menambahkan SSH key di panel Contabo dulu.

## Langkah 1 — Clone kode dan bootstrap

> **Untuk VPS Contabo target saat ini (bukan fresh): jangan jalankan blok bootstrap default di bawah.** Ikuti **Mode side-by-side** di bagian peringatan preflight di atas. Blok ini hanya referensi jika VPS benar-benar fresh.

Asumsi menjalankan sebagai root atau user dengan sudo:

```bash
sudo git clone https://github.com/velafood/adsterra.git /root/adsterra
cd /root/adsterra
sudo env APP_USER=adsterra \
  APP_DIR=/home/adsterra/projects/adsterra \
  VERIFY_CONCURRENCY=8 \
  bash deploy/setup-vps.sh
```

Buat symlink agar path `~/projects/adsterra` sesuai keinginan user:

```bash
# Jika user SSH adalah root:
sudo install -d /root/projects
sudo ln -sfn /home/adsterra/projects/adsterra /root/projects/adsterra

# Jika user SSH bukan root dan bukan adsterra:
# install -d "$HOME/projects" && ln -sfn /home/adsterra/projects/adsterra "$HOME/projects/adsterra"
```

Verifikasi symlink: `ls -ld ~/projects/adsterra` harus mengarah ke `/home/adsterra/projects/adsterra`.

Yang dilakukan `deploy/setup-vps.sh`:

1. `apt update/upgrade` + package dasar (`git`, `sqlite3`, `ufw`, `fail2ban`, `rsync`, `jq`).
2. Swap 2 GB.
3. Install Node.js 26.
4. Buat user `adsterra`, salin SSH key, aktifkan UFW 22/80/443, fail2ban.
5. Salin repo dari `/root/adsterra` ke `APP_DIR` (mengecualikan `node_modules`, `data`, `dist-sites`, `.env`) dan `npm ci`.
6. Install Chromium + dependency OS untuk Playwright 1.64.0 ke `/home/adsterra/.cache/ms-playwright`.
7. Membuat `.env` awal dari `.env.example` (mode fixture) jika belum ada; user akan menggantinya.
8. Install systemd `adsterra-worker` dan `adsterra-dashboard`, cron backup SQLite 03:30 UTC ke `/home/adsterra/backups`.

Catatan:
- Jika `APP_DIR` sudah berisi `package.json` sebelum bootstrap, script **tidak** menyalin repo baru; backup `.env`/data lama dulu dan jangan hapus data.
- Jika OS/arsitektur bukan Ubuntu/Debian x86_64, hentikan dan konfirmasi ke user.
- Jangan pernah menyertakan `.env` atau `data/` dalam rsync/salinan repo.

## Langkah 2 — User mengisi `.env`

Setelah bootstrap selesai, minta user mengisi sendiri:

```bash
sudo -iu adsterra
cd /home/adsterra/projects/adsterra
nano .env
```

Minimal:

```dotenv
ADSTERRA_API_KEY=<isi user>
ADSTERRA_TRANSPORT=live
TELEGRAM_BOT_TOKEN=<isi user>
TELEGRAM_CHAT_ID=<isi user>
DASHBOARD_USER=<isi user>
DASHBOARD_PASSWORD=<isi user>
DASHBOARD_HOST=127.0.0.1
DASHBOARD_PORT=8787
DATABASE_PATH=data/adsterra.db
VERIFY_CONCURRENCY=8
```

Lalu agent cek tanpa mencetak nilai:

```bash
sudo chmod 600 /home/adsterra/projects/adsterra/.env
sudo chown adsterra:adsterra /home/adsterra/projects/adsterra/.env
sudo stat -c '%a %U:%G %n' /home/adsterra/projects/adsterra/.env
```

Validasi key hanya status boolean
(`ADSTERRA_API_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `DASHBOARD_USER`, `DASHBOARD_PASSWORD` terisi; `ADSTERRA_TRANSPORT` bernilai `live`). **Jangan echo nilai secret.**

## Langkah 3 — Database SQLite

Keputusan user: **fresh** (tidak menyalin `data/adsterra.db` lokal). Cukup biarkan `data/` kosong; `npx tsx src/cli.ts doctor` atau service akan membuat `data/adsterra.db` otomatis.

Opsional jika suatu saat user berubah pikiran ingin memindahkan DB lokal: stop service, buat backup dengan `sqlite3 data/adsterra.db ".backup /tmp/adsterra-migrate.db"`, kirim ke `/home/adsterra/projects/adsterra/data/adsterra.db`, pastikan tidak ada `-wal`/`-shm` lama, lalu `chown adsterra:adsterra`.

## Langkah 4 — Inisialisasi dan uji

```bash
sudo -iu adsterra
cd /home/adsterra/projects/adsterra
npx tsx src/cli.ts doctor
npx tsx src/cli.ts settings set api_token_expires_at 2027-12-27
npx tsx src/cli.ts notify test
exit
```

Ekspektasi:

- `doctor`: Mode `live`, API key configured, `Connection: OK — 0 domains visible` (normal jika akun belum punya domain approved).
- `notify test`: pesan Telegram terkirim; tidak perlu menampilkan token/chat ID.
- DB fresh: counts mulai 0.

Uji Chromium/site factory:

```bash
sudo -iu adsterra
cd /home/adsterra/projects/adsterra
npx tsx src/cli.ts site validate
npx tsx src/cli.ts site verify --local --concurrency 8
exit
```

## Langkah 5 — Aktifkan layanan dan cek

```bash
systemctl enable --now adsterra-worker adsterra-dashboard
systemctl status adsterra-worker adsterra-dashboard --no-pager
journalctl -u adsterra-worker -n 50 --no-pager
journalctl -u adsterra-dashboard -n 30 --no-pager
```

Cek port dan health dashboard (tanpa mencetak password):

```bash
ss -ltnp | grep ':8787 '
```

Untuk health check ber-auth, gunakan script Python kecil yang membaca `.env` tanpa mencetak nilai dan hanya mencetak status HTTP, atau cek via SSH tunnel dari perangkat user.

Cek backup:

```bash
sudo -u adsterra /usr/local/bin/adsterra-backup-db
ls -lh /home/adsterra/backups/
```

Cek keamanan:

```bash
ufw status verbose
stat -c '%a %U:%G' /home/adsterra/projects/adsterra/.env
```

## Langkah 6 — Handoff ke user

Berikan user perintah SSH tunnel dari Termux/HP:

```bash
ssh -N -L 8787:127.0.0.1:8787 <user>@<IP_VPS>
```

Lalu buka `http://127.0.0.1:8787` di browser dan login Basic Auth. Jangan membuka port 8787 di firewall.

Perintah operasional:

```bash
# log worker
journalctl -u adsterra-worker -f

# update aplikasi
sudo -iu adsterra
cd /home/adsterra/projects/adsterra
git pull
npm ci
exit
sudo systemctl restart adsterra-worker adsterra-dashboard
```

Jika dashboard lokal di Cloud Shell masih berjalan, boleh dihentikan:

```bash
pkill -f "src/cli.ts dashboard" || true
```

## Checklist verifikasi akhir

- [ ] `adsterra-worker` dan `adsterra-dashboard` aktif (`systemctl is-active`)
- [ ] `.env` ada di `/home/adsterra/projects/adsterra/.env`, mode `600`, owner `adsterra`
- [ ] Symlink `~/projects/adsterra` mengarah ke `/home/adsterra/projects/adsterra`
- [ ] `doctor` live OK (0 domains boleh)
- [ ] `notify test` sukses
- [ ] `site validate` + `site verify --local` sukses
- [ ] Dashboard bind `127.0.0.1:8787`, health HTTP 200, tidak exposed publik
- [ ] Backup harian berhasil dan cron `/etc/cron.d/adsterra-backup` terpasang
- [ ] UFW aktif (22/80/443)
- [ ] Tidak ada secret yang dicetak/ter-commit
- [ ] Cron-job.org job `9181982` masih aktif; Oracle grabber tidak terganggu

## Rollback

Jika migrasi gagal sebelum service aktif, tidak ada perubahan pada repo/GitHub/Cloudflare. Hentikan dan disable service di VPS, lalu jalankan dashboard lokal lagi. Data lokal tidak tersentuh.

## Pekerjaan lanjutan (belum dikerjakan)

- **Akses dashboard via Tailscale Serve**: sudah dikonfigurasi di port `8446` dan dibagikan lewat node sharing; lihat [`docs/tailscale-dashboard-access.md`](tailscale-dashboard-access.md).
- **Dashboard publik via domain + HTTPS**: nanti siapkan domain/subdomain (mis. `dashboard.domain...`) + DNS A record ke IP VPS, install Caddy, reverse proxy ke `127.0.0.1:8787`, Basic Auth tetap aktif, dan jangan buka port 8787 di UFW. Catat di sini saat nanti dikerjakan.
- **QILAT di VPS yang sama** (nanti, bukan bagian migrasi ini): production QILAT tetap Cloudflare + Supabase; jika VPS dipakai backup/audit/dev/OpenCode, siapkan Node 20 via nvm/Volta (jangan menimpa Node 26 Adsterra), PostgreSQL client 17, Python 3 + boto3, rclone, dan cron QILAT terpisah.
