/**
 * services/deploy-config.ts: pembacaan konfigurasi deploy yang murni (tanpa efek samping): origin CORS, tombol dokumentasi API, dan peringatan konfigurasi produksi.
 *
 * PERAN FILE
 * Fungsi-fungsi di sini hanya membaca peta variabel lingkungan (`env`) dan mengembalikan nilai, tanpa menyentuh jaringan atau database, sehingga mudah dites tanpa menyalakan server.
 * Isinya: daftar origin frontend yang diizinkan (dari `FRONTEND_URL`), keputusan apakah halaman Swagger `/docs` ditampilkan, dan daftar peringatan bila konfigurasi produksi tampak salah (variabel penting kosong).
 *
 * POSISI DI ALUR APPLIFY
 * - api/index.ts: `parseAllowedOrigins` (untuk CORS), `shouldEnableApiDocs` (menyalakan Swagger), `deployConfigWarnings` (peringatan saat server start).
 * - services/cors-options.ts: `isOriginAllowed` (cek origin web pada setiap permintaan lintas origin).
 * - api/routes/oauth.ts: `primaryFrontendUrl` (tujuan pengalihan setelah Gmail OAuth selesai).
 * - Tidak mengimpor modul proyek lain.
 *
 * ANALOGI LARAVEL
 * Mirip kumpulan helper yang membaca `config('app.url')`/`env('APP_ENV')` dan memeriksa apakah `.env` produksi lengkap (seperti `php artisan about` yang memberi peringatan) tanpa efek samping.
 *
 * DAFTAR ISI
 * - Env, DEFAULT_FRONTEND_ORIGIN: tipe peta env dan origin bawaan lokal.
 * - normalizeOrigin, parseAllowedOrigins, isOriginAllowed, primaryFrontendUrl: pengelolaan origin.
 * - isLocalOrigin (privat): apakah origin menunjuk alamat lokal.
 * - shouldEnableApiDocs: Swagger `/docs` nyala atau tidak.
 * - deployConfigWarnings: daftar peringatan konfigurasi.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa garis miring di ujung dibuang dari origin? Header Origin dari browser tidak pernah berakhir dengan "/", jadi `https://app.com/` di env harus disamakan dengan `https://app.com`.
 * 2. Kenapa permintaan tanpa header Origin diizinkan? curl dan server-ke-server tidak mengirim Origin; CORS hanyalah aturan browser, otorisasi sebenarnya tetap lewat token.
 * 3. Apa yang terjadi bila `FRONTEND_URL` kosong di produksi? CORS hanya menerima `http://localhost:3000` sehingga frontend produksi ditolak browser; `deployConfigWarnings` memberi peringatan agar terlihat di log.
 */
/**
 * Pembacaan konfigurasi deploy yang murni (tanpa efek samping), supaya bisa diuji tanpa menjalankan server.
 * Dipakai oleh api/index.ts untuk CORS dan untuk peringatan konfigurasi saat start (Railway, EC2, lokal).
 */

// Env: peta nama variabel -> nilai (string atau tidak ada). `Record<string, string | undefined>` = kamus bertipe; sama bentuknya dengan `process.env`.
type Env = Record<string, string | undefined>

// Origin bawaan bila `FRONTEND_URL` tidak diisi: frontend dev lokal di port 3000.
export const DEFAULT_FRONTEND_ORIGIN = 'http://localhost:3000'

// normalizeOrigin: merapikan satu origin: `trim()` buang spasi, `replace(/\/+$/, '')` buang satu atau lebih garis miring di akhir (regex: `\/+` satu atau lebih "/" (di-escape), `$` akhir teks).
// Parameter: `origin`. Nilai kembali: origin yang sudah rapi. Tanpa efek samping.
/** Buang spasi dan garis miring di ujung. Header Origin dari peramban tidak pernah berakhir dengan "/". */
export function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, '')
}

// parseAllowedOrigins: membaca env `FRONTEND_URL` (boleh beberapa, dipisah koma) menjadi daftar origin.
//
// Langkah: `(raw ?? '')` (kosong bila tidak ada) -> `split(',')` -> `map(normalizeOrigin)` -> `filter(Boolean)` (buang entri kosong). Bila hasilnya kosong, kembalikan `[DEFAULT_FRONTEND_ORIGIN]`.
// Kalau diubah: bila bawaan lokal dihapus, server tanpa `FRONTEND_URL` menolak semua origin termasuk frontend dev.
/**
 * Daftar origin yang diizinkan CORS dari env FRONTEND_URL, dipisah koma.
 * Entri kosong dibuang. Bila hasilnya kosong, dipakai bawaan lokal.
 */
export function parseAllowedOrigins(raw: string | undefined): string[] {
  const list = (raw ?? '')
    .split(',')
    .map(normalizeOrigin)
    .filter(Boolean)
  return list.length > 0 ? list : [DEFAULT_FRONTEND_ORIGIN]
}

// isOriginAllowed: apakah sebuah origin boleh. Tanpa origin (undefined/kosong) = true; selain itu harus ada di daftar `allowed` setelah dinormalkan (`includes`). Dipakai services/cors-options.ts.
/** Permintaan tanpa header Origin (curl, server ke server) lolos. Selain itu harus ada di daftar. */
export function isOriginAllowed(origin: string | undefined, allowed: string[]): boolean {
  if (!origin) return true
  return allowed.includes(normalizeOrigin(origin))
}

// primaryFrontendUrl: origin PERTAMA dari `FRONTEND_URL` (pemisah koma) sebagai tujuan redirect setelah Gmail OAuth; `find(Boolean)` mengambil entri pertama yang tidak kosong; bila tidak ada pakai `fallback` (operator `||` karena string kosong dianggap salah).
/** Origin pertama dari FRONTEND_URL: tujuan redirect setelah Gmail OAuth. */
export function primaryFrontendUrl(raw: string | undefined, fallback: string): string {
  const first = (raw ?? '').split(',').map(normalizeOrigin).find(Boolean)
  return first || fallback
}

// isLocalOrigin: true bila hostname origin adalah localhost, 127.0.0.1, [::1] (IPv6 lokal), atau berakhiran `.localhost`. Origin yang tidak bisa diurai (`new URL` melempar) dianggap bukan lokal (false). Dipakai peringatan "FRONTEND_URL hanya berisi alamat lokal".
function isLocalOrigin(origin: string): boolean {
  try {
    const host = new URL(origin).hostname
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host.endsWith('.localhost')
  } catch {
    return false
  }
}

// shouldEnableApiDocs: apakah dokumentasi Swagger `/docs` boleh tampil (kode BS-08 pada audit).
//
// Aturan: bila env `ENABLE_API_DOCS` bernilai 'true' = nyala; 'false' = mati; selain itu (kosong/lain) = nyala kecuali `NODE_ENV=production`. Jadi bawaan: nyala di lokal/uji, mati di produksi.
// Nilai dibaca dengan `trim().toLowerCase()` agar " True " tetap terbaca. Kalau diubah: mengubah bawaan produksi bisa membuka daftar endpoint API ke publik.
/**
 * Apakah dokumentasi Swagger `/docs` boleh dipublikasikan? (BS-08)
 * Di produksi (`NODE_ENV=production`), `/docs` mati secara bawaan kecuali `ENABLE_API_DOCS=true`.
 * Di pengembangan/uji, `/docs` aktif kecuali `ENABLE_API_DOCS=false`.
 */
export function shouldEnableApiDocs(env: Env = process.env): boolean {
  const flag = (env.ENABLE_API_DOCS ?? '').trim().toLowerCase()
  if (flag === 'true') return true
  if (flag === 'false') return false
  return (env.NODE_ENV ?? '').trim().toLowerCase() !== 'production'
}

// deployConfigWarnings: daftar peringatan konfigurasi PRODUKSI. Setiap butir menyebut NAMA variabel, tidak pernah nilainya (tidak membocorkan rahasia ke log). Di luar `NODE_ENV=production` hasilnya kosong.
//
// Pemeriksaan: (1) `FRONTEND_URL` kosong atau hanya alamat lokal; (2) bila `GOOGLE_CLIENT_ID` terisi: `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI`, dan kunci enkripsi token (`OAUTH_TOKEN_ENCRYPTION_KEY` atau `SESSION_ENCRYPTION_KEY`) harus ada;
// (3) bila `NOTIFICATIONS_ENABLED=true`: `INTERNAL_NOTIFY_SECRET` harus ada. Hasil dicetak api/index.ts saat server mulai (`app.log.warn`). Fungsi ini tidak menghentikan server; hanya memberi tahu.
/**
 * Peringatan konfigurasi untuk produksi. Setiap butir menyebut NAMA variabel, tidak pernah nilainya.
 * Di luar NODE_ENV=production daftar ini kosong, karena bawaan lokal memang dipakai di sana.
 */
export function deployConfigWarnings(env: Env = process.env): string[] {
  if (env.NODE_ENV !== 'production') return []
  const warnings: string[] = []

  const frontendRaw = (env.FRONTEND_URL ?? '').trim()
  if (!frontendRaw) {
    warnings.push('FRONTEND_URL belum diisi. CORS hanya menerima http://localhost:3000, jadi frontend produksi akan ditolak.')
  // `.every(isLocalOrigin)` = true bila SEMUA origin lokal (tidak ada alamat produksi sama sekali).
  } else if (parseAllowedOrigins(frontendRaw).every(isLocalOrigin)) {
    warnings.push('FRONTEND_URL hanya berisi alamat lokal. CORS akan menolak frontend produksi.')
  }

  if ((env.GOOGLE_CLIENT_ID ?? '').trim()) {
    if (!(env.GOOGLE_CLIENT_SECRET ?? '').trim()) {
      warnings.push('GOOGLE_CLIENT_ID terisi tetapi GOOGLE_CLIENT_SECRET kosong. Gmail OAuth gagal saat menukar kode.')
    }
    if (!(env.GOOGLE_REDIRECT_URI ?? '').trim()) {
      warnings.push(
        'GOOGLE_REDIRECT_URI belum diisi. Bawaannya http://localhost:4000/api/oauth/google/callback, sehingga Gmail OAuth diarahkan ke localhost.',
      )
    }
    if (!(env.OAUTH_TOKEN_ENCRYPTION_KEY ?? '').trim() && !(env.SESSION_ENCRYPTION_KEY ?? '').trim()) {
      warnings.push('OAUTH_TOKEN_ENCRYPTION_KEY atau SESSION_ENCRYPTION_KEY wajib diisi agar token Gmail bisa disimpan.')
    }
  }

  if ((env.NOTIFICATIONS_ENABLED ?? '').trim().toLowerCase() === 'true' && !(env.INTERNAL_NOTIFY_SECRET ?? '').trim()) {
    warnings.push('NOTIFICATIONS_ENABLED=true tetapi INTERNAL_NOTIFY_SECRET belum diisi. Permintaan notifikasi internal dari worker akan ditolak.')
  }

  return warnings
}
