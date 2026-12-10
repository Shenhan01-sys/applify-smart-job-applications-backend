/*
 * BERKAS UTAMA BACKEND (api/index.ts)
 *
 * PERAN FILE
 * Ini pintu masuk (entry point) backend Applify. Isinya: membuat server Fastify, memasang plugin umum (CORS, header
 * keamanan, Swagger), membuat klien Supabase, mendaftarkan semua kelompok rute (route) di folder api/routes/, lalu
 * menjalankan server di port yang ditentukan env PORT (bawaan 4000). `npm run dev` menjalankan file ini lewat tsx,
 * sedangkan produksi menjalankan hasil build-nya (`node dist/api/index.js`).
 *
 * POSISI DI ALUR APPLIFY
 * Frontend React (dan Edge Function Supabase) memanggil backend ini lewat HTTP. Backend lalu membaca atau menulis
 * basis data Supabase/Postgres, memanggil layanan AI, atau memasukkan tugas ke antrean (tabel automation_queue)
 * yang diambil oleh worker Playwright. Ekstensi Chrome/Edge juga memanggil backend ini lewat /api/extension/*.
 * File ini memanggil: semua file di api/routes/*, api/middleware/auth.ts, dan beberapa utilitas di services/
 * (session-crypto, deploy-config, cors-options, empty-json-body, log-redact, graceful-shutdown, security-headers).
 *
 * ANALOGI LARAVEL
 * - File ini mirip gabungan public/index.php + bootstrap/app.php + app/Providers/RouteServiceProvider:
 *   satu tempat aplikasi dirakit, plugin dipasang, dan semua rute didaftarkan.
 * - `app.register(rutePlugin, { prefix: '/api/jobs' })` mirip `Route::prefix('api/jobs')->group(...)`
 *   di routes/api.php. Bedanya, di Fastify setiap kelompok rute adalah sebuah fungsi (plugin) yang menerima `app`.
 * - hook `preHandler` yang memasang authMiddleware (lihat blok register ber-auth di bawah) mirip
 *   `Route::middleware('auth:api')->group(...)`. Hook itu hanya berlaku untuk rute yang didaftarkan di dalam blok yang sama
 *   (disebut encapsulation). Rute di luar blok (mis. /health, /api/platforms) tidak kena auth.
 * - `.env` dibaca oleh `dotenv/config`, setara file .env yang dibaca Laravel lewat config().
 *
 * SIKLUS REQUEST FASTIFY (urutan yang dilalui setiap permintaan HTTP di backend ini)
 * 1. Routing: Fastify mencocokkan method + URL ke satu rute (mirip RouteCollection di Laravel).
 * 2. Hook `onRequest`: berjalan paling awal, belum ada isi badan (body) yang dibaca. Di sini terpasang
 *    (a) plugin CORS dan (b) penjaga badan JSON kosong (installEmptyJsonBodyGuard). Mirip middleware global Laravel.
 * 3. Hook `preParsing` lalu parsing badan (JSON dibaca menjadi objek `request.body`).
 * 4. Hook `preValidation` lalu validasi skema. Fastify punya validasi skema bawaan (opsi `schema:` pada rute), tetapi rute
 *    di api/routes/ TIDAK memakainya (tidak ada `schema:`, dan zod tidak dipakai di folder itu). Validasi dilakukan
 *    manual di dalam handler (cek tipe, panjang, nilai yang diizinkan, lalu `reply.status(400).send(...)`).
 *    Padanan Laravel: FormRequest / $request->validate(), hanya saja ditulis tangan di dalam Controller.
 * 5. Hook `preHandler`: DI SINILAH `authMiddleware` berjalan (api/middleware/auth.ts). Token Bearer dicek ke Supabase Auth
 *    dan hasilnya disimpan di `request.user`. Catatan penting: karena auth dipasang di preHandler (bukan onRequest),
 *    urutannya SESUDAH badan permintaan dibaca. Itu sebabnya profile-import.ts menolak permintaan tanpa token
 *    sendiri sebelum membaca badan 5 MB.
 * 6. Handler rute (fungsi `async (request, reply) => {...}` di api/routes/*.ts). Mirip method Controller di Laravel.
 *    Handler memanggil services/ (logika bisnis, mirip Service class) dan Supabase (mirip Eloquent/Query Builder).
 * 7. Hook `preSerialization`, lalu objek yang di-`return` handler diubah menjadi JSON. Mirip `Resource` / `response()->json()`.
 * 8. Hook `onSend`: di sini installSecurityHeaders menambah header keamanan HTTP ke setiap jawaban.
 * 9. Respons dikirim ke klien, lalu hook `onResponse` (tidak dipakai di file ini).
 * Jika sebuah hook auth mengirim jawaban sendiri (401/503), siklus berhenti di situ dan handler tidak dijalankan.
 * Jika handler melempar galat (throw), Fastify menjawab 500 lewat error handler bawaan (mirip Handler::render di Laravel).
 *
 * DAFTAR ISI
 * - `app` : instance Fastify (server) beserta logger pino.
 * - `supabase` (export) : klien Supabase dengan service role key, dipakai api/routes/platforms.ts.
 * - `allowedOrigins` : daftar origin frontend yang boleh memanggil API (dari env FRONTEND_URL).
 * - `apiDocsEnabled` : apakah Swagger /docs dinyalakan (mati di produksi kecuali ENABLE_API_DOCS=true).
 * - GET /health : cek hidup server (tanpa auth).
 * - Blok register ber-auth : 13 kelompok rute /api/* yang wajib token Supabase.
 * - Blok rute publik : /api/platforms, /api/oauth, /api/extension, /api/extension/agent, webhook WhatsApp, notifikasi internal.
 * - `start()` : menjalankan server dan mencatat peringatan konfigurasi.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * - "Kenapa Fastify, bukan Express atau Laravel?" Fastify berjalan di Node.js/TypeScript, bahasa yang sama dengan frontend
 *   dan worker, sehingga tipe data dan utilitas bisa dipakai bersama. Alasan pemilihan resminya tidak tercatat di kode;
 *   alasan di atas adalah dugaan yang masuk akal dari struktur proyek.
 * - "Apa yang terjadi kalau baris `addHook` untuk authMiddleware dihapus?" Semua rute di dalam blok itu
 *   (automation, sessions, ai, queue, approvals, dst.) bisa dipanggil tanpa login, dan `request.user` tidak terisi sehingga
 *   handler yang membaca `request.user.id` akan error. Ini perubahan paling berbahaya di file ini.
 * - "Kenapa ada rute di luar blok auth?" Karena pemanggilnya bukan frontend yang sudah login: redirect OAuth Google dari
 *   browser, token khusus ekstensi (`ext_tok_v1.*`, diverifikasi sendiri), webhook WhatsApp (diverifikasi tanda tangan HMAC),
 *   dan panggilan internal worker (diverifikasi secret). Masing-masing punya pemeriksaan sendiri di dalam filenya.
 * - "Kenapa memakai SUPABASE_SERVICE_ROLE_KEY?" Kunci ini melewati Row Level Security (RLS) Postgres, mirip koneksi
 *   MySQL sebagai root. Konsekuensinya: setiap query di route wajib menyaring `user_id` sendiri, karena database tidak
 *   lagi menjaga batas antarpengguna di jalur ini.
 */
// Muat .env SEBELUM modul lain di-import: modul ESM dievaluasi lebih dulu daripada badan file ini,
// sehingga pembacaan process.env di level modul (mis. kunci enkripsi sesi) harus sudah terisi.
// dotenv/config = membaca file .env ke process.env begitu di-import (efek samping saat import, tidak ada fungsi yang dipanggil).
// Mirip Laravel yang otomatis memuat .env. Harus paling atas, lihat komentar di atasnya.
import 'dotenv/config'
// Fastify = framework web Node.js (padanan Laravel/Express). `Fastify(...)` membuat instance server; hasilnya kita namai `app`.
import Fastify from 'fastify'
// @fastify/cors = plugin resmi Fastify untuk header CORS (Cross-Origin Resource Sharing). Tanpa ini browser memblokir
// frontend (domain lain) yang memanggil API ini. Padanan: config/cors.php di Laravel.
import cors from '@fastify/cors'
// @fastify/swagger + swagger-ui = membuat dokumentasi API otomatis (halaman /docs), mirip paket L5-Swagger di Laravel.
import swagger from '@fastify/swagger'
import swaggerUi from '@fastify/swagger-ui'
// supabase-js = pustaka resmi untuk berbicara dengan Supabase (Postgres + Auth + Storage) lewat HTTP.
// `createClient` membuat satu objek klien yang dipakai memanggil `.from('tabel').select()...` (mirip Query Builder / Eloquent).
import { createClient } from '@supabase/supabase-js'

// Setiap import `xxxRoutes` di bawah ini adalah satu "plugin" Fastify yang berisi sekelompok endpoint (satu file = satu
// kelompok). Ini mirip satu file Controller + potongan routes/api.php di Laravel. Prefix URL-nya ditentukan di bagian register.
// Akhiran `.js` pada path wajib karena proyek memakai ES Modules (`"type": "module"`) walau file aslinya `.ts`.
import { automationRoutes } from './routes/automation.js'
import { platformRoutes } from './routes/platforms.js'
import { sessionRoutes } from './routes/sessions.js'
import { aiRoutes } from './routes/ai.js'
import { queueRoutes } from './routes/queue.js'
import { approvalRoutes } from './routes/approval.js'
import { rateLimitRoutes } from './routes/rate-limit.js'
import { linkedinSessionRoutes } from './routes/linkedin-session.js'
import { oauthRoutes } from './routes/oauth.js'
import { internalNotificationRoutes, notificationRoutes, whatsappWebhookRoutes } from './routes/notifications.js'
import { jobRoutes } from './routes/jobs.js'
import { profileImportRoutes } from './routes/profile-import.js'
import { agentCodeRoutes } from './routes/agent-code.js'
import { llmKeysRoutes } from './routes/llm-keys.js'
import { extensionRoutes } from './routes/extension.js'
import { agentRunUserRoutes, extensionAgentRoutes } from './routes/extension-agent.js'
// authMiddleware = fungsi hook yang memeriksa header `Authorization: Bearer <token>` ke Supabase Auth (api/middleware/auth.ts).
import { authMiddleware } from './middleware/auth.js'
// Utilitas dari folder services/ yang dipakai saat merakit server:
// - sessionKeyProblem : cek apakah kunci enkripsi sesi platform (SESSION_ENCRYPTION_KEY) sah.
// - deploy-config : membaca FRONTEND_URL, memutuskan /docs nyala atau tidak, dan membuat peringatan konfigurasi.
// - cors-options : aturan origin mana yang boleh (web + ekstensi Chrome).
// - empty-json-body : menangani POST JSON tanpa isi.
// - log-redact : menyamarkan token/kode di URL pada log.
// - graceful-shutdown : menutup server dengan rapi saat redeploy.
// - security-headers : header keamanan HTTP dan konfigurasi trustProxy.
import { sessionKeyProblem } from '../services/session-crypto.js'
import { deployConfigWarnings, parseAllowedOrigins, shouldEnableApiDocs } from '../services/deploy-config.js'
import { buildCorsOptions } from '../services/cors-options.js'
import { installEmptyJsonBodyGuard } from '../services/empty-json-body.js'
import { requestLogSerializers } from '../services/log-redact.js'
import { installGracefulShutdown, installProcessGuards } from '../services/graceful-shutdown.js'
import { installSecurityHeaders, trustProxyFromEnv } from '../services/security-headers.js'

// `app` = server Fastify. Opsi yang dipasang:
// - trustProxy : kalau true, Fastify memercayai header X-Forwarded-For dari reverse proxy (Railway/nginx) sehingga
//   `request.ip` berisi IP klien asli, bukan IP proxy. Ini penting untuk pembatasan laju per IP.
// - logger : pino. Di produksi berupa JSON polos; di lokal dipercantik lewat pino-pretty. Padanan: config/logging.php Laravel.
// `requestLogSerializers` dipasang di kedua mode supaya token pada URL tidak tertulis di log.
// Produksi (Railway, Docker): log JSON polos ke stdout supaya mudah dibaca penampung log.
// Lokal: pino-pretty berwarna.
// serializers.req menyamarkan ?code=, ?state=, ?ticket=, dan ?token= di URL permintaan (H-01, services/log-redact.ts).
const app = Fastify({
  trustProxy: trustProxyFromEnv(process.env),
  logger:
    process.env.NODE_ENV === 'production'
      ? { serializers: requestLogSerializers }
      : {
          serializers: requestLogSerializers,
          transport: {
            target: 'pino-pretty',
            options: {
              colorize: true,
            },
          },
        },
})
// Hook onRequest: menghapus Content-Type bila POST/PUT JSON memang kosong, supaya Fastify tidak menjawab 400.
// POST/PUT JSON tanpa isi tidak lagi ditolak 400 (services/empty-json-body.ts).
installEmptyJsonBodyGuard(app)
// Hook onSend: menambah header X-Content-Type-Options, X-Frame-Options, Referrer-Policy, Permissions-Policy.
// Header keamanan HTTP bawaan (BS-08.1, J5-18).
installSecurityHeaders(app)

// Klien Supabase tingkat server. `process.env.X!` : tanda `!` (non-null assertion) memberi tahu TypeScript bahwa nilai
// env ini pasti ada. Kalau env kosong, klien gagal dibuat saat request pertama, bukan saat startup.
// Memakai SERVICE ROLE key (hak penuh, melewati RLS), jadi jangan pernah dikirim ke frontend.
// `export` dipakai oleh api/routes/platforms.ts (`import { supabase } from '../index.js'`).
// Supabase client
export const supabase = createClient(
  process.env.SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
)

// Plugin dipasang dengan `await app.register(...)`. `await` di level atas file boleh karena ES Module.
// Urutan register penting: plugin yang dipasang lebih dulu ikut berlaku untuk rute yang didaftarkan sesudahnya.
// Register plugins
// FRONTEND_URL berisi satu atau beberapa origin dipisah koma (mis. URL Vercel dan localhost untuk uji).
const allowedOrigins = parseAllowedOrigins(process.env.FRONTEND_URL)

// Pasang CORS. `buildCorsOptions` mengembalikan aturan: origin web dari FRONTEND_URL atau origin ekstensi
// (`chrome-extension://...`) yang diizinkan. Permintaan preflight (OPTIONS) dijawab oleh plugin ini.
await app.register(cors, buildCorsOptions(allowedOrigins))

// Swagger hanya dinyalakan bila shouldEnableApiDocs(process.env) benar (bawaan: nyala di lokal, mati di produksi).
const apiDocsEnabled = shouldEnableApiDocs(process.env)
if (apiDocsEnabled) {
  await app.register(swagger, {
    openapi: {
      info: {
        title: 'Applify Automation API',
        description: 'API for Applify job automation platform',
        version: '1.0.0',
      },
      // URL relatif: "Try it out" di /docs menembak host yang sama dengan halaman docs (lokal maupun Railway).
      servers: [
        {
          url: '/',
        },
      ],
    },
  })

  await app.register(swaggerUi, {
    routePrefix: '/docs',
  })
}

// Endpoint cek-hidup untuk Railway/Docker/load balancer. Tanpa auth, tanpa akses database.
// Handler `async () => {...}` cukup me-return objek; Fastify mengubahnya jadi JSON otomatis (padanan `return response()->json([...])`).
// Health check
app.get('/health', async () => {
  return { status: 'ok', timestamp: new Date().toISOString() }
})

// Kelompok rute BER-AUTH. `app.register(async (app) => {...})` membuat lingkup (scope) baru; hook `preHandler`
// yang dipasang di dalamnya hanya berlaku untuk rute yang didaftarkan di dalam lingkup ini.
// `app` di dalam fungsi ini adalah salinan/anak dari `app` induk (menyembunyikan variabel luar, memang disengaja).
// Padanan Laravel: `Route::middleware('auth')->group(function () { ... })`.
// Register routes with auth middleware
await app.register(async (app) => {
  // Setiap permintaan ke rute di bawah ini harus lolos authMiddleware lebih dulu (401 bila token tidak ada atau tidak sah, 503
  // bila Supabase Auth tidak terjangkau).
  app.addHook('preHandler', authMiddleware)
  // Peta prefix URL ke file (semuanya di api/routes/):
  // /api/automation -> automation.ts (cari lowongan, hasil pencarian, apply)   /api/sessions -> sessions.ts (sesi login portal terenkripsi)
  // /api/ai -> ai.ts (cocokkan lowongan, draf jawaban, cover letter)             /api/queue -> queue.ts (antrean kirim untuk worker)
  // /api/approvals -> approval.ts (draf menunggu persetujuan, setujui, tolak)    /api/rate-limits -> rate-limit.ts (batas lamaran per hari)
  // /api/linkedin -> linkedin-session.ts (sesi LinkedIn)                          /api/notifications -> notifications.ts (pengaturan notifikasi)
  // /api/jobs -> jobs.ts (daftar lowongan, status sudah dilamar)                  /api/profile -> profile-import.ts (impor CV)
  // /api/agent -> agent-code.ts (kode agen)                                       /api/llm-keys -> llm-keys.ts (kunci LLM milik pengguna)
  // /api/agent-runs -> extension-agent.ts bagian agentRunUserRoutes (balasan pengguna ke agen ekstensi)
  await app.register(automationRoutes, { prefix: '/api/automation' })
  await app.register(sessionRoutes, { prefix: '/api/sessions' })
  await app.register(aiRoutes, { prefix: '/api/ai' })
  await app.register(queueRoutes, { prefix: '/api/queue' })
  await app.register(approvalRoutes, { prefix: '/api/approvals' })
  await app.register(rateLimitRoutes, { prefix: '/api/rate-limits' })
  await app.register(linkedinSessionRoutes, { prefix: '/api/linkedin' })
  await app.register(notificationRoutes, { prefix: '/api/notifications' })
  await app.register(jobRoutes, { prefix: '/api/jobs' })
  await app.register(profileImportRoutes, { prefix: '/api/profile' })
  await app.register(agentCodeRoutes, { prefix: '/api/agent' })
  await app.register(llmKeysRoutes, { prefix: '/api/llm-keys' })
  // REQ-048: balasan pengguna atas ask_user agen ekstensi (kartu /approvals).
  await app.register(agentRunUserRoutes, { prefix: '/api/agent-runs' })
})

// Kelompok rute PUBLIK (di luar blok ber-auth). Masing-masing memverifikasi dirinya sendiri atau memang tidak butuh login.
// Public routes
await app.register(platformRoutes, { prefix: '/api/platforms' })
// OAuth: google start + callback are browser redirects (public); status/disconnect verify
// the bearer token internally.
await app.register(oauthRoutes, { prefix: '/api/oauth' })
// Extension: POST /token mewajibkan JWT Supabase utama; rute lain memakai token scoped `ext_tok_v1.*`.
await app.register(extensionRoutes, { prefix: '/api/extension' })
// REQ-048: loop agen ekstensi (token scoped ekstensi, sama dengan rute ekstensi lain).
await app.register(extensionAgentRoutes, { prefix: '/api/extension/agent' })
// Webhook publik Kapso WhatsApp (dilindungi signature HMAC `x-hub-signature-256`).
await app.register(whatsappWebhookRoutes, { prefix: '/api/notifications' })
// Endpoint internal Worker -> Backend untuk dispatch notifikasi email/WhatsApp perubahan status.
await app.register(internalNotificationRoutes, { prefix: '/api/internal/notifications' })

// Pemasangan penutup server dengan rapi: saat menerima SIGTERM/SIGINT, server berhenti menerima koneksi baru lalu
// menunggu permintaan yang sedang berjalan selesai (batas waktu bawaan 25 detik) sebelum proses keluar.
// SIGTERM/SIGINT (redeploy, pm2 reload, docker stop): tunggu permintaan yang sedang jalan, lalu keluar (BS-08).
installGracefulShutdown(app)
// Catat unhandledRejection/uncaughtException terstruktur sebelum keluar (H-08).
// Penjaga proses: mencatat `unhandledRejection` dan `uncaughtException` ke log terstruktur sebelum proses keluar.
installProcessGuards(app.log)

/**
 * Menyalakan server HTTP.
 *
 * Langkah kerja:
 * 1. Baca port dari env PORT; kalau kosong atau bukan angka, pakai 4000. (`Number(x) || 4000`: nilai 0, NaN, kosong jadi 4000.)
 * 2. `app.listen({ host: '0.0.0.0' })` = mendengarkan di semua antarmuka jaringan. Wajib di Docker/Railway;
 *    kalau '127.0.0.1', server tidak bisa dijangkau dari luar kontainer.
 * 3. Catat alamat, status /docs, dan daftar origin CORS ke log.
 * 4. Cetak peringatan konfigurasi produksi (deployConfigWarnings), mis. FRONTEND_URL belum diisi.
 * 5. Cek kunci enkripsi sesi. Bila tidak sah, server TETAP hidup (fitur lain jalan) dan hanya rute sesi yang menjawab 503.
 *
 * Galat: bila listen gagal (mis. port dipakai proses lain), galat dicatat lalu `process.exit(1)` supaya Railway/pm2 me-restart.
 *
 * Kalau diubah: mengganti '0.0.0.0' ke 'localhost' membuat deploy Docker tidak bisa diakses; menghapus `process.exit(1)` membuat
 * proses tampak hidup padahal tidak melayani permintaan.
 */
const start = async () => {
  try {
    const port = Number(process.env.PORT) || 4000
    await app.listen({ port, host: '0.0.0.0' })
    app.log.info(`Server listening on 0.0.0.0:${port} (health: /health${apiDocsEnabled ? ', docs: /docs' : ', docs: disabled'})`)
    app.log.info(`CORS origins: ${allowedOrigins.join(', ')}`)
    for (const w of deployConfigWarnings()) app.log.warn(`[config] ${w}`)
    // Kunci enkripsi sesi platform: tanpa kunci yang sah (tidak ada kunci bawaan) rute sesi menjawab 503.
    // Server tetap berjalan supaya fitur lain tidak ikut mati; galatnya dicatat sekali di sini dan di tiap permintaan.
    const keyProblem = sessionKeyProblem()
    if (keyProblem) app.log.error(`[config] ${keyProblem}`)
  } catch (err) {
    app.log.error(err)
    process.exit(1)
  }
}

// Panggil start() tanpa `await`: fungsi ini mengurus galatnya sendiri lewat try/catch di dalamnya.
start()
