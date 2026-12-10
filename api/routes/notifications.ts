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
  extractInboundWebhookPhones,
  extractKapsoWebhookDeliveryId,
  kapsoWhatsAppService,
  verifyKapsoWebhookRequest,
  verifyKapsoWebhookTimestamp,
} from '../../services/kapso-whatsapp.service.js'
// Mencatat token sekali pakai (id pengiriman webhook) dengan masa berlaku; mengembalikan `duplicate: true` bila token sudah pernah dipakai. Memakai database, dengan Map di memori sebagai cadangan.
import { consumeReplayToken } from '../../services/replay-guard.service.js'
// Dari services/notification-dispatcher.service.ts: preferensi (`getUserNotificationSettings`, `updateUserNotificationSettings`), OTP WhatsApp (`requestWhatsappVerificationOtp`, `verifyWhatsappVerificationOtp`),
// `recordWhatsappInbound` (mencatat pesan masuk), `notificationDispatcher` (pengirim email/WhatsApp), `NotificationPreferenceError` (galat dengan status dan kode).
import {
  getUserNotificationSettings,
  notificationDispatcher,
  NotificationPreferenceError,
  recordWhatsappInbound,
  requestWhatsappVerificationOtp,
  updateUserNotificationSettings,
  verifyWhatsappVerificationOtp,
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
export const WHATSAPP_TEST_MESSAGE = 'Applify: ini pesan uji notifikasi WhatsApp otomatis Anda (tidak berisi data eksternal).'

// Opsi plugin untuk tes (dependency injection): `db`, klien WhatsApp, pengirim notifikasi, `env`, dan jam. Dipakai bersama oleh ketiga plugin di file ini.
export interface NotificationRoutesOptions extends FastifyPluginOptions {
  db?: GuardDb
  whatsapp?: typeof kapsoWhatsAppService
  dispatcher?: typeof notificationDispatcher
  env?: Record<string, string | undefined>
  now?: () => Date
}

/**
 * Plugin Fastify untuk pengguna login (prefix `/api/notifications`, di dalam blok ber-auth).
 * Parameter: `app`, `opts` (bawaan `{}`). Nilai kembali: Promise kosong. Efek samping: mendaftarkan sepuluh rute dan membuat dua Map di memori untuk jeda pesan uji.
 */
export async function notificationRoutes(
  app: FastifyInstance,
  opts: NotificationRoutesOptions = {}
) {
  // Klien Supabase malas: `opts.db` bila ada (tes), kalau tidak dynamic import api/index.ts (menghindari impor melingkar dan tidak menyalakan server saat modul di-import). Pola yang sama muncul di dua plugin lain di bawah.
  const getDb = async (): Promise<GuardDb> => opts.db ?? ((await import('../index.js')).supabase as unknown as GuardDb)
  const whatsapp = opts.whatsapp ?? kapsoWhatsAppService
  const dispatcher = opts.dispatcher ?? notificationDispatcher
  // `now` = fungsi yang mengembalikan objek Date (bukan angka milidetik); bisa diganti jam tiruan di tes. `env` = variabel lingkungan (bawaan `process.env`).
  const now = opts.now ?? (() => new Date())
  const env = opts.env ?? process.env

  // GET /api/notifications/status : status konfigurasi kanal (Telegram, saklar global, WhatsApp Kapso, email Resend). Hanya membaca env, tidak ada data pengguna; email dianggap aktif bila RESEND_API_KEY dan NOTIFY_FROM_EMAIL terisi.
  // Get notification channel configuration status
  app.get('/status', async () => {
    return {
      ...notificationsService.status(),
      notificationsEnabled: notificationsEnabled(env),
      whatsappKapso: whatsapp.isConfigured(),
      email: Boolean((env.RESEND_API_KEY ?? '').trim() && (env.NOTIFY_FROM_EMAIL ?? '').trim()),
    }
  })

  // GET /api/notifications/in-app : daftar notifikasi dalam aplikasi milik pengguna. Query `limit` (bawaan 20; nilai bukan angka dipaksa 20).
  // Pusat notifikasi in-app (U5-P1-01): aman sebelum migrasi (`migrationPending: true`), semua tulis lewat backend.
  app.get('/in-app', async (request, reply) => {
    // Pola handler pengguna: `userId` dari `request.user` (diisi authMiddleware); kosong berarti 401.
    const userId = (request as any).user?.id
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })
    const rawLimit = Number((request.query as { limit?: unknown } | undefined)?.limit)
    try {
      return await listInAppNotifications(await getDb(), userId, Number.isFinite(rawLimit) ? rawLimit : 20)
    } catch {
      return reply.status(500).send({ error: 'Gagal memuat notifikasi', code: 'in_app_notifications_failed' })
    }
  })

  // POST /api/notifications/in-app/read : menandai notifikasi sudah dibaca. Badan: `{ ids?: [...], all?: boolean }`; `all === true` berarti semua.
  app.post('/in-app/read', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })
    const body = (request.body ?? {}) as { ids?: unknown[]; all?: unknown }
    try {
      return await markInAppNotificationsRead(
        await getDb(),
        userId,
        { ids: Array.isArray(body.ids) ? body.ids : undefined, all: body.all === true },
        now()
      )
    } catch {
      return reply.status(500).send({ error: 'Gagal memperbarui status notifikasi', code: 'in_app_notifications_failed' })
    }
  })

  // GET /api/notifications/preferences : membaca preferensi pengguna.
  // Preferensi notifikasi per-user (WhatsApp terverifikasi, email transaksional, peristiwa aktif)
  app.get('/preferences', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })
    try {
      return await getUserNotificationSettings(await getDb(), userId, { withAccountEmail: true })
    } catch (err: any) {
      if (err instanceof NotificationPreferenceError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })
      }
      return reply.status(500).send({ error: 'Gagal membaca preferensi notifikasi', code: 'preferences_failed' })
    }
  })

  // PUT /api/notifications/preferences : menyimpan preferensi. Hanya `whatsappEnabled`, `emailEnabled` (boolean), dan `notifyEvents` (objek) yang diteruskan; properti lain dari klien diabaikan.
  // Spread kondisional `...(cond ? { a } : {})` menambah properti hanya bila nilainya bertipe benar.
  app.put('/preferences', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })
    const body = (request.body ?? {}) as Record<string, unknown>
    try {
      return await updateUserNotificationSettings(
        await getDb(),
        userId,
        {
          ...(typeof body.whatsappEnabled === 'boolean' ? { whatsappEnabled: body.whatsappEnabled } : {}),
          ...(typeof body.emailEnabled === 'boolean' ? { emailEnabled: body.emailEnabled } : {}),
          // `emailAddress`, `telegramEnabled`, dan `telegramChatId` dari klien diabaikan: email selalu email akun
          // Auth (read-only) dan tidak ada chat Telegram per pengguna.
          ...(body.notifyEvents && typeof body.notifyEvents === 'object' ? { notifyEvents: body.notifyEvents as any } : {}),
        },
        now()
      )
    } catch (err: any) {
      if (err instanceof NotificationPreferenceError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })
      }
      return reply.status(500).send({ error: 'Gagal memperbarui preferensi notifikasi', code: 'preferences_failed' })
    }
  })

  // POST /api/notifications/whatsapp/request-otp : mengirim kode OTP ke nomor WhatsApp untuk memverifikasi kepemilikan nomor. Badan: `{ phone }`. Aturan format nomor dan batas laju ada di service; galatnya `NotificationPreferenceError`.
  app.post('/whatsapp/request-otp', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })
    const phone = String((request.body as any)?.phone ?? '')
    try {
      return await requestWhatsappVerificationOtp(await getDb(), whatsapp, userId, phone, now(), env)
    } catch (err: any) {
      if (err instanceof NotificationPreferenceError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })
      }
      return reply.status(500).send({ error: 'Gagal mengirim OTP WhatsApp', code: 'otp_request_failed' })
    }
  })

  // POST /api/notifications/whatsapp/verify-otp : memeriksa kode OTP. Badan: `{ phone, code }`. Bila cocok, nomor ditandai terverifikasi.
  app.post('/whatsapp/verify-otp', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })
    const phone = String((request.body as any)?.phone ?? '')
    const code = String((request.body as any)?.code ?? '')
    try {
      return await verifyWhatsappVerificationOtp(await getDb(), userId, phone, code, now(), env)
    } catch (err: any) {
      if (err instanceof NotificationPreferenceError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })
      }
      return reply.status(500).send({ error: 'Gagal memverifikasi OTP WhatsApp', code: 'otp_verify_failed' })
    }
  })

  // POST /api/notifications/whatsapp/test : cooldown disimpan di Map memori (`lastWaTestAt`; hilang saat server restart). Urutan pemeriksaan: jeda (429) -> saklar global (503) -> nomor terverifikasi (400) -> kirim pesan tetap (503 bila gagal).
  // Catatan: jeda dicatat sebelum pengiriman, jadi pengiriman yang gagal tetap menghabiskan jatah menunggu.
  // Uji WhatsApp: pesan tetap, cooldown 60 detik, hanya ke nomor WA terverifikasi milik pengguna sendiri.
  const lastWaTestAt = new Map<string, number>()
  app.post('/whatsapp/test', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })
    const tNow = Date.now()
    const prev = lastWaTestAt.get(userId)
    if (prev !== undefined && tNow - prev < TELEGRAM_TEST_COOLDOWN_MS) {
      const retryAfter = Math.ceil((TELEGRAM_TEST_COOLDOWN_MS - (tNow - prev)) / 1000)
      return reply.status(429).header('Retry-After', String(retryAfter)).send({ error: 'Too many test notifications', retry_after_seconds: retryAfter })
    }
    if (!notificationsEnabled(env)) {
      return reply.status(503).send({ success: false, error: 'Notifikasi sedang dinonaktifkan di server.', code: 'notifications_disabled' })
    }
    const settings = await getUserNotificationSettings(await getDb(), userId)
    if (!settings.whatsappVerified || !settings.whatsappPhone) {
      return reply.status(400).send({ error: 'Nomor WhatsApp belum terverifikasi', code: 'whatsapp_not_verified' })
    }
    lastWaTestAt.set(userId, tNow)
    const sent = await whatsapp.sendMessage({
      to: settings.whatsappPhone,
      body: WHATSAPP_TEST_MESSAGE,
      lastInboundAt: settings.whatsappLastInboundAt,
      now: now(),
    })
    if (!sent.ok) {
      return reply.status(503).send({ success: false, error: 'Pesan uji WhatsApp gagal dikirim.', code: sent.error ?? 'whatsapp_send_failed' })
    }
    return { success: true, mode: sent.mode }
  })

  // POST /api/notifications/telegram/test : sama pola dengan uji WhatsApp tetapi ke satu chat Telegram milik seluruh deployment (bukan per pengguna).
  // Send the fixed test message to the configured Telegram chat. The chat is one shared chat for the whole
  // deployment, so a caller can neither choose the text nor send more than one test per cooldown window.
  // There is deliberately no endpoint that forwards free text from a caller to Telegram.
  const lastTestAt = new Map<string, number>()
  app.post('/telegram/test', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })
    }
    const nowMs = Date.now()
    const last = lastTestAt.get(userId)
    if (last !== undefined && nowMs - last < TELEGRAM_TEST_COOLDOWN_MS) {
      const retryAfter = Math.ceil((TELEGRAM_TEST_COOLDOWN_MS - (nowMs - last)) / 1000)
      return reply.status(429).header('Retry-After', String(retryAfter)).send({ error: 'Too many test notifications', retry_after_seconds: retryAfter })
    }
    lastTestAt.set(userId, nowMs)
    const result = await notificationsService.sendTelegram(TELEGRAM_TEST_MESSAGE)
    if (!result.ok) {
      return reply.status(503).send({ success: false, error: 'Pesan uji Telegram gagal dikirim.', code: result.error ?? 'telegram_send_failed' })
    }
    return { success: true }
  })

  // POST /api/notifications/application-status : badan `{ application_id }` (string wajib, 400 bila tidak). Status lamaran dibaca dari database lalu diumumkan lewat `notifyApplicationStatus`.
  // Announce the current status of one of the caller's applications on Telegram & user channels. The status is
  // read from the database, not from the request; a repeat of the last announced status is skipped.
  app.post('/application-status', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })
    }
    const { application_id } = (request.body ?? {}) as any
    if (!application_id || typeof application_id !== 'string') {
      return reply.status(400).send({ error: 'application_id (string) is required' })
    }
    try {
      const db = await getDb()
      return await notifyApplicationStatus(db as any, notificationsService, { userId, applicationId: application_id }, { dispatcher })
    } catch {
      return reply.status(500).send({ error: 'Gagal mengirim notifikasi status', code: 'status_notify_failed' })
    }
  })
}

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
export const MAX_KAPSO_WEBHOOK_PHONES = 50

/**
 * Plugin webhook publik. Parameter: `app`, `opts` (bawaan `{}`). Nilai kembali: Promise kosong. Efek samping: memasang dua parser konten (lingkup plugin ini saja) dan satu rute POST.
 * `seenDeliveries` = Map di memori sebagai cadangan pencatat duplikat bila tabel replay tidak tersedia.
 */
export async function whatsappWebhookRoutes(app: FastifyInstance, opts: NotificationRoutesOptions = {}) {
  const getDb = async (): Promise<GuardDb> => opts.db ?? ((await import('../index.js')).supabase as unknown as GuardDb)
  const env = opts.env ?? process.env
  const now = opts.now ?? (() => new Date())
  const seenDeliveries = new Map<string, number>()

  // `addContentTypeParser` mengajari Fastify cara membaca badan. `parseAs: 'buffer'` = isi diberikan sebagai Buffer (byte mentah). Callback mengembalikan `{ raw }` supaya handler bisa menghitung HMAC dari byte asli.
  app.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: MAX_KAPSO_WEBHOOK_BYTES }, (_req, body, done) => {
    const raw = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''), 'utf8')
    done(null, { raw })
  })
  app.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: MAX_KAPSO_WEBHOOK_BYTES }, (_req, body, done) => {
    const raw = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''), 'utf8')
    done(null, { raw })
  })

  app.post('/whatsapp/webhook', async (request, reply) => {
    const secret = (env.KAPSO_WEBHOOK_SECRET ?? '').trim()
    if (!secret) {
      return reply.status(503).send({ error: 'KAPSO_WEBHOOK_SECRET not configured' })
    }
    const rawBuf = (request.body as { raw?: Buffer } | undefined)?.raw
    if (Buffer.isBuffer(rawBuf) && rawBuf.length > MAX_KAPSO_WEBHOOK_BYTES) {
      return reply.status(413).send({ error: 'Webhook payload too large', code: 'payload_too_large' })
    }
    if (!Buffer.isBuffer(rawBuf) || !verifyKapsoWebhookRequest(rawBuf, request.headers as Record<string, unknown>, secret)) {
      return reply.status(401).send({ error: 'Invalid webhook signature' })
    }

    const nowDate = now()
    const tsCheck = verifyKapsoWebhookTimestamp(request.headers as Record<string, unknown>, nowDate)
    // `'reason' in tsCheck` = type guard: hanya hasil gagal yang punya properti `reason`. Cap waktu yang terlalu lama atau tidak valid ditolak untuk mencegah serangan pengulangan (replay) pesan lama.
    if (!tsCheck.ok && 'reason' in tsCheck) {
      return reply.status(401).send({ error: 'Stale or invalid webhook timestamp', code: tsCheck.reason })
    }

    let payload: unknown = {}
    if (rawBuf.length > 0) {
      try {
        payload = JSON.parse(rawBuf.toString('utf8'))
      } catch {
        return reply.status(400).send({ error: 'Invalid JSON payload' })
      }
    }

    const db = await getDb()
    const deliveryId = extractKapsoWebhookDeliveryId(rawBuf, request.headers as Record<string, unknown>, payload)
    // Pencegah duplikat: token = id pengiriman webhook, berlaku 15 menit (`15 * 60 * 1000` ms). Bila sudah pernah dipakai, jawab sukses tanpa memproses ulang.
    const replay = await consumeReplayToken(db, {
      scope: 'kapso_webhook',
      tokenId: deliveryId,
      expiresAtMs: nowDate.getTime() + 15 * 60 * 1000,
      nowMs: nowDate.getTime(),
      fallbackMap: seenDeliveries,
    })
    if (replay.duplicate) {
      return { ok: true, updated: 0, duplicate: true }
    }

    const phones = extractInboundWebhookPhones(payload, request.headers['x-webhook-event']).slice(0, MAX_KAPSO_WEBHOOK_PHONES)
    let updated = 0
    for (const phone of phones) {
      const res = await recordWhatsappInbound(db, phone, nowDate)
      updated += res.updated
    }
    return { ok: true, updated }
  })
}

/**
 * Memeriksa header `Authorization: Bearer <rahasia>` terhadap rahasia yang diharapkan.
 * Parameter: `authHeader` (nilai header; bertipe `unknown` karena bisa apa saja), `expectedSecret` (dari env).
 * Nilai kembali: true hanya bila rahasia sah.
 * Langkah: tolak bila rahasia kurang dari 8 karakter, header bukan string, atau tidak berawalan "Bearer "; ambil token (`slice(7)` memotong 7 karakter "Bearer "); hash SHA-256 token dan rahasia, lalu `timingSafeEqual`.
 * Hash dulu supaya kedua buffer sama panjang (`timingSafeEqual` melempar galat jika panjang berbeda) dan waktu perbandingan tidak bergantung pada isi.
 * Kalau diubah: mengganti `timingSafeEqual` dengan `===` membuka celah timing attack.
 */
export function verifyInternalBearer(authHeader: unknown, expectedSecret: string | undefined): boolean {
  const secret = (expectedSecret ?? '').trim()
  if (secret.length < 8 || typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
    return false
  }
  const provided = authHeader.slice(7).trim()
  if (!provided) return false
  const digestA = createHash('sha256').update(provided).digest()
  const digestB = createHash('sha256').update(secret).digest()
  return timingSafeEqual(digestA, digestB)
}

// (Dokumentasi tambahan untuk `internalNotificationRoutes`.) Rute: POST /api/internal/notifications/application-status.
// Handler: (1) env INTERNAL_NOTIFY_SECRET terisi minimal 8 karakter (503 bila tidak); (2) bearer cocok (401); (3) `user_id` dan `application_id` berupa string (400); (4) `skip_telegram` bawaan TRUE kecuali dikirim persis `false` (`!== false`); (5) `notifyApplicationStatus` mengirim notifikasi.
// Tidak memakai JWT pengguna: pemanggilnya worker, bukan browser.
/**
 * Rute internal untuk worker latar memicu notifikasi kanal pengguna (email Resend / WhatsApp) saat status lamaran
 * berubah ke `ready` atau `submitted`. Dilindungi bearer `INTERNAL_NOTIFY_SECRET` saja (minimal 8 karakter); kunci service role sengaja tidak diterima.
 */
export async function internalNotificationRoutes(app: FastifyInstance, opts: NotificationRoutesOptions = {}) {
  const getDb = async (): Promise<GuardDb> => opts.db ?? ((await import('../index.js')).supabase as unknown as GuardDb)
  const dispatcher = opts.dispatcher ?? notificationDispatcher
  const env = opts.env ?? process.env

  app.post('/application-status', async (request, reply) => {
    const expectedSecret = (env.INTERNAL_NOTIFY_SECRET || '').trim()
    if (expectedSecret.length < 8) {
      return reply.status(503).send({ error: 'Internal notification secret not configured' })
    }
    if (!verifyInternalBearer(request.headers.authorization, expectedSecret)) {
      return reply.status(401).send({ error: 'Unauthorized' })
    }

    const body = (request.body ?? {}) as Record<string, unknown>
    const userId = typeof body.user_id === 'string' ? body.user_id.trim() : ''
    const applicationId = typeof body.application_id === 'string' ? body.application_id.trim() : ''
    if (!userId || !applicationId) {
      return reply.status(400).send({ error: 'user_id and application_id (strings) are required' })
    }
    const skipTelegram = body.skip_telegram !== false

    try {
      const db = await getDb()
      return await notifyApplicationStatus(db as any, notificationsService, { userId, applicationId }, { dispatcher, skipTelegram })
    } catch {
      return reply.status(500).send({ error: 'Gagal mengirim notifikasi status internal', code: 'internal_notify_failed' })
    }
  })
}
