# Adsterra Ad Code Registry (file-based)

Folder ini adalah **satu-satunya sumber kode iklan** yang di-inject ke situs.

- Nama file: `<placementId>.html` (contoh `34895644.html`).
- Isi file: **snippet asli yang disalin persis dari dashboard Adsterra** (placement → Get code).
- Hanya **manusia** yang boleh menambah/mengganti file di folder ini setelah website di-approve Adsterra dan ad unit dibuat.
- AI agent tidak boleh membuat atau mengubah file di folder ini; agent hanya boleh mengisi `placementId` di `site.config.json` lewat langkah aktivasi oleh manusia (`site activate`).
- File `*.html` di sini berisi **contoh fixture** (bukan kode Adsterra asli) agar demo/test berjalan tanpa akun. Ganti dengan snippet asli sebelum produksi.
- Setelah mengganti snippet, jalankan `npx tsx src/cli.ts site build` (mirror registry ke tabel `ad_code_registry` ikut diperbarui).
