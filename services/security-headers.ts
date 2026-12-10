/**
 * ============================================================================
 * services/security-headers.ts : header keamanan HTTP dan pengaturan trustProxy
 * ============================================================================
 *
 * PERAN FILE
 * Dua hal kecil yang dipasang sekali saat server Fastify dibuat:
 * 1) `installSecurityHeaders(app)` menambahkan empat header keamanan ke SETIAP respons HTTP backend
 *    (kecuali rute sudah mengisinya sendiri).
 * 2) `trustProxyFromEnv(env)` memutuskan apakah Fastify memercayai header `X-Forwarded-For` dari reverse
 *    proxy (Railway, nginx), supaya `request.ip` berisi IP klien asli.
 *
 * POSISI DI ALUR APPLIFY
 * Dipanggil hanya dari api/index.ts (titik masuk server): `Fastify({ trustProxy: trustProxyFromEnv(process.env) })`
 * lalu `installSecurityHeaders(app)`. Karena dipasang di level aplikasi, header ini ikut terpasang di SEMUA
 * endpoint (/health, /api/approvals/..., /api/ai/..., /api/extension/..., dan seterusnya), bukan di satu
 * rute tertentu. File ini tidak memanggil modul lain selain tipe Fastify.
 *
 * ANALOGI LARAVEL
 * `installSecurityHeaders` = middleware global yang menambah header (mirip paket "secure headers" di Laravel
 * atau middleware kustom di `bootstrap/app.php`). `trustProxyFromEnv` = `TrustProxies` middleware Laravel
 * (`$proxies`) yang menentukan proxy mana yang dipercaya.
 *
 * DAFTAR ISI
 * - DEFAULT_SECURITY_HEADERS : tabel nama header dan nilainya
 * - installSecurityHeaders(app) : memasang hook `onSend`
 * - trustProxyFromEnv(env) : membaca env TRUST_PROXY/NODE_ENV/RAILWAY_* menjadi true/false/angka hop
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * T: Kenapa tidak memakai paket @fastify/helmet?
 * J: Judul komentar aslinya "tanpa paket tambahan": penulis memilih empat header sederhana tanpa dependensi
 *    baru. Konsekuensinya tidak ada header Content-Security-Policy atau HSTS dari file ini (alasan pastinya
 *    tidak tercatat di kode; kemungkinan karena backend hanya API JSON, bukan halaman HTML).
 * T: Apa fungsi tiap header?
 * J: `x-content-type-options: nosniff` melarang browser menebak tipe isi; `x-frame-options: DENY` melarang
 *    halaman dimasukkan ke iframe (anti clickjacking); `referrer-policy: no-referrer` tidak membocorkan
 *    URL asal; `permissions-policy` mematikan kamera, mikrofon, dan geolokasi.
 * T: Apa bahayanya `trustProxy` diaktifkan padahal server tidak di belakang proxy?
 * J: Klien bisa memalsukan header X-Forwarded-For sehingga `request.ip` palsu (bisa menghindari pembatasan
 *    per IP). Sebaliknya, kalau di belakang proxy tetapi tidak diaktifkan, semua klien tampak berasal dari IP
 *    proxy yang sama.
 */

// `import type` = hanya mengimpor tipe TypeScript (dihapus saat dikompilasi, tidak ada kode runtime).
// FastifyInstance = tipe objek server Fastify (`app`).
import type { FastifyInstance } from 'fastify'

/**
 * Header keamanan HTTP bawaan tanpa paket tambahan (audit 48.3 BS-08.1, 48.5 J5-18).
 * Menambahkan X-Content-Type-Options, X-Frame-Options, Referrer-Policy, dan Permissions-Policy
 * tanpa menimpa header yang sudah dipasang rute secara eksplisit.
 *
 * `Readonly<Record<string, string>>` = objek dengan kunci string dan nilai string yang tidak boleh diubah
 * setelah dibuat (TypeScript akan menolak penugasan ulang). Nama header ditulis huruf kecil karena
 * Node/Fastify menormalkan nama header ke huruf kecil.
 * Kalau diubah: menambah baris di sini otomatis dipasang ke semua respons; salah nilai (mis. X-Frame-Options
 * DENY diganti SAMEORIGIN) mengubah kebijakan seluruh API.
 */
export const DEFAULT_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'x-content-type-options': 'nosniff',  // melarang browser menebak jenis isi (mencegah MIME sniffing)
  'x-frame-options': 'DENY',  // melarang halaman dimasukkan ke dalam frame (anti clickjacking)
  'referrer-policy': 'no-referrer',  // tidak mengirim alamat asal ke situs lain
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',  // mematikan akses kamera, mikrofon, dan lokasi
}

/**
 * Pasang hook `onSend` pada server `app` yang menambahkan header keamanan di atas.
 *
 * Parameter : `app` instance Fastify.
 * Kembali   : void.
 * Langkah   : 1) `app.addHook('onSend', ...)` mendaftarkan fungsi yang dijalankan Fastify tepat sebelum
 *                respons dikirim (setelah handler rute selesai), untuk setiap permintaan;
 *             2) untuk setiap pasangan [nama, nilai] di DEFAULT_SECURITY_HEADERS, bila header itu BELUM
 *                ada di respons (`reply.getHeader(name)` kosong), tambahkan lewat `reply.header(...)`;
 *             3) kembalikan `payload` apa adanya (isi respons tidak diubah; hook ini hanya menambah header).
 * Kasus tepi : rute yang sudah mengisi header yang sama (mis. Referrer-Policy lain) tidak ditimpa.
 * Efek samping: mendaftarkan hook di server (sekali, saat start); mengubah header respons.
 * Kalau diubah: bila pengecekan `if (!reply.getHeader(name))` dihapus, header buatan rute ikut tertimpa;
 *             bila `return payload` diubah menjadi nilai lain, isi respons ikut berubah (nilai balik hook
 *             onSend dapat menggantikan payload).
 */
export function installSecurityHeaders(app: FastifyInstance): void {
  // Parameter pertama `_request` tidak dipakai (awalan `_` = sengaja diabaikan).
  app.addHook('onSend', async (_request, reply, payload) => {
    // Object.entries(obj) = ubah objek menjadi larik pasangan [kunci, nilai]; di-destructure langsung ke name/value.
    for (const [name, value] of Object.entries(DEFAULT_SECURITY_HEADERS)) {
      // Pasang hanya bila rute belum mengisi header itu (rute boleh menimpa).
      if (!reply.getHeader(name)) {
        // Pasang header dengan nilai bawaan.
        reply.header(name, value)
      }
    }
    // Kembalikan payload tanpa diubah (hook onSend wajib mengembalikan payload).
    return payload
  })
}

/**
 * Konfigurasi `trustProxy` Fastify (audit 48.3 BS-08.1).
 * Di produksi/Railway (balik reverse proxy), default `true` kecuali dimatikan eksplisit `TRUST_PROXY=false`.
 * Di lokal/test, default `false` kecuali diaktifkan eksplisit `TRUST_PROXY=true` atau angka hop positif.
 *
 * Parameter : `env` kamus variabel lingkungan; bawaan `process.env` (tes memberi objek sendiri).
 * Kembali   : `true` (percaya semua proxy), `false` (jangan percaya), atau angka 1-10 (percaya sejumlah
 *             "hop"/lompatan proxy dari server; dipakai bila ada beberapa proxy berantai).
 * Langkah   : 1) baca `TRUST_PROXY`, rapikan (trim + huruf kecil);
 *             2) 'true' / 'yes' / '1' memaksa true. Catatan: '1' ditafsirkan sebagai true, bukan "1 hop";
 *             3) 'false' / 'no' / '0' memaksa false;
 *             4) bila berupa angka bulat positif <= 10 (regex /^\d+$/ = hanya digit dari awal sampai akhir),
 *                kembalikan angka itu sebagai jumlah hop;
 *             5) kalau tidak diatur: true bila NODE_ENV=production atau ada RAILWAY_ENVIRONMENT /
 *                RAILWAY_SERVICE_ID, selain itu false.
 * Kasus tepi : nilai tak dikenal (mis. 'maybe' atau angka 99) jatuh ke langkah 5 (default berdasarkan lingkungan).
 * Kalau diubah: mengaktifkan true di server yang langsung terbuka ke internet membuat IP klien bisa dipalsukan.
 */
export function trustProxyFromEnv(env: Record<string, string | undefined> = process.env): boolean | number {
  // Ambil TRUST_PROXY, huruf kecil.
  const raw = (env.TRUST_PROXY ?? '').trim().toLowerCase()
  // "true", "yes", atau "1": percaya proxy (true).
  if (raw === 'true' || raw === 'yes' || raw === '1') return true
  // "false", "no", atau "0": jangan percaya.
  if (raw === 'false' || raw === 'no' || raw === '0') return false
  // Angka bulat saja: jumlah proxy yang dipercaya.
  if (raw && /^\d+$/.test(raw)) {
    // Ubah ke angka.
    const hops = Number(raw)
    // Hanya 1 sampai 10 hop yang diterima; di luar itu jatuh ke bawaan di bawah.
    if (Number.isInteger(hops) && hops > 0 && hops <= 10) return hops
  }
  // `Boolean(a || b)` = true bila salah satu env Railway terisi (tidak kosong).
  return (env.NODE_ENV ?? '').trim().toLowerCase() === 'production' || Boolean(env.RAILWAY_ENVIRONMENT || env.RAILWAY_SERVICE_ID)
}
