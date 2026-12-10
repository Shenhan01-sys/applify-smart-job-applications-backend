// Modul `crypto` bawaan Node.js: `createHash` (membuat hash seperti SHA-256) dan `timingSafeEqual` (membandingkan dua buffer dalam waktu konstan, tahan timing attack). Awalan `node:` menandai modul bawaan.
/*
 * RUTE NOTIFIKASI (api/routes/notifications.ts)
 *
 * PERAN FILE
 * Semua pintu HTTP untuk notifikasi Applify: pengaturan preferensi pengguna (email, WhatsApp, peristiwa yang diberi tahu), verifikasi
 * nomor WhatsApp lewat OTP, pesan uji, pusat notifikasi dalam aplikasi (lonceng), dan pemicu notifikasi saat status lamaran berubah.
 * Ada TIGA plugin dengan tingkat kepercayaan berbeda, semuanya didaftarkan di api/index.ts:
 * 1. `notificationRoutes` : untuk pengguna login (JWT), prefix `/api/notifications`, DI DALAM blok ber-auth.
 * 2. `whatsappWebhookRoutes` : webhook publik dari Kapso (layanan WhatsApp), prefix `/api/notifications`, di luar auth, dilindungi tanda tangan HMAC.
 * 3. `internalNotificationRoutes` : panggilan internal worker ke backend, prefix `/api/internal/notifications`, di luar auth, dilindungi bearer rahasia `INTERNAL_NOTIFY_SECRET`.
 *
 * POSISI DI ALUR APPLIFY
 * - Pemanggil: (1) frontend, kartu pengaturan notifikasi dan lonceng (src/components/NotificationSettingsCard.tsx, app/InAppNotificationsBell.tsx);
 *   (2) server Kapso saat ada pesan WhatsApp masuk; (3) worker (worker/src/lib/applicationStatus.ts) saat status lamaran berubah menjadi siap atau terkirim.
 * - Memanggil (services/): notifications.service.ts (Telegram dan status kanal), notification-dispatcher.service.ts (preferensi, OTP, pengiriman email/WhatsApp),
 *   application-status.service.ts (membangun dan mengirim pesan status), kapso-whatsapp.service.ts (klien WhatsApp + verifikasi tanda tangan webhook),
 *   in-app-notifications.service.ts (lonceng), replay-guard.service.ts (mencegah webhook yang sama diproses dua kali), notifications-switch.ts (saklar global).
 * - Aturan penting: pesan yang dikirim API ini bersifat tetap atau dibangun dari data di database, tidak pernah dari teks bebas kiriman klien.
 *
 * ANALOGI LARAVEL
 * `notificationRoutes` mirip `NotificationController` + fitur Notifications bawaan Laravel (kanal mail, database, WhatsApp). `whatsappWebhookRoutes` mirip
 * rute webhook tanpa middleware `auth` yang memverifikasi signature (seperti Stripe/Cashier webhook middleware `VerifyWebhookSignature`).
 * `internalNotificationRoutes` mirip rute service-to-service yang dijaga middleware token statis.
 *
 * SIKLUS REQUEST FASTIFY
 * - Rute pengguna: onRequest (CORS) -> parsing JSON -> preHandler `authMiddleware` -> handler -> JSON -> onSend.
 * - Webhook: onRequest -> parser khusus plugin (membaca badan MENTAH sebagai Buffer, tanpa JSON.parse dulu, karena tanda tangan HMAC dihitung atas byte aslinya)
 *   -> handler memeriksa tanda tangan, waktu, dan duplikasi sebelum memproses.
 * - Internal: onRequest -> parsing JSON -> handler memeriksa `Authorization: Bearer` terhadap INTERNAL_NOTIFY_SECRET -> service.
 *
 * DAFTAR ISI
 * - `TELEGRAM_TEST_COOLDOWN_MS`, `TELEGRAM_TEST_MESSAGE`, `WHATSAPP_TEST_MESSAGE` : jeda dan teks tetap pesan uji.
 * - `NotificationRoutesOptions` : opsi plugin untuk tes.
 * - `notificationRoutes` : GET /status, GET /in-app, POST /in-app/read, GET+PUT /preferences, POST /whatsapp/request-otp, /whatsapp/verify-otp, /whatsapp/test, /telegram/test, /application-status.
 * - `MAX_KAPSO_WEBHOOK_BYTES`, `MAX_KAPSO_WEBHOOK_PHONES` : batas ukuran dan jumlah nomor webhook.
 * - `whatsappWebhookRoutes` : POST /whatsapp/webhook.
 * - `verifyInternalBearer` (export) : pembanding rahasia bearer yang tahan serangan pengukuran waktu.
 * - `internalNotificationRoutes` : POST /application-status internal.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * - "Kenapa webhook memakai HMAC?" Webhook publik tanpa login bisa dipanggil siapa saja. Pengirim yang sah menandatangani isi pesan dengan
 *   rahasia bersama (KAPSO_WEBHOOK_SECRET); server menghitung ulang tanda tangan atas byte mentah dan menolak yang tidak cocok (401). Cap waktu
 *   yang basi ditolak dan `consumeReplayToken` menolak pengiriman duplikat (replay).
 * - "Kenapa `verifyInternalBearer` memakai hash dan `timingSafeEqual`?" Perbandingan string biasa berhenti di karakter pertama yang beda sehingga
 *   waktu responsnya membocorkan seberapa banyak tebakan yang benar (timing attack). Kedua nilai di-hash SHA-256 (panjang sama) lalu dibandingkan dalam waktu konstan.
 * - "Kenapa tidak ada endpoint untuk mengirim teks bebas ke Telegram?" Disengaja (lihat komentar di rute uji Telegram): API hanya mengirim pesan uji tetap
 *   supaya tidak bisa disalahgunakan sebagai pengirim pesan sembarang.
 * - "Dari mana status lamaran pada notifikasi?" Dibaca dari database berdasarkan application_id milik pengguna, bukan dari badan permintaan.
 */
import { createHash, timingSafeEqual } from 'node:crypto'
// Tipe Fastify (`FastifyInstance` = lingkup server tempat rute dipasang; `FastifyPluginOptions` = tipe opsi plugin).
import { FastifyInstance, FastifyPluginOptions } from 'fastify'
// Layanan notifikasi dasar: status kanal dan pengiriman Telegram.
import { notificationsService } from '../../services/notifications.service.js'
// Membaca status lamaran dari database lalu mengumumkannya di kanal yang aktif; status yang sama dengan pengumuman terakhir dilewati.
import { notifyApplicationStatus } from '../../services/application-status.service.js'
// Dari services/kapso-whatsapp.service.ts: `kapsoWhatsAppService` (klien kirim WhatsApp), `verifyKapsoWebhookRequest` (cek tanda tangan HMAC atas badan mentah), `verifyKapsoWebhookTimestamp` (cek cap waktu tidak basi),
// `extractKapsoWebhookDeliveryId` (id pengiriman untuk deteksi duplikat), `extractInboundWebhookPhones` (nomor pengirim pesan masuk dari payload).
import {
  extractInboundWebhookPhones,  // ambil nomor pengirim dari payload webhook
  extractKapsoWebhookDeliveryId,  // id pengiriman webhook (deteksi duplikat)
  kapsoWhatsAppService,  // klien kirim WhatsApp lewat Kapso
  verifyKapsoWebhookRequest,  // cek tanda tangan HMAC atas badan mentah
  verifyKapsoWebhookTimestamp,  // cek cap waktu webhook (cegah pemutaran ulang)
} from '../../services/kapso-whatsapp.service.js'
// Mencatat token sekali pakai (id pengiriman webhook) dengan masa berlaku; mengembalikan `duplicate: true` bila token sudah pernah dipakai. Memakai database, dengan Map di memori sebagai cadangan.
import { consumeReplayToken } from '../../services/replay-guard.service.js'
// Dari services/notification-dispatcher.service.ts: preferensi (`getUserNotificationSettings`, `updateUserNotificationSettings`), OTP WhatsApp (`requestWhatsappVerificationOtp`, `verifyWhatsappVerificationOtp`),
// `recordWhatsappInbound` (mencatat pesan masuk), `notificationDispatcher` (pengirim email/WhatsApp), `NotificationPreferenceError` (galat dengan status dan kode).
import {
  getUserNotificationSettings,  // baca preferensi notifikasi pengguna
  notificationDispatcher,  // pengirim notifikasi email dan WhatsApp
  NotificationPreferenceError,  // galat preferensi dengan status dan kode
  recordWhatsappInbound,  // catat pesan WhatsApp yang masuk
  requestWhatsappVerificationOtp,  // minta OTP verifikasi nomor WhatsApp
  updateUserNotificationSettings,  // simpan preferensi notifikasi pengguna
  verifyWhatsappVerificationOtp,  // periksa OTP nomor WhatsApp
} from '../../services/notification-dispatcher.service.js'
// Saklar global notifikasi (env NOTIFICATIONS_ENABLED). Bila mati, pengiriman uji WhatsApp dijawab 503.
import { notificationsEnabled } from '../../services/notifications-switch.js'
// Pusat notifikasi dalam aplikasi: membaca daftar dan menandai sudah dibaca.
import { listInAppNotifications, markInAppNotificationsRead } from '../../services/in-app-notifications.service.js'
// Hanya tipe: bentuk minimal klien database (`from(table)`), dipakai agar tes bisa memberi database tiruan.
import type { GuardDb } from '../../services/queue-guard.js'

// Konstanta pesan uji. Pesan uji bersifat TETAP (bukan dari klien) dan dibatasi satu per 60 detik per pengguna (`60_000` = 60000 ms). Jeda yang sama dipakai untuk uji WhatsApp.
/** Minimum gap between two Telegram test messages from the same user. */
export const TELEGRAM_TEST_COOLDOWN_MS = 60_000
/** The only text this API ever sends on a caller's behalf: fixed, no caller content, no user data. */
export const TELEGRAM_TEST_MESSAGE = '🤖 Applify: this is a test notification from your automation worker.'
export const WHATSAPP_TEST_MESSAGE = 'Applify: ini pesan uji notifikasi WhatsApp otomatis Anda (tidak berisi data eksternal).'  // pesan uji WhatsApp (tetap, tanpa data pengguna)

// Opsi plugin untuk tes (dependency injection): `db`, klien WhatsApp, pengirim notifikasi, `env`, dan jam. Dipakai bersama oleh ketiga plugin di file ini.
export interface NotificationRoutesOptions extends FastifyPluginOptions {
  db?: GuardDb  // klien database tiruan (tes)
  whatsapp?: typeof kapsoWhatsAppService  // klien WhatsApp tiruan (tes)
  dispatcher?: typeof notificationDispatcher  // pengirim notifikasi tiruan (tes)
  env?: Record<string, string | undefined>  // variabel lingkungan tiruan (tes)
  now?: () => Date  // jam tiruan (tes), mengembalikan Date
}  // akhir: export interface NotificationRoutesOptions extends Fast...

/**
 * Plugin Fastify untuk pengguna login (prefix `/api/notifications`, di dalam blok ber-auth).
 * Parameter: `app`, `opts` (bawaan `{}`). Nilai kembali: Promise kosong. Efek samping: mendaftarkan sepuluh rute dan membuat dua Map di memori untuk jeda pesan uji.
 */
export async function notificationRoutes(
  app: FastifyInstance,  // instance Fastify tempat rute dipasang
  opts: NotificationRoutesOptions = {}  // opsi untuk tes
) {
  // Klien Supabase malas: `opts.db` bila ada (tes), kalau tidak dynamic import api/index.ts (menghindari impor melingkar dan tidak menyalakan server saat modul di-import). Pola yang sama muncul di dua plugin lain di bawah.
  const getDb = async (): Promise<GuardDb> => opts.db ?? ((await import('../index.js')).supabase as unknown as GuardDb)
  // Klien WhatsApp: dari opsi tes atau klien Kapso asli.
  const whatsapp = opts.whatsapp ?? kapsoWhatsAppService
  // Pengirim notifikasi: dari opsi tes atau pengirim asli.
  const dispatcher = opts.dispatcher ?? notificationDispatcher
  // `now` = fungsi yang mengembalikan objek Date (bukan angka milidetik); bisa diganti jam tiruan di tes. `env` = variabel lingkungan (bawaan `process.env`).
  const now = opts.now ?? (() => new Date())
  // Variabel lingkungan: dari opsi tes atau process.env.
  const env = opts.env ?? process.env

  // GET /api/notifications/status : status konfigurasi kanal (Telegram, saklar global, WhatsApp Kapso, email Resend). Hanya membaca env, tidak ada data pengguna; email dianggap aktif bila RESEND_API_KEY dan NOTIFY_FROM_EMAIL terisi.
  // Get notification channel configuration status
  // Auth: authMiddleware (api/index.ts) sudah memverifikasi token; handler tidak butuh userId karena hanya membaca
  // konfigurasi. Validasi: tidak ada masukan yang dibaca.
  app.get('/status', async () => {
    // Kembalikan status konfigurasi kanal.
    return {
      ...notificationsService.status(),  // status Telegram dari service
      notificationsEnabled: notificationsEnabled(env),  // saklar global notifikasi
      whatsappKapso: whatsapp.isConfigured(),  // apakah WhatsApp Kapso terkonfigurasi
      email: Boolean((env.RESEND_API_KEY ?? '').trim() && (env.NOTIFY_FROM_EMAIL ?? '').trim()),  // email aktif bila kunci Resend dan alamat pengirim sama-sama terisi
    }  // akhir: return
  })  // akhir: app.get('/status', async () =>

  // GET /api/notifications/in-app : daftar notifikasi dalam aplikasi milik pengguna. Query `limit` (bawaan 20; nilai bukan angka dipaksa 20).
  // Pusat notifikasi in-app (U5-P1-01): aman sebelum migrasi (`migrationPending: true`), semua tulis lewat backend.
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.get('/in-app', async (request, reply) => {
    // Pola handler pengguna: `userId` dari `request.user` (diisi authMiddleware); kosong berarti 401.
    const userId = (request as any).user?.id
    // Belum login: balas 401.
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })
    // Ambil batas jumlah dari query string; bukan angka menjadi NaN.
    const rawLimit = Number((request.query as { limit?: unknown } | undefined)?.limit)
    // Pembacaan dibungkus try.
    try {
      // Ambil notifikasi dalam aplikasi milik pengguna (listInAppNotifications di services/in-app-
      // notifications.service.ts); batas bawaan 20.
      return await listInAppNotifications(await getDb(), userId, Number.isFinite(rawLimit) ? rawLimit : 20)
    // Galat apa pun:
    } catch {
      return reply.status(500).send({ error: 'Gagal memuat notifikasi', code: 'in_app_notifications_failed' })  // 500 in_app_notifications_failed
    }
  })  // akhir: app.get('/in-app', async (request, reply) =>

  // POST /api/notifications/in-app/read : menandai notifikasi sudah dibaca. Badan: `{ ids?: [...], all?: boolean }`; `all === true` berarti semua.
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.post('/in-app/read', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Belum login: balas 401.
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })
    // Badan berisi `ids` (daftar id) dan `all` (boolean).
    const body = (request.body ?? {}) as { ids?: unknown[]; all?: unknown }
    // Pembaruan dibungkus try.
    try {
      // Tandai notifikasi sudah dibaca (markInAppNotificationsRead di services/in-app-notifications.service.ts).
      return await markInAppNotificationsRead(
        await getDb(),  // database
        userId,  // pengguna
        { ids: Array.isArray(body.ids) ? body.ids : undefined, all: body.all === true },  // daftar id bila array; all true berarti semua
        now()  // waktu sekarang
      )  // akhir: return await markInAppNotificationsRead
    // Galat apa pun:
    } catch {
      return reply.status(500).send({ error: 'Gagal memperbarui status notifikasi', code: 'in_app_notifications_failed' })  // 500 in_app_notifications_failed
    }
  })  // akhir: app.post('/in-app/read', async (request, reply) =>

  // GET /api/notifications/preferences : membaca preferensi pengguna.
  // Preferensi notifikasi per-user (WhatsApp terverifikasi, email transaksional, peristiwa aktif)
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.get('/preferences', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Belum login: balas 401.
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })
    // Pembacaan dibungkus try.
    try {
      // Ambil preferensi notifikasi pengguna beserta email akun (getUserNotificationSettings di services/notification-
      // dispatcher.service.ts).
      return await getUserNotificationSettings(await getDb(), userId, { withAccountEmail: true })
    // Tangkap galat.
    } catch (err: any) {
      // Galat preferensi yang dikenal:
      if (err instanceof NotificationPreferenceError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })  // status dan kode dari galat
      }
      return reply.status(500).send({ error: 'Gagal membaca preferensi notifikasi', code: 'preferences_failed' })  // 500 preferences_failed
    }  // akhir: catch (err: any)
  })  // akhir: app.get('/preferences', async (request, reply) =>

  // PUT /api/notifications/preferences : menyimpan preferensi. Hanya `whatsappEnabled`, `emailEnabled` (boolean), dan `notifyEvents` (objek) yang diteruskan; properti lain dari klien diabaikan.
  // Spread kondisional `...(cond ? { a } : {})` menambah properti hanya bila nilainya bertipe benar.
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.put('/preferences', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Belum login: balas 401.
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })
    // Badan sebagai objek bebas yang belum divalidasi.
    const body = (request.body ?? {}) as Record<string, unknown>
    // Penyimpanan dibungkus try.
    try {
      // Simpan preferensi (updateUserNotificationSettings); hanya field bertipe benar yang diteruskan.
      return await updateUserNotificationSettings(
        await getDb(),  // database
        userId,  // pengguna
        {
          ...(typeof body.whatsappEnabled === 'boolean' ? { whatsappEnabled: body.whatsappEnabled } : {}),  // WhatsApp aktif, hanya bila boolean
          ...(typeof body.emailEnabled === 'boolean' ? { emailEnabled: body.emailEnabled } : {}),  // email aktif, hanya bila boolean
          // `emailAddress`, `telegramEnabled`, dan `telegramChatId` dari klien diabaikan: email selalu email akun
          // Auth (read-only) dan tidak ada chat Telegram per pengguna.
          ...(body.notifyEvents && typeof body.notifyEvents === 'object' ? { notifyEvents: body.notifyEvents as any } : {}),  // peristiwa yang dinotifikasi, hanya bila objek
        },  // akhir: 
        now()  // waktu sekarang
      )  // akhir: return await updateUserNotificationSettings
    // Tangkap galat.
    } catch (err: any) {
      // Galat preferensi yang dikenal:
      if (err instanceof NotificationPreferenceError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })  // status dan kode dari galat
      }
      return reply.status(500).send({ error: 'Gagal memperbarui preferensi notifikasi', code: 'preferences_failed' })  // 500 preferences_failed
    }  // akhir: catch (err: any)
  })  // akhir: app.put('/preferences', async (request, reply) =>

  // POST /api/notifications/whatsapp/request-otp : mengirim kode OTP ke nomor WhatsApp untuk memverifikasi kepemilikan nomor. Badan: `{ phone }`. Aturan format nomor dan batas laju ada di service; galatnya `NotificationPreferenceError`.
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.post('/whatsapp/request-otp', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Belum login: balas 401.
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })
    // Nomor WhatsApp dari badan; selain itu teks kosong.
    const phone = String((request.body as any)?.phone ?? '')
    // Pengiriman OTP dibungkus try.
    try {
      // Kirim kode OTP ke nomor itu (requestWhatsappVerificationOtp di services/notification-dispatcher.service.ts).
      return await requestWhatsappVerificationOtp(await getDb(), whatsapp, userId, phone, now(), env)
    // Tangkap galat.
    } catch (err: any) {
      // Galat preferensi yang dikenal:
      if (err instanceof NotificationPreferenceError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })  // status dan kode dari galat
      }
      return reply.status(500).send({ error: 'Gagal mengirim OTP WhatsApp', code: 'otp_request_failed' })  // 500 otp_request_failed
    }  // akhir: catch (err: any)
  })  // akhir: app.post('/whatsapp/request-otp', async (request, reply...

  // POST /api/notifications/whatsapp/verify-otp : memeriksa kode OTP. Badan: `{ phone, code }`. Bila cocok, nomor ditandai terverifikasi.
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.post('/whatsapp/verify-otp', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Belum login: balas 401.
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })
    // Nomor WhatsApp dari badan.
    const phone = String((request.body as any)?.phone ?? '')
    // Kode OTP dari badan.
    const code = String((request.body as any)?.code ?? '')
    // Pemeriksaan OTP dibungkus try.
    try {
      // Cocokkan kode OTP; bila benar nomor ditandai terverifikasi (verifyWhatsappVerificationOtp).
      return await verifyWhatsappVerificationOtp(await getDb(), userId, phone, code, now(), env)
    // Tangkap galat.
    } catch (err: any) {
      // Galat preferensi yang dikenal:
      if (err instanceof NotificationPreferenceError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })  // status dan kode dari galat
      }
      return reply.status(500).send({ error: 'Gagal memverifikasi OTP WhatsApp', code: 'otp_verify_failed' })  // 500 otp_verify_failed
    }  // akhir: catch (err: any)
  })  // akhir: app.post('/whatsapp/verify-otp', async (request, reply) =>

  // POST /api/notifications/whatsapp/test : cooldown disimpan di Map memori (`lastWaTestAt`; hilang saat server restart). Urutan pemeriksaan: jeda (429) -> saklar global (503) -> nomor terverifikasi (400) -> kirim pesan tetap (503 bila gagal).
  // Catatan: jeda dicatat sebelum pengiriman, jadi pengiriman yang gagal tetap menghabiskan jatah menunggu.
  // Uji WhatsApp: pesan tetap, cooldown 60 detik, hanya ke nomor WA terverifikasi milik pengguna sendiri.
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  const lastWaTestAt = new Map<string, number>()
  // Peta id pengguna ke waktu uji WhatsApp terakhir, di memori proses ini.
  app.post('/whatsapp/test', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Belum login: balas 401.
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })
    // Waktu sekarang dalam milidetik.
    const tNow = Date.now()
    // Waktu uji terakhir pengguna ini.
    const prev = lastWaTestAt.get(userId)
    // Pernah uji dan belum lewat 60 detik:
    if (prev !== undefined && tNow - prev < TELEGRAM_TEST_COOLDOWN_MS) {
      const retryAfter = Math.ceil((TELEGRAM_TEST_COOLDOWN_MS - (tNow - prev)) / 1000)  // hitung sisa detik menunggu
      return reply.status(429).header('Retry-After', String(retryAfter)).send({ error: 'Too many test notifications', retry_after_seconds: retryAfter })  // 429 dengan header Retry-After
    }
    // Saklar notifikasi global mati: balas 503.
    if (!notificationsEnabled(env)) {
      return reply.status(503).send({ success: false, error: 'Notifikasi sedang dinonaktifkan di server.', code: 'notifications_disabled' })  // 503 notifications_disabled
    }
    // Baca pengaturan notifikasi pengguna.
    const settings = await getUserNotificationSettings(await getDb(), userId)
    // Nomor WhatsApp belum terverifikasi: balas 400.
    if (!settings.whatsappVerified || !settings.whatsappPhone) {
      return reply.status(400).send({ error: 'Nomor WhatsApp belum terverifikasi', code: 'whatsapp_not_verified' })  // 400 whatsapp_not_verified
    }
    // Catat waktu uji sebelum mengirim (jadi pengiriman yang gagal tetap memakai jeda).
    lastWaTestAt.set(userId, tNow)
    // Kirim pesan uji tetap lewat klien WhatsApp.
    const sent = await whatsapp.sendMessage({
      to: settings.whatsappPhone,  // nomor tujuan terverifikasi
      body: WHATSAPP_TEST_MESSAGE,  // pesan uji tetap
      lastInboundAt: settings.whatsappLastInboundAt,  // waktu pesan masuk terakhir (aturan jendela WhatsApp)
      now: now(),  // waktu sekarang
    })  // akhir: const sent = await whatsapp.sendMessage(
    // Pengiriman gagal: balas 503.
    if (!sent.ok) {
      return reply.status(503).send({ success: false, error: 'Pesan uji WhatsApp gagal dikirim.', code: sent.error ?? 'whatsapp_send_failed' })  // 503 dengan kode galat dari pengirim
    }
    // Kembalikan berhasil beserta mode pengiriman.
    return { success: true, mode: sent.mode }
  })  // akhir: app.post('/whatsapp/test', async (request, reply) =>

  // POST /api/notifications/telegram/test : sama pola dengan uji WhatsApp tetapi ke satu chat Telegram milik seluruh deployment (bukan per pengguna).
  // Send the fixed test message to the configured Telegram chat. The chat is one shared chat for the whole
  // deployment, so a caller can neither choose the text nor send more than one test per cooldown window.
  // There is deliberately no endpoint that forwards free text from a caller to Telegram.
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  const lastTestAt = new Map<string, number>()
  // Peta id pengguna ke waktu uji Telegram terakhir, di memori proses ini.
  app.post('/telegram/test', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Belum login: hentikan di sini.
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })  // 401 Unauthorized
    }
    // Waktu sekarang dalam milidetik.
    const nowMs = Date.now()
    // Waktu uji terakhir pengguna ini.
    const last = lastTestAt.get(userId)
    // Pernah uji dan belum lewat 60 detik:
    if (last !== undefined && nowMs - last < TELEGRAM_TEST_COOLDOWN_MS) {
      const retryAfter = Math.ceil((TELEGRAM_TEST_COOLDOWN_MS - (nowMs - last)) / 1000)  // hitung sisa detik menunggu
      return reply.status(429).header('Retry-After', String(retryAfter)).send({ error: 'Too many test notifications', retry_after_seconds: retryAfter })  // 429 dengan header Retry-After
    }
    // Catat waktu uji.
    lastTestAt.set(userId, nowMs)
    // Kirim pesan uji tetap ke chat Telegram milik deployment.
    const result = await notificationsService.sendTelegram(TELEGRAM_TEST_MESSAGE)
    // Pengiriman gagal: balas 503.
    if (!result.ok) {
      return reply.status(503).send({ success: false, error: 'Pesan uji Telegram gagal dikirim.', code: result.error ?? 'telegram_send_failed' })  // 503 dengan kode galat dari pengirim
    }
    // Kembalikan berhasil.
    return { success: true }
  })  // akhir: app.post('/telegram/test', async (request, reply) =>

  // POST /api/notifications/application-status : badan `{ application_id }` (string wajib, 400 bila tidak). Status lamaran dibaca dari database lalu diumumkan lewat `notifyApplicationStatus`.
  // Announce the current status of one of the caller's applications on Telegram & user channels. The status is
  // read from the database, not from the request; a repeat of the last announced status is skipped.
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.post('/application-status', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Belum login: hentikan di sini.
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })  // 401 Unauthorized
    }
    // Ambil id lamaran dari badan.
    const { application_id } = (request.body ?? {}) as any
    // Id lamaran kosong atau bukan string: tolak 400.
    if (!application_id || typeof application_id !== 'string') {
      return reply.status(400).send({ error: 'application_id (string) is required' })  // 400 Bad Request
    }
    // Pengumuman dibungkus try.
    try {
      // Klien database.
      const db = await getDb()
      // Baca status lamaran dari database lalu umumkan di kanal aktif (notifyApplicationStatus di services/application-
      // status.service.ts).
      return await notifyApplicationStatus(db as any, notificationsService, { userId, applicationId: application_id }, { dispatcher })
    // Galat apa pun:
    } catch {
      return reply.status(500).send({ error: 'Gagal mengirim notifikasi status', code: 'status_notify_failed' })  // 500 status_notify_failed
    }
  })  // akhir: app.post('/application-status', async (request, reply) =>
}  // akhir: 

// (Dokumentasi tambahan untuk `whatsappWebhookRoutes`.) Rute: POST /api/notifications/whatsapp/webhook.
// Dua parser konten di bawah (untuk `application/json` dan `*`) mengubah badan menjadi `{ raw: Buffer }`; HMAC dihitung dari byte mentah, jadi JSON baru di-parse SESUDAH tanda tangan terbukti sah.
// Langkah handler: (1) rahasia terkonfigurasi? (503); (2) ukuran badan (413); (3) tanda tangan HMAC (401); (4) cap waktu tidak basi (401); (5) parse JSON (400); (6) tolak duplikat lewat `consumeReplayToken` (jawab 200 `duplicate: true`); (7) catat pesan masuk untuk tiap nomor (maksimal 50) di profil notifikasi.
// Efek samping: memperbarui `whatsapp_last_inbound_at` (penanda kapan pengguna terakhir mengirim pesan, dipakai saat memilih cara mengirim pesan WhatsApp) untuk nomor yang cocok.
/**
 * Webhook publik Kapso WhatsApp (didaftarkan di luar authMiddleware JWT Supabase).
 * Memverifikasi HMAC-SHA256 terhadap raw body bytes melalui header `X-Webhook-Signature` (Kapso native)
 * atau `X-Hub-Signature-256` (Meta-forwarded) memakai `KAPSO_WEBHOOK_SECRET`, lalu memperbarui
 * `whatsapp_last_inbound_at` hanya untuk pesan inbound (`whatsapp.message.received`).
 */
/** Batas ukuran body webhook Kapso (128 KB) dan jumlah nomor per payload (BS-P2-07). */
// Batas ukuran badan webhook 128 KB dan jumlah nomor yang diproses per payload (50), untuk membatasi beban dari payload yang dibuat-buat.
export const MAX_KAPSO_WEBHOOK_BYTES = 128 * 1024
export const MAX_KAPSO_WEBHOOK_PHONES = 50  // batas jumlah nomor pengirim yang diproses per webhook

/**
 * Plugin webhook publik. Parameter: `app`, `opts` (bawaan `{}`). Nilai kembali: Promise kosong. Efek samping: memasang dua parser konten (lingkup plugin ini saja) dan satu rute POST.
 * `seenDeliveries` = Map di memori sebagai cadangan pencatat duplikat bila tabel replay tidak tersedia.
 */
export async function whatsappWebhookRoutes(app: FastifyInstance, opts: NotificationRoutesOptions = {}) {
  const getDb = async (): Promise<GuardDb> => opts.db ?? ((await import('../index.js')).supabase as unknown as GuardDb)  // db tiruan atau klien Supabase asli
  const env = opts.env ?? process.env  // variabel lingkungan
  const now = opts.now ?? (() => new Date())  // jam (mengembalikan Date)
  const seenDeliveries = new Map<string, number>()  // cadangan id pengiriman yang sudah terlihat (bila tabel replay tidak ada)

  // `addContentTypeParser` mengajari Fastify cara membaca badan. `parseAs: 'buffer'` = isi diberikan sebagai Buffer (byte mentah). Callback mengembalikan `{ raw }` supaya handler bisa menghitung HMAC dari byte asli.
  app.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: MAX_KAPSO_WEBHOOK_BYTES }, (_req, body, done) => {
    // Ubah badan menjadi Buffer mentah (bila bukan Buffer, dari teks).
    const raw = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''), 'utf8')
    // Teruskan `{ raw }` ke Fastify.
    done(null, { raw })
  })  // akhir: app.addContentTypeParser('application/json', { parseAs:...
  // Parser kedua untuk tipe isi lain (`*`), perilakunya sama.
  app.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: MAX_KAPSO_WEBHOOK_BYTES }, (_req, body, done) => {
    // Ubah badan menjadi Buffer mentah.
    const raw = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''), 'utf8')
    // Teruskan `{ raw }` ke Fastify.
    done(null, { raw })
  })  // akhir: app.addContentTypeParser('*', { parseAs: 'buffer', body...

  // Auth: rute publik (di luar blok authMiddleware); keasliannya dibuktikan tanda tangan HMAC pada badan mentah (header
  // diverifikasi dengan KAPSO_WEBHOOK_SECRET) dan cap waktu. Validasi: tanpa skema JSON Fastify; badan di-parse manual.
  app.post('/whatsapp/webhook', async (request, reply) => {
    // Rahasia webhook dari env.
    const secret = (env.KAPSO_WEBHOOK_SECRET ?? '').trim()
    // Rahasia belum diisi:
    if (!secret) {
      return reply.status(503).send({ error: 'KAPSO_WEBHOOK_SECRET not configured' })  // 503 Service Unavailable
    }
    // Ambil byte mentah badan.
    const rawBuf = (request.body as { raw?: Buffer } | undefined)?.raw
    // Badan melebihi batas:
    if (Buffer.isBuffer(rawBuf) && rawBuf.length > MAX_KAPSO_WEBHOOK_BYTES) {
      return reply.status(413).send({ error: 'Webhook payload too large', code: 'payload_too_large' })  // 413 Payload Too Large
    }
    // Tanda tangan HMAC tidak cocok atau badan bukan Buffer:
    if (!Buffer.isBuffer(rawBuf) || !verifyKapsoWebhookRequest(rawBuf, request.headers as Record<string, unknown>, secret)) {
      return reply.status(401).send({ error: 'Invalid webhook signature' })  // 401 Unauthorized
    }

    // Waktu sekarang.
    const nowDate = now()
    // Periksa cap waktu webhook.
    const tsCheck = verifyKapsoWebhookTimestamp(request.headers as Record<string, unknown>, nowDate)
    // `'reason' in tsCheck` = type guard: hanya hasil gagal yang punya properti `reason`. Cap waktu yang terlalu lama atau tidak valid ditolak untuk mencegah serangan pengulangan (replay) pesan lama.
    if (!tsCheck.ok && 'reason' in tsCheck) {
      return reply.status(401).send({ error: 'Stale or invalid webhook timestamp', code: tsCheck.reason })  // 401 cap waktu basi atau tidak sah
    }

    // Payload hasil parse (awalnya objek kosong).
    let payload: unknown = {}
    // Hanya bila badan tidak kosong.
    if (rawBuf.length > 0) {
      // Parse JSON dibungkus try.
      try {
        payload = JSON.parse(rawBuf.toString('utf8'))  // hasil parse JSON
      // JSON rusak:
      } catch {
        return reply.status(400).send({ error: 'Invalid JSON payload' })  // 400 Bad Request
      }
    }  // akhir: if (rawBuf.length > 0)

    // Klien database.
    const db = await getDb()
    // Id pengiriman webhook untuk deteksi duplikat.
    const deliveryId = extractKapsoWebhookDeliveryId(rawBuf, request.headers as Record<string, unknown>, payload)
    // Pencegah duplikat: token = id pengiriman webhook, berlaku 15 menit (`15 * 60 * 1000` ms). Bila sudah pernah dipakai, jawab sukses tanpa memproses ulang.
    const replay = await consumeReplayToken(db, {
      scope: 'kapso_webhook',  // ruang lingkup token
      tokenId: deliveryId,  // id pengiriman sebagai token
      expiresAtMs: nowDate.getTime() + 15 * 60 * 1000,  // berlaku sampai 15 menit lagi
      nowMs: nowDate.getTime(),  // waktu sekarang (ms)
      fallbackMap: seenDeliveries,  // cadangan di memori
    })  // akhir: const replay = await consumeReplayToken(db,
    // Pengiriman yang sama pernah diproses:
    if (replay.duplicate) {
      return { ok: true, updated: 0, duplicate: true }  // balas sukses tanpa memproses ulang
    }

    // Ambil nomor pengirim dari payload, dibatasi jumlahnya.
    const phones = extractInboundWebhookPhones(payload, request.headers['x-webhook-event']).slice(0, MAX_KAPSO_WEBHOOK_PHONES)
    // Hitungan baris yang diperbarui.
    let updated = 0
    // Telusuri tiap nomor.
    for (const phone of phones) {
      // Catat pesan masuk untuk nomor itu di database.
      const res = await recordWhatsappInbound(db, phone, nowDate)
      // Tambah jumlah baris yang diperbarui.
      updated += res.updated
    }  // akhir: for (const phone of phones)
    // Kembalikan berhasil beserta jumlah yang diperbarui.
    return { ok: true, updated }
  })  // akhir: app.post('/whatsapp/webhook', async (request, reply) =>
}  // akhir: export async function whatsappWebhookRoutes(app: Fastif...

/**
 * Memeriksa header `Authorization: Bearer <rahasia>` terhadap rahasia yang diharapkan.
 * Parameter: `authHeader` (nilai header; bertipe `unknown` karena bisa apa saja), `expectedSecret` (dari env).
 * Nilai kembali: true hanya bila rahasia sah.
 * Langkah: tolak bila rahasia kurang dari 8 karakter, header bukan string, atau tidak berawalan "Bearer "; ambil token (`slice(7)` memotong 7 karakter "Bearer "); hash SHA-256 token dan rahasia, lalu `timingSafeEqual`.
 * Hash dulu supaya kedua buffer sama panjang (`timingSafeEqual` melempar galat jika panjang berbeda) dan waktu perbandingan tidak bergantung pada isi.
 * Kalau diubah: mengganti `timingSafeEqual` dengan `===` membuka celah timing attack.
 */
export function verifyInternalBearer(authHeader: unknown, expectedSecret: string | undefined): boolean {
  // Rahasia yang diharapkan, dirapikan (kosong bila tidak ada).
  const secret = (expectedSecret ?? '').trim()
  // Rahasia terlalu pendek (kurang dari 8 karakter), header bukan teks, atau bukan 'Bearer ':
  if (secret.length < 8 || typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
    return false  // tolak
  }
  // Ambil token dari header (buang 'Bearer ').
  const provided = authHeader.slice(7).trim()
  // Token kosong: tolak.
  if (!provided) return false
  // Hash SHA-256 token yang dikirim.
  const digestA = createHash('sha256').update(provided).digest()
  // Hash SHA-256 rahasia yang diharapkan.
  const digestB = createHash('sha256').update(secret).digest()
  // Bandingkan dalam waktu konstan supaya isi rahasia tidak bocor lewat lama perbandingan.
  return timingSafeEqual(digestA, digestB)
}  // akhir: export function verifyInternalBearer(authHeader: unknow...

// (Dokumentasi tambahan untuk `internalNotificationRoutes`.) Rute: POST /api/internal/notifications/application-status.
// Handler: (1) env INTERNAL_NOTIFY_SECRET terisi minimal 8 karakter (503 bila tidak); (2) bearer cocok (401); (3) `user_id` dan `application_id` berupa string (400); (4) `skip_telegram` bawaan TRUE kecuali dikirim persis `false` (`!== false`); (5) `notifyApplicationStatus` mengirim notifikasi.
// Tidak memakai JWT pengguna: pemanggilnya worker, bukan browser.
/**
 * Rute internal untuk worker latar memicu notifikasi kanal pengguna (email Resend / WhatsApp) saat status lamaran
 * berubah ke `ready` atau `submitted`. Dilindungi bearer `INTERNAL_NOTIFY_SECRET` saja (minimal 8 karakter); kunci service role sengaja tidak diterima.
 */
export async function internalNotificationRoutes(app: FastifyInstance, opts: NotificationRoutesOptions = {}) {
  const getDb = async (): Promise<GuardDb> => opts.db ?? ((await import('../index.js')).supabase as unknown as GuardDb)  // db tiruan atau klien Supabase asli
  const dispatcher = opts.dispatcher ?? notificationDispatcher  // pengirim notifikasi: dari opsi tes atau asli
  const env = opts.env ?? process.env  // variabel lingkungan

  // Auth: rute internal (dipanggil worker); bukan JWT pengguna melainkan Bearer rahasia INTERNAL_NOTIFY_SECRET yang
  // dicek verifyInternalBearer. Validasi: user_id dan application_id dicek manual.
  app.post('/application-status', async (request, reply) => {
    // Rahasia internal dari env.
    const expectedSecret = (env.INTERNAL_NOTIFY_SECRET || '').trim()
    // Rahasia belum diisi atau kurang dari 8 karakter:
    if (expectedSecret.length < 8) {
      return reply.status(503).send({ error: 'Internal notification secret not configured' })  // 503 Service Unavailable
    }
    // Bearer tidak cocok:
    if (!verifyInternalBearer(request.headers.authorization, expectedSecret)) {
      return reply.status(401).send({ error: 'Unauthorized' })  // 401 Unauthorized
    }

    // Badan sebagai objek bebas yang belum divalidasi.
    const body = (request.body ?? {}) as Record<string, unknown>
    // Id pengguna dari badan, dirapikan.
    const userId = typeof body.user_id === 'string' ? body.user_id.trim() : ''
    // Id lamaran dari badan, dirapikan.
    const applicationId = typeof body.application_id === 'string' ? body.application_id.trim() : ''
    // Salah satu kosong: tolak 400.
    if (!userId || !applicationId) {
      return reply.status(400).send({ error: 'user_id and application_id (strings) are required' })  // 400 Bad Request
    }
    // Lewati Telegram kecuali badan mengirim false.
    const skipTelegram = body.skip_telegram !== false

    // Pengumuman dibungkus try.
    try {
      // Klien database.
      const db = await getDb()
      // Baca status lamaran dari database lalu umumkan di kanal aktif milik pengguna itu.
      return await notifyApplicationStatus(db as any, notificationsService, { userId, applicationId }, { dispatcher, skipTelegram })
    // Galat apa pun:
    } catch {
      return reply.status(500).send({ error: 'Gagal mengirim notifikasi status internal', code: 'internal_notify_failed' })  // 500 internal_notify_failed
    }
  })  // akhir: app.post('/application-status', async (request, reply) =>
}  // akhir: export async function internalNotificationRoutes(app: F...
