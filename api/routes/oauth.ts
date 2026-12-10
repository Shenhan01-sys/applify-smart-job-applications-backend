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
  decrypt,
  encrypt,
  hashOAuthNonce,
  signState,
  timingSafeStringEqual,
  verifyState,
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
export const OAUTH_STATE_TTL_SEC = 600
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
  'vercel.app',
  'up.railway.app',
  'railway.app',
  'netlify.app',
  'herokuapp.com',
  'pages.dev',
  'workers.dev',
  'github.io',
  'onrender.com',
  'fly.dev',
  'appspot.com',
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
  const host = hostname.toLowerCase()
  for (const suffix of MULTI_TENANT_SUFFIXES) {
    if (host === suffix || host.endsWith(`.${suffix}`)) return host
  }
  const parts = host.split('.').filter(Boolean)
  if (parts.length <= 2) return host
  const tld = parts[parts.length - 1]
  const sld = parts[parts.length - 2]
  if (tld.length === 2 && CC_SECOND_LEVEL.has(sld) && parts.length >= 3) {
    return parts.slice(-3).join('.')
  }
  return parts.slice(-2).join('.')
}

/**
 * Apakah permintaan dianggap HTTPS (menentukan atribut `Secure` cookie).
 * Benar bila: NODE_ENV=production, atau header X-Forwarded-Proto (dari reverse proxy seperti Railway) berisi https, atau protokol permintaan https, atau redirect URI Google berawalan https://.
 * `Pick<FastifyRequest, 'protocol' | 'headers'>` = tipe yang hanya mengambil dua properti (memudahkan tes).
 */
export function isHttpsOAuthRequest(
  request: Pick<FastifyRequest, 'protocol' | 'headers'>,
  redirectUri: string,
  env: Record<string, string | undefined> = process.env
): boolean {
  if ((env.NODE_ENV ?? '').trim().toLowerCase() === 'production') return true
  const fwdProto = String(request.headers['x-forwarded-proto'] ?? '').split(',')[0].trim().toLowerCase()
  if (fwdProto === 'https' || request.protocol === 'https') return true
  return redirectUri.trim().toLowerCase().startsWith('https://')
}

/**
 * Apakah permintaan berasal dari situs yang berbeda dengan host backend (mis. frontend di vercel.app memanggil backend di railway.app).
 * Parameter: header Origin, header host (atau x-forwarded-host), dan redirect URI sebagai cadangan host tujuan. Nilai kembali: boolean.
 * Langkah: tanpa Origin -> false; ambil host asal dan host tujuan (dari header host, cadangan dari redirect URI); sama -> false; selain itu bandingkan `registrableSiteHeuristic` keduanya.
 * Kalau diubah: salah deteksi cross-site membuat cookie memakai SameSite yang salah dan callback bisa gagal `session_mismatch`.
 */
export function isCrossSiteOAuthOrigin(
  originHeader: unknown,
  hostHeader: unknown,
  redirectUri: string
): boolean {
  if (typeof originHeader !== 'string' || !originHeader.trim()) return false
  let originHost: string
  try {
    originHost = new URL(originHeader).hostname.toLowerCase()
  } catch {
    return false
  }
  let targetHost = ''
  if (typeof hostHeader === 'string' && hostHeader.trim()) {
    const first = hostHeader.split(',')[0].trim()
    try {
      targetHost = new URL(`http://${first}`).hostname.toLowerCase()
    } catch {
      targetHost = first.split(':')[0].toLowerCase()
    }
  }
  if (!targetHost) {
    try {
      targetHost = new URL(redirectUri).hostname.toLowerCase()
    } catch {
      return false
    }
  }
  if (originHost === targetHost) return false
  return registrableSiteHeuristic(originHost) !== registrableSiteHeuristic(targetHost)
}

/**
 * Membaca satu nilai cookie dari header `Cookie` mentah (format `a=1; b=2`).
 * Langkah: pecah per `;`; untuk tiap bagian cari tanda `=`, bandingkan nama (setelah trim), ambil nilai lalu `decodeURIComponent` (bila gagal, pakai nilai mentah). Nilai kembali: nilai cookie atau null.
 */
export function parseCookieValue(cookieHeader: unknown, name: string): string | null {
  if (typeof cookieHeader !== 'string' || !cookieHeader.trim()) return null
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const key = part.slice(0, idx).trim()
    if (key !== name) continue
    const rawVal = part.slice(idx + 1).trim()
    try {
      return decodeURIComponent(rawVal)
    } catch {
      return rawVal
    }
  }
  return null
}

/**
 * Menyusun string header `Set-Cookie` untuk cookie nonce.
 * Atribut: `HttpOnly` (tidak terbaca JavaScript), `Path` = path callback (cookie hanya dikirim ke callback), `SameSite` (Lax atau None), `Max-Age`; `Expires` tahun 1970 bila `clear` (menghapus cookie); `Secure` bila diminta atau bila SameSite=None (wajib oleh peramban).
 * Nilai kembali: string atribut digabung dengan "; ".
 */
function serializeOAuthNonceCookie(
  value: string,
  opts: { callbackPath: string; maxAgeSec: number; secure: boolean; sameSite: 'Lax' | 'None'; clear?: boolean }
): string {
  const parts = [
    `${OAUTH_NONCE_COOKIE}=${encodeURIComponent(value)}`,
    'HttpOnly',
    `Path=${opts.callbackPath}`,
    `SameSite=${opts.sameSite}`,
    `Max-Age=${opts.maxAgeSec}`,
  ]
  if (opts.clear) parts.push('Expires=Thu, 01 Jan 1970 00:00:00 GMT')
  if (opts.secure || opts.sameSite === 'None') parts.push('Secure')
  return parts.join('; ')
}

// Opsi plugin untuk tes: database tiruan, `resolveUserId` pengganti verifikasi JWT, `fetchImpl` pengganti fetch (agar tes tidak memanggil Google), `notify` pengganti Telegram, `env`, dan `callbackPath`.
export interface OAuthRoutesOptions extends FastifyPluginOptions {
  db?: any
  resolveUserId?: (request: FastifyRequest, reply: FastifyReply) => Promise<string | null>
  fetchImpl?: typeof fetch
  notify?: (msg: string) => Promise<unknown>
  env?: Record<string, string | undefined>
  callbackPath?: string
}

/**
 * Plugin Fastify untuk kelompok /api/oauth (prefix dipasang di api/index.ts).
 * Parameter: `app`, `opts` (bawaan `{}`). Nilai kembali: Promise kosong. Efek samping: mendaftarkan enam rute dan membuat Map `usedStartTickets` di memori (cadangan pencatat tiket sekali pakai).
 */
export async function oauthRoutes(app: FastifyInstance, opts: OAuthRoutesOptions = {}) {
  // Dependensi plugin yang dapat diganti tes: `env`, `getDb`, `fetchFn` (bawaan fetch global), `notifyFn` (bawaan kirim Telegram), `callbackPath` (path callback; bawaan dari prefix plugin + '/google/callback' dan merapikan garis miring ganda).
  const env = opts.env ?? process.env
  const getDb = async (): Promise<any> => opts.db ?? getDbDefault()
  const fetchFn = opts.fetchImpl ?? fetch
  const notifyFn = opts.notify ?? ((msg: string) => notificationsService.sendTelegram(msg))
  const callbackPath = opts.callbackPath ?? (`${app.prefix || ''}/google/callback`.replace(/\/+/g, '/') || '/api/oauth/google/callback')

  // Konfigurasi dibaca lewat fungsi (bukan konstanta) agar selalu membaca nilai env terbaru dan tes bisa mengganti `env`. Redirect URI bawaan mengarah ke localhost (hanya untuk pengembangan); produksi wajib mengisi GOOGLE_REDIRECT_URI.
  const googleClientId = () => env.GOOGLE_CLIENT_ID || ''
  const googleClientSecret = () => env.GOOGLE_CLIENT_SECRET || ''
  const googleRedirectUri = () => env.GOOGLE_REDIRECT_URI || 'http://localhost:4000/api/oauth/google/callback'
  const frontendUrl = () => primaryFrontendUrl(env.FRONTEND_URL, 'http://localhost:5173')

  // Verifikasi JWT di dalam rute publik: ambil Bearer token, tanyakan ke Supabase Auth (`auth.getUser`), kembalikan `user.id` atau jawab 401 dan kembalikan null.
  // Pola ini sama dengan api/middleware/auth.ts tetapi dipanggil manual di handler (tanpa percobaan ulang dan tanpa 503).
  const defaultRequireUser = async (request: FastifyRequest, reply: FastifyReply): Promise<string | null> => {
    const authHeader = request.headers.authorization
    if (!authHeader?.startsWith('Bearer ')) {
      reply.status(401).send({ error: 'Missing or invalid authorization header' })
      return null
    }
    const token = authHeader.substring(7)
    const client = createClient(env.SUPABASE_URL!, env.SUPABASE_SERVICE_ROLE_KEY!)
    const { data: { user }, error } = await client.auth.getUser(token)
    if (error || !user) {
      reply.status(401).send({ error: 'Invalid token' })
      return null
    }
    return user.id
  }
  // Tes boleh memberi `resolveUserId` sendiri; produksi memakai `defaultRequireUser`.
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
  const usedStartTickets = new Map<string, number>()
  const callbackOrigin = () => {
    try {
      return new URL(googleRedirectUri()).origin
    } catch {
      return ''
    }
  }
  function issueStartUrl(userId: string): string {
    const ticket = signState({
      purpose: 'gmail_start',
      uid: userId,
      jti: crypto.randomBytes(12).toString('hex'),
      exp: Date.now() + OAUTH_START_TTL_SEC * 1000,
    })
    return `${callbackOrigin()}${startPath}?ticket=${encodeURIComponent(ticket)}`
  }
  const failRedirect = (reply: FastifyReply, reason: string) =>
    reply.redirect(`${frontendUrl()}/settings?gmail=error&reason=${encodeURIComponent(reason)}`)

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
    const nonce = crypto.randomBytes(16).toString('hex')
    const state = signState({
      uid: userId,
      nonce,
      exp: Date.now() + OAUTH_STATE_TTL_SEC * 1000,
    })

    const secure = isHttpsOAuthRequest(request, googleRedirectUri(), env)
    const crossSite = isCrossSiteOAuthOrigin(
      request.headers.origin,
      request.headers['x-forwarded-host'] ?? request.headers.host,
      googleRedirectUri()
    )
    // Chrome/Firefox memblokir penyimpanan Set-Cookie SameSite=Lax pada respons fetch cross-site (mis. *.vercel.app -> *.up.railway.app).
    // Pada same-site / localhost tetap SameSite=Lax sesuai syarat keamanan; pada cross-site HTTPS memakai SameSite=None; Secure.
    const sameSite: 'Lax' | 'None' = crossSite && secure ? 'None' : 'Lax'

    reply.header(
      'Set-Cookie',
      serializeOAuthNonceCookie(hashOAuthNonce(nonce), {
        callbackPath,
        maxAgeSec: OAUTH_STATE_TTL_SEC,
        secure,
        sameSite,
      })
    )

    return (
      'https://accounts.google.com/o/oauth2/v2/auth?' +
      new URLSearchParams({
        client_id: googleClientId(),
        redirect_uri: googleRedirectUri(),
        response_type: 'code',
        scope: SCOPES,
        access_type: 'offline',
        prompt: 'consent',
        state,
      }).toString()
    )
  }

  /**
   * Menghapus cookie nonce dengan menimpanya (Max-Age=0 dan Expires di masa lalu). Dipanggil pada callback agar nonce tidak bisa dipakai ulang.
   */
  function clearNonceCookie(request: FastifyRequest, reply: FastifyReply) {
    const secure = isHttpsOAuthRequest(request, googleRedirectUri(), env)
    reply.header(
      'Set-Cookie',
      serializeOAuthNonceCookie('', {
        callbackPath,
        maxAgeSec: 0,
        secure,
        sameSite: 'Lax',
        clear: true,
      })
    )
  }

  // POST /api/oauth/google/init : langkah 1. Butuh JWT. Jawaban: `{ url }` yang harus dibuka frontend lewat navigasi browser (bukan fetch). 503 bila GOOGLE_CLIENT_ID belum diisi.
  // `if (!userId) return reply` : bila verifikasi gagal, `requireUser` sudah menjawab 401; `return reply` memberi tahu Fastify bahwa jawaban sudah dikirim.
  // ---- POST /api/oauth/google/init — terbitkan URL OAuth + cookie hash nonce HttpOnly ----
  app.post('/google/init', async (request, reply) => {
    const userId = await requireUser(request, reply)
    if (!userId) return reply
    if (!googleClientId()) {
      return reply.status(503).send({ error: 'Gmail not configured (GOOGLE_CLIENT_ID missing)' })
    }
    return { url: issueStartUrl(userId) }
  })

  // GET /api/oauth/google/start?ticket=... : langkah 2 (navigasi browser). Tiket diperiksa tanda tangan dan kedaluwarsanya (`verifyState`), tujuannya harus 'gmail_start' (state OAuth biasa tidak boleh dipakai sebagai tiket), lalu `consumeReplayToken` memastikan tiket belum pernah dipakai.
  // Bila ada kegagalan, redirect ke /settings dengan `reason=invalid_state` atau `not_configured`. Bila lolos: redirect 302 ke Google lewat `startOAuthFlow`.
  // ---- GET /api/oauth/google/start — navigasi langsung peramban: tiket sekali pakai -> cookie nonce first-party -> Google ----
  app.get('/google/start', async (request, reply) => {
    const { ticket } = (request.query ?? {}) as { ticket?: unknown }
    if (!googleClientId()) return failRedirect(reply, 'not_configured')
    if (typeof ticket !== 'string' || !ticket) return failRedirect(reply, 'invalid_state')
    let payload: { purpose?: unknown; uid?: unknown; jti?: unknown; exp?: unknown }
    try {
      payload = verifyState(ticket, OAUTH_START_TTL_SEC)
    } catch {
      return failRedirect(reply, 'invalid_state')
    }
    // State OAuth biasa (uid + nonce) tidak boleh dipakai sebagai tiket, dan sebaliknya (tiket tidak punya nonce).
    if (payload?.purpose !== 'gmail_start' || typeof payload.uid !== 'string' || !payload.uid || typeof payload.jti !== 'string') {
      return failRedirect(reply, 'invalid_state')
    }
    const now = Date.now()
    const expiresAtMs = typeof payload.exp === 'number' ? payload.exp : now + OAUTH_START_TTL_SEC * 1000
    // Mengambil database untuk pencatat tiket: `opts.db` (tes) atau klien asli; `.catch(() => null)` dan `?.supabase ?? null` membuat nilai null bila impor gagal, lalu `consumeReplayToken` memakai Map di memori sebagai cadangan.
    const db = opts.db ?? ((await import('../index.js').catch(() => null))?.supabase ?? null)
    const replay = await consumeReplayToken(db, {
      scope: 'oauth_start_ticket',
      tokenId: payload.jti,
      expiresAtMs,
      nowMs: now,
      fallbackMap: usedStartTickets,
    })
    if (replay.duplicate) return failRedirect(reply, 'invalid_state')
    return reply.redirect(startOAuthFlow(request, reply, payload.uid))
  })

  // GET /api/oauth/google : jalur langsung (butuh JWT di header Authorization, jadi bukan jalur utama frontend yang memakai init lalu start); langsung memulai alur dan redirect ke Google. Dikunci supaya tidak menerima `uid` mentah dari query string.
  // ---- GET /api/oauth/google — dikunci: menolak ?uid= mentah tanpa otorisasi JWT (Audit 11 #3) ----
  app.get('/google', async (request, reply) => {
    const userId = await requireUser(request, reply)
    if (!userId) return reply
    if (!googleClientId()) {
      return reply.status(503).send({ error: 'Gmail not configured (GOOGLE_CLIENT_ID missing)' })
    }
    return reply.redirect(startOAuthFlow(request, reply, userId))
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
    clearNonceCookie(request, reply)

    // Semua kegagalan callback kembali ke halaman Pengaturan dengan kode alasan tetap, bukan JSON mentah di tab
    // OAuth. Validasi state dan nonce tetap ketat (tidak ada penukaran kode atau penyimpanan token pada kegagalan);
    // yang berubah hanya bentuk jawabannya. Teks galat internal tidak ikut dikirim.
    // Penolong lokal: setiap kegagalan menjadi redirect ke halaman Pengaturan dengan `reason` yang di-encode URL.
    const fail = (reason: string) => reply.redirect(`${frontendUrl()}/settings?gmail=error&reason=${encodeURIComponent(reason)}`)

    if (error) return fail(String(error).slice(0, 80))
    if (!code || !state || typeof code !== 'string' || typeof state !== 'string') {
      return fail('missing_params')
    }
    if (!googleClientId() || !googleClientSecret()) {
      return fail('not_configured')
    }

    let uid: string
    let nonce: string
    try {
      // `verifyState<T>` memakai generics: `<{ uid?: unknown; nonce?: unknown }>` memberi tahu TypeScript bentuk payload yang diharapkan. Fungsi melempar galat bila tanda tangan salah atau sudah kedaluwarsa (ditangkap `catch` di bawah). `typeof ... !== 'string'` memastikan tipe isi karena payload dibaca dari teks.
      const payload = verifyState<{ uid?: unknown; nonce?: unknown }>(state)
      if (typeof payload?.uid !== 'string' || !payload.uid || typeof payload?.nonce !== 'string' || !payload.nonce) {
        return fail('invalid_state')
      }
      uid = payload.uid
      nonce = payload.nonce
    } catch {
      return fail('invalid_state')
    }

    const expectedNonceHash = hashOAuthNonce(nonce)
    // Pemeriksaan anti-CSRF: hash nonce di cookie browser harus sama dengan hash nonce yang ada di `state`. Dibandingkan dalam waktu konstan.
    if (!cookieNonceHash || !timingSafeStringEqual(cookieNonceHash, expectedNonceHash)) {
      return fail('session_mismatch')
    }

    // Menukar kode otorisasi menjadi token lewat POST form ke endpoint token Google (`application/x-www-form-urlencoded`; `URLSearchParams` membentuk badan format itu). Hanya status dan potongan 300 karakter jawaban yang dicatat saat gagal.
    // Exchange authorization code for tokens.
    let tokens: any
    try {
      const tokenResp = await fetchFn('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code,
          client_id: googleClientId(),
          client_secret: googleClientSecret(),
          redirect_uri: googleRedirectUri(),
          grant_type: 'authorization_code',
        }),
      })
      if (!tokenResp.ok) {
        const text = await tokenResp.text()
        console.error('[oauth] token exchange failed:', tokenResp.status, text.slice(0, 300))
        return fail('token_exchange')
      }
      tokens = await tokenResp.json()
    } catch (e: any) {
      console.error('[oauth] token exchange error:', e?.name ?? 'Error')
      return fail('token_exchange')
    }
    if (!tokens?.access_token) return fail('token_exchange')

    // Google mengizinkan pengguna membatalkan salah satu scope di layar izin.
    // Tanpa scope gmail.send, sesi tidak boleh disimpan aktif — tolak dengan scope_denied.
    // Scope yang benar-benar diberikan: string dipecah dengan regex `\s+` (satu atau lebih spasi), di-trim, dan dibuang yang kosong (`filter(Boolean)`).
    const grantedScopes =
      typeof tokens.scope === 'string'
        ? tokens.scope.split(/\s+/).map((s: string) => s.trim()).filter(Boolean)
        : []
    if (!grantedScopes.includes(GMAIL_SEND_SCOPE)) {
      console.warn('[oauth] callback missing required gmail.send scope')
      return fail('scope_denied')
    }

    const db = await getDb()

    // Google hanya mengirim refresh_token pada persetujuan pertama (atau prompt=consent). Bila kosong, pertahankan
    // refresh_token lama dari baris yang ada; bila tidak ada sama sekali, sambungan TIDAK boleh ditandai aktif penuh.
    // Refresh token = kunci jangka panjang untuk meminta access token baru. Dibaca dari jawaban Google; bila kosong, dicari di baris lama (dekripsi blob lama, ambil refresh_token). `missingRefresh` = true bila tetap tidak ada.
    let refreshToken: string | undefined = typeof tokens.refresh_token === 'string' && tokens.refresh_token ? tokens.refresh_token : undefined
    if (!refreshToken) {
      try {
        const { data: prev } = await db
          .from('platform_sessions')
          .select('session_data')
          .eq('user_id', uid)
          .eq('platform', 'gmail')
          .maybeSingle()
        if (prev?.session_data?.encrypted) {
          const old = JSON.parse(decrypt(prev.session_data.encrypted))
          if (typeof old?.refresh_token === 'string' && old.refresh_token) refreshToken = old.refresh_token
        }
      } catch {
        // Baris lama tidak terbaca: anggap tidak ada refresh_token sebelumnya.
      }
    }
    const missingRefresh = !refreshToken

    // Alamat Gmail yang tersambung: best-effort. Gagal/timeout TIDAK boleh menggagalkan penyambungan,
    // dan JANGAN mewarisi gmail_email dari baris sesi lama (pengguna bisa menyambungkan akun Gmail lain
    // tanpa menekan Putuskan lebih dulu; fallback null jujur lebih aman daripada alamat pengirim yang salah).
    // Alamat email akun Gmail yang tersambung diambil dari endpoint userinfo, dengan batas waktu 5 detik (`AbortSignal.timeout(5_000)`; `5_000` = 5000 ms). Bila gagal, nilainya tetap null dan penyambungan tidak digagalkan.
    let gmailEmail: string | null = null
    try {
      const uiResp = await fetchFn('https://www.googleapis.com/oauth2/v2/userinfo', {
        headers: { Authorization: `Bearer ${tokens.access_token}` },
        signal: AbortSignal.timeout(5_000),
      })
      if (uiResp.ok) {
        const ui: any = await uiResp.json()
        const e = typeof ui?.email === 'string' ? ui.email.trim().toLowerCase() : ''
        if (e.includes('@')) gmailEmail = e
        else console.warn('[oauth] userinfo returned no valid email field')
      } else {
        console.warn('[oauth] userinfo fetch failed:', uiResp.status)
      }
    } catch (e: any) {
      console.warn('[oauth] userinfo fetch error:', e?.name ?? 'Error')
    }

    // `blob` = isi rahasia (access token, refresh token, kedaluwarsa, scope) sebagai JSON, lalu dienkripsi dengan `encrypt(blob)` sebelum disimpan. `expiry_date` bawaan = sekarang + `expires_in` detik (bawaan 3600 detik).
    const blob = JSON.stringify({
      access_token: tokens.access_token,
      refresh_token: refreshToken,
      expiry_date: tokens.expiry_date ?? Date.now() + (tokens.expires_in ?? 3600) * 1000,
      scope: tokens.scope ?? SCOPES,
    })

    // UPSERT = INSERT, atau UPDATE bila baris (user_id, platform) sudah ada (`onConflict: 'user_id,platform'`). Padanan SQL: INSERT INTO platform_sessions (...) VALUES (...) ON CONFLICT (user_id, platform) DO UPDATE SET ...
    // `is_active` bernilai `!missingRefresh`: tanpa refresh token sambungan tidak ditandai aktif.
    const { error: upErr } = await db
      .from('platform_sessions')
      .upsert(
        {
          user_id: uid,
          platform: 'gmail',
          session_data: missingRefresh
            ? { encrypted: encrypt(blob), refresh_failed: 'missing_refresh_token', gmail_email: gmailEmail }
            : { encrypted: encrypt(blob), gmail_email: gmailEmail },
          is_active: !missingRefresh,
          expires_at: new Date(
            tokens.expiry_date ?? Date.now() + (tokens.expires_in ?? 3600) * 1000
          ).toISOString(),
          last_used_at: new Date().toISOString(),
        },
        { onConflict: 'user_id,platform' }
      )

    if (upErr) {
      console.error('[oauth] failed to persist gmail token:', upErr.message)
      return fail('storage')
    }

    if (missingRefresh) {
      console.warn('[oauth] google tidak mengirim refresh_token dan tidak ada yang lama: sesi ditandai perlu sambung ulang')
      return fail('no_refresh_token')
    }

    try {
      await notifyFn(`✅ Applify: Gmail connected for user ${uid}`)
    } catch (e: any) {
      console.warn('[oauth] connect notification failed:', e?.name ?? 'Error')
    }
    return reply.redirect(`${frontendUrl()}/settings?gmail=connected`)
  })

  // GET /api/oauth/status : apakah Gmail pengguna tersambung. Jawaban: `{ gmail, connected, needs_reconnect, email }`. Isi blob terenkripsi TIDAK pernah dikirim.
  // `needs_reconnect` benar bila worker menandai `refresh_failed: 'invalid_grant'`, baris tidak aktif, atau access token kedaluwarsa dan tidak ada refresh token. Blob yang tidak terbaca dianggap tidak diketahui (tidak dituduh rusak).
  // ---- GET /api/oauth/status — is the current user's Gmail connected? ----
  // `needs_reconnect`: refresh terakhir ditolak Google dengan invalid_grant (cabut akses, sandi diganti, token
  // kedaluwarsa). Worker menandai baris `platform_sessions` (session_data.refresh_failed = 'invalid_grant');
  // menyambungkan ulang menimpa session_data sehingga penanda hilang. Isi blob terenkripsi tidak pernah dikirim.
  app.get('/status', async (request, reply) => {
    const userId = await requireUser(request, reply)
    if (!userId) return reply
    const db = await getDb()
    const { data } = await db
      .from('platform_sessions')
      .select('is_active, expires_at, session_data')
      .eq('user_id', userId)
      .eq('platform', 'gmail')
      .maybeSingle()
    if (!data) return { gmail: false, connected: false, needs_reconnect: false, email: null }
    const now = new Date()
    const accessExpired = Boolean(data.expires_at) && new Date(data.expires_at) <= now
    // Tanpa refresh_token, access token yang sudah kedaluwarsa tidak bisa diperbarui. Blob yang tidak terbaca
    // dianggap tidak diketahui (tidak dituduh rusak).
    let noRefreshToken = data.session_data?.refresh_failed === 'missing_refresh_token'
    if (!noRefreshToken && accessExpired && data.session_data?.encrypted) {
      try {
        const parsed = JSON.parse(decrypt(data.session_data.encrypted))
        noRefreshToken = !parsed?.refresh_token
      } catch {
        // tidak diketahui
      }
    }
    const needsReconnect =
      data.session_data?.refresh_failed === 'invalid_grant' ||
      data.is_active === false ||
      (accessExpired && noRefreshToken)
    if (needsReconnect) return { gmail: false, connected: false, needs_reconnect: true, email: null }
    // Baris aktif dengan access token kedaluwarsa tetap tersambung selama refresh_token ada: worker memperbaruinya.
    const email =
      typeof data.session_data?.gmail_email === 'string' && data.session_data.gmail_email.includes('@')
        ? data.session_data.gmail_email
        : null
    return { gmail: true, connected: true, needs_reconnect: false, email }
  })

  // POST /api/oauth/disconnect : mencabut izin di Google (endpoint revoke, upaya terbaik; galat hanya dicatat) lalu MENGHAPUS baris platform_sessions Gmail pengguna. Padanan SQL: DELETE FROM platform_sessions WHERE user_id = :u AND platform = 'gmail'.
  // ---- POST /api/oauth/disconnect — revoke & delete Gmail session ----
  app.post('/disconnect', async (request, reply) => {
    const userId = await requireUser(request, reply)
    if (!userId) return reply
    const db = await getDb()
    const { data } = await db
      .from('platform_sessions')
      .select('session_data')
      .eq('user_id', userId)
      .eq('platform', 'gmail')
      .maybeSingle()
    if (data?.session_data?.encrypted) {
      try {
        const parsed = JSON.parse(decrypt(data.session_data.encrypted))
        if (parsed.access_token) {
          await fetchFn(
            `https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(parsed.access_token)}`,
            { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
          )
        }
      } catch (e: any) {
        console.warn('[oauth] revoke failed (continuing to delete):', e?.message)
      }
    }
    await db
      .from('platform_sessions')
      .delete()
      .eq('user_id', userId)
      .eq('platform', 'gmail')
    return { success: true }
  })
}
