/*
 * OPSI PELUNCURAN CHROMIUM UNTUK PLAYWRIGHT (mcp/shared/browser.ts)
 *
 * PERAN FILE
 * Dua fungsi kecil yang menentukan lokasi program Chromium untuk Playwright (pustaka otomasi browser). Di image Docker berbasis Alpine, browser bawaan
 * Playwright tidak bisa jalan (Alpine memakai library C bernama musl), jadi Chromium sistem dipakai lewat env PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH.
 * Di mesin lokal tanpa env itu, opsi kosong dan Playwright memakai browser unduhannya sendiri.
 *
 * POSISI DI ALUR APPLIFY
 * Dipakai oleh dua klien yang butuh browser sungguhan: mcp/linkedin/index.ts (jalur 'browser' yang memakai sesi login) dan mcp/glints/index.ts. Klien lain memakai HTTP biasa dan tidak memerlukan file ini.
 *
 * ANALOGI LARAVEL
 * Mirip helper konfigurasi kecil yang membaca `env()` dan menggabungkannya ke array opsi, seperti `config('browsershot.chrome_path')` pada paket Browsershot (PHP + Chromium).
 *
 * DAFTAR ISI
 * - `chromiumExecutablePath` : membaca path dari env (undefined bila kosong).
 * - `chromiumLaunchOptions` : menggabungkan opsi dasar dengan `executablePath` bila ada.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * - "Kenapa perlu file ini?" Playwright tidak membaca env tersebut sendiri; kode harus mengopernya ke opsi `launch`. Tanpa ini peluncuran browser di Docker Alpine gagal.
 * - "Apa yang terjadi bila env kosong?" Fungsi mengembalikan salinan opsi dasar tanpa `executablePath`, sehingga perilaku bawaan Playwright tidak berubah.
 */
/**
 * Opsi peluncuran Chromium untuk Playwright.
 *
 * Playwright tidak membaca env PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH sendiri. Di image Docker (Alpine) browser
 * bawaan Playwright tidak bisa jalan karena musl, jadi Chromium sistem dipakai lewat executablePath.
 * Tanpa env itu (mesin lokal yang sudah menjalankan `npx playwright install`) opsi ini kosong dan
 * Playwright memakai browser unduhannya sendiri.
 */
/**
 * Membaca path Chromium dari env.
 * Parameter: `env` (bawaan `process.env`; bisa diganti objek tiruan di tes; tipe `Record<string, string | undefined>` = kamus teks ke teks atau undefined).
 * Nilai kembali: path (sudah di-trim) atau `undefined` bila env kosong. `|| undefined` mengubah teks kosong menjadi undefined.
 */
export function chromiumExecutablePath(env: Record<string, string | undefined> = process.env): string | undefined {
  // Baca path Chromium kustom dari env PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH; `?? ''` mengganti nilai kosong dengan teks
  // kosong lalu dirapikan.
  const p = (env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ?? '').trim()
  // Kembalikan path itu bila terisi, selain itu undefined (Playwright memakai Chromium bawaan).
  return p || undefined
}  // akhir: export function chromiumExecutablePath(env: Record<stri...

/**
 * Menggabungkan opsi peluncuran dasar dengan `executablePath` bila ada.
 * Generics `<T extends Record<string, unknown>>`: `base` boleh objek apa pun, dan tipe hasil mempertahankan bentuk `T` ditambah `executablePath?` opsional.
 * Parameter: `base` (opsi dasar, mis. headless dan args), `env` (bawaan process.env). Nilai kembali: objek BARU (spread `{ ...base }`), `base` asli tidak diubah.
 * Kalau diubah: bila `executablePath` selalu ditambahkan walau kosong, Playwright mencoba menjalankan path kosong dan gagal di mesin lokal.
 */
export function chromiumLaunchOptions<T extends Record<string, unknown>>(
  base: T,  // opsi peluncuran dasar dari pemanggil
  env: Record<string, string | undefined> = process.env,  // variabel lingkungan (bawaan process.env)
): T & { executablePath?: string } {
  // Ambil path Chromium kustom bila ada.
  const executablePath = chromiumExecutablePath(env)
  // Ada path: salin opsi dasar lalu tambahkan executablePath (spread `...base` menyalin semua opsi). Tidak ada:
  // kembalikan salinan opsi dasar saja.
  return executablePath ? { ...base, executablePath } : { ...base }
}  // akhir: : T & { executablePath?: string }
