/**
 * services/extension-token.ts: token autentikasi khusus Ekstensi Browser Applify (format `ext_tok_v1.<payload>.<tanda tangan>`) beserta pemeriksa origin CORS ekstensi.
 *
 * PERAN FILE
 * Ekstensi tidak memakai sesi login Supabase. Setelah pengguna menghubungkannya (POST /api/extension/token dengan JWT Supabase utama), backend menerbitkan token ini: JSON klaim (siapa, kapan kedaluwarsa, versi) yang ditandatangani HMAC-SHA256.
 * Token hanya bercakupan `extension:apply` dan hanya diterima rute /api/extension/*; di rute lain (sessions, oauth, ai, approvals, queue) ditolak, sehingga bila token bocor dari browser ia tidak bisa mengambil token Gmail, cookie portal lain, atau menyetujui lamaran baru.
 * File ini juga memuat `isExtensionOriginAllowed` untuk CORS: origin `chrome-extension://...` mana yang diizinkan.
 *
 * POSISI DI ALUR APPLIFY
 * - api/routes/extension.ts (prefix /api/extension): `createExtensionToken` (POST /token), `verifyExtensionToken` + `extractBearerToken` (di `requireExtensionUser`, setiap permintaan ekstensi).
 * - api/routes/extension-agent.ts (prefix /api/extension/agent): memakai `verifyExtensionToken`, `extractBearerToken`, `ExtensionTokenConfigError`.
 * - services/cors-options.ts: `isExtensionOriginAllowed` (aturan CORS; api/index.ts).
 * - File ini memanggil services/session-crypto.ts (`requireSessionKey`, `sessionKeyProblem`, `SessionKeyConfigError`) untuk rahasia cadangan.
 *
 * ANALOGI LARAVEL
 * Mirip token Sanctum dengan abilities (`$user->createToken('ext', ['extension:apply'])`), tetapi dibuat stateless: tidak disimpan di database; keabsahannya dibuktikan tanda tangan HMAC (seperti `Crypt`/signed URL `URL::signedRoute`).
 *
 * DAFTAR ISI
 * - EXTENSION_TOKEN_PREFIX, EXTENSION_SCOPE, *_TTL_SEC: konstanta.
 * - UUID_RE, PLACEHOLDER_RE, Env, ExtensionTokenConfigError, ExtensionTokenClaims, VerifyExtensionTokenResult: pendukung.
 * - resolveMasterSecret, deriveHmacKey: rahasia dan kunci turunan.
 * - createExtensionToken, verifyExtensionToken, extractBearerToken: inti.
 * - isExtensionOriginAllowed: aturan origin CORS.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa bukan JWT biasa? Token ini sengaja bukan JWT Supabase: tidak dikenali rute lain, cakupan sempit, dan bisa dicabut lewat versi (`ver` dibandingkan dengan `min_token_version` di extension-runner.ts).
 * 2. Kenapa perbandingan tanda tangan memakai `timingSafeEqual`? Perbandingan biasa berhenti di byte pertama yang beda sehingga waktu respons bisa membocorkan tanda tangan; `timingSafeEqual` berjalan konstan.
 * 3. Apa itu HKDF? Fungsi penurun kunci: dari satu rahasia induk diturunkan kunci HMAC khusus token ini (dengan salt dan info tetap), sehingga rahasia yang sama tidak dipakai langsung untuk keperluan lain.
 * 4. Bagaimana kalau rahasia tidak dikonfigurasi? Gagal-tertutup: dilempar `ExtensionTokenConfigError`; tidak ada rahasia bawaan.
 */
// Modul bawaan Node `crypto`: HMAC (`createHmac`), HKDF (`hkdfSync`), pembanding waktu-konstan (`timingSafeEqual`), dan byte acak (`randomBytes`).
import crypto from 'crypto'
// Dari session-crypto.ts: `requireSessionKey(env)` mengambil kunci sesi (`SESSION_ENCRYPTION_KEY`) bila sah; `sessionKeyProblem(env)` menjelaskan masalahnya; `SessionKeyConfigError` galat bila kunci belum diatur.
import { requireSessionKey, sessionKeyProblem, SessionKeyConfigError } from './session-crypto.js'

/**
 * Token autentikasi scoped khusus Ekstensi Browser Applify (`ext_tok_v1.<payload>.<sig>`).
 *
 * Pemisahan keamanan:
 *   - Token ini HANYA ber-scope `extension:apply` dan HANYA diterima oleh rute `/api/extension/*`
 *     (kecuali `POST /api/extension/token` yang mewajibkan JWT Supabase utama).
 *   - Token ini BUKAN JWT Supabase dan akan ditolak di semua rute lain (`/api/sessions`, `/api/oauth`,
 *     `/api/ai`, `/api/approvals`, `/api/queue`, dll.) sehingga bila terkompromi di peramban tidak dapat
 *     mengambil token Gmail, cookie platform lain, atau menyetujui lamaran baru.
 *   - Fail-closed: membutuhkan `EXTENSION_TOKEN_SECRET` atau `SESSION_ENCRYPTION_KEY` minimal 32 karakter
 *     (non-placeholder), diturunkan lewat HKDF-SHA256 ke domain HMAC terpisah.
 */

// Awalan token; mengenali versi format (`v1`). Token = `ext_tok_v1.<payload base64url>.<tanda tangan base64url>`.
export const EXTENSION_TOKEN_PREFIX = 'ext_tok_v1.'
// Cakupan satu-satunya token ini: 'extension:apply'. `as const` membuat tipenya literal sehingga `typeof EXTENSION_SCOPE` dipakai sebagai tipe klaim.
export const EXTENSION_SCOPE = 'extension:apply' as const
// Umur token: bawaan 8 jam, minimum 60 detik, maksimum 8 jam (`8 * 60 * 60` detik). Bawaan disamakan dengan batas maksimum agar responden uji tidak perlu menghubungkan ulang di tengah sesi.
// Keputusan Hans 26 Nov 2026: bawaan UAT 8 jam (sama dengan batas maksimum), supaya responden tidak perlu
// menghubungkan ulang di tengah sesi uji.
export const DEFAULT_EXTENSION_TTL_SEC = 8 * 60 * 60 // 8 jam
export const MIN_EXTENSION_TTL_SEC = 60  // umur minimum 60 detik
export const MAX_EXTENSION_TTL_SEC = 8 * 60 * 60 // 8 jam

// Regex UUID (8-4-4-4-12 heksadesimal, `i` = tidak peduli huruf besar/kecil) untuk memeriksa id pengguna di klaim.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// Daftar regex pengenal rahasia placeholder yang tidak boleh dipakai: "change-me"/"change_me"/"changeme", "your-secret"/"your-32-char-key" dan sejenisnya, "encryption-key-here", dan awalan "applify-default-key". Mencegah rahasia contoh dari `.env.example` terpakai di produksi.
const PLACEHOLDER_RE = [/change[-_ ]?me/i, /your[-_ ](\d+[-_ ])?(char|secret|key)/i, /encryption-key-here/i, /^applify-default-key/i]

// Env: peta nama variabel lingkungan ke nilai (bentuk `process.env`).
type Env = Record<string, string | undefined>

// ExtensionTokenConfigError: galat konfigurasi (rahasia belum diatur atau lemah). Properti `code` tetap 'extension_token_not_configured'; rute memetakannya menjadi jawaban 503. `readonly code = '...'` = nilai tetap yang tidak bisa diubah.
export class ExtensionTokenConfigError extends Error {
  readonly code = 'extension_token_not_configured'  // kode galat tetap; rute memetakannya ke jawaban 503
  constructor(message: string) {  // pesan penjelasan
    super(message)  // teruskan pesan ke kelas induk `Error`
    this.name = 'ExtensionTokenConfigError'  // nama galat
  }
}

// ExtensionTokenClaims: isi (payload) token: `typ` ('applify_ext'), `scope`, `sub` (id pengguna), `jti` (id unik token), `ver` (versi untuk pencabutan), `iat` (diterbitkan, detik Unix), `exp` (kedaluwarsa, detik Unix).
export interface ExtensionTokenClaims {
  typ: 'applify_ext'  // jenis token: selalu applify_ext
  scope: typeof EXTENSION_SCOPE  // cakupan: hanya extension:apply
  sub: string  // id pengguna (UUID)
  jti: string  // id unik token
  ver: number  // versi token untuk pencabutan massal
  iat: number  // waktu terbit (detik epoch)
  exp: number  // waktu kedaluwarsa (detik epoch)
}

// VerifyExtensionTokenResult: hasil verifikasi: sukses membawa `claims`, `userId`, `tokenVersion`; gagal membawa `reason`: missing, malformed, invalid_signature, invalid_claims, expired (union dengan penanda `ok`).
export type VerifyExtensionTokenResult =
  | { ok: true; claims: ExtensionTokenClaims; userId: string; tokenVersion: number }  // sukses: klaim, id pengguna, dan versi token
  | { ok: false; reason: 'missing' | 'malformed' | 'invalid_signature' | 'invalid_claims' | 'expired' }  // gagal: alasan penolakan

// resolveMasterSecret: menentukan rahasia induk. Urutan: (1) `EXTENSION_TOKEN_SECRET` bila ada: minimal 32 karakter dan bukan placeholder, kalau tidak lempar `ExtensionTokenConfigError`; (2) bila tidak ada, pakai kunci sesi `SESSION_ENCRYPTION_KEY` lewat `requireSessionKey`
// (galatnya dibungkus menjadi `ExtensionTokenConfigError`). Tidak ada rahasia bawaan (fail-closed).
function resolveMasterSecret(env: Env = process.env): string {
  const dedicated = (env.EXTENSION_TOKEN_SECRET ?? '').trim()  // rahasia khusus token ekstensi, bila ada
  if (dedicated) {  // ada: pakai itu
    if (dedicated.length < 32 || PLACEHOLDER_RE.some((p) => p.test(dedicated))) {  // kurang dari 32 karakter atau placeholder: tolak
      throw new ExtensionTokenConfigError('EXTENSION_TOKEN_SECRET minimal 32 karakter dan bukan placeholder.')  // galat konfigurasi (gagal tertutup)
    }
    return dedicated  // rahasia sah
  }
  try {  // tidak ada rahasia khusus: pakai kunci sesi
    return requireSessionKey(env)  // ambil kunci sesi
  } catch (err) {  // kunci sesi bermasalah
    if (err instanceof SessionKeyConfigError) {  // galat konfigurasi kunci sesi
      throw new ExtensionTokenConfigError(  // bungkus menjadi galat konfigurasi token
        sessionKeyProblem(env) ?? 'EXTENSION_TOKEN_SECRET atau SESSION_ENCRYPTION_KEY belum dikonfigurasi.'  // pesan penjelasan masalah kunci
      )
    }
    throw err  // galat lain dilempar apa adanya
  }
}

// deriveHmacKey: menurunkan kunci HMAC 32 byte dari rahasia induk memakai HKDF-SHA256 dengan salt dan info tetap yang khusus token ekstensi ("domain" terpisah dari penggunaan rahasia lain). `Buffer.from(...)` membungkus hasil (ArrayBuffer) menjadi Buffer.
function deriveHmacKey(secret: string): Buffer {
  return Buffer.from(  // ubah hasil HKDF menjadi Buffer
    crypto.hkdfSync(  // HKDF-SHA256: turunkan kunci 32 byte
      'sha256',  // fungsi hash
      Buffer.from(secret, 'utf8'),  // rahasia induk sebagai byte
      Buffer.from('applify/extension-token/salt'),  // salt tetap khusus token ekstensi
      Buffer.from('applify/extension-token/hmac-sha256/v1'),  // info tetap: memisahkan kunci ini dari pemakaian rahasia yang sama di tempat lain
      32  // panjang kunci 32 byte
    )
  )
}

// createExtensionToken: menerbitkan token baru.
//
// Parameter: `userId` (harus UUID), `opts` ({ ttlSec?, ver?, now?, env? }). Nilai kembali: `{ token, expiresAt (ISO), scope, ttlSeconds, tokenVersion }`.
// Langkah kerja:
// 1. Validasi `userId` UUID (galat bila tidak).
// 2. `ver` = bilangan bulat >= 1 yang diberikan pemanggil, atau 1.
// 3. Rahasia induk -> kunci HMAC.
// 4. TTL: angka dari `opts.ttlSec` (bawaan 8 jam) dibulatkan ke bawah lalu dijepit ke rentang 60 detik sampai 8 jam (`Math.max(min, Math.min(max, ...))`).
// 5. Susun klaim (jti = 12 byte acak heksadesimal), `payload` = JSON klaim dalam base64url, `signingInput` = awalan + payload, tanda tangan = HMAC-SHA256(signingInput) base64url.
// 6. Token = `signingInput` + `.` + tanda tangan.
// Efek samping: tidak ada (tidak menyimpan token; stateless). Kalau diubah: menaikkan batas TTL memperpanjang jendela bahaya bila token bocor.
export function createExtensionToken(
  userId: string,  // id pengguna (UUID)
  opts?: { ttlSec?: number; ver?: number; now?: Date; env?: Env }  // opsi: umur token, versi, jam, dan env (untuk tes)
): { token: string; expiresAt: string; scope: typeof EXTENSION_SCOPE; ttlSeconds: number; tokenVersion: number } {  // hasil: token, waktu kedaluwarsa, cakupan, umur, versi
  if (!UUID_RE.test(userId)) {  // id pengguna bukan UUID
    throw new Error('userId harus UUID valid untuk membuat token ekstensi')  // tolak: token tidak diterbitkan untuk id aneh
  }
  const ver = typeof opts?.ver === 'number' && Number.isInteger(opts.ver) && opts.ver >= 1 ? opts.ver : 1  // versi: bilangan bulat minimal 1, selain itu 1
  const secret = resolveMasterSecret(opts?.env)  // rahasia induk (melempar galat konfigurasi bila belum diatur)
  const key = deriveHmacKey(secret)  // kunci HMAC turunan
  const nowSec = Math.floor((opts?.now ?? new Date()).getTime() / 1000)  // waktu sekarang dalam detik
  const rawTtl = Number(opts?.ttlSec ?? DEFAULT_EXTENSION_TTL_SEC)  // umur yang diminta (bawaan 8 jam)
  const ttlSec = Math.max(  // jepit umur ke rentang yang diizinkan
    MIN_EXTENSION_TTL_SEC,  // minimal 60 detik
    Math.min(MAX_EXTENSION_TTL_SEC, Number.isFinite(rawTtl) ? Math.floor(rawTtl) : DEFAULT_EXTENSION_TTL_SEC)  // maksimal 8 jam; angka tak terbatas jatuh ke bawaan
  )
  const exp = nowSec + ttlSec  // waktu kedaluwarsa

  const claims: ExtensionTokenClaims = {  // isi (klaim) token
    typ: 'applify_ext',  // jenis token
    scope: EXTENSION_SCOPE,  // cakupan
    sub: userId,  // pemilik token
    jti: crypto.randomBytes(12).toString('hex'),  // id acak 12 byte (24 karakter heksadesimal)
    ver,  // versi token
    iat: nowSec,  // waktu terbit
    exp,  // waktu kedaluwarsa
  }
  const payloadB64 = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url')  // klaim dikodekan JSON, lalu base64url
  const signingInput = `${EXTENSION_TOKEN_PREFIX}${payloadB64}`  // bahan yang ditandatangani: awalan + payload
  const sigB64 = crypto.createHmac('sha256', key).update(signingInput).digest('base64url')  // tanda tangan HMAC-SHA256 (base64url)
  return {  // hasil
    token: `${signingInput}.${sigB64}`,  // token = bahan + titik + tanda tangan
    expiresAt: new Date(exp * 1000).toISOString(),  // waktu kedaluwarsa dalam ISO
    scope: EXTENSION_SCOPE,  // cakupan
    ttlSeconds: ttlSec,  // umur dalam detik
    tokenVersion: ver,  // versi token
  }
}

// verifyExtensionToken: memverifikasi token. Nilai kembali: `VerifyExtensionTokenResult`; melempar `ExtensionTokenConfigError` hanya bila rahasia belum dikonfigurasi.
//
// Langkah kerja (urutan memastikan tanda tangan diperiksa SEBELUM isi dipercaya):
// 1. Token kosong/bukan string = `missing`; tidak berawalan `ext_tok_v1.` = `malformed`.
// 2. Pisahkan `payload` dan `tanda tangan` pada titik; harus tepat satu titik dan keduanya tidak kosong, kalau tidak `malformed`.
// 3. Hitung tanda tangan yang diharapkan; bandingkan dengan `timingSafeEqual` (panjang harus sama dulu). Beda = `invalid_signature`.
// 4. Dekode payload (base64url) lalu `JSON.parse`; gagal = `malformed`.
// 5. Periksa bentuk klaim: `typ`, `scope` persis, `sub` UUID, `jti` string, `ver` (bila ada) bilangan bulat >= 1, `iat` dan `exp` angka terbatas; salah = `invalid_claims`.
// 6. Waktu: `exp <= sekarang` atau `iat` lebih dari 60 detik di masa depan (toleransi selisih jam) = `expired`.
// 7. `ver` bawaan 1 bila tidak ada (token lama tanpa versi tetap valid). Kembalikan klaim, userId, versi.
// Kalau diubah: memindahkan pemeriksaan tanda tangan ke setelah `JSON.parse` memberi penyerang cara memicu kode penguraian pada data tak terpercaya; menghapus `timingSafeEqual` membuka serangan pewaktuan.
export function verifyExtensionToken(
  token: string | null | undefined,  // token dari header
  opts?: { now?: Date; env?: Env }  // opsi: jam dan env (untuk tes)
): VerifyExtensionTokenResult {  // hasil verifikasi
  if (!token || typeof token !== 'string') return { ok: false, reason: 'missing' }  // kosong atau bukan string: missing
  const secret = resolveMasterSecret(opts?.env)  // rahasia induk
  if (!token.startsWith(EXTENSION_TOKEN_PREFIX)) return { ok: false, reason: 'malformed' }  // tidak berawalan format: malformed
  const rest = token.slice(EXTENSION_TOKEN_PREFIX.length)  // buang awalan
  const dotIdx = rest.indexOf('.')  // posisi titik pemisah payload dan tanda tangan
  if (dotIdx <= 0 || rest.indexOf('.', dotIdx + 1) !== -1) return { ok: false, reason: 'malformed' }  // titik tidak ada di depan, atau lebih dari satu: malformed

  const payloadB64 = rest.slice(0, dotIdx)  // payload base64url
  const sigB64 = rest.slice(dotIdx + 1)  // tanda tangan base64url
  if (!payloadB64 || !sigB64) return { ok: false, reason: 'malformed' }  // salah satu kosong: malformed

  const key = deriveHmacKey(secret)  // kunci HMAC turunan
  const expectedSig = crypto.createHmac('sha256', key).update(`${EXTENSION_TOKEN_PREFIX}${payloadB64}`).digest('base64url')  // tanda tangan yang seharusnya
  const sigBuf = Buffer.from(sigB64, 'utf8')  // tanda tangan dari token
  const expBuf = Buffer.from(expectedSig, 'utf8')  // tanda tangan yang diharapkan
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {  // beda panjang atau tidak sama; `timingSafeEqual` membandingkan dalam waktu tetap agar tidak bocor lewat pengukuran waktu
    return { ok: false, reason: 'invalid_signature' }  // tanda tangan salah
  }

  let parsed: any  // klaim hasil urai
  try {  // coba urai payload
    parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'))  // base64url ke JSON
  } catch {  // gagal urai
    return { ok: false, reason: 'malformed' }  // malformed
  }

  if (  // periksa bentuk klaim
    !parsed ||  // ada
    typeof parsed !== 'object' ||  // berupa objek
    parsed.typ !== 'applify_ext' ||  // jenis token benar
    parsed.scope !== EXTENSION_SCOPE ||  // cakupan benar
    typeof parsed.sub !== 'string' ||  // `sub` berupa string
    !UUID_RE.test(parsed.sub) ||  // `sub` berupa UUID
    typeof parsed.jti !== 'string' ||  // `jti` berupa string
    (parsed.ver !== undefined && (!Number.isInteger(parsed.ver) || parsed.ver < 1)) ||  // `ver` (bila ada) bilangan bulat minimal 1
    !Number.isFinite(parsed.iat) ||  // `iat` angka terbatas
    !Number.isFinite(parsed.exp)  // `exp` angka terbatas
  ) {
    return { ok: false, reason: 'invalid_claims' }  // klaim tidak sah
  }

  const nowSec = Math.floor((opts?.now ?? new Date()).getTime() / 1000)  // waktu sekarang dalam detik
  if (parsed.exp <= nowSec || parsed.iat > nowSec + 60) {  // sudah lewat, atau terbit lebih dari 60 detik di masa depan (selisih jam)
    return { ok: false, reason: 'expired' }  // kedaluwarsa
  }

  const tokenVersion = typeof parsed.ver === 'number' ? parsed.ver : 1  // versi token; token lama tanpa `ver` dianggap 1
  return { ok: true, claims: { ...parsed, ver: tokenVersion } as ExtensionTokenClaims, userId: parsed.sub, tokenVersion }  // sukses: klaim lengkap, id pengguna, dan versi
}

// extractBearerToken: mengambil token dari header `Authorization: Bearer <token>`. Bukan string atau tidak berawalan "Bearer " = null; `slice(7)` membuang tujuh karakter awalan; kosong = null.
export function extractBearerToken(authHeader: unknown): string | null {
  if (typeof authHeader !== 'string') return null  // bukan string: null
  if (!authHeader.startsWith('Bearer ')) return null  // tanpa awalan "Bearer ": null
  const tok = authHeader.slice(7).trim()  // ambil token, buang spasi
  return tok || null  // kosong: null
}

// isExtensionOriginAllowed: menentukan apakah origin ekstensi boleh lewat CORS (U2B-11). Dipakai services/cors-options.ts.
//
// Parameter: `origin` (header Origin), `env`. Nilai kembali: boolean. Aturan urut:
// 1. Tanpa origin = false. Origin web (`https://`, `http://`, `*`) tidak pernah dilonggarkan oleh fungsi ini.
// 2. Bila `EXTENSION_ORIGINS` diisi (daftar dipisah koma): wajib cocok persis dengan salah satu.
// 3. Bila `ALLOW_DEV_EXTENSION_ORIGINS=true`: format resmi ID ekstensi Chromium diterima, yaitu regex `^chrome-extension:\/\/[a-p]{32}$` (tepat 32 huruf a sampai p).
// 4. Selain itu: produksi, staging, atau deploy cloud (Railway/Vercel) = TOLAK (fail-closed); hanya pengembangan lokal (`NODE_ENV` kosong/development/test tanpa env cloud) menerima format ID resmi.
// Kalau diubah: melonggarkan langkah 4 membuat extension sembarang (bukan milik Applify) lolos CORS di produksi.
/**
 * Validasi origin khusus Chrome/Edge Extension di CORS server (U2B-11):
 *   - Tidak pernah melonggarkan origin web (`https://`, `http://`, `*`).
 *   - Jika `EXTENSION_ORIGINS` diisi (daftar dipisah koma), wajib cocok persis dengan daftar tersebut.
 *   - Jika kosong di produksi, staging/preview, atau lingkungan cloud (Railway/Vercel), TOLAK seluruh origin ekstensi
 *     (fail-closed): `EXTENSION_ORIGINS` wajib diisi dengan ID ekstensi Applify sendiri.
 *   - Hanya di pengembangan lokal (`NODE_ENV` kosong/`development`/`test` tanpa env cloud, atau `ALLOW_DEV_EXTENSION_ORIGINS=true`)
 *     format resmi ID ekstensi Chromium (`chrome-extension://<32-char a-p>`) diizinkan otomatis.
 */
export function isExtensionOriginAllowed(origin: string | undefined, env: Env = process.env): boolean {
  if (!origin) return false  // tanpa Origin: ditolak (khusus ekstensi)
  const configured = (env.EXTENSION_ORIGINS ?? '')  // daftar origin dari env `EXTENSION_ORIGINS`
    .split(',')  // pisah dengan koma
    .map((s) => s.trim())  // buang spasi
    .filter(Boolean)  // buang entri kosong
  if (configured.length > 0) {  // daftar terisi
    return configured.includes(origin)  // origin harus ada di daftar
  }
  if ((env.ALLOW_DEV_EXTENSION_ORIGINS ?? '').trim().toLowerCase() === 'true') {  // mode pengembangan: izinkan pola ekstensi apa pun
    return /^chrome-extension:\/\/[a-p]{32}$/.test(origin)  // pola `chrome-extension://` + 32 huruf a-p
  }
  // `isLocalEnv`: true bila NODE_ENV kosong, 'development', atau 'test'. `isCloudDeploy`: true bila ada variabel khas Railway (`RAILWAY_ENVIRONMENT`, `RAILWAY_SERVICE_ID`) atau Vercel (`VERCEL_ENV`).
  const nodeEnv = (env.NODE_ENV ?? '').trim().toLowerCase()
  const isLocalEnv = nodeEnv === '' || nodeEnv === 'development' || nodeEnv === 'test'  // lingkungan lokal bila NODE_ENV kosong, development, atau test
  const isCloudDeploy = Boolean(  // true bila ada variabel khas hosting cloud
    (env.RAILWAY_ENVIRONMENT ?? '').trim() ||  // Railway: nama lingkungan
    (env.RAILWAY_SERVICE_ID ?? '').trim() ||  // Railway: id layanan
    (env.VERCEL_ENV ?? '').trim()  // Vercel: nama lingkungan
  )
  if (!isLocalEnv || isCloudDeploy) return false  // bukan lingkungan lokal, atau berjalan di cloud: pola pengembangan ditolak
  return /^chrome-extension:\/\/[a-p]{32}$/.test(origin)  // lokal murni: pola `chrome-extension://` + 32 huruf a-p
}
