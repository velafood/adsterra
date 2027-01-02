# Kontrak Site Factory & Auto-Inject Kode Iklan (untuk AI Agent)

Dokumen ini menjelaskan cara kerja Phase 2: bagaimana situs statis dibuat, bagaimana kode iklan Adsterra di-inject tanpa pernah ditulis AI agent, dan bagaimana deploy diverifikasi.

## Ringkasan keputusan

**Static site monorepo internal (generator TypeScript tanpa framework berat) + Markdown content + ad slot markers + registry snippet terpisah + verifikasi Chromium (playwright-core) + deploy Cloudflare Pages via GitHub Actions.**

Kenapa bukan Astro di iterasi ini:
- Generator internal hanya butuh Node + TypeScript yang sudah dipakai proyek → **nol dependency tambahan besar**, build cepat & deterministik.
- Kontrak untuk AI agent lebih sederhana: hanya `site.config.json` + file Markdown; agent tidak perlu memahami framework/komponen.
- Injector iklan berbasis marker HTML (`<!-- ad-slot:<nama> -->`) bersifat **framework-agnostic**; jika nanti ingin memakai Astro/Next/Hugo, output HTML-nya bisa di-inject dengan mekanisme yang sama.

## Struktur folder

```
sites/
  example-tech.com/                 # status: active (contoh dengan iklan fixture)
    site.config.json
    content/
      about.md                      # opsional
      privacy.md                    # opsional -> halaman /privacy/
      posts/
        otomasi-publisher-dengan-ai-agent.md
        ...
  example-life.com/                 # status: pending_approval (tanpa iklan)
    site.config.json
    content/posts/*.md

ads/registry/adsterra/              # HANYA diubah manusia
  34895644.html                     # <placementId>.html = snippet asli dari dashboard
  34845646.html
  ...
  README.md

dist-sites/                         # output build (gitignored)
  example-tech.com/
    index.html
    posts/<slug>/index.html
    about/index.html
    styles.css
    robots.txt
    sitemap.xml
    feed.xml                        # Atom feed artikel non-draft
    manifest.json                   # halaman + expected placements (untuk verifikasi)
    privacy/index.html              # opsional bila content/privacy.md ada
```

## `site.config.json` — kontrak untuk AI agent

```json
{
  "domain": "example-tech.com",
  "status": "active",
  "title": "Example Tech",
  "description": "Catatan praktis tentang otomasi, AI agent, dan monetisasi konten yang etis.",
  "language": "id",
  "category": "Technology",
  "deployUrl": "https://example-tech.com",
  "adsterra": {
    "domainId": 11104450,
    "placements": {
      "header-banner": { "placementId": 34854561, "format": "native-banner" },
      "in-article": { "placementId": 34845646, "format": "social-bar" },
      "popunder": { "placementId": 34895644, "format": "popunder" }
    }
  },
  "slots": {
    "header-banner": { "enabled": true },
    "in-article": { "enabled": true },
    "sidebar": { "enabled": false },
    "popunder": { "enabled": true },
    "social-bar": { "enabled": false }
  }
}
```

- `status`: `pending_approval` | `active` | `paused`.
- `demo` (opsional, boolean): menandai situs contoh/fixture. Tidak memengaruhi build/deploy, tetapi dashboard dengan transport `live` menyembunyikan folder `demo: true` dari `/sites` dan `/readiness` agar data demo tidak tercampur dengan akun Adsterra asli. `sites/example-tech.com` dan `sites/example-life.com` memakai flag ini.
- `deployUrl` (opsional): URL publik situs; dipakai untuk canonical/sitemap dan verifikasi remote oleh worker.
- `adsterra.domainId`: ID domain dari dashboard Adsterra (wajib saat `active`).
- Slot yang diizinkan (whitelist): `header-banner`, `in-article`, `sidebar`, `popunder`, `social-bar`.
- `adsterra.placements[slot].placementId`: ID placement Adsterra (snippet ada di registry dengan nama `<placementId>.html`).

### Siklus status
1. **`pending_approval`** — dibuat agent/manusia. Build tetap jalan, tetapi **nol iklan** (marker dihapus). `domainId`/`placementId` boleh `null`.
2. **Manusia** mendaftarkan domain di Adsterra → tunggu approval → buat ad unit → salin snippet ke `ads/registry/adsterra/<placementId>.html` → jalankan:
   ```bash
   npx tsx src/cli.ts site activate example-tech.com \
     --domain-id 11104450 \
     --placement header-banner=34854561 \
     --placement in-article=34845646 \
     --placement popunder=34895644
   ```
   `site activate` memvalidasi ulang; jika ada error, file **tidak ditulis**.
3. **`active`** — `site build` meng-inject snippet ke slot yang di-enable; verifikasi memastikan semua expected placement muncul di setiap halaman.
4. **`paused`** — `site deactivate <domain>`; build berikutnya menghapus semua iklan (placement ID tetap tersimpan).

## Aturan validasi (ditegakkan `site validate` & `site build`)

Error (menggagalkan validasi/build):
- `domain` tidak valid / duplikat antar folder situs; status tidak dikenal; schema salah (Zod).
- `active` tanpa `adsterra.domainId`.
- Slot di-enable tetapi `placementId` kosong (`missing_placement`).
- Snippet tidak ada di registry (`snippet_missing`) atau tidak valid — harus non-empty dan mengandung `<script>` (`snippet_invalid`).
- `placementId` sama dipakai lebih dari satu slot (`duplicate_placement`).
- Slot tidak dikenal (`unknown_slot`).
- Konten tidak valid: frontmatter wajib `title`, `description`, `date: YYYY-MM-DD`; `draft` boolean; `tags` array atau dipisah koma (`content_invalid`).
- Situs `active` tanpa minimal 1 artikel non-draft (`no_content`).

Warning (tidak menggagalkan):
- Slot nonaktif tetapi punya placementId; pending yang sudah mengisi placementId tapi snippet belum ada; belum ada slot enabled; pending tanpa artikel.

## Konten Markdown (`content/`)

- Artikel: `content/posts/<slug>.md`; slug = nama file. Draft (`draft: true`) tidak di-build.
- Halaman tentang (opsional): `content/about.md` → `/about/`.
- Halaman kebijakan privasi (opsional): `content/privacy.md` → `/privacy/` (frontmatter wajib `title`, `description`).
- Frontmatter didukung: string berkutip, array `[a, b]`, boolean, komentar `#`.
- Markdown yang didukung: heading `#..######`, paragraf, **tebal**, *miring*, `inline code`, link (`http(s)`, `mailto`, `/`, `#`; `javascript:` ditolak), unordered/ordered list, blockquote, fenced code block, horizontal rule. HTML mentah di-escape.

## Build & injector

`site build` (atau fungsi `buildAllSites`) melakukan:
1. Validasi semua situs terpilih; error dikumpulkan dan build dibatalkan **sebelum** menulis output.
2. Generate HTML statis: `/` (daftar artikel), `/posts/<slug>/` (artikel; marker `in-article` disisipkan setelah paragraf pertama), `/about/` (jika ada), `/privacy/` (jika `content/privacy.md` ada), `styles.css`, `robots.txt`, `sitemap.xml`, `feed.xml` (Atom), `manifest.json`.
   - Setiap halaman memuat canonical, OpenGraph/Twitter Card, dan link alternate Atom feed; halaman artikel memuat `og:type=article`, `article:published_time`, `article:tag`, dan JSON-LD `Article` (di-escape aman untuk `<script>`).
3. Layout menaruh marker untuk slot enabled: `header-banner` setelah header, `sidebar` di aside, `popunder` & `social-bar` sebelum `</body>`.
4. `injectAds()` mengganti tiap marker:
   - Jika `status === "active"` && placement valid && snippet registry ada:
     ```html
     <div class="ad-slot" data-ad-slot="in-article" data-placement-id="34845646">
     <!-- snippet asli dari registry -->
     </div>
     ```
   - Selain itu: marker dihapus (nol kode iklan).
5. Build bersifat idempotent & membersihkan output lama; untuk situs `active` build gagal bila ada slot enabled yang tidak berhasil di-inject (`slot_not_injected`).
6. CLI `site build` juga me-refresh mirror registry ke tabel `ad_code_registry` (placement_id, path, sha256, ukuran, waktu sync).

`manifest.json` berisi `{ domain, status, builtAt, pages: [{ path, title, expectedPlacements: [{slot, placementId}] }], placements: [...] }` — dipakai oleh verifikasi dan dibaca dashboard `/readiness` sebagai status build (ada/belum, waktu build, jumlah halaman, status situs).

### Scaffold situs baru

```bash
npx tsx src/cli.ts site new contoh-situs.com --title "Contoh Situs" --category Lifestyle
```

Membuat `sites/contoh-situs.com/site.config.json` berstatus `pending_approval` (`demo: false`, `domainId: null`, `placementId: null`) dan `content/posts/artikel-perdana.md` berstatus draft. Perintah ini tidak menulis snippet, tidak mengisi ID Adsterra, dan tidak mengaktifkan situs.

## Verifikasi deploy

```bash
npx tsx src/cli.ts site verify --local            # verifikasi hasil build lokal (static server 127.0.0.1)
npx tsx src/cli.ts site verify --site example-tech.com   # verifikasi URL live (wajib deployUrl)
npx tsx src/cli.ts site verify --local --notify   # + alert Telegram/console bila gagal
npx tsx src/cli.ts site history                   # riwayat di tabel deployments
```

Cara kerja (`verifyDeployments` + `verifySiteWithLoader`):
- Membaca `dist-sites/<domain>/manifest.json`; jika tidak ada → gagal `manifest_missing`.
- Halaman diverifikasi paralel per situs sesuai `VERIFY_CONCURRENCY` (default 3; CLI `--concurrency N`; maks. 16).
- Untuk setiap halaman: buka dengan `PageLoader` (Playwright/Chromium via `playwright-core`), tunggu `domcontentloaded` + settle 150 ms (tidak menunggu script iklan lambat), ambil semua elemen `[data-ad-slot][data-placement-id]` dari DOM.
- Gagal bila: HTTP status bukan 2xx/3xx (`http_status:...`), halaman gagal dimuat (`load_failed:...`), atau ada expected placement yang tidak ditemukan (`slot_missing:<slot>:<placementId>`).
- `consoleErrors` & `failedRequests` disimpan sebagai diagnostik di `deployments.details_json` (tidak menggagalkan selama slot lengkap).
- Setiap run dicatat ke tabel `deployments` (`status`, `pages_checked`, `placements_expected`, `placements_found`, `issues_json`, `details_json`).
- Worker job `verify-sites` (harian 00:45 UTC) memverifikasi semua situs aktif yang punya `deployUrl`; kegagalan memicu alert `critical` dengan dedupe per situs per hari (`deploy_verification_failed:<domain>:<date>`).
- Browser: `playwright-core@1.64.0`; executable dicari dari `PLAYWRIGHT_CHROMIUM_EXECUTABLE`, cache `~/.cache/ms-playwright/chromium-*`, atau path sistem. Tidak ada unduhan browser saat runtime; jika browser tidak ada, verifikasi error dengan pesan jelas.

## Kontrak kerja AI agent (guardrails)

Agent **boleh**:
- Membuat folder `sites/<domain>/`, menulis `site.config.json` dengan `status: "pending_approval"` dan `placementId: null`.
- Menulis artikel asli non-draft di `content/posts/*.md` sesuai frontmatter (title, description, date, tags, draft opsional) dan `content/about.md`.
- Menjalankan `site validate` dan `site build` untuk memastikan situsnya valid & ter-build.

Agent **tidak boleh / tidak perlu**:
- Menulis, menyalin, atau mengubah file di `ads/registry/adsterra/` (hanya manusia yang menyalin snippet dari dashboard Adsterra).
- Mengubah `status` menjadi `active`, mengisi `domainId`/`placementId`, atau mendaftarkan akun/domain di Adsterra (langkah manusia + approval).
- Membuat halaman kosong/under construction, spam, cloaking, iframe, iklan tersembunyi, atau konten yang dilarang aturan Adsterra.
- Menghasilkan traffic/klik/impression otomatis dengan cara apa pun.

`site activate` adalah satu-satunya jalur yang mengubah status menjadi `active`, dan hanya bisa berhasil bila semua syarat (domainId, placement tiap slot enabled, snippet registry valid, minimal 1 artikel) terpenuhi.

## Kebutuhan Adsterra yang relevan (dari dokumentasi resmi)

- Website ditambahkan dengan **domain saja** (tanpa subdomain terpisah), pilih kategori, boleh aktifkan Adult ads, pilih ad units.
- Review/approval manual oleh tim Adsterra (biasanya beberapa menit; update via email).
- Snippet iklan baru tersedia di dashboard **setelah website di-approve**.
- Website tidak bisa dihapus dari akun, hanya di-hide.
- Konten tidak boleh: under construction / audiens sangat terbatas, melanggar hak cipta, konten tidak pantas, barang/jasa ilegal (judi ilegal, ponzi, narkoba, senjata, dll).
- Traffic tidak boleh: bot, proxy/VPN/Tor, insentif, iframe, fraudulent.

## CI/CD — GitHub Actions + Cloudflare Pages

Workflow `deploy-sites.yml` **saat ini hanya manual (`workflow_dispatch`)**; auto-deploy on push dinonaktifkan sementara karena `CLOUDFLARE_API_TOKEN` belum punya izin Cloudflare Pages:Edit dan situs di repo masih contoh/demo. Jalankan lewat tab Actions → *Run workflow*.

Langkah workflow:
1. `npm ci`
2. `npx tsx src/cli.ts site validate`
3. `npx tsx src/cli.ts site build`
4. Untuk setiap `dist-sites/*/` yang berisi `index.html`: `npx wrangler@4 pages deploy <dir> --project-name=<domain-dengan-titik-jadi-dash> --branch=main`.

Persiapan sekali saja:
- Buat Cloudflare Pages project per domain (atau biarkan wrangler membuatnya), lalu set custom domain.
- Tambahkan secrets GitHub: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`.
- Isi `deployUrl` di `site.config.json` agar `site verify` / worker `verify-sites` bisa memeriksa URL live.

## Panduan manusia: mengaktifkan situs baru di produksi

1. Review konten agent (`site validate`, `site build --site <domain>`, cek hasil di `dist-sites/<domain>/`).
2. Daftarkan domain di dashboard Adsterra → tunggu approval.
3. Buat ad unit di Adsterra → salin snippet ke `ads/registry/adsterra/<placementId>.html` (ganti fixture bila ada).
4. `site activate <domain> --domain-id <id> --placement <slot>=<placementId> ...` (tambahkan `deployUrl` manual di `site.config.json` bila perlu).
5. Commit & push, lalu jalankan manual workflow `Validate, build & deploy sites` (Actions → Run workflow) setelah secret Cloudflare Pages valid.
6. Verifikasi: `site verify --site <domain> --notify` atau tunggu worker job harian `verify-sites`; cek `site history`.
