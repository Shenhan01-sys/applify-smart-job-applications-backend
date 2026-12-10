// Modul `crypto` bawaan Node.js; di file ini dipakai `crypto.randomBytes` untuk nonce dan id tiket acak.
/*
 * RUTE OAUTH GOOGLE UNTUK MENYAMBUNGKAN GMAIL (api/routes/oauth.ts)
 *
 * PERAN FILE
 * Mengurus "Hubungkan Gmail" di halaman Pengaturan. Dengan Gmail tersambung, Applify bisa mengirim lamaran lewat email atas nama pengguna
 * (scope `gmail.send`). Ini alur OAuth 2.0 Authorization Code: pengguna dialihkan ke Google, menyetujui izin, lalu Google mengembalikannya
 * ke backend membawa `code` yang ditukar menjadi access token dan refresh token. Token disimpan TERENKRIPSI di tabel `platform_sessions`
 * (platform 'gmail'). Rute lain di file ini: status sambungan dan putuskan sambungan (cabut izin di Google dan hapus baris).
 *
 * POSISI DI ALUR APPLIFY
 * - Pemanggil: frontend halaman Pengaturan (src/components/EmailApplyPanel.tsx, src/lib/gmailCallback.ts, src/services/automationApi.ts) dan BROWSER pengguna
 *   (redirect dari dan ke Google). Didaftarkan di api/index.ts dengan prefix `/api/oauth` DI LUAR blok ber-auth, karena rute `start` dan `callback`
 *   dipanggil lewat navigasi browser (tidak membawa header Authorization). Rute yang butuh identitas memverifikasi JWT sendiri lewat `requireUser`.
 * - Memanggil: services/token-crypto.ts (enkripsi token, tanda tangan `state`, hash nonce), services/replay-guard.service.ts (tiket sekali pakai),
 *   services/deploy-config.ts (URL frontend), services/notifications.service.ts (notifikasi Telegram saat tersambung), Google OAuth dan API userinfo.
 * - Yang memakai token tersimpan: worker (worker/src/handlers/emailApply.ts) dan layanan email apply, yang membaca platform_sessions dan memperbarui token.
 *
 * ANALOGI LARAVEL
 * Mirip Laravel Socialite: `redirect()` ke Google lalu `callback()` menukar kode menjadi token. Bedanya, di sini semuanya ditulis manual:
 * `state` ditandatangani HMAC (setara parameter `state` Socialite) ditambah cookie nonce sebagai pengaman CSRF tambahan. Kolom token dienkripsi seperti
 * `Crypt::encryptString()` Laravel.
 *
 * ALUR LENGKAP (dua langkah supaya cookie nonce first-party)
 * 1. Frontend POST /google/init dengan JWT pengguna -> backend membuat TIKET bertanda tangan (berlaku 120 detik, sekali pakai) dan mengembalikan `{ url }` ke host backend.
 * 2. Browser dinavigasi langsung ke GET /google/start?ticket=... -> backend memeriksa tiket, menandainya sudah dipakai, membuat nonce acak, memasang cookie HttpOnly berisi HASH nonce,
 *    lalu mengalihkan (302) ke halaman izin Google dengan `state` bertanda tangan (berisi uid, nonce, dan masa berlaku 10 menit).
 * 3. Google mengalihkan ke GET /google/callback?code=...&state=... -> backend memeriksa tanda tangan `state`, mencocokkan hash nonce dari `state` dengan cookie (membuktikan browser
 *    yang kembali adalah browser yang memulai), menukar `code` dengan token, memastikan scope gmail.send disetujui, menyimpan token terenkripsi, lalu redirect ke /settings?gmail=connected
 *    (atau /settings?gmail=error&reason=... bila gagal).
 * Mengapa dua langkah: dulu cookie diset pada respons `fetch` lintas situs (vercel.app ke railway.app) dan dibuang peramban yang memblokir cookie pihak ketiga (Brave, Safari), sehingga callback selalu gagal `session_mismatch`.
 *
 * SIKLUS REQUEST FASTIFY
 * Rute publik: request masuk -> onRequest (CORS) -> parsing -> TANPA authMiddleware -> handler. `/google/init`, `/google` (langsung), `/status`, `/disconnect` memanggil `requireUser`
 * (verifikasi JWT di dalam handler, setara middleware auth yang dipanggil manual); `/google/start` dan `/google/callback` dilindungi tiket dan `state` bertanda tangan.
 * Jawaban redirect memakai `reply.redirect(url)` (HTTP 302), bukan JSON.
 *
 * DAFTAR ISI
 * - Konstanta: `OAUTH_NONCE_COOKIE`, `OAUTH_STATE_TTL_SEC`, `OAUTH_START_TTL_SEC`, `GMAIL_SEND_SCOPE`, `SCOPES`, `MULTI_TENANT_SUFFIXES`, `CC_SECOND_LEVEL`.
 * - Fungsi murni: `registrableSiteHeuristic`, `isHttpsOAuthRequest`, `isCrossSiteOAuthOrigin`, `parseCookieValue`, `serializeOAuthNonceCookie`.
 * - `OAuthRoutesOptions` : opsi plugin untuk tes.
 * - `oauthRoutes` : plugin; POST /google/init, GET /google/start, GET /google, GET /google/callback, GET /status, POST /disconnect.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * - "Untuk apa `state` dan nonce?" `state` bertanda tangan mencegah pihak lain mengarang callback dengan `uid` korban; nonce di cookie mencegah serangan CSRF/session fixation karena
 *   hanya browser yang memulai alur yang memegang cookie yang cocok. Tanda tangan dibandingkan dengan `timingSafeStringEqual`.
 * - "Kenapa token disimpan terenkripsi, bukan teks biasa?" Refresh token Google memberi akses kirim email jangka panjang. `encrypt` (AES-256-GCM) dari services/token-crypto.ts
 *   dipakai sebelum INSERT; kunci dari env OAUTH_TOKEN_ENCRYPTION_KEY atau SESSION_ENCRYPTION_KEY.
 * - "Apa yang terjadi bila Google tidak mengirim refresh_token?" Kode memakai refresh_token lama dari baris yang ada; bila tidak ada sama sekali, baris disimpan tidak aktif dengan
 *   penanda `missing_refresh_token` dan pengguna diminta menyambung ulang (`no_refresh_token`).
 * - "Kenapa scope diperiksa lagi sesudah kembali dari Google?" Pengguna boleh membatalkan salah satu izin di layar persetujuan Google; tanpa `gmail.send` sambungan tidak berguna dan ditolak (`scope_denied`).
 */
import crypto from 'crypto'
// Tipe Fastify (lingkup server, opsi plugin, permintaan, jawaban). Hanya tipe, hilang saat kompilasi.
import { FastifyInstance, FastifyPluginOptions, FastifyRequest, FastifyReply } from 'fastify'
// `createClient` membuat klien Supabase. Di sini dipakai pada `defaultRequireUser` untuk memverifikasi JWT pengguna lewat `auth.getUser`.
import { createClient } from '@supabase/supabase-js'
// Dari services/token-crypto.ts: `encrypt`/`decrypt` (AES-256-GCM untuk token Google), `signState`/`verifyState` (membuat dan memeriksa string bertanda tangan HMAC berisi data + masa berlaku),
// `hashOAuthNonce` (hash nonce untuk disimpan di cookie), `timingSafeStringEqual` (perbandingan string waktu konstan).
import {
  decrypt,  // decrypt: membuka blob terenkripsi (AES-256-GCM) kembali jadi teks JSON
  encrypt,  // encrypt: mengunci blob token sebelum disimpan ke kolom session_data
  hashOAuthNonce,  // hashOAuthNonce: hash SHA-256 nonce; yang disimpan di cookie hanya hash-nya, bukan nonce asli
  signState,  // signState: membuat string "data.tandatangan" (HMAC) yang tidak bisa dipalsukan klien
  timingSafeStringEqual,  // timingSafeStringEqual: banding dua string dalam waktu tetap, supaya hash tidak bisa ditebak lewat selisih waktu
  verifyState,  // verifyState: memeriksa tanda tangan dan masa berlaku, lalu mengembalikan data aslinya (melempar galat bila salah)
} from '../../services/token-crypto.js'
// Dipakai hanya untuk mengirim pesan Telegram saat Gmail berhasil tersambung.
import { notificationsService } from '../../services/notifications.service.js'
// Mengambil URL frontend utama dari env FRONTEND_URL (yang pertama bila ada beberapa) sebagai tujuan redirect akhir.
import { primaryFrontendUrl } from '../../services/deploy-config.js'
// Pencatat token sekali pakai: mengembalikan `duplicate: true` bila id tiket sudah pernah dipakai.
import { consumeReplayToken } from '../../services/replay-guard.service.js'

// Mengambil klien Supabase server secara malas (dynamic import api/index.ts) agar modul ini aman di-import di tes tanpa menyalakan server.
const getDbDefault = async (): Promise<any> => (await import('../index.js')).supabase

// Nama cookie nonce. `OAUTH_STATE_TTL_SEC` = umur `state` (600 detik = 10 menit), yaitu waktu bagi pengguna menyelesaikan layar izin Google.
export const OAUTH_NONCE_COOKIE = 'applify_oauth_nonce'
export const OAUTH_STATE_TTL_SEC = 600  // 600 detik = 10 menit: batas waktu pengguna menyelesaikan layar izin Google sebelum `state` hangus
/** Umur tiket mulai OAuth (navigasi langsung ke backend). Pendek dan sekali pakai. */
export const OAUTH_START_TTL_SEC = 120

// Scope OAuth = izin yang diminta ke Google. `gmail.send` hanya mengizinkan KIRIM email (tidak membaca kotak masuk).
export const GMAIL_SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send'

// Daftar scope digabung dengan spasi (format Google). Scope kedua `userinfo.email` hanya untuk membaca alamat email akun yang tersambung agar bisa ditampilkan di UI.
export const SCOPES = [
  GMAIL_SEND_SCOPE,
  // Non-sensitif: hanya untuk membaca alamat email akun Gmail yang tersambung (ditampilkan di UI).
  'https://www.googleapis.com/auth/userinfo.email',
].join(' ')

// Daftar akhiran domain tempat banyak pengguna berbeda menumpang subdomain (mis. xxx.vercel.app dan yyy.vercel.app milik pihak berbeda), sehingga subdomain berbeda dianggap situs berbeda (cross-site).
/** Suffix hosting multi-tenant pada Public Suffix List: subdomain berbeda tetap dihitung cross-site. */
const MULTI_TENANT_SUFFIXES = [
  'vercel.app',  // Vercel (hosting frontend)
  'up.railway.app',  // subdomain Railway (hosting backend)
  'railway.app',  // domain induk Railway
  'netlify.app',  // Netlify
  'herokuapp.com',  // Heroku
  'pages.dev',  // Cloudflare Pages
  'workers.dev',  // Cloudflare Workers
  'github.io',  // GitHub Pages
  'onrender.com',  // Render
  'fly.dev',  // Fly.io
  'appspot.com',  // Google App Engine
]

// Tingkat kedua pada domain negara dua huruf (mis. `co` pada `example.co.id`), dipakai agar `example.co.id` dihitung sebagai satu situs, bukan `co.id`.
const CC_SECOND_LEVEL = new Set(['co', 'com', 'ac', 'or', 'net', 'org', 'gov', 'edu', 'web', 'my'])

/**
 * Menebak "situs terdaftar" (registrable domain / eTLD+1) dari nama host tanpa pustaka Public Suffix List penuh.
 * Parameter: `hostname`. Nilai kembali: nama situs, mis. 'app.example.com' -> 'example.com', 'a.b.co.id' -> 'b.co.id', 'x.vercel.app' -> 'x.vercel.app'.
 * Langkah: (1) bila host diakhiri salah satu suffix multi-tenant, kembalikan host utuh; (2) pecah per titik; bila <= 2 bagian kembalikan apa adanya; (3) bila TLD dua huruf dan bagian kedua ada di `CC_SECOND_LEVEL`, ambil 3 bagian terakhir; (4) selain itu ambil 2 bagian terakhir.
 * Hanya heuristik (perkiraan): domain khusus yang tidak ada di daftar bisa salah tebak. Kalau diubah: hasil menentukan apakah cookie memakai SameSite=None atau Lax.
 */
function registrableSiteHeuristic(hostname: string): string {
  // Ubah nama host ke huruf kecil supaya perbandingan tidak peka huruf besar/kecil.
  const host = hostname.toLowerCase()
  // Cek dulu apakah host termasuk hosting multi-tenant: kalau ya, seluruh host dianggap satu situs sendiri.
  for (const suffix of MULTI_TENANT_SUFFIXES) {
    if (host === suffix || host.endsWith(`.${suffix}`)) return host  // host sama persis dengan akhiran, atau berakhiran `.akhiran`: kembalikan host utuh (xxx.vercel.app beda situs dengan yyy.vercel.app)
  }
  // Pecah host menjadi bagian-bagian per titik, buang bagian kosong (`filter(Boolean)` membuang string kosong).
  const parts = host.split('.').filter(Boolean)
  if (parts.length <= 2) return host  // host sederhana (contoh `localhost` atau `example.com`): sudah berupa situs terdaftar, kembalikan apa adanya
  const tld = parts[parts.length - 1]  // bagian terakhir = TLD (contoh `id` pada example.co.id)
  const sld = parts[parts.length - 2]  // bagian kedua dari belakang = tingkat kedua (contoh `co`)
  // Kasus domain negara dua huruf dengan tingkat kedua umum (contoh `example.co.id`): situsnya tiga bagian terakhir.
  if (tld.length === 2 && CC_SECOND_LEVEL.has(sld) && parts.length >= 3) {
    return parts.slice(-3).join('.')  // ambil tiga bagian terakhir: `example.co.id`
  }
  return parts.slice(-2).join('.')  // kasus biasa: ambil dua bagian terakhir (`example.com`), `slice(-2)` = dua elemen terakhir array
}

/**
 * Apakah permintaan dianggap HTTPS (menentukan atribut `Secure` cookie).
 * Benar bila: NODE_ENV=production, atau header X-Forwarded-Proto (dari reverse proxy seperti Railway) berisi https, atau protokol permintaan https, atau redirect URI Google berawalan https://.
 * `Pick<FastifyRequest, 'protocol' | 'headers'>` = tipe yang hanya mengambil dua properti (memudahkan tes).
 */
export function isHttpsOAuthRequest(
  request: Pick<FastifyRequest, 'protocol' | 'headers'>,  // permintaan dari Fastify; hanya field `protocol` dan `headers` yang dibaca (`Pick` memilih sebagian tipe)
  redirectUri: string,  // URI callback Google dari env; skema-nya (http/https) ikut jadi petunjuk
  env: Record<string, string | undefined> = process.env  // env bisa diganti saat tes; bawaannya `process.env`
): boolean {
  // Di produksi (NODE_ENV=production) selalu anggap HTTPS, meski header proxy hilang, supaya cookie selalu `Secure`.
  if ((env.NODE_ENV ?? '').trim().toLowerCase() === 'production') return true
  // Header `x-forwarded-proto` diisi proxy (Railway) berisi skema asli dari browser; ambil nilai pertama bila ada
  // beberapa (dipisah koma).
  const fwdProto = String(request.headers['x-forwarded-proto'] ?? '').split(',')[0].trim().toLowerCase()
  // Skema terbaca https dari header atau dari koneksi langsung: HTTPS.
  if (fwdProto === 'https' || request.protocol === 'https') return true
  // Terakhir, tebak dari URI callback: bila diawali `https://`, anggap HTTPS.
  return redirectUri.trim().toLowerCase().startsWith('https://')
}

/**
 * Apakah permintaan berasal dari situs yang berbeda dengan host backend (mis. frontend di vercel.app memanggil backend di railway.app).
 * Parameter: header Origin, header host (atau x-forwarded-host), dan redirect URI sebagai cadangan host tujuan. Nilai kembali: boolean.
 * Langkah: tanpa Origin -> false; ambil host asal dan host tujuan (dari header host, cadangan dari redirect URI); sama -> false; selain itu bandingkan `registrableSiteHeuristic` keduanya.
 * Kalau diubah: salah deteksi cross-site membuat cookie memakai SameSite yang salah dan callback bisa gagal `session_mismatch`.
 */
export function isCrossSiteOAuthOrigin(
  originHeader: unknown,  // nilai header `Origin` (asal permintaan dari browser); bertipe unknown agar dicek manual
  hostHeader: unknown,  // nilai header `Host` (nama host backend)
  redirectUri: string  // URI callback Google, dipakai bila header Host kosong
): boolean {
  // Tanpa header Origin (bukan permintaan lintas asal dari browser) berarti bukan cross-site.
  if (typeof originHeader !== 'string' || !originHeader.trim()) return false
  let originHost: string  // host asal permintaan (frontend)
  try {  // `new URL(...)` bisa melempar galat bila Origin bukan URL sah
    originHost = new URL(originHeader).hostname.toLowerCase()  // ambil nama host dari Origin, huruf kecil
  } catch {  // Origin rusak: anggap bukan cross-site
    return false  // keluar dengan false agar alur tidak diblokir
  }
  let targetHost = ''  // host tujuan (backend); mulai kosong
  // Utamakan header Host (nilai pertama bila proxy menumpuk beberapa host).
  if (typeof hostHeader === 'string' && hostHeader.trim()) {
    const first = hostHeader.split(',')[0].trim()  // ambil host pertama sebelum koma
    try {
      targetHost = new URL(`http://${first}`).hostname.toLowerCase()  // bentuk URL palsu `http://host` agar `new URL` bisa memisahkan nama host dari port
    } catch {
      targetHost = first.split(':')[0].toLowerCase()  // cadangan: potong manual di tanda `:` (buang port)
    }
  }
  // Header Host kosong: pakai host dari URI callback sebagai tujuan.
  if (!targetHost) {
    try {
      targetHost = new URL(redirectUri).hostname.toLowerCase()  // ambil host dari URI callback Google
    } catch {
      return false  // URI callback pun rusak: anggap bukan cross-site
    }
  }
  if (originHost === targetHost) return false  // host asal sama dengan host tujuan: jelas bukan cross-site
  return registrableSiteHeuristic(originHost) !== registrableSiteHeuristic(targetHost)  // bandingkan "situs terdaftar" keduanya; beda berarti cross-site (contoh vercel.app vs railway.app)
}

/**
 * Membaca satu nilai cookie dari header `Cookie` mentah (format `a=1; b=2`).
 * Langkah: pecah per `;`; untuk tiap bagian cari tanda `=`, bandingkan nama (setelah trim), ambil nilai lalu `decodeURIComponent` (bila gagal, pakai nilai mentah). Nilai kembali: nilai cookie atau null.
 */
export function parseCookieValue(cookieHeader: unknown, name: string): string | null {
  // Header Cookie kosong atau bukan string: tidak ada cookie, kembalikan null.
  if (typeof cookieHeader !== 'string' || !cookieHeader.trim()) return null
  // Header Cookie berbentuk `a=1; b=2`; pecah per `;` lalu periksa tiap pasangan.
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=')  // posisi tanda `=` pertama
    if (idx <= 0) continue  // tidak ada `=` (atau di posisi 0): bagian ini bukan pasangan sah, lewati
    const key = part.slice(0, idx).trim()  // nama cookie
    if (key !== name) continue  // bukan cookie yang dicari: lanjut ke pasangan berikutnya
    const rawVal = part.slice(idx + 1).trim()  // nilai mentah cookie (masih ter-encode URL)
    try {
      return decodeURIComponent(rawVal)  // kembalikan nilai yang sudah di-decode dari `%xx`
    } catch {
      return rawVal  // bila decode gagal (karakter `%` rusak), kembalikan nilai mentah
    }
  }
  return null  // sampai habis dan tidak ketemu: null
}

/**
 * Menyusun string header `Set-Cookie` untuk cookie nonce.
 * Atribut: `HttpOnly` (tidak terbaca JavaScript), `Path` = path callback (cookie hanya dikirim ke callback), `SameSite` (Lax atau None), `Max-Age`; `Expires` tahun 1970 bila `clear` (menghapus cookie); `Secure` bila diminta atau bila SameSite=None (wajib oleh peramban).
 * Nilai kembali: string atribut digabung dengan "; ".
 */
function serializeOAuthNonceCookie(
  value: string,  // isi cookie (hash nonce, atau string kosong saat menghapus)
  opts: { callbackPath: string; maxAgeSec: number; secure: boolean; sameSite: 'Lax' | 'None'; clear?: boolean }  // opsi: path callback, umur dalam detik, flag Secure, SameSite, dan penanda `clear` untuk menghapus
): string {
  // Susun atribut cookie sebagai larik, lalu digabung dengan `; ` di akhir.
  const parts = [
    `${OAUTH_NONCE_COOKIE}=${encodeURIComponent(value)}`,  // pasangan nama=nilai; nilai di-encode agar aman di header
    'HttpOnly',  // HttpOnly: JavaScript di halaman tidak bisa membaca cookie ini (anti-XSS)
    `Path=${opts.callbackPath}`,  // Path dibatasi ke path callback saja, jadi cookie tidak ikut ke rute lain
    `SameSite=${opts.sameSite}`,  // SameSite mengatur apakah cookie ikut pada permintaan lintas situs
    `Max-Age=${opts.maxAgeSec}`,  // Max-Age: umur cookie dalam detik (0 = langsung dihapus)
  ]
  if (opts.clear) parts.push('Expires=Thu, 01 Jan 1970 00:00:00 GMT')  // untuk menghapus cookie, set tanggal kedaluwarsa di masa lalu
  if (opts.secure || opts.sameSite === 'None') parts.push('Secure')  // Secure wajib bila HTTPS, dan SameSite=None selalu mensyaratkan Secure (aturan browser)
  return parts.join('; ')  // gabungkan semua atribut jadi satu string header
}

// Opsi plugin untuk tes: database tiruan, `resolveUserId` pengganti verifikasi JWT, `fetchImpl` pengganti fetch (agar tes tidak memanggil Google), `notify` pengganti Telegram, `env`, dan `callbackPath`.
export interface OAuthRoutesOptions extends FastifyPluginOptions {
  db?: any  // database tiruan untuk tes (bawaan: klien Supabase asli)
  resolveUserId?: (request: FastifyRequest, reply: FastifyReply) => Promise<string | null>  // pengganti verifikasi JWT di tes; mengembalikan id pengguna atau null
  fetchImpl?: typeof fetch  // pengganti `fetch` di tes supaya tidak memanggil Google sungguhan
  notify?: (msg: string) => Promise<unknown>  // pengganti pengiriman Telegram di tes
  env?: Record<string, string | undefined>  // pengganti `process.env` di tes
  callbackPath?: string  // path callback yang dipaksa di tes
}

/**
 * Plugin Fastify untuk kelompok /api/oauth (prefix dipasang di api/index.ts).
 * Parameter: `app`, `opts` (bawaan `{}`). Nilai kembali: Promise kosong. Efek samping: mendaftarkan enam rute dan membuat Map `usedStartTickets` di memori (cadangan pencatat tiket sekali pakai).
 */
export async function oauthRoutes(app: FastifyInstance, opts: OAuthRoutesOptions = {}) {
  // Dependensi plugin yang dapat diganti tes: `env`, `getDb`, `fetchFn` (bawaan fetch global), `notifyFn` (bawaan kirim Telegram), `callbackPath` (path callback; bawaan dari prefix plugin + '/google/callback' dan merapikan garis miring ganda).
  const env = opts.env ?? process.env  // env yang dipakai plugin: dari opsi (tes) atau `process.env` (produksi)
  const getDb = async (): Promise<any> => opts.db ?? getDbDefault()  // ambil klien database: tiruan dari opsi bila ada, kalau tidak klien Supabase asli
  const fetchFn = opts.fetchImpl ?? fetch  // fungsi fetch: tiruan dari opsi atau `fetch` bawaan Node 18+
  const notifyFn = opts.notify ?? ((msg: string) => notificationsService.sendTelegram(msg))  // fungsi notifikasi: tiruan dari opsi atau kirim pesan Telegram lewat notificationsService
  const callbackPath = opts.callbackPath ?? (`${app.prefix || ''}/google/callback`.replace(/\/+/g, '/') || '/api/oauth/google/callback')  // path callback: dari prefix plugin (`/api/oauth`) + `/google/callback`; `replace(/\/+/g, '/')` merapikan garis miring ganda

  // Konfigurasi dibaca lewat fungsi (bukan konstanta) agar selalu membaca nilai env terbaru dan tes bisa mengganti `env`. Redirect URI bawaan mengarah ke localhost (hanya untuk pengembangan); produksi wajib mengisi GOOGLE_REDIRECT_URI.
  const googleClientId = () => env.GOOGLE_CLIENT_ID || ''  // client id aplikasi Google (publik, ada di URL izin); kosong bila belum dikonfigurasi
  const googleClientSecret = () => env.GOOGLE_CLIENT_SECRET || ''  // client secret aplikasi Google (RAHASIA; hanya dipakai saat menukar kode, tidak pernah dikirim ke browser)
  const googleRedirectUri = () => env.GOOGLE_REDIRECT_URI || 'http://localhost:4000/api/oauth/google/callback'  // URI callback terdaftar di Google Cloud Console; harus sama persis dengan yang dikirim ke Google
  const frontendUrl = () => primaryFrontendUrl(env.FRONTEND_URL, 'http://localhost:5173')  // URL frontend tujuan redirect akhir; bawaan localhost hanya untuk pengembangan

  // Verifikasi JWT di dalam rute publik: ambil Bearer token, tanyakan ke Supabase Auth (`auth.getUser`), kembalikan `user.id` atau jawab 401 dan kembalikan null.
  // Pola ini sama dengan api/middleware/auth.ts tetapi dipanggil manual di handler (tanpa percobaan ulang dan tanpa 503).
  const defaultRequireUser = async (request: FastifyRequest, reply: FastifyReply): Promise<string | null> => {
    // Ambil header `Authorization` (bentuk `Bearer <jwt>`).
    const authHeader = request.headers.authorization
    // Header tidak ada atau bukan `Bearer ...`: tolak.
    if (!authHeader?.startsWith('Bearer ')) {
      reply.status(401).send({ error: 'Missing or invalid authorization header' })  // balas 401 dengan pesan galat
      return null  // null memberi tahu pemanggil bahwa jawaban sudah dikirim
    }
    const token = authHeader.substring(7)  // buang 7 karakter awalan `Bearer ` sehingga tinggal JWT-nya
    const client = createClient(env.SUPABASE_URL!, env.SUPABASE_SERVICE_ROLE_KEY!)  // klien Supabase sementara dengan service role, hanya untuk memanggil `auth.getUser`
    // Tanyakan ke Supabase Auth: token sah dan milik siapa? Mengembalikan `{ data: { user }, error }`.
    const { data: { user }, error } = await client.auth.getUser(token)
    if (error || !user) {  // token salah/kedaluwarsa atau pengguna tidak ada: tolak 401
      reply.status(401).send({ error: 'Invalid token' })  // balas 401 `Invalid token`
      return null
    }
    return user.id  // token sah: kembalikan id pengguna (UUID)
  }
  // Tes boleh memberi `resolveUserId` sendiri; produksi memakai `defaultRequireUser`.
  // `??` memakai pengganti dari tes bila ada, kalau tidak (undefined/null) memakai verifikasi JWT asli.
  const requireUser = opts.resolveUserId ?? defaultRequireUser

  // (Penjelasan tambahan untuk blok kode di bawahnya.) `startPath` = path rute /google/start (turunan dari path callback). `usedStartTickets` = Map cadangan penanda tiket yang sudah dipakai.
  // `issueStartUrl(userId)` membuat tiket (`signState` berisi tujuan 'gmail_start', uid, id unik acak `jti`, dan waktu kedaluwarsa 120 detik) lalu membentuk URL absolut ke host backend (origin dari redirect URI Google).
  // `failRedirect` mengalihkan peramban ke /settings di frontend dengan kode alasan, bukan menjawab JSON, karena pemanggilnya navigasi browser.
  /**
   * Alur dua langkah agar cookie nonce selalu first-party (24 Nov 2026). Dulu cookie di-set pada respons fetch
   * dari frontend (vercel.app) ke backend (railway.app); Brave, Safari, dan Chrome dengan blokir cookie pihak
   * ketiga membuangnya, sehingga callback selalu gagal session_mismatch. Sekarang POST /google/init (butuh JWT)
   * hanya menerbitkan tiket bertanda tangan, berlaku 120 detik dan sekali pakai; peramban lalu dinavigasi ke
   * GET /google/start?ticket=... di host backend, yang memasang cookie nonce sebagai cookie first-party
   * (SameSite=Lax) dan meneruskan ke Google. Callback tetap memeriksa state + nonce seperti sebelumnya.
   */
  const startPath = callbackPath.replace(/\/callback$/, '/start')
  const usedStartTickets = new Map<string, number>()  // penampung cadangan tiket start yang sudah dipakai (id tiket -> waktu kedaluwarsa), dipakai bila tabel replay tidak tersedia
  const callbackOrigin = () => {  // asal URL callback (skema + host + port) untuk membentuk URL absolut ke backend sendiri
    try {
      return new URL(googleRedirectUri()).origin  // ambil bagian `origin` dari URI callback
    } catch {
      return ''  // URI rusak: kembalikan string kosong (URL menjadi relatif)
    }
  }
  // Buat URL mulai OAuth berisi tiket bertanda tangan, dipakai frontend untuk berpindah halaman.
  function issueStartUrl(userId: string): string {
    const ticket = signState({  // `signState` mengeluarkan string bertanda tangan HMAC berisi data di bawah
      purpose: 'gmail_start',  // tujuan tiket; membedakannya dari `state` OAuth biasa
      uid: userId,  // id pengguna pemilik tiket
      jti: crypto.randomBytes(12).toString('hex'),  // id acak sekali pakai (12 byte acak jadi 24 karakter hex); dicatat agar tiket tidak bisa dipakai ulang
      exp: Date.now() + OAUTH_START_TTL_SEC * 1000,  // waktu kedaluwarsa dalam milidetik: sekarang + 120 detik
    })
    return `${callbackOrigin()}${startPath}?ticket=${encodeURIComponent(ticket)}`  // URL absolut ke /google/start dengan tiket (di-encode agar aman di query string)
  }
  const failRedirect = (reply: FastifyReply, reason: string) =>  // helper: redirect ke halaman Pengaturan frontend dengan kode alasan galat di query
    reply.redirect(`${frontendUrl()}/settings?gmail=error&reason=${encodeURIComponent(reason)}`)  // alasan di-encode supaya karakter khusus tidak merusak URL

  /**
   * Memulai alur OAuth sebenarnya: membuat nonce, memasang cookie, dan mengembalikan URL halaman izin Google.
   * Langkah kerja:
   * 1. Buat nonce acak 16 byte (heksadesimal) dan `state` bertanda tangan berisi uid, nonce, dan kedaluwarsa 10 menit.
   * 2. Tentukan atribut cookie: `secure` (HTTPS?) dan `crossSite`; SameSite=None hanya bila cross-site DAN HTTPS (None mensyaratkan Secure), selain itu Lax.
   * 3. Pasang header Set-Cookie berisi HASH nonce (bukan nonce mentah).
   * 4. Susun URL Google: client_id, redirect_uri, response_type=code, scope, access_type=offline (agar dapat refresh token), prompt=consent (selalu minta persetujuan agar refresh token dikirim), dan state.
   * Efek samping: menulis header respons (Set-Cookie). Kalau diubah: menaruh nonce mentah di cookie mengurangi manfaat pengaman; menghapus `access_type=offline` membuat Google tidak mengirim refresh token.
   */
  function startOAuthFlow(request: FastifyRequest, reply: FastifyReply, userId: string): string {
    const nonce = crypto.randomBytes(16).toString('hex')  // nonce acak 16 byte (32 karakter hex); mengikat permintaan ini ke browser pengguna (anti-CSRF)
    // `state` = data bertanda tangan yang dikembalikan Google apa adanya pada callback.
    const state = signState({
      uid: userId,  // id pengguna pemilik alur
      nonce,  // nonce asli (di cookie hanya hash-nya)
      exp: Date.now() + OAUTH_STATE_TTL_SEC * 1000,  // kedaluwarsa 10 menit dari sekarang
    })

    // Apakah permintaan HTTPS? Menentukan atribut Secure cookie.
    const secure = isHttpsOAuthRequest(request, googleRedirectUri(), env)
    // Apakah permintaan lintas situs? Menentukan SameSite cookie.
    const crossSite = isCrossSiteOAuthOrigin(
      request.headers.origin,  // header Origin
      request.headers['x-forwarded-host'] ?? request.headers.host,  // host asli: `x-forwarded-host` (diisi proxy) lebih diutamakan daripada Host
      googleRedirectUri()  // URI callback sebagai cadangan
    )
    // Chrome/Firefox memblokir penyimpanan Set-Cookie SameSite=Lax pada respons fetch cross-site (mis. *.vercel.app -> *.up.railway.app).
    // Pada same-site / localhost tetap SameSite=Lax sesuai syarat keamanan; pada cross-site HTTPS memakai SameSite=None; Secure.
    const sameSite: 'Lax' | 'None' = crossSite && secure ? 'None' : 'Lax'

    // Pasang header `Set-Cookie` yang berisi hash nonce; cookie ini dibaca lagi pada callback.
    reply.header(
      'Set-Cookie',  // nama header
      serializeOAuthNonceCookie(hashOAuthNonce(nonce), {  // nilai cookie = hash nonce (bukan nonce asli)
        callbackPath,  // cookie hanya berlaku di path callback
        maxAgeSec: OAUTH_STATE_TTL_SEC,  // umur cookie sama dengan umur state
        secure,  // flag Secure
        sameSite,  // SameSite hasil keputusan di atas
      })
    )

    // Kembalikan URL layar izin Google beserta parameter OAuth (`URLSearchParams` menyusun query string dan meng-encode
    // nilainya).
    return (
      'https://accounts.google.com/o/oauth2/v2/auth?' +  // endpoint otorisasi Google OAuth 2.0
      new URLSearchParams({  // gabungkan string dasar dengan query string
        client_id: googleClientId(),  // id aplikasi kita di Google
        redirect_uri: googleRedirectUri(),  // ke mana Google mengarahkan browser setelah izin diberikan
        response_type: 'code',  // `code`: minta kode otorisasi (alur Authorization Code)
        scope: SCOPES,  // izin yang diminta (kirim email + baca alamat email)
        access_type: 'offline',  // `offline`: minta refresh token supaya worker bisa kirim email tanpa pengguna hadir
        prompt: 'consent',  // `consent`: selalu tampilkan layar izin agar Google mengirim refresh token lagi
        state,  // `state` bertanda tangan; Google mengembalikannya utuh pada callback
      }).toString()
    )
  }

  /**
   * Menghapus cookie nonce dengan menimpanya (Max-Age=0 dan Expires di masa lalu). Dipanggil pada callback agar nonce tidak bisa dipakai ulang.
   */
  function clearNonceCookie(request: FastifyRequest, reply: FastifyReply) {
    const secure = isHttpsOAuthRequest(request, googleRedirectUri(), env)  // cek HTTPS agar atribut Secure pada cookie penghapus sama dengan saat dipasang
    // Pasang cookie dengan nama sama, isi kosong, dan umur 0 supaya browser menghapusnya.
    reply.header(
      'Set-Cookie',  // nama header
      serializeOAuthNonceCookie('', {  // isi kosong
        callbackPath,  // path harus sama dengan saat cookie dipasang, kalau tidak browser tidak menghapusnya
        maxAgeSec: 0,  // umur 0 detik
        secure,  // flag Secure
        sameSite: 'Lax',  // SameSite longgar cukup untuk penghapusan
        clear: true,  // tambahkan `Expires` di masa lalu
      })
    )
  }

  // POST /api/oauth/google/init : langkah 1. Butuh JWT. Jawaban: `{ url }` yang harus dibuka frontend lewat navigasi browser (bukan fetch). 503 bila GOOGLE_CLIENT_ID belum diisi.
  // `if (!userId) return reply` : bila verifikasi gagal, `requireUser` sudah menjawab 401; `return reply` memberi tahu Fastify bahwa jawaban sudah dikirim.
  // ---- POST /api/oauth/google/init — terbitkan URL OAuth + cookie hash nonce HttpOnly ----
  app.post('/google/init', async (request, reply) => {
    // Verifikasi JWT pengguna; bila gagal `requireUser` sudah membalas 401.
    const userId = await requireUser(request, reply)
    if (!userId) return reply  // tidak login: hentikan, balasan sudah dikirim
    // Cek konfigurasi: tanpa GOOGLE_CLIENT_ID fitur Gmail tidak bisa dipakai.
    if (!googleClientId()) {
      return reply.status(503).send({ error: 'Gmail not configured (GOOGLE_CLIENT_ID missing)' })  // 503 Service Unavailable: server belum dikonfigurasi (bukan salah pengguna)
    }
    return { url: issueStartUrl(userId) }  // kembalikan `{ url }`: URL tiket yang akan dibuka frontend lewat navigasi browser
  })

  // GET /api/oauth/google/start?ticket=... : langkah 2 (navigasi browser). Tiket diperiksa tanda tangan dan kedaluwarsanya (`verifyState`), tujuannya harus 'gmail_start' (state OAuth biasa tidak boleh dipakai sebagai tiket), lalu `consumeReplayToken` memastikan tiket belum pernah dipakai.
  // Bila ada kegagalan, redirect ke /settings dengan `reason=invalid_state` atau `not_configured`. Bila lolos: redirect 302 ke Google lewat `startOAuthFlow`.
  // ---- GET /api/oauth/google/start — navigasi langsung peramban: tiket sekali pakai -> cookie nonce first-party -> Google ----
  app.get('/google/start', async (request, reply) => {
    // Ambil `ticket` dari query string (`?ticket=...`); `?? {}` mencegah galat bila query kosong.
    const { ticket } = (request.query ?? {}) as { ticket?: unknown }
    if (!googleClientId()) return failRedirect(reply, 'not_configured')  // tanpa client id: kembali ke Pengaturan dengan alasan `not_configured`
    if (typeof ticket !== 'string' || !ticket) return failRedirect(reply, 'invalid_state')  // tiket kosong atau bukan string: tolak sebagai `invalid_state`
    let payload: { purpose?: unknown; uid?: unknown; jti?: unknown; exp?: unknown }  // bentuk payload tiket (field belum tentu ada, jadi bertipe unknown)
    try {  // `verifyState` melempar galat bila tanda tangan salah atau tiket lewat 120 detik
      payload = verifyState(ticket, OAUTH_START_TTL_SEC)  // periksa tanda tangan dan umur maksimum tiket
    } catch {
      return failRedirect(reply, 'invalid_state')  // tiket palsu/kedaluwarsa: tolak
    }
    // State OAuth biasa (uid + nonce) tidak boleh dipakai sebagai tiket, dan sebaliknya (tiket tidak punya nonce).
    if (payload?.purpose !== 'gmail_start' || typeof payload.uid !== 'string' || !payload.uid || typeof payload.jti !== 'string') {
      return failRedirect(reply, 'invalid_state')  // tiket bukan tiket mulai: tolak
    }
    const now = Date.now()  // waktu sekarang (ms)
    const expiresAtMs = typeof payload.exp === 'number' ? payload.exp : now + OAUTH_START_TTL_SEC * 1000  // waktu kedaluwarsa tiket; bila tidak ada angka, pakai sekarang + 120 detik
    // Mengambil database untuk pencatat tiket: `opts.db` (tes) atau klien asli; `.catch(() => null)` dan `?.supabase ?? null` membuat nilai null bila impor gagal, lalu `consumeReplayToken` memakai Map di memori sebagai cadangan.
    const db = opts.db ?? ((await import('../index.js').catch(() => null))?.supabase ?? null)
    // Catat id tiket sebagai "sudah dipakai"; bila sudah pernah tercatat, hasilnya `duplicate: true`.
    const replay = await consumeReplayToken(db, {
      scope: 'oauth_start_ticket',  // kelompok penanda replay
      tokenId: payload.jti,  // id unik tiket (jti)
      expiresAtMs,  // kapan catatan boleh dibuang
      nowMs: now,  // waktu sekarang
      fallbackMap: usedStartTickets,  // penampung memori cadangan bila tabel database tidak bisa dipakai
    })
    if (replay.duplicate) return failRedirect(reply, 'invalid_state')  // tiket sudah pernah dipakai (dipakai ulang atau diputar ulang): tolak
    return reply.redirect(startOAuthFlow(request, reply, payload.uid))  // redirect 302 ke layar izin Google; `startOAuthFlow` sekaligus memasang cookie nonce
  })

  // GET /api/oauth/google : jalur langsung (butuh JWT di header Authorization, jadi bukan jalur utama frontend yang memakai init lalu start); langsung memulai alur dan redirect ke Google. Dikunci supaya tidak menerima `uid` mentah dari query string.
  // ---- GET /api/oauth/google — dikunci: menolak ?uid= mentah tanpa otorisasi JWT (Audit 11 #3) ----
  app.get('/google', async (request, reply) => {
    const userId = await requireUser(request, reply)  // verifikasi JWT (jalur langsung, tanpa tiket)
    if (!userId) return reply  // tidak login: hentikan
    // Cek konfigurasi Google OAuth.
    if (!googleClientId()) {
      return reply.status(503).send({ error: 'Gmail not configured (GOOGLE_CLIENT_ID missing)' })  // 503 bila GOOGLE_CLIENT_ID kosong
    }
    return reply.redirect(startOAuthFlow(request, reply, userId))  // mulai alur OAuth: pasang cookie nonce lalu redirect ke Google
  })

  // GET /api/oauth/google/callback : langkah 3, dipanggil Google lewat redirect browser. Semua kegagalan menjadi redirect ke /settings dengan kode alasan tetap (tanpa teks galat internal).
  // Urutan pemeriksaan: error dari Google -> parameter code dan state ada -> client id dan secret terisi -> `verifyState` -> hash nonce cocok dengan cookie (`session_mismatch`) -> tukar code dengan token (`token_exchange`) -> scope gmail.send diberikan (`scope_denied`)
  // -> pertahankan refresh token lama bila Google tidak mengirim -> ambil alamat email (best-effort) -> enkripsi dan simpan (`storage`) -> notifikasi Telegram -> redirect `connected`.
  // Efek samping: UPSERT ke platform_sessions (gmail), menghapus cookie nonce, panggilan HTTP ke Google, pesan Telegram.
  // ---- GET /api/oauth/google/callback — Google redirects here ----
  app.get('/google/callback', async (request, reply) => {
    // Destructuring query string: `code` (kode otorisasi dari Google), `state` (string yang kita kirim), `error` (diisi Google bila pengguna menolak).
    const { code, state, error } = request.query as any
    // Selalu hapus cookie nonce sesudah callback, baik berhasil maupun gagal.
    const cookieNonceHash = parseCookieValue(request.headers.cookie, OAUTH_NONCE_COOKIE)
    clearNonceCookie(request, reply)  // hapus cookie nonce di jawaban ini

    // Semua kegagalan callback kembali ke halaman Pengaturan dengan kode alasan tetap, bukan JSON mentah di tab
    // OAuth. Validasi state dan nonce tetap ketat (tidak ada penukaran kode atau penyimpanan token pada kegagalan);
    // yang berubah hanya bentuk jawabannya. Teks galat internal tidak ikut dikirim.
    // Penolong lokal: setiap kegagalan menjadi redirect ke halaman Pengaturan dengan `reason` yang di-encode URL.
    const fail = (reason: string) => reply.redirect(`${frontendUrl()}/settings?gmail=error&reason=${encodeURIComponent(reason)}`)

    // Pengguna menekan "Batal" di Google: Google mengirim `error=access_denied`; teruskan maksimal 80 karakter sebagai
    // alasan.
    if (error) return fail(String(error).slice(0, 80))
    // `code` dan `state` wajib ada dan berupa string; kalau tidak, parameter callback rusak.
    if (!code || !state || typeof code !== 'string' || typeof state !== 'string') {
      return fail('missing_params')  // alasan `missing_params`
    }
    if (!googleClientId() || !googleClientSecret()) {  // tanpa client id/secret server tidak bisa menukar kode
      return fail('not_configured')  // alasan `not_configured`
    }

    let uid: string  // id pengguna dari state (diisi di dalam blok try)
    let nonce: string  // nonce asli dari state
    try {  // `verifyState` melempar galat bila tanda tangan salah atau state lewat 10 menit
      // `verifyState<T>` memakai generics: `<{ uid?: unknown; nonce?: unknown }>` memberi tahu TypeScript bentuk payload yang diharapkan. Fungsi melempar galat bila tanda tangan salah atau sudah kedaluwarsa (ditangkap `catch` di bawah). `typeof ... !== 'string'` memastikan tipe isi karena payload dibaca dari teks.
      const payload = verifyState<{ uid?: unknown; nonce?: unknown }>(state)
      // Payload harus berisi `uid` dan `nonce` bertipe string dan tidak kosong.
      if (typeof payload?.uid !== 'string' || !payload.uid || typeof payload?.nonce !== 'string' || !payload.nonce) {
        return fail('invalid_state')  // payload tidak lengkap: tolak
      }
      uid = payload.uid  // simpan id pengguna dari state yang sudah terverifikasi
      nonce = payload.nonce  // simpan nonce asli untuk dihash
    } catch {
      return fail('invalid_state')  // state palsu atau kedaluwarsa: tolak
    }

    const expectedNonceHash = hashOAuthNonce(nonce)  // hash nonce dari state; harus sama dengan hash di cookie browser
    // Pemeriksaan anti-CSRF: hash nonce di cookie browser harus sama dengan hash nonce yang ada di `state`. Dibandingkan dalam waktu konstan.
    if (!cookieNonceHash || !timingSafeStringEqual(cookieNonceHash, expectedNonceHash)) {
      return fail('session_mismatch')  // cookie hilang atau beda (permintaan callback datang dari browser lain): tolak `session_mismatch`
    }

    // Menukar kode otorisasi menjadi token lewat POST form ke endpoint token Google (`application/x-www-form-urlencoded`; `URLSearchParams` membentuk badan format itu). Hanya status dan potongan 300 karakter jawaban yang dicatat saat gagal.
    // Exchange authorization code for tokens.
    let tokens: any  // jawaban token Google: `{ access_token, refresh_token?, expires_in, scope, token_type }` (belum diketik, jadi `any`)
    try {  // galat jaringan atau JSON rusak akan ditangkap di `catch` di bawah
      // POST ke endpoint token Google (`https://oauth2.googleapis.com/token`) menukar kode sekali pakai menjadi token.
      const tokenResp = await fetchFn('https://oauth2.googleapis.com/token', {
        method: 'POST',  // metode POST
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },  // badan berformat form-urlencoded
        body: new URLSearchParams({  // `URLSearchParams` menyusun badan `code=...&client_id=...`
          code,  // kode otorisasi dari Google
          client_id: googleClientId(),  // id aplikasi
          client_secret: googleClientSecret(),  // rahasia aplikasi; hanya dikirim server-ke-server
          redirect_uri: googleRedirectUri(),  // harus sama persis dengan redirect_uri pada langkah izin
          grant_type: 'authorization_code',  // jenis tukar: kode otorisasi
        }),
      })  // penutup badan dan opsi fetch
      // Status bukan 2xx (contoh 400 `invalid_grant` karena kode sudah dipakai): catat dan gagal.
      if (!tokenResp.ok) {
        const text = await tokenResp.text()  // baca teks galat dari Google
        console.error('[oauth] token exchange failed:', tokenResp.status, text.slice(0, 300))  // log hanya status dan 300 karakter awal agar tidak membocorkan token
        return fail('token_exchange')  // kembali ke Pengaturan dengan alasan `token_exchange`
      }
      tokens = await tokenResp.json()  // jawaban sukses di-parse jadi objek
    } catch (e: any) {  // galat jaringan atau timeout
      console.error('[oauth] token exchange error:', e?.name ?? 'Error')  // log hanya nama galat, bukan isinya (bisa berisi data sensitif)
      return fail('token_exchange')  // gagal: alasan `token_exchange`
    }
    if (!tokens?.access_token) return fail('token_exchange')  // jawaban tanpa access_token dianggap gagal

    // Google mengizinkan pengguna membatalkan salah satu scope di layar izin.
    // Tanpa scope gmail.send, sesi tidak boleh disimpan aktif — tolak dengan scope_denied.
    // Scope yang benar-benar diberikan: string dipecah dengan regex `\s+` (satu atau lebih spasi), di-trim, dan dibuang yang kosong (`filter(Boolean)`).
    const grantedScopes =
      typeof tokens.scope === 'string'  // bila `scope` bertipe string, pecah
        ? tokens.scope.split(/\s+/).map((s: string) => s.trim()).filter(Boolean)  // pecah per spasi, rapikan, buang kosong
        : []  // bukan string: daftar kosong
    // Pastikan izin kirim email benar-benar diberikan.
    if (!grantedScopes.includes(GMAIL_SEND_SCOPE)) {
      console.warn('[oauth] callback missing required gmail.send scope')  // log peringatan tanpa data pengguna
      return fail('scope_denied')  // pengguna mencabut izin kirim di layar Google: tolak `scope_denied`
    }

    const db = await getDb()  // ambil klien database (tiruan di tes)

    // Google hanya mengirim refresh_token pada persetujuan pertama (atau prompt=consent). Bila kosong, pertahankan
    // refresh_token lama dari baris yang ada; bila tidak ada sama sekali, sambungan TIDAK boleh ditandai aktif penuh.
    // Refresh token = kunci jangka panjang untuk meminta access token baru. Dibaca dari jawaban Google; bila kosong, dicari di baris lama (dekripsi blob lama, ambil refresh_token). `missingRefresh` = true bila tetap tidak ada.
    let refreshToken: string | undefined = typeof tokens.refresh_token === 'string' && tokens.refresh_token ? tokens.refresh_token : undefined
    // Tanpa refresh token baru, coba pakai yang lama dari database.
    if (!refreshToken) {
      try {  // pembacaan baris lama bisa gagal; tidak boleh menggagalkan callback
        const { data: prev } = await db  // padanan SQL: SELECT session_data FROM platform_sessions WHERE user_id = ? AND platform = 'gmail' LIMIT 1
          .from('platform_sessions')  // tabel sesi platform (padanan model `PlatformSession` di Laravel)
          .select('session_data')  // hanya kolom `session_data` yang dibutuhkan
          .eq('user_id', uid)  // hanya milik pengguna ini
          .eq('platform', 'gmail')  // khusus platform gmail
          .maybeSingle()  // `maybeSingle()` = 0 atau 1 baris (null bila tidak ada), tidak melempar galat
        if (prev?.session_data?.encrypted) {  // ada blob terenkripsi di baris lama
          const old = JSON.parse(decrypt(prev.session_data.encrypted))  // buka blob dengan `decrypt` lalu ubah JSON jadi objek
          if (typeof old?.refresh_token === 'string' && old.refresh_token) refreshToken = old.refresh_token  // pakai refresh token lama bila ada
        }
      } catch {  // blob lama rusak
        // Baris lama tidak terbaca: anggap tidak ada refresh_token sebelumnya.
      }
    }  // akhir pencarian refresh token lama
    const missingRefresh = !refreshToken  // benar bila tidak ada refresh token sama sekali (baru maupun lama)

    // Alamat Gmail yang tersambung: best-effort. Gagal/timeout TIDAK boleh menggagalkan penyambungan,
    // dan JANGAN mewarisi gmail_email dari baris sesi lama (pengguna bisa menyambungkan akun Gmail lain
    // tanpa menekan Putuskan lebih dulu; fallback null jujur lebih aman daripada alamat pengirim yang salah).
    // Alamat email akun Gmail yang tersambung diambil dari endpoint userinfo, dengan batas waktu 5 detik (`AbortSignal.timeout(5_000)`; `5_000` = 5000 ms). Bila gagal, nilainya tetap null dan penyambungan tidak digagalkan.
    let gmailEmail: string | null = null
    try {  // ambil alamat email akun Google yang tersambung (best-effort)
      // GET ke `https://www.googleapis.com/oauth2/v2/userinfo` dengan Bearer access token; jawaban `{ email, ... }`.
      const uiResp = await fetchFn('https://www.googleapis.com/oauth2/v2/userinfo', {
        headers: { Authorization: `Bearer ${tokens.access_token}` },  // header Authorization berisi access token yang baru didapat
        signal: AbortSignal.timeout(5_000),  // batalkan permintaan bila lewat 5 detik (tidak boleh menggantung callback)
      })
      if (uiResp.ok) {  // status 2xx
        const ui: any = await uiResp.json()  // ubah JSON jadi objek
        const e = typeof ui?.email === 'string' ? ui.email.trim().toLowerCase() : ''  // normalisasi email: string, buang spasi, huruf kecil; bila bukan string jadi kosong
        if (e.includes('@')) gmailEmail = e  // email valid bila mengandung `@`
        else console.warn('[oauth] userinfo returned no valid email field')  // jawaban tanpa email sah: log saja
      } else {  // status bukan 2xx
        console.warn('[oauth] userinfo fetch failed:', uiResp.status)  // log kode status saja
      }
    } catch (e: any) {  // timeout atau galat jaringan
      console.warn('[oauth] userinfo fetch error:', e?.name ?? 'Error')  // log nama galat; email tetap null dan sambungan tetap lanjut
    }

    // `blob` = isi rahasia (access token, refresh token, kedaluwarsa, scope) sebagai JSON, lalu dienkripsi dengan `encrypt(blob)` sebelum disimpan. `expiry_date` bawaan = sekarang + `expires_in` detik (bawaan 3600 detik).
    const blob = JSON.stringify({
      access_token: tokens.access_token,  // token akses jangka pendek (biasanya 1 jam)
      refresh_token: refreshToken,  // refresh token (jangka panjang); bisa undefined dan hilang dari JSON
      expiry_date: tokens.expiry_date ?? Date.now() + (tokens.expires_in ?? 3600) * 1000,  // kedaluwarsa: dari Google bila ada, kalau tidak sekarang + `expires_in` detik (bawaan 3600 detik)
      scope: tokens.scope ?? SCOPES,  // scope yang diberikan, atau daftar scope kita bila Google tidak menyebut
    })

    // UPSERT = INSERT, atau UPDATE bila baris (user_id, platform) sudah ada (`onConflict: 'user_id,platform'`). Padanan SQL: INSERT INTO platform_sessions (...) VALUES (...) ON CONFLICT (user_id, platform) DO UPDATE SET ...
    // `is_active` bernilai `!missingRefresh`: tanpa refresh token sambungan tidak ditandai aktif.
    const { error: upErr } = await db
      .from('platform_sessions')  // tabel `platform_sessions`
      .upsert(  // `upsert` = INSERT, atau UPDATE bila kunci (user_id, platform) sudah ada
        {  // satu objek baris yang disimpan
          user_id: uid,  // pemilik sesi
          platform: 'gmail',  // jenis platform
          session_data: missingRefresh  // `session_data` JSON: blob terenkripsi + alamat email; bila tanpa refresh token ditambah penanda `refresh_failed`
            ? { encrypted: encrypt(blob), refresh_failed: 'missing_refresh_token', gmail_email: gmailEmail }  // varian tanpa refresh token: tanda `missing_refresh_token` memicu "perlu sambung ulang" di /status
            : { encrypted: encrypt(blob), gmail_email: gmailEmail },  // varian normal
          is_active: !missingRefresh,  // aktif hanya bila ada refresh token
          expires_at: new Date(  // `expires_at` = waktu kedaluwarsa access token sebagai ISO
            tokens.expiry_date ?? Date.now() + (tokens.expires_in ?? 3600) * 1000  // ambil dari Google bila ada, atau sekarang + expires_in
          ).toISOString(),  // ubah ke teks ISO 8601 untuk kolom timestamptz
          last_used_at: new Date().toISOString(),  // catat kapan terakhir dipakai (sekarang)
        },
        { onConflict: 'user_id,platform' }  // target konflik: pasangan kolom unik `user_id,platform`
      )

    // Penyimpanan gagal (mis. database mati).
    if (upErr) {
      console.error('[oauth] failed to persist gmail token:', upErr.message)  // log pesan galat database saja (token tidak ikut dicatat)
      return fail('storage')  // alasan `storage`
    }

    // Tanpa refresh token worker tidak bisa memperbarui token, jadi sambungan ditolak.
    if (missingRefresh) {
      console.warn('[oauth] google tidak mengirim refresh_token dan tidak ada yang lama: sesi ditandai perlu sambung ulang')  // log peringatan
      return fail('no_refresh_token')  // alasan `no_refresh_token`; pengguna diminta menyambung ulang
    }

    try {  // notifikasi Telegram bersifat opsional
      await notifyFn(`✅ Applify: Gmail connected for user ${uid}`)  // kirim pesan "Gmail connected" lewat fungsi notifikasi
    } catch (e: any) {  // gagal kirim Telegram tidak boleh menggagalkan callback
      console.warn('[oauth] connect notification failed:', e?.name ?? 'Error')  // log nama galat saja
    }
    return reply.redirect(`${frontendUrl()}/settings?gmail=connected`)  // sukses: redirect ke Pengaturan dengan `gmail=connected`
  })

  // GET /api/oauth/status : apakah Gmail pengguna tersambung. Jawaban: `{ gmail, connected, needs_reconnect, email }`. Isi blob terenkripsi TIDAK pernah dikirim.
  // `needs_reconnect` benar bila worker menandai `refresh_failed: 'invalid_grant'`, baris tidak aktif, atau access token kedaluwarsa dan tidak ada refresh token. Blob yang tidak terbaca dianggap tidak diketahui (tidak dituduh rusak).
  // ---- GET /api/oauth/status — is the current user's Gmail connected? ----
  // `needs_reconnect`: refresh terakhir ditolak Google dengan invalid_grant (cabut akses, sandi diganti, token
  // kedaluwarsa). Worker menandai baris `platform_sessions` (session_data.refresh_failed = 'invalid_grant');
  // menyambungkan ulang menimpa session_data sehingga penanda hilang. Isi blob terenkripsi tidak pernah dikirim.
  app.get('/status', async (request, reply) => {
    const userId = await requireUser(request, reply)  // verifikasi JWT
    if (!userId) return reply  // tidak login: hentikan
    const db = await getDb()  // ambil klien database
    // Baca sesi Gmail pengguna. Padanan SQL: SELECT is_active, expires_at, session_data FROM platform_sessions WHERE
    // user_id = ? AND platform = 'gmail' LIMIT 1.
    const { data } = await db
      .from('platform_sessions')  // tabel `platform_sessions`
      .select('is_active, expires_at, session_data')  // kolom yang dibutuhkan
      .eq('user_id', userId)  // hanya milik pengguna ini (pagar antar-pengguna)
      .eq('platform', 'gmail')  // khusus gmail
      .maybeSingle()  // 0 atau 1 baris
    if (!data) return { gmail: false, connected: false, needs_reconnect: false, email: null }  // belum pernah menyambung: semua penanda false
    const now = new Date()  // waktu sekarang
    const accessExpired = Boolean(data.expires_at) && new Date(data.expires_at) <= now  // access token sudah lewat bila ada `expires_at` dan waktunya <= sekarang
    // Tanpa refresh_token, access token yang sudah kedaluwarsa tidak bisa diperbarui. Blob yang tidak terbaca
    // dianggap tidak diketahui (tidak dituduh rusak).
    let noRefreshToken = data.session_data?.refresh_failed === 'missing_refresh_token'  // penanda dari callback: tidak ada refresh token sama sekali
    if (!noRefreshToken && accessExpired && data.session_data?.encrypted) {  // bila access token kedaluwarsa, periksa blob untuk melihat apakah refresh token ada
      try {  // blob bisa rusak, jadi dibungkus try
        const parsed = JSON.parse(decrypt(data.session_data.encrypted))  // buka blob dan baca JSON
        noRefreshToken = !parsed?.refresh_token  // `!parsed?.refresh_token` benar bila field kosong
      } catch {  // blob tak terbaca: tidak diketahui, jangan dituduh rusak
        // tidak diketahui
      }
    }
    const needsReconnect =  // perlu sambung ulang bila salah satu kondisi benar:
      data.session_data?.refresh_failed === 'invalid_grant' ||  // worker menandai `invalid_grant` (Google menolak refresh token: dicabut pengguna atau kedaluwarsa)
      data.is_active === false ||  // baris dinonaktifkan
      (accessExpired && noRefreshToken)  // access token kedaluwarsa dan tidak ada refresh token untuk memperbaruinya
    if (needsReconnect) return { gmail: false, connected: false, needs_reconnect: true, email: null }  // jawab sebagai tidak tersambung dan minta sambung ulang
    // Baris aktif dengan access token kedaluwarsa tetap tersambung selama refresh_token ada: worker memperbaruinya.
    const email =
      typeof data.session_data?.gmail_email === 'string' && data.session_data.gmail_email.includes('@')  // alamat Gmail hanya dikirim bila bertipe string dan memuat `@`
        ? data.session_data.gmail_email  // nilai alamat Gmail dari baris
        : null  // selain itu null
    return { gmail: true, connected: true, needs_reconnect: false, email }  // tersambung; blob terenkripsi tidak pernah ikut dikirim
  })

  // POST /api/oauth/disconnect : mencabut izin di Google (endpoint revoke, upaya terbaik; galat hanya dicatat) lalu MENGHAPUS baris platform_sessions Gmail pengguna. Padanan SQL: DELETE FROM platform_sessions WHERE user_id = :u AND platform = 'gmail'.
  // ---- POST /api/oauth/disconnect — revoke & delete Gmail session ----
  app.post('/disconnect', async (request, reply) => {
    const userId = await requireUser(request, reply)  // verifikasi JWT
    if (!userId) return reply  // tidak login: hentikan
    const db = await getDb()  // ambil klien database
    // Ambil blob sesi untuk mendapat access token yang akan dicabut di Google.
    const { data } = await db
      .from('platform_sessions')  // tabel `platform_sessions`
      .select('session_data')  // hanya `session_data`
      .eq('user_id', userId)  // milik pengguna ini
      .eq('platform', 'gmail')  // platform gmail
      .maybeSingle()  // 0 atau 1 baris
    if (data?.session_data?.encrypted) {  // ada blob terenkripsi
      try {  // pencabutan di Google upaya terbaik; galat tidak menghentikan penghapusan
        const parsed = JSON.parse(decrypt(data.session_data.encrypted))  // buka blob lalu parse JSON
        if (parsed.access_token) {  // hanya bila ada access token
          // POST ke `https://oauth2.googleapis.com/revoke?token=...` untuk mencabut izin di sisi Google.
          await fetchFn(
            `https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(parsed.access_token)}`,  // token di-encode agar aman di URL
            { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }  // metode POST dengan header form-urlencoded
          )
        }
      } catch (e: any) {  // revoke gagal (jaringan atau Google)
        console.warn('[oauth] revoke failed (continuing to delete):', e?.message)  // log pesan lalu lanjut menghapus baris
      }
    }
    // Hapus baris sesi Gmail. Padanan SQL: DELETE FROM platform_sessions WHERE user_id = ? AND platform = 'gmail'.
    await db
      .from('platform_sessions')  // tabel `platform_sessions`
      .delete()  // `delete()` menghapus baris yang cocok filter di bawah
      .eq('user_id', userId)  // hanya milik pengguna ini; tanpa filter ini semua pengguna ikut terhapus
      .eq('platform', 'gmail')  // hanya sesi gmail
    return { success: true }  // jawaban sukses
  })
}
