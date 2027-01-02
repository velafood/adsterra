# Panduan Deploy di VPS (Vultr Singapore / Ubuntu 24.04)

Panduan langkah demi langkah menjalankan **worker + dashboard + SQLite** di VPS. Situs statis (bila nanti dipublikasikan) di-deploy ke Cloudflare Pages lewat workflow GitHub Actions manual `deploy-sites.yml` (bukan dari VPS; auto-deploy push sedang dinonaktifkan). Semua berkas deploy ada di folder `deploy/`.

Arsitektur di VPS:

```
VPS (Ubuntu 24.04)
├─ adsterra-worker.service     : node ... src/cli.ts worker (scheduler: sync, report, alert, verify-sites)
├─ adsterra-dashboard.service  : node ... src/cli.ts dashboard (127.0.0.1:8787, read-only)
├─ SQLite                      : /home/adsterra/projects/adsterra/data/adsterra.db
├─ Chromium (playwright-core)  : /home/adsterra/.cache/ms-playwright
└─ cron 03:30 UTC              : /home/adsterra/backups/adsterra-*.db.gz (14 hari)
```

Rekomendasi plan (uji coba 30 hari dengan kredit $300): **Cloud Compute — High Performance, 3 vCPU / 8 GB RAM / NVMe (~$48/bln), region Singapore, Ubuntu 24.04 LTS x64**. `VERIFY_CONCURRENCY=8`.

---

## 1. Isi form "Server Settings" di Vultr

| Field di form | Isi |
|---|---|
| **SSH Keys** | Pilih SSH key yang sudah Anda tambahkan (lihat langkah 2). Kalau belum ada, buat dulu lalu pilih di sini. **Jangan** paste private key. |
| **Startup Script** | **Biarkan "Select..." (kosong).** Setup dijalankan manual lewat SSH setelah server jadi (lebih aman — jangan pernah menaruh token/secret di startup script yang tersimpan di console). |
| **Firewall Group** | **Biarkan "Select..." (kosong)** — firewall diatur UFW oleh `setup-vps.sh` (hanya 22/80/443). Kalau mau memakai firewall Vultr: buat group dengan inbound TCP 22 (idealnya hanya IP Anda), 80, 443; outbound semua. |
| **Server 1 Hostname** | `adsterra-sg-01` |
| **Server 1 Label** | `Adsterra Publisher SG` (bebas, hanya nama tampilan) |

Field lain di halaman order Vultr:
- **Type**: Cloud Compute → **High Performance** (AMD/Intel) atau High Frequency.
- **CPU/RAM/Storage**: **3 vCPU / 8 GB RAM / NVMe** (±$48/bln).
- **Location**: **Singapore**.
- **OS**: **Ubuntu 24.04 LTS x64**.
- **Auto Backups**: tidak perlu (backup SQLite sudah otomatis via cron; menghemat biaya).
- **IPv6**: opsional. **IPv4**: wajib untuk koneksi awal/SSH.

## 2. Buat SSH key di laptop (sekali saja)

> **Tidak punya laptop / hanya Android tablet + browser?** Lompat ke bagian [12. Tanpa laptop: Google Cloud Shell + Android tablet](#12-tanpa-laptop-google-cloud-shell--android-tablet) — semua langkah SSH di bawah tetap sama, tapi dijalankan dari Google Cloud Shell.

Linux / macOS / Windows PowerShell (OpenSSH sudah tersedia di Windows 10/11):

```bash
ssh-keygen -t ed25519 -C "adsterra-vps" -f ~/.ssh/adsterra_vps
# tekan Enter dua kali (passphrase opsional tapi disarankan)
cat ~/.ssh/adsterra_vps.pub
```

Copy seluruh output `.pub` (satu baris `ssh-ed25519 AAAA...`). Di Vultr: menu **Account → SSH Keys → Add SSH Key** → paste → simpan. Kembali ke form order, pilih key tersebut di **SSH Keys**.

Koneksi nanti:

```bash
ssh -i ~/.ssh/adsterra_vps root@<IP_VPS>
# atau setelah bootstrap: ssh -i ~/.ssh/adsterra_vps adsterra@<IP_VPS>
```

Windows PowerShell memakai path `C:\Users\<nama>\.ssh\adsterra_vps`.

## 3. Setelah server jadi

Catat IP publik dari halaman Vultr, lalu SSH masuk sebagai root:

```bash
ssh -i ~/.ssh/adsterra_vps root@<IP_VPS>
```

### 3a. Taruh kode proyek di server

Pilih salah satu:

**Opsi A — dari laptop (tanpa GitHub):**

```bash
# di laptop, dari folder proyek
rsync -az --delete \
  --exclude node_modules --exclude data --exclude dist-sites --exclude .env --exclude .git \
  -e "ssh -i ~/.ssh/adsterra_vps" \
  ./ root@<IP_VPS>:/home/adsterra/projects/adsterra/
```

**Opsi B — dari GitHub:** clone ke `/root/adsterra` dulu (repo `velafood/adsterra` sekarang public, jadi tidak perlu PAT), lalu script akan menyalinnya ke `/home/adsterra/projects/adsterra`:

```bash
git clone https://github.com/velafood/adsterra.git /root/adsterra
```

### 3b. Jalankan bootstrap

```bash
cd /root/adsterra   # atau lokasi repo hasil Opsi A (mis. /home/adsterra/projects/adsterra)
sudo bash deploy/setup-vps.sh
```

Script (`deploy/setup-vps.sh`) otomatis:
1. `apt update && apt upgrade` + install `git`, `sqlite3`, `ufw`, `fail2ban`, `rsync`, `jq`.
2. Membuat swap 2 GB.
3. Install **Node.js 26** (NodeSource).
4. Membuat user `adsterra` (sudo), menyalin SSH key root ke user tersebut, mengaktifkan **UFW** (22/80/443).
5. Menyalin repo ke `/home/adsterra/projects/adsterra` + `npm ci`.
6. Install **Chromium + dependency OS** untuk Playwright 1.64.0 ke `/home/adsterra/.cache/ms-playwright`.
7. Membuat `.env` dari `.env.example` (mode `fixture`, `VERIFY_CONCURRENCY=8`).
8. Install `systemd` unit (`adsterra-worker`, `adsterra-dashboard`) dan cron backup SQLite harian.

Jika menjalankan dari clone GitHub langsung tanpa copy repo:

```bash
sudo REPO_URL=https://github.com/<anda>/<repo>.git bash /path/to/setup-vps.sh
```

## 4. Konfigurasi `.env`

```bash
sudo -iu adsterra
cd /home/adsterra/projects/adsterra
nano .env
```

Isi minimal:

```dotenv
# Belum punya token Adsterra? Biarkan fixture dulu untuk uji coba:
ADSTERRA_TRANSPORT=fixture
# Sudah punya akun & token publisher? Isi:
ADSTERRA_API_KEY=token-dari-dashboard-adsterra
ADSTERRA_TRANSPORT=live

TELEGRAM_BOT_TOKEN=123456:ABC...
TELEGRAM_CHAT_ID=123456789

VERIFY_CONCURRENCY=8
# Dashboard hanya listen 127.0.0.1; Basic Auth opsional (tetap disarankan):
DASHBOARD_USER=admin
DASHBOARD_PASSWORD=ganti-dengan-password-kuat
```

Catatan:
- `ADSTERRA_TRANSPORT=fixture` → worker memakai data contoh `fixtures/` (berguna untuk memastikan service jalan sebelum token ada). Jangan biarkan mode ini di produksi.
- `ADSTERRA_API_KEY` hanya didapat setelah daftar publisher & generate token di dashboard Adsterra (Settings → API).
- Channel Telegram: buat bot via `@BotFather`, kirim pesan ke bot, buka `https://api.telegram.org/bot<TOKEN>/getUpdates` untuk melihat `chat.id`.
- Jangan pernah commit `.env` atau `data/`.

## 5. Inisialisasi & jalankan service

Masih sebagai user `adsterra`:

```bash
cd /home/adsterra/projects/adsterra
npx tsx src/cli.ts settings set api_token_expires_at 2027-06-03   # tanggal kedaluwarsa token (setelah punya token)
npx tsx src/cli.ts doctor                                         # cek mode, DB, koneksi
npx tsx src/cli.ts notify test --dry-run                          # cek pesan
```

Aktifkan service:

```bash
exit   # kembali ke root
systemctl enable --now adsterra-worker adsterra-dashboard
systemctl status adsterra-worker adsterra-dashboard --no-pager
journalctl -u adsterra-worker -f
```

Uji cepat (opsional): jalankan satu tick worker secara manual dan lihat log-nya:

```bash
sudo systemctl restart adsterra-worker
journalctl -u adsterra-worker -n 50 --no-pager
```

## 6. Akses dashboard

Dashboard listen di `127.0.0.1:8787` (tidak terbuka ke internet). Dari laptop:

```bash
ssh -i ~/.ssh/adsterra_vps -N -L 8787:127.0.0.1:8787 adsterra@<IP_VPS>
```

Biarkan terminal itu terbuka, lalu buka `http://127.0.0.1:8787` di browser (login Basic Auth jika `DASHBOARD_USER`/`DASHBOARD_PASSWORD` diisi).

**Opsional — dashboard publik via domain + HTTPS + Basic Auth** (Caddy):

```bash
sudo apt-get install -y caddy
caddy hash-password --plaintext 'GANTI_PASSWORD_ANDA'   # copy hash hasil
sudo cp /home/adsterra/projects/adsterra/deploy/Caddyfile.example /etc/caddy/Caddyfile
sudo nano /etc/caddy/Caddyfile    # ganti domain & hash password
# arahkan DNS A record dashboard.domainanda.com -> IP VPS, lalu:
sudo systemctl reload caddy
```

Lalu di `.env` set `DASHBOARD_HOST=127.0.0.1` (tetap), dan buka `https://dashboard.domainanda.com`. Jangan pernah membuka port 8787 langsung ke publik.

## 7. Verifikasi situs & Chromium di VPS

Sebagai user `adsterra`:

```bash
cd /home/adsterra/projects/adsterra
npx tsx src/cli.ts site build
npx tsx src/cli.ts site verify --local --concurrency 8
```

- Chromium terpasang di `/home/adsterra/.cache/ms-playwright` (cocok dengan `playwright-core@1.64.0`); worker job `verify-sites` otomatis memakainya.
- Jika Chromium hilang/rusak: `PLAYWRIGHT_BROWSERS_PATH=/home/adsterra/.cache/ms-playwright npx --yes playwright@1.64.0 install --with-deps chromium` (sebagai root) lalu `chown -R adsterra:adsterra /home/adsterra/.cache`.
- Verifikasi remote (situs dengan `deployUrl`) berjalan otomatis tiap hari 00:45 UTC oleh worker.

## 8. Backup & restore SQLite

- Cron terpasang di `/etc/cron.d/adsterra-backup` → tiap 03:30 UTC menjalankan `/usr/local/bin/adsterra-backup-db` → `/home/adsterra/backups/adsterra-YYYYMMDDTHHMMSSZ.db.gz`, disimpan 14 hari.
- Backup manual: `sudo -u adsterra /usr/local/bin/adsterra-backup-db`.
- Ambil ke laptop: `scp -i ~/.ssh/adsterra_vps adsterra@<IP>:/home/adsterra/backups/adsterra-*.db.gz .`
- Restore: stop kedua service → `gunzip -c backup.db.gz > data/adsterra.db` (hapus `data/adsterra.db-wal` & `-shm` jika ada) → start lagi.
- Runbook lengkap + checklist uji restore non-destruktif: [`backup-restore.md`](backup-restore.md).

## 9. Update aplikasi

```bash
sudo -iu adsterra
cd /home/adsterra/projects/adsterra
git pull            # atau rsync ulang dari laptop
npm ci
exit
sudo systemctl restart adsterra-worker adsterra-dashboard
```

## 10. Troubleshooting

| Gejala | Penyebab & solusi |
|---|---|
| `Address already in use` / dashboard tidak bisa dibuka dari laptop | Dashboard bind `127.0.0.1:8787` — gunakan SSH tunnel (`ssh -N -L 8787:127.0.0.1:8787 ...`) atau Caddy |
| Worker gagal `ADSTERRA_API_KEY is required` | Mode `live` tanpa token → isi token atau set `ADSTERRA_TRANSPORT=fixture` dulu |
| `Gagal menjalankan Chromium` | Install browser dengan perintah di bagian 7; cek `journalctl -u adsterra-worker` |
| `EACCES`/izin file di `data/` atau `.env` | `sudo chown -R adsterra:adsterra /home/adsterra/projects/adsterra` |
| `.env` tidak terbaca service | File harus ada di `/home/adsterra/projects/adsterra/.env` (path sesuai `EnvironmentFile` di unit) |
| Lupa password dashboard | Edit `DASHBOARD_PASSWORD` di `.env` lalu `sudo systemctl restart adsterra-dashboard` |

## 11. Sebelum kredit Vultr 30 hari habis

1. Backup `data/adsterra.db` (atau unduh hasil cron) dan simpan `.env` di tempat aman.
2. `sudo poweroff` lalu **destroy** instance di Vultr sebelum hari ke-30 (kredit promo hangus di hari 31 dan kartu akan ditagih tarif normal bila instance masih jalan).
3. Lanjut gratis permanen: pindah ke **Oracle Cloud Always Free** (ARM 2 OCPU / 12 GB, Ubuntu 24.04) — untuk region Batam yang hanya punya `VM.Standard.A1.Flex`, gunakan bot retry di [`docs/oracle-always-free.md`](oracle-always-free.md) — atau turun ke Vultr 1 vCPU / 2 GB, lalu jalankan ulang `deploy/setup-vps.sh` dan restore DB.

## 12. Tanpa laptop: Google Cloud Shell + Android tablet

Google Cloud Shell adalah terminal Linux gratis di browser (butuh akun Google + project GCP; kuota ±50 jam/minggu). Home directory (`~`) persisten 5 GB, jadi SSH key & file tersimpan antar sesi. Semua perintah di panduan ini bisa dijalankan dari sana lewat Chrome di tablet Android.

### 12a. Buka Cloud Shell & buat SSH key

1. Di tablet, buka `https://shell.cloud.google.com` di Chrome, login Google, pilih/create project (tanpa billing untuk Cloud Shell).
2. Di terminal Cloud Shell (tab **Terminal**):
   ```bash
   ssh-keygen -t ed25519 -C "adsterra-vps" -f ~/.ssh/adsterra_vps -N ""
   cat ~/.ssh/adsterra_vps.pub
   ```
3. Copy output `.pub` (satu baris `ssh-ed25519 ...`), buka Vultr → **Account → SSH Keys → Add SSH Key**, paste, simpan. Di form order server, pilih key tersebut di **SSH Keys**.

### 12b. Taruh kode proyek di VPS — pilih salah satu

- **Opsi 1 — Upload arsip lewat Cloud Shell (tanpa GitHub):**
  1. Di Cloud Shell klik menu **⋮ (More) → Upload file**, pilih `adsterra-automation.tar.gz` (arsip proyek sudah disiapkan di `data/adsterra-automation.tar.gz` pada workspace ini).
  2. Setelah server Vultr jadi, dari Cloud Shell:
     ```bash
     scp -i ~/.ssh/adsterra_vps -o IdentitiesOnly=yes ~/adsterra-automation.tar.gz root@<IP_VPS>:/root/
     ssh -i ~/.ssh/adsterra_vps -o IdentitiesOnly=yes root@<IP_VPS>
     mkdir -p /root/adsterra && tar -xzf /root/adsterra-automation.tar.gz -C /root/adsterra
     cd /root/adsterra && bash deploy/setup-vps.sh
     ```
- **Opsi 2 — GitHub repo (lebih rapi untuk update):**
  1. Dari Cloud Shell: clone repo public `velafood/adsterra` (tidak perlu login/PAT).
  2. Setelah server jadi, dari Cloud Shell:
     ```bash
     ssh -i ~/.ssh/adsterra_vps -o IdentitiesOnly=yes root@<IP_VPS>
     git clone https://github.com/velafood/adsterra.git /root/adsterra
     cd /root/adsterra && bash deploy/setup-vps.sh
     ```
  Setelah bootstrap selesai, dari Cloud Shell Anda bisa login sebagai user aplikasi: `ssh -i ~/.ssh/adsterra_vps -o IdentitiesOnly=yes adsterra@<IP_VPS>`, lalu lanjut ke bagian 4–7 (edit `.env`, start service, verifikasi).

### 12c. Buka dashboard dari tablet (tanpa laptop)

**Cara A — Cloud Shell Web Preview (paling mudah, tanpa install aplikasi):**

1. Di terminal Cloud Shell jalankan SSH tunnel (biarkan terminal ini terbuka):
   ```bash
   ssh -i ~/.ssh/adsterra_vps -o IdentitiesOnly=yes -N -L 8787:127.0.0.1:8787 adsterra@<IP_VPS>
   ```
2. Klik tombol **Web Preview** (ikon monitor/eye di toolbar kanan atas Cloud Shell) → **Change port** → isi `8787` → **Preview on port 8787**.
3. Tab baru terbuka (URL `https://8787-cs-....cloudshell.dev`, hanya bisa diakses dengan akun Google Anda) → dashboard tampil di Chrome tablet (login Basic Auth `DASHBOARD_USER`/`DASHBOARD_PASSWORD` bila diisi).
4. Tutup/hentikan tunnel dengan `Ctrl+C` di terminal bila selesai; Web Preview hanya hidup selama sesi Cloud Shell aktif.

**Cara B — Termux (tunnel langsung ke 127.0.0.1 tablet):**

1. Install **Termux** (disarankan dari F-Droid), lalu `pkg update && pkg install openssh`.
2. Buat key di Termux (`ssh-keygen -t ed25519 -f ~/.ssh/adsterra_vps`) dan tambahkan `.pub` ke Vultr seperti langkah 12a.
3. Jalankan:
   ```bash
   ssh -i ~/.ssh/adsterra_vps -o IdentitiesOnly=yes -N -L 8787:127.0.0.1:8787 adsterra@<IP_VPS>
   ```
   lalu buka `http://127.0.0.1:8787` di Chrome tablet. Aktifkan **wake lock** di Termux dan matikan optimasi baterai untuk Termux agar tunnel tidak dibunuh Android.

**Cara C — Publik via domain + Caddy (opsional):** ikuti bagian 6 (Caddyfile + `DASHBOARD_USER/PASSWORD`) supaya dashboard bisa dibuka dari browser mana pun dengan HTTPS + Basic Auth.

### 12d. Catatan penting Cloud Shell

- **IP Cloud Shell berubah** setiap sesi → jangan whitelist IP Cloud Shell di firewall Vultr; biarkan UFW (script setup) mengizinkan SSH dari mana saja + SSH key + fail2ban.
- Sesi Cloud Shell berakhir setelah ±20 menit idle (maks. ±12 jam) dan VM di-reset; **home directory tetap tersimpan** (SSH key aman). Saat menjalankan `setup-vps.sh`/`npm ci`, jangan biarkan tab Chrome di-suspend; jika perlu pakai `tmux new -s setup` di Cloud Shell dan kembali dengan `tmux attach -t setup`.
- Jika Cloud Shell menolak karena kuota/region, alternatif di tablet: **Termux** untuk SSH/rsync/scp (bisa juga menjalankan semua perintah SSH), atau aplikasi SSH Android seperti ConnectBot/Termius.
- Untuk upload arsip proyek dari workspace ini ke tablet: unduh `data/adsterra-automation.tar.gz` (185 KB) lewat antarmuka file OpenCode/workspace, lalu upload ke Cloud Shell.
