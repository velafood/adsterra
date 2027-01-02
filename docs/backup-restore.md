# Runbook Backup & Checklist Uji Restore SQLite

Dokumen ini melengkapi bagian backup di [`docs/deploy-vps.md`](deploy-vps.md). **Jangan pernah menyalin atau mencetak isi `.env`, token API, atau private key** saat menjalankan prosedur ini.

## Lokasi & jadwal

- Script: `/usr/local/bin/adsterra-backup-db` (sumber repo: `deploy/backup-db.sh`)
- Verifikasi non-destruktif: `deploy/verify-backup.sh` (default memeriksa backup terbaru di `/home/adsterra/backups`)
- Offsite upload: `deploy/backup-offsite.sh` (Cloudflare R2 via `rclone`; skip aman bila `R2_*` belum diisi)
- Database live: `/home/adsterra/projects/adsterra/data/adsterra.db` (WAL aktif)
- Backup: `/home/adsterra/backups/adsterra-YYYYMMDDTHHMMSSZ.db.gz`
- Sidecar status (dibaca `/status` + `/api/status` dashboard): `last-backup.json`, `last-verify.json`, `last-offsite.json` di `/home/adsterra/backups/`
- Retensi lokal: 14 hari (file lebih lama dihapus otomatis)
- Cron backup: `/etc/cron.d/adsterra-backup`, tiap **03:30 UTC** (10:30 WIB)
- Systemd timer:
  - `adsterra-backup-offsite.timer` — harian **03:45 UTC** (setelah backup)
  - `adsterra-backup-verify.timer` — mingguan Minggu **04:00 UTC** (verifikasi non-destruktif + alert Telegram bila gagal)
- Manual: `sudo -u adsterra /usr/local/bin/adsterra-backup-db`

## Offsite backup ke Cloudflare R2 (opsional)

1. Install `rclone` di VPS (sekali): `sudo apt-get install -y rclone`.
2. Buat API token R2 dengan izin Object Read & Write, lalu isi di `.env` (jangan commit):
   ```bash
   R2_ACCOUNT_ID=...
   R2_ACCESS_KEY_ID=...
   R2_SECRET_ACCESS_KEY=...
   R2_BUCKET=...
   R2_PREFIX=adsterra
   R2_KEEP_DAYS=30
   ```
3. Unit systemd sudah membaca `.env` lewat `EnvironmentFile`; uji manual lewat systemd:
   ```bash
   sudo systemctl start adsterra-backup-offsite.service
   journalctl -u adsterra-backup-offsite -n 30 --no-pager
   ```
   Jika `R2_*` belum diisi, script mencetak `SKIP` dan exit 0; timer tetap aman.
4. Backup diunggah ke `r2:<bucket>/<prefix>/<basename>.db.gz`; objek lebih tua dari `R2_KEEP_DAYS` dihapus otomatis (best-effort).
5. Status upload terakhir muncul di `/status` panel **Backup & Restore**; bila belum ada/lebih dari 26 jam, health dashboard memberi warning `backup_offsite_missing` / `backup_offsite_stale`.

## Verifikasi otomatis singkat

```bash
sudo -u adsterra /home/adsterra/projects/adsterra/deploy/verify-backup.sh
# atau pilih file tertentu:
sudo -u adsterra /home/adsterra/projects/adsterra/deploy/verify-backup.sh /home/adsterra/backups/adsterra-<STAMP>.db.gz
```

Script mengecek `gzip -t`, mengekstrak ke direktori temp (tidak menyentuh DB live), menjalankan `PRAGMA integrity_check`, lalu menampilkan jumlah baris tabel inti. Temp direktori selalu dihapus setelah selesai. Hasilnya ditulis ke `last-verify.json`; bila dijalankan lewat systemd timer dengan `TELEGRAM_BOT_TOKEN`/`TELEGRAM_CHAT_ID` dari `.env`, kegagalan mengirim alert Telegram.

Script memakai `sqlite3 .backup` sehingga aman dijalankan saat worker menulis database (WAL), lalu `gzip -9`.

## Checklist uji restore (non-destruktif, aman dijalankan kapan saja)

Uji restore **tidak perlu menghentikan service** dan tidak menyentuh database live. Jalankan sebagai root, lalu verifikasi file hasil restore di direktori sementara.

- [ ] **1. Pastikan backup terbaru ada dan ukurannya wajar**
  ```bash
  ls -lh /home/adsterra/backups/adsterra-*.db.gz | tail -5
  ```
- [ ] **2. Validasi gzip**
  ```bash
  BACKUP=/home/adsterra/backups/adsterra-<STAMP>.db.gz
  gzip -t "$BACKUP" && echo "gzip OK"
  ```
- [ ] **3. Ekstrak ke direktori sementara (jangan ke data live)**
  ```bash
  TMP="$(mktemp -d /tmp/adsterra-restore-test.XXXXXX)"
  chown adsterra:adsterra "$TMP"
  sudo -u adsterra bash -lc "gunzip -c '$BACKUP' > '$TMP/adsterra.db'"
  ```
- [ ] **4. Cek integritas SQLite**
  ```bash
  sudo -u adsterra sqlite3 "$TMP/adsterra.db" "PRAGMA integrity_check;"
  sudo -u adsterra sqlite3 "$TMP/adsterra.db" "PRAGMA quick_check;"
  ```
  Keduanya harus menghasilkan `ok`.
- [ ] **5. Cek tabel inti & jumlah baris**
  ```bash
  sudo -u adsterra sqlite3 "$TMP/adsterra.db" "
    SELECT 'domains', COUNT(*) FROM domains
    UNION ALL SELECT 'placements', COUNT(*) FROM placements
    UNION ALL SELECT 'smartlinks', COUNT(*) FROM smartlinks
    UNION ALL SELECT 'stats_daily', COUNT(*) FROM stats_daily
    UNION ALL SELECT 'deployments', COUNT(*) FROM deployments
    UNION ALL SELECT 'alerts_sent', COUNT(*) FROM alerts_sent
    UNION ALL SELECT 'job_runs', COUNT(*) FROM job_runs;
  "
  ```
  Bandingkan dengan database live (read-only):
  ```bash
  sudo -u adsterra sqlite3 -readonly /home/adsterra/projects/adsterra/data/adsterra.db "
    SELECT COUNT(*) FROM stats_daily;
  "
  ```
- [ ] **6. Cek setting non-rahasia (tanpa membuka `.env`)**
  ```bash
  sudo -u adsterra sqlite3 "$TMP/adsterra.db" \
    "SELECT key, value FROM kv_store WHERE key IN ('api_token_expires_at','monthly_revenue_target_usd');"
  ```
- [ ] **7. Smoke test dashboard terhadap DB hasil restore (port berbeda, tidak mengganggu service live)**
  ```bash
  sudo -u adsterra bash -lc "cd /home/adsterra/projects/adsterra && \
    set -a && . ./.env && set +a && \
    /home/adsterra/.local/node26/bin/node node_modules/tsx/dist/cli.mjs \
      src/cli.ts dashboard --db '$TMP/adsterra.db' --port 8799"
  ```
  Cek `http://127.0.0.1:8799/api/health` (dengan Basic Auth dari `.env`) lalu hentikan dengan `Ctrl+C`.
  Catatan: menjalankan dashboard butuh `DASHBOARD_USER`/`DASHBOARD_PASSWORD` dari `.env`; jangan mencetak nilainya.
- [ ] **8. Bersihkan file uji**
  ```bash
  rm -rf "$TMP"
  ```

## Prosedur restore penuh (destruktif — hanya saat diperlukan)

> Lakukan di jendela maintenance. Backup dulu database live sebelum menimpa.

1. Buat backup pengaman dari kondisi saat ini:
   ```bash
   sudo -u adsterra /usr/local/bin/adsterra-backup-db
   ```
2. Stop service:
   ```bash
   sudo systemctl stop adsterra-worker adsterra-dashboard
   ```
3. Simpan salinan database lama:
   ```bash
   STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
   sudo cp /home/adsterra/projects/adsterra/data/adsterra.db \
     "/home/adsterra/backups/pre-restore-${STAMP}.db"
   ```
4. Hapus database + file WAL/SHM:
   ```bash
   sudo rm -f /home/adsterra/projects/adsterra/data/adsterra.db \
     /home/adsterra/projects/adsterra/data/adsterra.db-wal \
     /home/adsterra/projects/adsterra/data/adsterra.db-shm
   ```
5. Restore dari backup terpilih:
   ```bash
   sudo -u adsterra bash -lc "gunzip -c /home/adsterra/backups/adsterra-<STAMP>.db.gz > /home/adsterra/projects/adsterra/data/adsterra.db"
   sudo chown adsterra:adsterra /home/adsterra/projects/adsterra/data/adsterra.db
   sudo chmod 600 /home/adsterra/projects/adsterra/data/adsterra.db
   ```
6. Verifikasi integritas sebelum start:
   ```bash
   sudo -u adsterra sqlite3 /home/adsterra/projects/adsterra/data/adsterra.db "PRAGMA integrity_check;"
   ```
7. Start service dan cek:
   ```bash
   sudo systemctl start adsterra-worker adsterra-dashboard
   sudo systemctl is-active adsterra-worker adsterra-dashboard
   journalctl -u adsterra-worker -n 30 --no-pager
   journalctl -u adsterra-dashboard -n 20 --no-pager
   ```
8. Cek dashboard `/status` (health, jumlah baris, job terakhir) dan pastikan worker `sync-stats` berjalan normal.

## Status keputusan & hasil uji restore

- Backup harian sudah aktif dan pernah diuji manual (29 Des 2026).
- **Uji restore penuh ditunda** — jangan menimpa database live tanpa alasan; lakukan hanya di jendela maintenance bila benar-benar diperlukan.
- **2 Jan 2027 — verifikasi non-destruktif dijalankan setelah data live masuk:**
  - Backup manual terbaru: `/home/adsterra/backups/adsterra-20270102T001056Z.db.gz` (13.346 byte / ±16 KB).
  - `gzip -t` OK; `PRAGMA integrity_check` = `ok`.
  - Jumlah baris hasil restore: `domains=1`, `placements=4`, `smartlinks=0`, `stats_daily=2`, `deployments=2`, `alerts_sent=0`, `job_runs=7`, `kv_store=1`.
  - Smoke test dashboard terhadap DB hasil restore di port terpisah (`8799`): `/api/health` → `ok: true`, `domains=1`, `statsRows=2`; `/api/portfolio?days=7` menampilkan `mebeltech.com`.
  - Sidecar `last-backup.json` dan `last-verify.json` sudah ditulis ke `/home/adsterra/backups/`; dashboard `/status` menampilkan panel **Backup & Restore**.
  - Systemd timer `adsterra-backup-verify.timer` (mingguan) dan `adsterra-backup-offsite.timer` (harian) sudah enabled.
  - Offsite R2 belum aktif karena `R2_*` belum diisi; script offsite mencetak `SKIP` dan health dashboard menampilkan warning `backup_offsite_missing` sampai kredensial R2 + `rclone` disiapkan.
