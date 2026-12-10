/**
 * services/byok-guard.ts: aturan untuk BYOK (kunci API LLM milik pengguna sendiri): format kunci, format nama model, cek ke penyedia, dan pembatas jumlah percobaan.
 *
 * PERAN FILE
 * Sebelum sebuah kunci milik pengguna disimpan (tabel `user_llm_keys`), backend memastikan: bentuknya wajar (`checkKeyFormat`), tidak tertukar penyedianya (awalan `sk-ant-` hanya untuk Anthropic, `sk-or-` untuk OpenRouter),
 * nama model aman (`checkModel`), kunci benar-benar hidup menurut penyedianya (`validateKeyWithProvider`: satu GET murah ke host penyedia sendiri), dan pengguna tidak mencoba berlebihan (`createAttemptLimiter`).
 * Kunci adalah kredensial: hanya lewat HEADER ke host penyedia, tidak pernah di URL, log, pesan galat, atau respons. Fungsi cek tidak membaca badan jawaban penyedia sehingga teks galat penyedia pun tidak bisa bocor.
 * Fungsinya murni, kecuali satu panggilan jaringan yang bisa disuntik (`fetchImpl`) sehingga tes tidak menyentuh jaringan. Status BEKU (lolos uji): jangan diubah kecuali tugas menyebutnya.
 *
 * POSISI DI ALUR APPLIFY
 * - Dipakai api/routes/llm-keys.ts (prefix /api/llm-keys): GET / (daftar), PUT /:provider (simpan), POST /:provider/test (uji), DELETE /:provider. Rute memakai `byokEnabled`, `checkKeyFormat`, `checkModel`, `validateKeyWithProvider`, `createAttemptLimiter`, `keyLast4`, `BYOK_PROVIDERS`.
 * - Memanggil services/byok-providers.ts (daftar penyedia, URL validasi, cara header). Enkripsi kunci ada di services/byok-crypto.ts.
 *
 * ANALOGI LARAVEL
 * Mirip FormRequest (aturan `regex`, `min`, `max`) + Service yang memanggil `Http::withHeaders(...)->get($url)` untuk memeriksa kunci + `RateLimiter::attempt()` untuk membatasi percobaan.
 *
 * DAFTAR ISI
 * - byokEnabled: sakelar fitur (env `BYOK_ENABLED`).
 * - KEY_MIN_LENGTH, KEY_MAX_LENGTH, KEY_CHARSET, KeyFormatVerdict, checkKeyFormat, keyLast4: aturan kunci.
 * - MODEL_MAX_LENGTH, MODEL_CHARSET, ModelVerdict, checkModel: aturan nama model.
 * - ValidationResult, VALIDATION_TIMEOUT_MS, buildValidationHeaders, classifyValidationStatus, ValidateOptions, validateKeyWithProvider: cek ke penyedia.
 * - BYOK_ATTEMPTS_PER_WINDOW, BYOK_ATTEMPT_WINDOW_MS, AttemptVerdict, AttemptLimiter, LimiterOptions, createAttemptLimiter: pembatas percobaan.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa redirect tidak diikuti (`redirect: 'manual'`)? Bila penyedia (atau penyerang) mengalihkan ke host lain, header yang membawa kunci ikut terkirim ke host itu; dengan `manual` kunci tidak pernah diteruskan.
 * 2. Kenapa badan jawaban penyedia tidak dibaca? Supaya teks galat penyedia (yang bisa memuat potongan kunci) tidak masuk ke log atau respons.
 * 3. Apa batas percobaan? 10 percobaan per jam per pengguna (`BYOK_ATTEMPTS_PER_WINDOW`, `BYOK_ATTEMPT_WINDOW_MS`), di memori satu proses; cukup untuk mencegah loop atau salah ketik beruntun, bukan penyerang yang gigih.
 * 4. Kenapa fitur mati bila env tidak persis "true"? Fail-closed: tanpa sakelar yang jelas fitur yang menyimpan kredensial tidak aktif.
 */
// BEKU sejak 2026-12-02 (fitur byok): sudah lolos uji. Jangan ubah kecuali tugas menyebut file ini.
// Tes penjaga: tests/byok-crypto.test.ts, tests/byok-guard.test.ts, tests/llm-keys-route.test.ts, tests/ai-providers.test.ts. Daftar beku: project/tests-registry.json bagian "frozen"; buka sementara lewat project/frozen-unlock.txt.
/**
 * Rules for BYOK (a user's own LLM API key): which providers exist, what a key must look like, how a key is checked
 * with its provider, and how often a user may try. Pure functions plus one network call that is injectable, so the
 * tests never touch the network.
 *
 * The key is a credential. It travels only in a request header to the provider's own host, never in a URL, a log
 * line, an error message or a response. validateKeyWithProvider does not read the provider's answer body, so
 * provider error text cannot leak either.
 */

// Dari byok-providers.ts: daftar id penyedia, registri lengkap, `getByokProvider(id)` (entri), `isByokProvider` (type guard), `isVerifiedProvider`, dan tipe `ByokProvider` (gabungan id).
import {
  BYOK_PROVIDER_IDS,  // daftar kode penyedia
  BYOK_PROVIDER_REGISTRY,  // data registri penyedia
  getByokProvider,  // ambil entri penyedia menurut kode
  isByokProvider,  // pemeriksa kode penyedia
  isVerifiedProvider,  // penyedia boleh dipakai (terverifikasi dan HTTPS)
  type ByokProvider,  // tipe kode penyedia
} from './byok-providers.js'

// Re-ekspor: pemanggil cukup satu impor dari file ini. `export { A as B }` mengganti nama saat diekspor (`BYOK_PROVIDER_IDS` tampil sebagai `BYOK_PROVIDERS`); `export type { X }` mengekspor tipe saja.
// The provider list lives in byok-providers.ts only. Re-exported here so callers have one import for the guard.
export { BYOK_PROVIDER_IDS as BYOK_PROVIDERS, isByokProvider, isVerifiedProvider }
export type { ByokProvider }  // re-ekspor tipe

// byokEnabled: true hanya bila `BYOK_ENABLED` PERSIS teks "true" (bukan "1", "TRUE"). Parameter `env` (bawaan `process.env`) agar tes bisa menyuntikkan nilai.
/** The feature is off unless BYOK_ENABLED is exactly the text "true". */
export function byokEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.BYOK_ENABLED === 'true'  // aktif hanya bila env tepat "true"
}

// ---------------------------------------------------------------- key format

// Panjang kunci 20 sampai 300 karakter. `KEY_CHARSET` (`/^[A-Za-z0-9_\-.]+$/`) = hanya huruf, angka, `_`, `-`, `.` dari awal sampai akhir (`^...$`, satu karakter atau lebih `+`).
export const KEY_MIN_LENGTH = 20
export const KEY_MAX_LENGTH = 300  // panjang maksimum 300

const KEY_CHARSET = /^[A-Za-z0-9_\-.]+$/  // karakter yang diizinkan pada kunci

// KeyFormatVerdict: `{ ok: true, key }` (kunci sudah dipangkas) atau `{ ok: false, code }` dengan kode `key_format` (bentuk salah) atau `wrong_provider` (kunci milik penyedia lain).
export type KeyFormatVerdict =
  | { ok: true; key: string }  // lolos: kunci yang sudah dipangkas
  | { ok: false; code: 'key_format' | 'wrong_provider' }  // gagal: bentuk salah atau milik penyedia lain

// checkKeyFormat: memeriksa bentuk kunci.
//
// Parameter: `provider` (penyedia yang dipilih), `raw` (masukan mentah; `unknown`). Nilai kembali: `KeyFormatVerdict`.
// Langkah: bukan string = `key_format`; `trim`; panjang di luar 20..300 atau karakter di luar set = `key_format`; lalu telusuri registri: bila kunci diawali awalan yang dimiliki penyedia LAIN = `wrong_provider` (biasanya salah tempel di kartu yang salah).
// Penyedia tanpa awalan terdaftar tidak diperiksa lebih lanjut: yang menentukan adalah penyedia sendiri (`validateKeyWithProvider`).
// Efek samping: tidak ada. Kalau diubah: melonggarkan KEY_CHARSET membuka kemungkinan karakter yang merusak header HTTP; menghapus pemeriksaan awalan menghilangkan deteksi salah tempel.
/**
 * Trim, then accept 20 to 300 characters of letters, digits, `_`, `-` and `.`. A key that starts with a prefix the
 * registry assigns to one provider (`sk-ant-` Anthropic, `sk-or-` OpenRouter) and is given to another provider is
 * `wrong_provider` (a typical slip is pasting the key into the wrong card), not `key_format`. Providers without a
 * registered prefix need nothing more here; the provider itself has the last word (validateKeyWithProvider).
 */
export function checkKeyFormat(provider: ByokProvider, raw: unknown): KeyFormatVerdict {
  if (typeof raw !== 'string') return { ok: false, code: 'key_format' }  // bukan string: bentuk salah
  const key = raw.trim()  // buang spasi tepi
  if (key.length < KEY_MIN_LENGTH || key.length > KEY_MAX_LENGTH || !KEY_CHARSET.test(key)) {  // panjang atau karakter tidak sesuai
    return { ok: false, code: 'key_format' }  // bentuk salah
  }
  for (const entry of BYOK_PROVIDER_REGISTRY) {  // periksa awalan khas tiap penyedia
    if (entry.keyPrefix && key.startsWith(entry.keyPrefix) && entry.id !== provider) return { ok: false, code: 'wrong_provider' }  // kunci berawalan penyedia lain: salah penyedia
  }
  return { ok: true, key }  // lolos
}

// keyLast4: empat karakter terakhir kunci, satu-satunya bagian yang pernah ditampilkan lagi ke pengguna. `slice(-4)` = empat karakter dari belakang.
/** The last four characters, the only part of a key that is ever shown again. */
export function keyLast4(key: string): string {
  return key.trim().slice(-4)  // empat karakter terakhir
}

// ---------------------------------------------------------------- model name

// Panjang nama model maksimal 100 karakter; `MODEL_CHARSET` (`/^[A-Za-z0-9._:/-]+$/`) = huruf, angka, `. _ : / -`. Nama model nanti ditaruh di badan permintaan ke penyedia, jadi karakter dipersempit dengan sengaja.
export const MODEL_MAX_LENGTH = 100
const MODEL_CHARSET = /^[A-Za-z0-9._:/-]+$/  // karakter yang diizinkan pada nama model

// ModelVerdict: `{ ok: true, model }` (null berarti tidak memilih) atau `{ ok: false, code: 'model_format' }`.
export type ModelVerdict = { ok: true; model: string | null } | { ok: false; code: 'model_format' }

// checkModel: memeriksa nama model opsional yang diinginkan pengguna (contoh `gpt-4o`, `qwen/qwen3-32b:free`).
//
// Langkah: tidak ada (`undefined`/`null`) atau hanya spasi = `model: null` (tidak memilih); bukan string = `model_format`; setelah `trim`, panjang > 100 atau karakter di luar set = `model_format`; selain itu model dikembalikan. Fungsi murni.
/**
 * The optional model the user wants first (e.g. `gpt-4o`, `claude-sonnet-4-5`, `qwen/qwen3-32b:free`). Absent, null
 * or blank means "no choice" (null). Otherwise trim, then 1 to 100 characters of letters, digits and `. _ : / -`.
 * The text is later placed in a request body to the provider, so the charset is kept narrow on purpose.
 */
export function checkModel(raw: unknown): ModelVerdict {
  if (raw === undefined || raw === null) return { ok: true, model: null }  // tidak diisi: tanpa model
  if (typeof raw !== 'string') return { ok: false, code: 'model_format' }  // bukan string: format salah
  const model = raw.trim()  // buang spasi tepi
  if (model === '') return { ok: true, model: null }  // kosong: tanpa model
  if (model.length > MODEL_MAX_LENGTH || !MODEL_CHARSET.test(model)) return { ok: false, code: 'model_format' }  // terlalu panjang atau karakter terlarang: format salah
  return { ok: true, model }  // lolos
}

// ---------------------------------------------------------------- check with the provider

// ValidationResult: hasil cek ke penyedia: 'valid' (kunci hidup), 'invalid' (ditolak), 'unavailable' (tidak bisa disimpulkan: kunci tidak diterima dan tidak ditolak). `VALIDATION_TIMEOUT_MS` = 8000 ms batas waktu.
export type ValidationResult = 'valid' | 'invalid' | 'unavailable'

export const VALIDATION_TIMEOUT_MS = 8000  // batas waktu cek 8 detik

// buildValidationHeaders: membentuk header yang membawa kunci (TIDAK PERNAH di URL). Berdasarkan `headerStyle` penyedia: 'bearer' menjadi `Authorization: Bearer <kunci>`, 'x-goog-api-key' menjadi `x-goog-api-key`, selain itu `x-api-key`.
// Penyedia berformat 'anthropic' ditambah `anthropic-version: 2023-06-01`. Operator ternary bersarang dipakai karena ada tiga gaya.
/** Request headers that carry the key (never the URL). Built from the registry entry of the provider. */
export function buildValidationHeaders(provider: ByokProvider, key: string): Record<string, string> {
  const entry = getByokProvider(provider)  // entri penyedia
  const headers: Record<string, string> =  // header yang membawa kunci
    entry.validate.headerStyle === 'bearer'  // gaya Bearer: header Authorization
      ? { Authorization: `Bearer ${key}` }  // Authorization: Bearer diikuti kunci
      : entry.validate.headerStyle === 'x-goog-api-key'  // gaya Google
        ? { 'x-goog-api-key': key }  // header `x-goog-api-key`
        : { 'x-api-key': key }  // gaya lain: `x-api-key`
  if (entry.format === 'anthropic') headers['anthropic-version'] = '2023-06-01'  // penyedia berformat Anthropic: tambah versi API
  return headers  // kembalikan header
}

// classifyValidationStatus: mengubah status HTTP menjadi hasil. 2xx = valid; 401 atau 403 = invalid; 400 = invalid HANYA untuk penyedia bergaya `x-goog-api-key` (Google menjawab kunci salah dengan 400 `API_KEY_INVALID`); selain itu unavailable (429, 5xx, redirect, dll. tidak membuktikan apa pun tentang kunci).
/**
 * Status to result. Google answers an invalid key with 400 (API_KEY_INVALID), so for a provider that takes
 * `x-goog-api-key` 400 means invalid. For every other provider a 400 says nothing about the key.
 */
export function classifyValidationStatus(provider: ByokProvider, status: number): ValidationResult {
  if (status >= 200 && status < 300) return 'valid'  // 2xx: valid
  if (status === 401 || status === 403) return 'invalid'  // 401 atau 403: kunci ditolak
  if (status === 400 && getByokProvider(provider).validate.headerStyle === 'x-goog-api-key') return 'invalid'  // 400 hanya untuk gaya Google: kunci ditolak
  return 'unavailable'  // lainnya: tidak bisa disimpulkan
}

// ValidateOptions: `fetchImpl` (pengganti `fetch`; tes menyuntikkan tiruan, produksi memakai `fetch` global) dan `timeoutMs`.
export interface ValidateOptions {
  /** Tests pass a fake; production uses the global fetch. */
  fetchImpl?: typeof fetch
  timeoutMs?: number  // batas waktu (ms)
}

// validateKeyWithProvider: menanyakan ke penyedia apakah kunci berfungsi.
//
// Parameter: `provider`, `key`, `opts`. Nilai kembali: `Promise<ValidationResult>`; tidak melempar galat.
// Langkah: (1) penyedia harus dikenal dan terverifikasi, kalau tidak 'unavailable' (placeholder tidak punya alamat yang aman); (2) GET ke `validate.url` dengan header kunci, `redirect: 'manual'` (tidak mengikuti redirect), dan `AbortSignal.timeout(...)` (batalkan setelah 8 detik);
// (3) tutup badan jawaban tanpa dibaca (`res.body?.cancel()`) agar koneksi dilepas; (4) klasifikasikan status. Galat jaringan dan timeout = 'unavailable'.
// Efek samping: satu permintaan jaringan ke host penyedia (kunci ada di header). Kalau diubah: bila `redirect: 'manual'` dihapus, kunci bisa diteruskan ke host lain lewat redirect.
/**
 * Ask the provider whether the key works. 2xx is valid, 401/403 invalid (gemini: 400 too), anything else (other
 * 400, 429, 5xx, a redirect, a network error, a timeout) is unavailable: the key is neither accepted nor refused.
 * Redirects are not followed, so the key header can never be forwarded to another host.
 */
export async function validateKeyWithProvider(
  provider: ByokProvider,  // penyedia
  key: string,  // kunci pengguna (tidak pernah ditulis ke URL atau log)
  opts: ValidateOptions = {},  // opsi: fetch pengganti dan batas waktu
): Promise<ValidationResult> {  // hasil: valid, invalid, atau unavailable
  // An unverified placeholder has no address to send the key to.
  if (!isByokProvider(provider) || !isVerifiedProvider(provider)) return 'unavailable'
  // Memakai `fetchImpl` bila ada (tes), selain itu `fetch` global bawaan Node.
  const doFetch = opts.fetchImpl ?? fetch
  try {  // semua galat jaringan menjadi unavailable
    const res = await doFetch(getByokProvider(provider).validate.url, {  // GET ke URL validasi penyedia
      method: 'GET',  // metode GET
      headers: buildValidationHeaders(provider, key),  // kunci lewat header
      redirect: 'manual',  // jangan ikuti pengalihan (kunci tidak boleh terkirim ke host lain)
      signal: AbortSignal.timeout(opts.timeoutMs ?? VALIDATION_TIMEOUT_MS),  // batalkan bila melewati batas waktu
    })
    // The body is never read. Drop it so the connection is released.
    try {
      await res.body?.cancel()  // buang badan respons agar koneksi dilepas
    } catch {
      /* ignore */
    }
    return classifyValidationStatus(provider, res.status)  // ubah status HTTP menjadi hasil
  } catch {  // galat jaringan atau waktu habis
    return 'unavailable'  // tidak bisa disimpulkan
  }
}

// ---------------------------------------------------------------- attempt limiter

// Batas percobaan: 10 per jendela 60 menit (`60 * 60 * 1000` ms) per pengguna. PUT dan POST /test sama-sama memanggil penyedia, jadi masing-masing memakai satu percobaan.
/** PUT and POST /test each call the provider, so each costs one attempt. */
export const BYOK_ATTEMPTS_PER_WINDOW = 10
export const BYOK_ATTEMPT_WINDOW_MS = 60 * 60 * 1000  // panjang jendela 60 menit dalam ms

// AttemptVerdict: `{ ok: true }` (masih ada jatah) atau `{ ok: false, retryAfterSec }` (detik sampai boleh mencoba lagi, dikirim rute sebagai header `Retry-After` pada jawaban 429).
export type AttemptVerdict = { ok: true } | { ok: false; retryAfterSec: number }

// AttemptLimiter: antarmuka pembatas: `tryConsume(userId)` memakai satu jatah bila ada.
export interface AttemptLimiter {
  /** Counts one attempt for the user when there is room. */
  tryConsume(userId: string): AttemptVerdict
}

// LimiterOptions: `max`, `windowMs`, dan `now` (jam yang disuntikkan, untuk tes).
export interface LimiterOptions {
  max?: number  // jumlah maksimum percobaan per jendela
  windowMs?: number  // panjang jendela (ms)
  /** Clock in milliseconds; tests inject their own. */
  now?: () => number
}

// createAttemptLimiter: pembatas percobaan model "jendela geser" (sliding window) per pengguna, disimpan di memori proses.
//
// Langkah `tryConsume(userId)`: ambil waktu sekarang, buang catatan percobaan yang lebih tua dari jendela; bila sisa >= batas, tolak dengan `retryAfterSec` = sampai percobaan tertua keluar dari jendela (`Math.ceil` ke atas, minimal 1 detik);
// selain itu catat percobaan sekarang. Bila peta melebihi 10.000 pengguna, `sweep` membersihkan entri yang sudah kedaluwarsa.
// Keterbatasan: per proses (restart atau instance kedua mulai dari nol); cukup untuk menjaga dari loop atau salah ketik beruntun, bukan penyerang yang gigih. Efek samping: memori proses saja.
/**
 * Sliding window per user, kept in memory. Limits: it is per process (a restart or a second instance starts at
 * zero), which is acceptable for a guard against a loop or a typo storm, not against a determined attacker.
 */
export function createAttemptLimiter(opts: LimiterOptions = {}): AttemptLimiter {
  const max = opts.max ?? BYOK_ATTEMPTS_PER_WINDOW  // batas percobaan
  const windowMs = opts.windowMs ?? BYOK_ATTEMPT_WINDOW_MS  // panjang jendela
  const now = opts.now ?? Date.now  // jam (bawaan `Date.now`)
  // Peta `userId -> daftar waktu percobaan (ms)`. `Map` = kamus kunci-nilai.
  const hits = new Map<string, number[]>()

  // sweep: membuang pengguna yang percobaan terakhirnya sudah di luar jendela; dijalankan hanya saat peta besar agar memori tidak membengkak. Menghapus entri saat iterasi `Map` aman di JavaScript.
  function sweep(cutoff: number) {
    for (const [user, times] of hits) {  // telusuri tiap pengguna
      if (times[times.length - 1] <= cutoff) hits.delete(user)  // percobaan terakhir sudah di luar jendela: hapus
    }
  }

  return {  // objek pembatas
    tryConsume(userId: string): AttemptVerdict {  // pakai satu jatah bila ada
      const t = now()  // waktu sekarang
      const cutoff = t - windowMs  // batas awal jendela
      const recent = (hits.get(userId) ?? []).filter((x) => x > cutoff)  // percobaan yang masih di dalam jendela
      if (recent.length >= max) {  // jatah habis
        hits.set(userId, recent)  // simpan daftar yang sudah disaring
        const retryAfterSec = Math.max(1, Math.ceil((recent[0] + windowMs - t) / 1000))  // detik sampai percobaan tertua keluar dari jendela (minimal 1)
        return { ok: false, retryAfterSec }  // tolak dengan waktu tunggu
      }
      recent.push(t)  // catat percobaan ini
      hits.set(userId, recent)  // simpan daftar
      if (hits.size > 10_000) sweep(cutoff)  // peta besar (lebih dari 10.000 pengguna): bersihkan
      return { ok: true }  // lolos
    },
  }
}
