# Oracle Cloud Always Free — Bot Retry `VM.Standard.A1.Flex` (Region Batam)

Oracle tidak punya API publik untuk mengecek "slot kosong"; satu-satunya cara adalah **mencoba launch instance** dan melihat apakah kena `OutOfHostCapacity`. Karena di region **Batam** hanya shape **`VM.Standard.A1.Flex`** yang eligible Always Free, repo ini menyediakan bot retry yang jalan di **GitHub Actions** (gratis, tanpa VPS) yang dipicu **cron-job.org** tiap 5 menit via `workflow_dispatch` (scheduler `on: schedule` GitHub sedang di-throttle menjadi ±2–3 run/hari untuk repo public sejak akhir Agustus 2026):

- `scripts/oracle-grab.mjs` — **dipakai workflow GitHub Actions**: memanggil OCI REST API langsung dari Node (built-in `fetch` + tanda tangan RSA-SHA256, tanpa install OCI CLI/Python), mencoba `VM.Standard.A1.Flex` `1 OCPU/6 GB` lalu `2 OCPU/12 GB` di semua Availability Domain × Fault Domain (FD-1/2/3), otomatis berhenti bila instance `adsterra-a1-*` sudah ada, kirim notifikasi Telegram saat berhasil. Fault domain dicari otomatis (fallback tanpa FD bila gagal); bisa dioverride dengan `OCI_FAULT_DOMAINS` atau dimatikan dengan `OCI_TRY_FAULT_DOMAINS=0`. Satu run selesai < 1 menit sehingga hemat kuota Actions.
- `.github/workflows/oracle-grab.yml` — menjalankan `node scripts/oracle-grab.mjs`; pemicu utama adalah **cron-job.org** yang memanggil API GitHub `workflow_dispatch` tiap 5 menit, ditambah tombol **Run workflow** manual. Workflow juga punya `schedule` cadangan `17 */6 * * *` (4×/hari) supaya tetap ada percobaan jika cron-job.org/token bermasalah; jangan dikembalikan ke `*/5` karena bisa double-trigger bila throttle GitHub pulih. Tanpa langkah install OCI CLI/Python sehingga job selesai cepat ±10–20 detik. Default **1 percobaan launch per run** dan kandidat dirotasi otomatis via `GITHUB_RUN_NUMBER` (6 kombinasi → tiap kombinasi dicoba tiap ±30 menit) karena OCI membatasi laju `LaunchInstance` per tenant (HTTP 429 "Too many requests for the tenant" bila dipanggil beruntun). Jika kena 429, run langsung berhenti (tidak hammering). Repo ini **public**, sehingga pemakaian standard runner GitHub Actions gratis (tidak memakai kuota 2.000 menit/bulan repo private).
- `scripts/oracle-grab.sh` — versi shell untuk dijalankan manual di Cloud Shell/VM yang sudah punya OCI CLI (`oci`); memakai `--no-retry` + timeout pendek agar setiap percobaan cepat (OCI SDK default me-retry error 5xx "Out of host capacity" hingga ±100 detik per panggilan!).

> Batas Always Free 2026: total ARM **2 OCPU / 12 GB RAM**, **200 GB** block storage (termasuk boot volume), hanya di home region (Batam). Bot memakai boot volume 50 GB.

## 1. Siapkan API key Oracle (sekali saja)

1. Login ke OCI Console → klik ikon **profil** (kanan atas) → **My profile** → **API keys** → **Add API key** → **Generate API key pair** → **Download private key** (file `.pem`), lalu klik **Add**.
2. Setelah ditambahkan, console menampilkan **configuration file preview** — catat:
   - `user` → **OCI_USER_OCID** (`ocid1.user...`)
   - `fingerprint` → **OCI_FINGERPRINT** (`aa:bb:...`)
   - `tenancy` → **OCI_TENANCY_OCID** (`ocid1.tenancy...`)
   - `region` → **OCI_REGION** (salin persis identifier region Batam dari preview ini)
3. Simpan file private key `.pem` (jangan pernah dibagikan/di-commit).

## 2. Kumpulkan OCID lain

| Nilai | Cara mengambil |
|---|---|
| **OCI_COMPARTMENT_ID** | Opsional — boleh diisi **tenancy OCID** (nilai `tenancy=...` dari config preview API key; = root compartment). Jika dibiarkan kosong di GitHub Secrets, workflow otomatis memakai `OCI_TENANCY_OCID`. Kalau mau compartment khusus: Identity & Security → Compartments → pilih compartment → copy OCID. |
| **OCI_SUBNET_ID** | Pastikan region kanan atas = **Indonesia North (Batam)** → Networking → Virtual Cloud Networks → pilih VCN (atau buat dulu via VCN Wizard "Create VCN with Internet Connectivity" → public subnet) → klik subnet publik → copy **OCID** (`ocid1.subnet.oc1.ap-batam-1....`) |
| **OCI_IMAGE_ID** (opsional) | Compute → Images → cari **Canonical Ubuntu 24.04** yang mendukung shape `VM.Standard.A1.Flex` (aarch64) → copy OCID. Jika dikosongkan, script mencoba menemukan otomatis lewat OCI CLI |
| **OCI_SSH_PUBLIC_KEY** | Isi file `~/.ssh/adsterra_vps.pub` (public key yang juga dipakai untuk login SSH) |

## 3. Tambahkan GitHub Secrets

Di repo GitHub: **Settings → Secrets and variables → Actions → New repository secret**. Atau dari Cloud Shell memakai `gh` CLI:

```bash
gh secret set OCI_USER_OCID --body "ocid1.user...."
gh secret set OCI_FINGERPRINT --body "aa:bb:cc:..."
gh secret set OCI_TENANCY_OCID --body "ocid1.tenancy...."
gh secret set OCI_REGION --body "REGION_ID_BATAM_DARI_PREVIEW"
gh secret set OCI_CLI_PRIVATE_KEY < ~/oci_api_key.pem
gh secret set OCI_COMPARTMENT_ID --body "ocid1.compartment...."
gh secret set OCI_SUBNET_ID --body "ocid1.subnet...."
gh secret set OCI_IMAGE_ID --body "ocid1.image...."            # opsional
gh secret set OCI_SSH_PUBLIC_KEY < ~/.ssh/adsterra_vps.pub
gh secret set TELEGRAM_BOT_TOKEN --body "123:ABC..."
gh secret set TELEGRAM_CHAT_ID --body "123456789"
```

Opsional (Settings → Secrets and variables → Actions → **Variables**):
- `OCI_SHAPE_CONFIGS` = `1:6,2:12` (default; kandidat `ocpus:memoryGBs` — 1 OCPU/6 GB lebih besar peluangnya daripada langsung 2/12)
- `OCI_BOOT_VOLUME_GB` = `50` (jangan melebihi agar total storage tetap ≤200 GB)
- `OCI_TRY_FAULT_DOMAINS` = `1` (default; coba tiap Fault Domain), `OCI_FAULT_DOMAINS` = kosong (override manual, mis. `FAULT-DOMAIN-1,FAULT-DOMAIN-2,FAULT-DOMAIN-3`)

## 4. Jalankan bot

1. Tab **Actions** → pilih **Oracle Always Free A1 capacity grabber** → **Run workflow** untuk tes manual.
2. Lihat log step *Try to launch VM.Standard.A1.Flex*: akan ada baris `Percobaan: VM.Standard.A1.Flex <ocpus> OCPU/<mem> GB di <AD> / <FD>` dan `penuh (Out of host capacity)` bila slot belum ada. Default-nya 1 percobaan per run (kandidat dirotasi otomatis); set variable `OCI_ATTEMPTS_PER_RUN` (mis. `6`) bila ingin mencoba semua kombinasi dalam satu run.
3. Setelah itu cron-job.org memicu workflow tiap ±5 menit lewat `workflow_dispatch` (tidak terpengaruh throttle/auto-disable `schedule` GitHub). Blok `schedule` cadangan `17 */6 * * *` juga tetap ada; workflow terjadwal GitHub bisa dinonaktifkan setelah 60 hari tanpa aktivitas repo, tetapi pemicu cron-job.org tetap jalan.
4. Kalau dapat slot:
   - Script mencetak instance OCID dan mengirim pesan **Telegram** `✅ Oracle A1 slot didapat! ...`.
   - Run berikutnya melihat instance `adsterra-a1-*` sudah ada → langsung selesai (tidak membuat instance kedua).

> Jika log menampilkan `HARD ERROR` (auth gagal, image tidak ketemu, subnet salah, limit exceeded), script mengirim Telegram `❌ Oracle grabber error` dan step workflow ditandai gagal (tetapi workflow memakai `continue-on-error` agar tidak spam email). Perbaiki secret lalu jalankan manual lagi.

## 5. Setelah instance dapat

1. Ambil IP publik: OCI Console → Compute → Instances → instance `adsterra-a1-*` → **Public IP**, atau lewat Cloud Shell:
   ```bash
   oci compute instance list-vnics --instance-id <INSTANCE_OCID> --query 'data[0]."public-ip"' --raw-output
   ```
2. SSH (user default image Ubuntu Oracle adalah `ubuntu`):
   ```bash
   ssh -i ~/.ssh/adsterra_vps -o IdentitiesOnly=yes ubuntu@<IP_PUBLIK>
   ```
3. Taruh kode proyek (dari Cloud Shell): salin arsip `adsterra-automation.tar.gz` atau clone GitHub ke `/home/ubuntu/adsterra`:
   ```bash
   scp -i ~/.ssh/adsterra_vps -o IdentitiesOnly=yes ~/adsterra-automation.tar.gz ubuntu@<IP>:/home/ubuntu/
   ssh -i ~/.ssh/adsterra_vps -o IdentitiesOnly=yes ubuntu@<IP>
   mkdir -p /home/ubuntu/adsterra && tar -xzf /home/ubuntu/adsterra-automation.tar.gz -C /home/ubuntu/adsterra
   cd /home/ubuntu/adsterra
   sudo bash deploy/setup-vps.sh
   ```
   `setup-vps.sh` sudah mendukung Oracle: ia menyalin SSH key dari `/home/ubuntu/.ssh/authorized_keys` ke user `adsterra`, memasang Node 26, swap 2 GB, UFW (22/80/443), systemd unit, cron backup, dan mencoba memasang Chromium Playwright.
4. Lanjutkan seperti panduan VPS: edit `/home/adsterra/projects/adsterra/.env` (set `ADSTERRA_TRANSPORT=fixture` dulu, `VERIFY_CONCURRENCY=4` untuk 1 OCPU/6 GB atau `8` untuk 2/12), `sudo systemctl enable --now adsterra-worker adsterra-dashboard`, akses dashboard lewat SSH tunnel + Web Preview Cloud Shell.

### Chromium di ARM64 (A1)

Image Playwright untuk Chromium Linux **arm64** bisa berbeda ketersediaannya tergantung versi. Jika `setup-vps.sh` mencetak `WARNING: instalasi Chromium gagal`, worker + dashboard tetap jalan tetapi job `verify-sites` tidak bisa memakai Chromium. Opsi:
- Coba pasang manual sebagai root: `PLAYWRIGHT_BROWSERS_PATH=/home/adsterra/.cache/ms-playwright npx --yes playwright@1.64.0 install --with-deps chromium` lalu cek error-nya.
- Gunakan Chromium arm64 dari paket distro/sumber lain dan set `PLAYWRIGHT_CHROMIUM_EXECUTABLE=/path/ke/chromium` di `.env`.
- Atau biarkan verifikasi berjalan di GitHub Actions / lokal (mode `--local`) dan nonaktifkan situs ber-`deployUrl` di worker, atau gunakan `VERIFY_CONCURRENCY=1` dengan swap.

## 6. Catatan biaya & keberlanjutan

- **Jangan lewat batas Always Free**: total ARM ≤2 OCPU/12 GB, 2 volume boot ≤200 GB, jangan buat volume/backup ekstra di luar itu (bisa ditagih).
- Oracle dapat **mereklamasi instance Always Free yang idle** (pemakaian CPU rendah dalam jangka panjang). Worker kita ringan; jika ingin aman jangka panjang, pertimbangkan upgrade ke **Pay As You Go** (tetap ada resource Always Free, tetapi butuh kartu kredit terverifikasi) atau jalankan beban ringan rutin. Cek kebijakan terbaru Oracle.
- Jika slot Batam tidak kunjung ada: alternatif gratis tanpa kartu adalah **GitHub Actions** (worker cron + DB di branch `state` + dashboard snapshot Pages), atau **GCP e2-micro** (region US, butuh kartu untuk verifikasi).

## 7. Kuota GitHub Actions

- Repo **public** (seperti `velafood/adsterra` sekarang): menit GitHub Actions untuk standard runner **gratis tanpa batas kuota 2.000 menit/bulan**. Cron-job.org memicu 5 menit = ±288 run/hari, masing-masing ±15–20 detik; aman untuk biaya. Kalau repo diprivatkan, 288 run/hari akan menghabiskan kuota 2.000 menit/bulan akun dalam <1 hari.
- Repo private (paket Free): **2.000 menit/bulan per akun** (dibagi semua repo private), setiap job dibulatkan minimal 1 menit. Kuota ini tetap berlaku untuk repo private lain (mis. `qilat`).
- Konsekuensi repo public: kode, riwayat commit, dan log workflow bisa dilihat siapa saja. Jangan pernah commit `.env`/private key; semua kredensial tetap disimpan di **GitHub Secrets** (nilainya di-mask di log). Workflow di repo ini hanya terpicu oleh `push` (kolaborator), `schedule`, dan `workflow_dispatch` — tidak ada `pull_request_target`, jadi PR dari fork tidak mendapat akses secrets.
- Cek pemakaian Actions: GitHub → Settings → Billing and plans → Actions, atau `GET /users/<user>/settings/billing/usage` (hanya menghitung repo private).

## 8. Riset region (Des 2026) — mana yang lebih berpeluang?

> Kapasitas berubah cepat; ini rangkuman komunitas (Reddit) + daftar resmi AD Oracle, bukan jaminan real-time.

Fakta resmi:
- Home region **tidak bisa diubah** setelah tenancy dibuat; Always Free hanya di home region.
- Region dengan **3 Availability Domain** (lebih banyak kesempatan): `us-ashburn-1`, `us-phoenix-1`, `us-chicago-1`, `eu-frankfurt-1`, `uk-london-1`. Region lain (termasuk `ap-batam-1`, `ap-singapore-1/2`, `ap-mumbai-1`, `ap-tokyo-1`, `ap-osaka-1`, `me-jeddah-1`, `sa-saopaulo-1`) hanya **1 AD**.

Sentimen komunitas 2026 (Reddit r/oraclecloud):
- **Phoenix / Chicago**: paling sering disebut sebagai pilihan terbaik/relatif lebih tersedia ("Phoenix and Chicago are good options", "ORD, PHX, IAD"). Ashburn juga 3 AD tetapi belakangan sering penuh (thread "Ashburn A1.Flex: two months of trying, zero capacity", Des 2026).
- **Frankfurt / London**: 3 AD; ada laporan sukses Frankfurt, tetapi thread "Two weeks, 17000+ A1 launch attempts in eu-frankfurt-1" (Des 2026) menunjukkan kadang kering; London "erratic".
- **Asia (Singapore, Tokyo, Seoul, Mumbai, Hyderabad, Osaka, Sydney)**: padat/ramai; Mumbai kadang berhasil setelah retry; Singapore & Tokyo/Seoul sering gagal. **Batam** (`ap-batam-1`): region baru 1 AD → sangat sulit (thread "Deleted my Always Free A1 instance, now facing Out of Capacity in Batam Region").
- **Jeddah / São Paulo / Madrid / Turin dll.**: sesekali dilaporkan berhasil karena lebih sepi, tetapi 1 AD.
- **PAYG (upgrade Pay As You Go)**: berulang kali dilaporkan membuat A1 langsung tersedia di banyak region ("PAYG, every region has plenty of capacity"); resource Always Free tetap gratis dalam batas, tetapi butuh kartu kredit (hold ±$100 sementara) dan risiko tagihan jika melewati batas — wajib set budget alert.

Sumber: thread Reddit r/oraclecloud `1nmqsqw`, `1qcpyaq`, `1w3n4vz`, `1rbqdkf`, `1xmdp4a`, `1xq5dlz`, `1yokog2`, `1ympmh8`, `1x3e3k4`, `z0t8fa`; daftar region resmi Oracle (`docs.oracle.com/en-us/iaas/Content/General/Concepts/regions.htm`) dan Always Free Resources.
