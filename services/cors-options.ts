/**
 * services/cors-options.ts: satu-satunya tempat aturan CORS untuk seluruh API Applify dirakit.
 *
 * PERAN FILE
 * CORS (Cross-Origin Resource Sharing) adalah aturan browser: halaman dari situs A hanya boleh memanggil API di situs B bila B mengizinkan origin A.
 * File ini membuat objek opsi untuk plugin `@fastify/cors` yang memutuskan origin mana yang diizinkan: (1) situs web Applify (daftar `FRONTEND_URL`),
 * dan (2) ekstensi Chrome/Edge Applify (origin berbentuk `chrome-extension://<id>`). Header respons tertentu juga dibuka agar bisa dibaca ekstensi.
 *
 * POSISI DI ALUR APPLIFY
 * - Dipanggil oleh api/index.ts: `await app.register(cors, buildCorsOptions(allowedOrigins))`, sekali saat server menyala, di akar aplikasi
 *   sehingga berlaku untuk semua rute (/api/approvals, /api/extension/*, dan seterusnya).
 * - Memanggil `isOriginAllowed` di services/deploy-config.ts (cek origin web) dan `isExtensionOriginAllowed` di services/extension-token.ts (cek origin ekstensi).
 * - Juga dipakai oleh tes (komentar lama menyebutnya), sehingga aturan yang dites sama dengan aturan production.
 *
 * ANALOGI LARAVEL
 * Padanannya `config/cors.php` (`allowed_origins`, `exposed_headers`, `supports_credentials`), hanya saja di sini dibuat sebagai fungsi karena daftar
 * origin ditentukan saat runtime dari variabel lingkungan.
 *
 * DAFTAR ISI
 * - buildCorsOptions(allowedOrigins, env): mengembalikan `FastifyCorsOptions` (origin, credentials, exposedHeaders).
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa origin diperiksa lewat fungsi dan bukan daftar tetap? Karena ada dua sumber aturan berbeda (daftar web dan aturan ekstensi `EXTENSION_ORIGINS`),
 *    dan keputusan akhir adalah ATAU dari keduanya.
 * 2. Apa arti `credentials: true`? Browser boleh mengirim cookie/header otorisasi pada permintaan lintas origin. Akibatnya origin tidak boleh `*`;
 *    itu sebabnya origin dicek satu per satu.
 * 3. Kenapa `Content-Disposition` dan `Retry-After` di-expose? Secara bawaan browser menyembunyikan header respons selain yang "aman"; ekstensi perlu
 *    membaca nama berkas unduhan dan jeda batas laju (rate limit).
 */
// `FastifyCorsOptions` = tipe opsi plugin CORS Fastify. `import type` = hanya untuk pengecekan tipe, tidak ada kode runtime.
import type { FastifyCorsOptions } from '@fastify/cors'
// `isOriginAllowed(origin, daftar)` dari deploy-config.ts: true bila origin kosong (permintaan tanpa header Origin, mis. dari curl/server) atau ada di daftar `FRONTEND_URL`.
import { isOriginAllowed } from './deploy-config.js'
// `isExtensionOriginAllowed(origin, env)` dari extension-token.ts: true bila origin cocok dengan `EXTENSION_ORIGINS` (atau, di mode pengembangan, pola `chrome-extension://` 32 huruf a-p).
import { isExtensionOriginAllowed } from './extension-token.js'

/**
 * buildCorsOptions: merakit opsi plugin CORS untuk seluruh API.
 *
 * Parameter:
 * - `allowedOrigins`: daftar origin web yang sah (hasil membaca `FRONTEND_URL`, dihitung di api/index.ts).
 * - `env`: peta variabel lingkungan; bawaannya `process.env`. Dijadikan parameter supaya tes bisa menyuntikkan nilai sendiri.
 * Nilai kembali: objek `FastifyCorsOptions`.
 *
 * Langkah kerja:
 * 1. `origin` berupa fungsi `(origin, cb)`: plugin memanggilnya untuk setiap permintaan dengan nilai header `Origin`.
 * 2. `cb(null, ...)`: argumen pertama galat (null = tidak ada), argumen kedua boolean izinkan atau tolak. Hasilnya `web OR ekstensi`.
 * 3. `credentials: true` mengizinkan pengiriman kredensial lintas origin.
 * 4. `exposedHeaders` menambah `Content-Disposition` dan `Retry-After` ke daftar header yang boleh dibaca JavaScript di sisi klien.
 *
 * Efek samping: tidak ada (hanya merakit objek). Penolakan CORS terjadi di browser, bukan error HTTP dari server.
 * Kalau diubah: bila bagian `|| isExtensionOriginAllowed(...)` dibuang, ekstensi tidak bisa memanggil /api/extension/* (diblokir browser).
 * Bila `credentials` dibuat false, permintaan berkredensial dari frontend gagal. Bila `exposedHeaders` dikosongkan, nama berkas unduhan dan `Retry-After` tidak terbaca ekstensi.
 */
/**
 * Opsi CORS satu-satunya untuk seluruh API (didaftarkan di `api/index.ts`, juga dipakai tes).
 *
 *   - Origin web: daftar `FRONTEND_URL`.
 *   - Origin ekstensi (`chrome-extension://<id>`): aturan `EXTENSION_ORIGINS` (`isExtensionOriginAllowed`). Berlaku untuk
 *     SEMUA rute di bawah `/api/extension/*`, termasuk berkas dan jawaban, karena CORS didaftarkan di akar aplikasi.
 *   - `Content-Disposition` dan `Retry-After` bukan header respons yang boleh dibaca lintas origin secara bawaan.
 *     Ekstensi memakai `Content-Disposition` untuk nama berkas unduhan dan `Retry-After` untuk batas laju.
 */
export function buildCorsOptions(allowedOrigins: string[], env: Record<string, string | undefined> = process.env): FastifyCorsOptions {
  return {  // objek opsi untuk plugin CORS
    // Fungsi penentu origin. `origin` bisa `undefined` (permintaan non-browser); keputusan untuk kasus itu ada di `isOriginAllowed` (true) dan `isExtensionOriginAllowed` (false), jadi hasil akhirnya true.
    origin: (origin, cb) => {
      // `||` = cukup salah satu benar: origin web sah ATAU origin ekstensi sah.
      cb(null, isOriginAllowed(origin, allowedOrigins) || isExtensionOriginAllowed(origin, env))
    },  // akhir fungsi penentu origin
    credentials: true,  // izinkan kredensial (cookie dan header Authorization) pada permintaan lintas origin
    exposedHeaders: ['Content-Disposition', 'Retry-After'],  // header respons yang boleh dibaca skrip browser: nama berkas unduhan dan jeda tunggu
  }
}
