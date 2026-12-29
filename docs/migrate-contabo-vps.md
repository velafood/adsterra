# Migrasi Adsterra ke VPS Contabo — Runbook Eksekusi Agent

Dokumen ini dipakai agent AI untuk memindahkan aplikasi Adsterra dari lingkungan lokal/Cloud Shell (`/home/emeraldglobaltrading/adsterra`) ke VPS Contabo yang sudah aktif. Ikuti urutan langkah dan guardrail di bawah.

## Tujuan dan ruang lingkup

- Menjalankan **worker + dashboard + SQLite + Chromium** Adsterra di VPS Contabo.
- Situs statis tetap di-deploy ke Cloudflare Pages lewat GitHub Actions; tidak dipindah ke VPS.
- Cron-job.org dan GitHub Actions untuk Oracle grabber **tidak perlu dipindah**; tetap berjalan seperti sekarang (repo `velafood/adsterra` public).
- QILAT **tidak** dipindahkan sebagai production app ke VPS ini. Jika nanti QILAT juga memakai VPS yang sama, QILAT hanya untuk backup/audit/dev/OpenCode; production QILAT tetap Cloudflare + Supabase (lihat bagian akhir).

## Guardrail wajib

- **Jangan pernah menampilkan, mencetak, atau commit isi `.env`**, token, private key, password, atau OCID rahasia. Repo ini public.
- File `.env` diisi/di-copy paste **oleh user sendiri** ke `/home/adsterra/adsterra/.env`; agent hanya boleh mengecek keberadaan, permission, dan status terisi/tidak (boolean) tanpa mencetak nilai.
- Jangan menimpa data lama di VPS tanpa cek dan konfirmasi. Jika `/home/adsterra/adsterra`, `/root/adsterra`, database, backup, atau service Adsterra sudah ada, backup dulu dan laporkan.
- Jangan membuka port dashboard `8787` ke publik. Dashboard harus tetap bind `127.0.0.1:8787`; akses lewat SSH tunnel atau reverse proxy + Basic Auth.
- Jangan menjalankan live sync/worker terhadap API Adsterra jika user hanya minta uji fixture; tetapi untuk migrasi ini `.env` user memakai `ADSTERRA_TRANSPORT=live`.
- Jangan install Node 20 global di system yang sudah dipakai Node 26 untuk Adsterra; gunakan `nvm`/Volta per-user jika nanti QILAT butuh Node 20.

## Pertanyaan konfirmasi sebelum eksekusi

Tanyakan singkat ke user jika belum jelas:

1. **IP/hostname VPS dan akses SSH** — user default `root`? SSH key path apa? Apakah key sudah terpasang di `/root/.ssh/authorized_keys`/panel Contabo?
2. **OS dan arsitektur VPS** — target Ubuntu 24.04 x86_64 (`lsb_release -a`, `uname -m`). Jika bukan, konfirmasi apakah boleh reinstall OS atau tetap lanjut dengan risiko.
3. **RAM/CPU/disk VPS** — tentukan `VERIFY_CONCURRENCY`: ≤4 GB → 2–4; 8 GB → 6–8. Default script 8.
4. **Data lama** — apakah ingin mulai database SQLite **fresh** (disarankan; DB lokal masih campuran fixture/demo) atau memindahkan `data/adsterra.db` lokal? Jika pindah, agent harus pakai `sqlite3 .backup`, bukan copy file WAL mentah.
5. **Apakah VPS ini akan langsung dipakai QILAT juga?** Jika ya, siapkan pemisahan user/Node version sejak awal; tetapi selesaikan Adsterra dulu.
6. Konfirmasi bahwa user akan mem-paste `.env` sendiri setelah bootstrap selesai.

## Informasi lingkungan saat ini

- Repo: `https://github.com/velafood/adsterra.git` (public), branch `main`.
- Target default: user `adsterra`, direktori `/home/adsterra/adsterra`.
- Node yang dipakai bootstrap: **Node.js 26** (NodeSource); aplikasi memakai `node:sqlite`.
- Chromium: `playwright-core@1.64.0`, cache di `/home/adsterra/.cache/ms-playwright`.
- Dashboard: `DASHBOARD_HOST=127.0.0.1`, `DASHBOARD_PORT=8787`, Basic Auth aktif jika `DASHBOARD_USER` + `DASHBOARD_PASSWORD` diisi.
- Adsterra account saat ini bisa mengembalikan **0 domains visible** (akun live belum punya domain approved); `doctor` dengan `Connection OK — 0 domains visible` adalah normal.
- `.env` lokal saat ini memuat key Adsterra/Telegram/Dashboard/Cloudflare/GitHub dispatch/cron-job. Untuk VPS worker/dashboard, minimal yang dibutuhkan: `ADSTERRA_API_KEY`, `ADSTERRA_TRANSPORT=live`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `DASHBOARD_USER`, `DASHBOARD_PASSWORD`, `DASHBOARD_HOST=127.0.0.1`, `DASHBOARD_PORT=8787`, `DATABASE_PATH=data/adsterra.db`, `VERIFY_CONCURRENCY`. Key OCI/GitHub dispatch/cron-job/Cloudflare **tidak dibutuhkan** oleh worker/dashboard di VPS ini.

## Langkah 0 — Preflight di VPS (sebagai root)

```bash
ssh root@<IP_VPS>
lsb_release -a
uname -m
nproc
free -h
df -h
```

Cek apakah sudah ada artefak lama:

```bash
ls -la /root/adsterra /home/adsterra/adsterra 2>/dev/null || true
systemctl status adsterra-worker adsterra-dashboard --no-pager 2>/dev/null || true
ls -la /home/adsterra/backups /etc/cron.d/adsterra-backup 2>/dev/null || true
```

- Jika ada data/service lama, **backup dulu** (`data/adsterra.db` dengan `sqlite3 .backup` atau arsipkan `.env`/DB) dan laporkan ke user sebelum lanjut.
- Pastikan `git` tersedia: `apt-get update && apt-get install -y git` jika perlu.
- Pastikan SSH key sudah ada untuk user `adsterra` setelah bootstrap: script menyalin dari `/root/.ssh/authorized_keys` atau `/home/ubuntu/.ssh/authorized_keys`. Jika root hanya login password dan belum ada key, minta user menambahkan SSH key di panel Contabo dulu.

## Langkah 1 — Clone kode dan bootstrap

Pilihan utama (repo public, bersih, tanpa data lokal):

```bash
git clone https://github.com/velafood/adsterra.git /root/adsterra
cd /root/adsterra
sudo bash deploy/setup-vps.sh
```

Jika RAM ≤4 GB:

```bash
sudo VERIFY_CONCURRENCY=4 bash deploy/setup-vps.sh
```

Yang dilakukan `deploy/setup-vps.sh`:

1. `apt update/upgrade` + package dasar (`git`, `sqlite3`, `ufw`, `fail2ban`, `rsync`, `jq`).
2. Swap 2 GB.
3. Install Node.js 26.
4. Buat user `adsterra`, salin SSH key, aktifkan UFW 22/80/443, fail2ban.
5. Salin repo dari `/root/adsterra` ke `/home/adsterra/adsterra` (mengecualikan `node_modules`, `data`, `dist-sites`, `.env`) dan `npm ci`.
6. Install Chromium + dependency OS untuk Playwright 1.64.0 ke `/home/adsterra/.cache/ms-playwright`.
7. Membuat `.env` awal dari `.env.example` (mode fixture) jika belum ada; user akan menggantinya.
8. Install systemd `adsterra-worker` dan `adsterra-dashboard`, cron backup SQLite 03:30 UTC ke `/home/adsterra/backups`.

Catatan:
- Jika `/home/adsterra/adsterra/package.json` sudah ada sebelum bootstrap, script **tidak** menyalin repo baru; dalam kasus itu cek isi lama, backup `.env`/`data`, lalu salin kode/update manual dengan hati-hati. Jangan hapus data lama.
- Jika VPS bukan Ubuntu 24.04 x86_64 (mis. ARM64/OS lain), hentikan dan konfirmasi ke user. Chromium ARM64 bisa bermasalah.

Alternatif jika user ingin menyalin direktori lokal persis (tanpa clone): dari mesin lokal/Cloud Shell, `rsync -az --exclude node_modules --exclude data --exclude dist-sites --exclude .env --exclude .git ./ root@<IP_VPS>:/root/adsterra/`, lalu jalankan bootstrap dari `/root/adsterra`. Jangan pernah menyertakan `.env` atau `data/` di rsync.

## Langkah 2 — User mengisi `.env`

Setelah bootstrap selesai, minta user mengisi sendiri:

```bash
sudo -iu adsterra
cd /home/adsterra/adsterra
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
VERIFY_CONCURRENCY=4
```

Lalu agent cek tanpa mencetak nilai:

```bash
sudo chmod 600 /home/adsterra/adsterra/.env
sudo chown adsterra:adsterra /home/adsterra/adsterra/.env
sudo stat -c '%a %U:%G %n' /home/adsterra/adsterra/.env
```

Validasi key hanya status boolean
(`ADSTERRA_API_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `DASHBOARD_USER`, `DASHBOARD_PASSWORD` terisi; `ADSTERRA_TRANSPORT` bernilai `live`). **Jangan echo nilai secret.**

## Langkah 3 — Database SQLite

Pilihan A — fresh (default disarankan): tidak perlu file DB; `npx tsx src/cli.ts doctor` atau service akan membuat `data/adsterra.db` otomatis.

Pilihan B — memindahkan DB lokal:

1. Di sumber (Cloud Shell/lokal), stop dashboard/worker yang memakai DB.
2. Backup konsisten:
   ```bash
   cd /home/emeraldglobaltrading/adsterra
   sqlite3 data/adsterra.db ".backup /tmp/adsterra-migrate.db"
   scp /tmp/adsterra-migrate.db root@<IP_VPS>:/tmp/adsterra-migrate.db
   ```
3. Di VPS, sebelum start service:
   ```bash
   sudo install -d -o adsterra -g adsterra /home/adsterra/adsterra/data
   sudo mv /tmp/adsterra-migrate.db /home/adsterra/adsterra/data/adsterra.db
   sudo chown adsterra:adsterra /home/adsterra/adsterra/data/adsterra.db
   ```
   Pastikan tidak ada `adsterra.db-wal` / `adsterra.db-shm` lama yang tertinggal.

## Langkah 4 — Inisialisasi dan uji

```bash
sudo -iu adsterra
cd /home/adsterra/adsterra
npx tsx src/cli.ts doctor
npx tsx src/cli.ts settings set api_token_expires_at 2027-12-27
npx tsx src/cli.ts notify test
exit
```

Ekspektasi:

- `doctor`: Mode `live`, API key configured, `Connection: OK — 0 domains visible` (normal jika akun belum punya domain approved).
- `notify test`: pesan Telegram terkirim; tidak perlu menampilkan token/chat ID.
- Jika user memilih fresh, counts DB mulai 0.

Uji Chromium/site factory:

```bash
sudo -iu adsterra
cd /home/adsterra/adsterra
npx tsx src/cli.ts site validate
npx tsx src/cli.ts site verify --local --concurrency 4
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
sudo -u adsterra bash -lc 'cd /home/adsterra/adsterra; curl -s -o /dev/null -w "dashboard HTTP %{http_code}\n" -u "$DASHBOARD_USER:$DASHBOARD_PASSWORD" http://127.0.0.1:8787/api/health'
```

(Catatan: `.env` tidak otomatis diekspor ke shell; untuk cek auth di atas muat variabelnya dengan aman atau gunakan script Python yang membaca `.env` tanpa mencetak nilai. Yang penting output hanya status HTTP, bukan secret.)

Cek backup:

```bash
sudo -u adsterra /usr/local/bin/adsterra-backup-db
ls -lh /home/adsterra/backups/
```

Cek keamanan:

```bash
ufw status verbose
stat -c '%a %U:%G' /home/adsterra/adsterra/.env
```

## Langkah 6 — Handoff ke user

Berikan user perintah SSH tunnel dari perangkat mereka:

```bash
ssh -N -L 8787:127.0.0.1:8787 adsterra@<IP_VPS>
```

Lalu buka `http://127.0.0.1:8787` dan login Basic Auth. Jangan membuka port 8787 di firewall.

Perintah operasional:

```bash
# log worker
journalctl -u adsterra-worker -f

# restart setelah update
sudo -iu adsterra
cd /home/adsterra/adsterra
git pull
npm ci
exit
sudo systemctl restart adsterra-worker adsterra-dashboard
```

Jika dashboard lokal di Cloud Shell masih berjalan, boleh dihentikan agar tidak membingungkan:

```bash
pkill -f "src/cli.ts dashboard" || true
```

## Checklist verifikasi akhir

- [ ] `adsterra-worker` dan `adsterra-dashboard` aktif (`systemctl is-active`)
- [ ] `.env` ada di `/home/adsterra/adsterra/.env`, mode `600`, owner `adsterra`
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

## Catatan QILAT jika nanti memakai VPS yang sama

- Production QILAT tetap di Cloudflare Workers/Pages + Supabase; VPS hanya untuk backup/audit/dev/OpenCode.
- Jangan install Node 20 global yang menimpa Node 26 Adsterra; gunakan `nvm`/Volta.
- Kebutuhan QILAT di VPS: PostgreSQL client 17 (`pg_dump`/`pg_restore`), Python 3 + `boto3`, `rclone`, akses ke `.env` QILAT (diisi user, jangan dicetak), cron backup DB 02:15 WIB, snapshot privat R2 mingguan, restore check bulanan, audit wallet/alert.
- Pisahkan direktori/user dan jangan mencampur secret Adsterra dengan QILAT.
