# Akses Dashboard Adsterra via Tailscale Serve

Dokumen ini mencatat cara mengakses dashboard Adsterra di VPS Contabo lewat **Tailscale Serve** dan membagikannya ke **2 teman** (total 3 user termasuk pemilik).

## Status saat ini (2 Jan 2027)

- Mesin Tailscale: `ruang-vps` (tailnet `tail3da299.ts.net`)
- Tailscale client: v1.104.6; `tailscaled` **active & enabled**
- MagicDNS **enabled tailnet-wide** (`suffix = tail3da299.ts.net`); sertifikat HTTPS Let's Encrypt valid untuk `ruang-vps.tail3da299.ts.net`
- Dashboard VPS: `adsterra-dashboard.service`, bind `127.0.0.1:8787`, Basic Auth aktif
- Mapping Tailscale Serve yang sudah dibuat:

```text
https://ruang-vps.tail3da299.ts.net:8446/
|-- proxy http://127.0.0.1:8787
```

URL dashboard (khusus perangkat yang terhubung ke tailnet / menerima share node):

**https://ruang-vps.tail3da299.ts.net:8446/**

Catatan: port 443, 5173, 8088, 8443, 8444, 8445 sudah dipakai service Tailscale Serve lain di VPS yang sama. **Jangan mengubah/menghapus mapping tersebut.** Dashboard memakai port **8446**.

## Perintah operasional di VPS

SSH sebagai root ke VPS, lalu:

```bash
# Melihat semua mapping Serve yang aktif
tailscale serve status

# Memastikan mapping dashboard ada (kalau belum)
tailscale serve --bg --https=8446 http://127.0.0.1:8787

# Mematikan khusus dashboard (jika perlu)
tailscale serve --https=8446 off
```

`--bg` membuat mapping tetap jalan di background dan aktif kembali setelah reboot. Jangan menjalankan `tailscale serve reset` karena akan menghapus semua mapping service lain di mesin ini.

## Akses dari Android pemilik

Pemilik memakai akun Tailscale yang sama (`bee7rafiud@`), jadi tidak perlu share node:

1. Install aplikasi **Tailscale** dari Play Store, login akun yang sama, aktifkan VPN toggle.
2. Buka Chrome ke **https://ruang-vps.tail3da299.ts.net:8446/**
3. Login di halaman `/login` dengan username, password, dan **kode 6 digit Google Authenticator** (atau Basic Auth selama MFA belum diaktifkan).
4. Jika nama `.ts.net` tidak resolve: aktifkan **Use Tailscale DNS/MagicDNS** di aplikasi Tailscale Android. Jangan memakai Tailscale bersamaan dengan VPN lain di Android.

Catatan: `tailscale serve status` di VPS membuktikan mapping 8446 → 8787 aktif; request tanpa auth mendapat redirect `/login` (MFA) atau HTTP 401 (Basic Auth), tanda proxy bekerja. Jangan menjalankan `tailscale serve reset`.

## Berbagi akses ke 3 user total (Anda + 2 teman)

Paket **Tailscale Personal gratis** mendukung sampai **6 user**, jadi 3 user termasuk pemilik masih aman. Tailscale Serve bersifat **tailnet-only** — user shared tidak bisa membuka URL tanpa Tailscale.

### Masing-masing memakai akun Tailscale sendiri: share node `ruang-vps`

1. Buka https://console.tailscale.com/admin/machines
2. Cari mesin **`ruang-vps`** → klik **Share**
3. Buat **single-use invite link terpisah** untuk masing-masing dari 2 teman (jangan pakai satu link untuk keduanya). Link yang tidak dipakai kedaluwarsa setelah 30 hari.
4. Kirim masing-masing link ke teman yang bersangkutan.
5. Di perangkat teman:
   - Install aplikasi Tailscale (Android/iOS/Windows/macOS/Linux) dan login dengan **akun Tailscale masing-masing** (gratis).
   - Buka link undangan dan terima share node `ruang-vps`.
   - Pastikan Tailscale aktif, lalu buka:
     **https://ruang-vps.tail3da299.ts.net:8446/**
   - Login dengan **kredensial dashboard masing-masing** + kode Google Authenticator saat MFA aktif.
6. Di sisi Anda, `.env` sudah memiliki baris kosong `DASHBOARD_USERS=`, `DASHBOARD_TOTP_SECRETS=`, dan `DASHBOARD_SESSION_SECRET=`. Isi:
   - 3 akun: `DASHBOARD_USERS=owner:passwordOwner,rekan1:passwordRekan1,rekan2:passwordRekan2`
   - 3 secret TOTP (username harus sama persis):
     ```bash
     npx tsx src/cli.ts totp generate owner
     npx tsx src/cli.ts totp generate rekan1
     npx tsx src/cli.ts totp generate rekan2
     ```
     gabungkan hasilnya: `DASHBOARD_TOTP_SECRETS=owner:BASE32_OWNER,rekan1:BASE32_REKAN1,rekan2:BASE32_REKAN2`
     lalu masukkan secret masing-masing ke Google Authenticator (scan QR dari otpauth URI atau ketik manual).
   - kunci sesi: `DASHBOARD_SESSION_SECRET=<hasil openssl rand -hex 32>`
   - Restart: `sudo systemctl restart adsterra-dashboard`.
   - `DASHBOARD_USERS` meng-override `DASHBOARD_USER`/`DASHBOARD_PASSWORD` lama.
   - Bagikan masing-masing kredensial + secret TOTP lewat jalur pribadi/password manager, jangan commit ke repo/chat.
   - Sesi login berupa cookie HttpOnly (12 jam) tersimpan di `dashboard_sessions`; tersedia tombol/link **Logout** di topbar.
   - Audit login (`auth_events`) dan sesi aktif tampil di `/status` panel **Login & Sesi**.
   - Jika satu user gagal login berulang, rate limit mengunci kombinasi user+klien tersebut saja (user lain tetap bisa masuk).
   - Jika kredensial user bocor: cabut share Tailscale user tersebut, cabut sesi aktifnya:
     ```bash
     npx tsx src/cli.ts sessions revoke <username>
     ```
     lalu hapus entri user dari `DASHBOARD_USERS` **dan** `DASHBOARD_TOTP_SECRETS`, ganti password/secret TOTP bila perlu, dan restart service. Sesi lama otomatis tidak valid karena user/session sudah tidak ada.
   - Setelah diisi, verifikasi service `active` dan login dari browser Android masing-masing.

Dengan node sharing, teman hanya menerima akses ke mesin `ruang-vps`, bukan seluruh perangkat di tailnet Anda. Shared node juga default-nya quarantined (tidak bisa memulai koneksi keluar).

### Alternatif: invite ke tailnet

Bisa juga mengundang teman menjadi user di tailnet Anda lewat Admin Console → Users. Dengan 3 user total masih di bawah batas 6 user, tetapi mereka bisa melihat perangkat lain sesuai ACL. Untuk tamu yang hanya perlu dashboard, **node sharing lebih aman**.

## Penting: batasi ACL ke port 8446 saja

Di mesin `ruang-vps` ada service lain di port Serve `443`, `5173`, `8088`, `8443`, `8444`, `8445`. Karena node sharing memberi akses ke mesin `ruang-vps`, pastikan Access Controls di Tailscale membatasi user shared hanya ke port dashboard:

```json
{
  "grants": [
    {
      "src": ["autogroup:shared"],
      "dst": ["*"],
      "ip": ["8446"]
    }
  ]
}
```

Periksa juga agar tidak ada rule allow-all (`src: ["*"]`, `dst: ["*"]`, `ip: ["*"]`) yang memberi user shared akses ke semua port. Policy final bergantung aturan tailnet yang sudah ada; uji dengan akun teman setelah share.

## Mencabut akses

- Admin Console → **Machines** → `ruang-vps` → **Share** → hapus/revoke invite atau user yang sudah menerima share.
- Untuk menonaktifkan dashboard dari Tailscale tanpa mencabut service lain:

```bash
tailscale serve --https=8446 off
```

## Verifikasi

Dari perangkat yang sudah terhubung ke tailnet / menerima share:

1. Buka `https://ruang-vps.tail3da299.ts.net:8446/`
2. Login Basic Auth dashboard
3. Pastikan `https://ruang-vps.tail3da299.ts.net:8446/api/health` merespons JSON `{"ok":true,...}` setelah login

Cek dari VPS:

```bash
systemctl is-active adsterra-dashboard
tailscale serve status
```

## Catatan keamanan

- Tailscale Serve tidak membuka dashboard ke internet publik; hanya perangkat di tailnet atau penerima share node yang bisa mengakses.
- Basic Auth dashboard tetap aktif — jangan pernah menonaktifkannya saat dashboard di-share.
- Jangan menaruh `DASHBOARD_PASSWORD`, token, atau private key di dokumen/repo.
- **Tailscale Funnel tidak dipakai** karena membuka layanan ke internet publik tanpa identitas Tailscale; jika suatu saat dibutuhkan, tinjau ulang ACL/port (Funnel hanya port 443/8443/10000 dan beberapa sudah dipakai service lain) serta pastikan Basic Auth tetap kuat.
