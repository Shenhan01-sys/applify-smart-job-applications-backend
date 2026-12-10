// Tes integrasi untuk notifikasi WhatsApp lewat Kapso: normalisasi nomor, aturan jendela 24 jam (teks bebas vs template),
// alur OTP verifikasi, webhook bertanda tangan, dan pengiriman status lamaran lewat dispatcher.
// Sumber yang diuji: services/kapso-whatsapp.service.ts, services/notification-dispatcher.service.ts,
// services/application-status.service.ts, api/routes/notifications.ts. Jenis tes: integrasi dengan fetch tiruan dan DB tiruan (tanpa jaringan).
// Jalankan: `npx tsx --test tests/kapso-notifications.test.ts` dari folder backend.
// Padanan Laravel: `Http::fake()` untuk API Kapso, `Notification::fake()` untuk dispatcher, dan feature test route webhook.
import test from 'node:test'  // Runner tes bawaan Node
import assert from 'node:assert/strict'  // Assertion strict
import crypto from 'crypto'  // HMAC untuk menandatangani payload webhook seperti pengirim asli
import Fastify from 'fastify'  // Fastify: dipakai untuk memasang rute asli dan memanggilnya lewat `inject`
import {  // Layanan WhatsApp, normalisasi nomor, dan verifikasi tanda tangan
  KapsoWhatsAppService,
  normalizeWhatsAppPhone,
  verifyKapsoWebhookSignature,
} from '../services/kapso-whatsapp.service.js'
import {  // Dispatcher notifikasi dan fungsi OTP
  NotificationDispatcherService,
  requestWhatsappVerificationOtp,
  verifyWhatsappVerificationOtp,
} from '../services/notification-dispatcher.service.js'
import { notifyApplicationStatus } from '../services/application-status.service.js'  // Pengirim notifikasi status lamaran
import { notificationRoutes, whatsappWebhookRoutes } from '../api/routes/notifications.js'  // Rute notifikasi dan rute webhook
import { makeExtensionTestDb } from './extension-test-db.js'  // Pembuat database tiruan di memori untuk tes ekstensi dan notifikasi

const USER_ID = '11111111-2222-3333-4444-555555555555'  // ID pengguna uji
// Sakelar notifikasi menyala dan pepper OTP palsu; hanya untuk uji dengan fetch tiruan (tidak ada jaringan).
/** Sakelar notifikasi hidup + pepper OTP, hanya untuk uji dengan fetch tiruan (tidak ada jaringan). */
const ON = { NOTIFICATIONS_ENABLED: 'true', NOTIFY_OTP_PEPPER: 'test-pepper-not-a-secret' }

// Perilaku: nomor diubah ke format E.164; pesan dalam 24 jam dikirim sebagai teks, di luar 24 jam sebagai template,
// dan tanpa template ditolak. Kenapa penting: aturan WhatsApp Business melarang teks bebas di luar jendela 24 jam sejak pesan terakhir pengguna.
test('normalizeWhatsAppPhone & KapsoWhatsAppService: normalisasi E.164, 24h window teks vs template luar window', async () => {
  assert.deepEqual(normalizeWhatsAppPhone('0812-3456-7890'), { e164: '+6281234567890', waDigits: '6281234567890' })  // Format 08xx menjadi +62xx
  assert.deepEqual(normalizeWhatsAppPhone('+62 812 9999 0000'), { e164: '+6281299990000', waDigits: '6281299990000' })  // Format +62 dengan spasi dirapikan
  assert.equal(normalizeWhatsAppPhone('abc'), null)  // Teks bukan nomor menghasilkan null

  const sentPayloads: any[] = []  // Muatan yang dikirim ke API, dicatat untuk dicek
  const fakeFetch: typeof fetch = (async (_url: any, init: any) => {  // Fetch tiruan pengganti API Kapso
    assert.equal(init.headers['X-API-Key'], 'kapso-test-key')  // Kunci API harus dikirim di header
    sentPayloads.push(JSON.parse(init.body))  // Catat isi pesan
    return new Response(JSON.stringify({ messages: [{ id: 'wamid.1' }] }), { status: 200 })  // Balasan sukses tiruan
  }) as typeof fetch

  const kapso = new KapsoWhatsAppService(fakeFetch, {  // Layanan dengan kunci, nomor, dan nama template palsu
    ...ON,
    KAPSO_API_KEY: 'kapso-test-key',
    KAPSO_PHONE_NUMBER_ID: 'pn-123',
    KAPSO_TEMPLATE_NAME: 'applify_status_id',
  })

  const now = new Date('2026-11-23T12:00:00Z')  // Jam acuan tetap
  // Dalam 24 jam -> kirim type: 'text'
  const r1 = await kapso.sendMessage({  // Kirim pesan
    to: '08123456789',
    body: 'Status lamaran ready',
    lastInboundAt: '2026-11-23T10:00:00Z',
    now,
  })
  assert.equal(r1.ok, true)  // Berhasil
  assert.equal(r1.mode, 'text')  // Mode teks
  assert.equal(sentPayloads[0].type, 'text')  // Tipe muatan text

  // Di luar 24 jam -> kirim template
  const r2 = await kapso.sendMessage({  // Kirim pesan
    to: '08123456789',
    body: 'Lamaran terkirim',
    lastInboundAt: '2026-11-20T10:00:00Z',
    now,
  })
  assert.equal(r2.ok, true)  // Berhasil
  assert.equal(r2.mode, 'template')  // Mode template
  assert.equal(sentPayloads[1].type, 'template')  // Tipe muatan template
  assert.equal(sentPayloads[1].template.name, 'applify_status_id')  // Nama template sesuai konfigurasi

  // Di luar 24 jam TANPA template dan TANPA sandbox -> tolak jujur
  const noTpl = new KapsoWhatsAppService(fakeFetch, { ...ON, KAPSO_API_KEY: 'k', KAPSO_PHONE_NUMBER_ID: 'p' })  // Layanan tanpa template dan tanpa sandbox
  const r3 = await noTpl.sendMessage({ to: '08123456789', body: 'hi', lastInboundAt: null, now })  // Tidak ada pesan masuk sama sekali
  assert.equal(r3.ok, false)  // Ditolak
  assert.equal(r3.error, 'outside_24h_window_no_template')  // Alasan jujur: di luar 24 jam dan tidak ada template
})

// Perilaku: alur OTP (minta kode, salah ditolak, benar mengaktifkan WhatsApp), webhook bertanda tangan memperbarui waktu pesan masuk,
// dan dispatcher mengirim status lamaran ke WhatsApp pengguna walaupun Telegram operator mati.
test('Alur OTP WhatsApp & Webhook Kapso x-hub-signature-256 + Dispatcher status', async () => {
  let capturedOtp = ''  // Menangkap kode OTP dari pesan yang dikirim
  const fakeFetch: typeof fetch = (async (_url: any, init: any) => {  // Fetch tiruan yang membaca isi pesan
    const body = JSON.parse(init.body)
    const text = body.text?.body ?? ''  // Ambil teks pesan
    const m = text.match(/\b(\d{6})\b/)  // Cari enam digit
    if (m) capturedOtp = m[1]  // Simpan OTP
    return new Response(JSON.stringify({ messages: [{ id: 'wamid.otp' }] }), { status: 200 })  // Balasan sukses tiruan
  }) as typeof fetch

  const kapso = new KapsoWhatsAppService(fakeFetch, {  // Layanan dengan mode sandbox
    ...ON,
    KAPSO_API_KEY: 'kapso-test-key',
    KAPSO_PHONE_NUMBER_ID: 'pn-123',
    KAPSO_SANDBOX_MODE: 'true',
  })

  const store = makeExtensionTestDb({  // Database tiruan: pengaturan, kode verifikasi, satu lamaran, satu lowongan
    user_notification_settings: [],
    notification_verification_codes: [],
    ai_applications: [{ id: 'app-1', user_id: USER_ID, job_id: 'job-1', status: 'submitted', follow_up_scheduled: '2026-11-27T12:00:00Z' }],
    jobs: [{ id: 'job-1', title: 'Backend Engineer', company: 'Acme' }],
  })

  const t0 = new Date('2026-11-23T12:00:00Z')  // Jam acuan
  const reqRes = await requestWhatsappVerificationOtp(store.db, kapso, USER_ID, '081234567890', t0, ON)  // Minta OTP ke nomor pengguna
  assert.equal(reqRes.sent, true)  // Terkirim
  assert.match(capturedOtp, /^\d{6}$/)  // Kode berupa enam digit

  // OTP salah ditolak
  await assert.rejects(() => verifyWhatsappVerificationOtp(store.db, USER_ID, '081234567890', '000000', t0, ON), /Kode OTP salah/)  // OTP salah harus ditolak dengan pesan jelas

  // OTP benar memverifikasi dan mengaktifkan whatsapp
  const verified = await verifyWhatsappVerificationOtp(store.db, USER_ID, '+6281234567890', capturedOtp, t0, ON)  // OTP benar memverifikasi nomor
  assert.equal(verified.whatsappVerified, true)  // Nomor ditandai terverifikasi
  assert.equal(verified.whatsappEnabled, true)  // WhatsApp ikut diaktifkan

  // Webhook Kapso dengan signature sah memperbarui whatsapp_last_inbound_at
  const app = Fastify()  // Pasang rute asli di Fastify
  const webhookSecret = 'kapso-webhook-secret-xyz'
  app.addHook('preHandler', async (req: any) => {  // Hook pengganti auth: pengguna dianggap login
    req.user = { id: USER_ID }
  })
  await app.register(notificationRoutes, { prefix: '/api/notifications', db: store.db, whatsapp: kapso })  // Pasang rute notifikasi
  await app.register(whatsappWebhookRoutes, { prefix: '/api/notifications', db: store.db, env: { KAPSO_WEBHOOK_SECRET: webhookSecret }, now: () => new Date('2026-11-23T14:00:00Z') })  // Pasang rute webhook dengan rahasia

  const payload = JSON.stringify({ messages: [{ from: '6281234567890', text: { body: 'Halo' } }] })  // Muatan webhook: pesan masuk dari nomor pengguna
  const sig = 'sha256=' + crypto.createHmac('sha256', webhookSecret).update(payload).digest('hex')  // Tanda tangan sah: HMAC-SHA256 dengan prefix sha256=

  const badHook = await app.inject({  // Webhook dengan tanda tangan palsu
    method: 'POST',
    url: '/api/notifications/whatsapp/webhook',
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=deadbeef' },
    payload,
  })
  assert.equal(badHook.statusCode, 401)  // Ditolak 401
  assert.equal(verifyKapsoWebhookSignature(payload, sig, webhookSecret), true)  // Fungsi verifikasi menerima tanda tangan yang benar

  const okHook = await app.inject({  // Webhook dengan tanda tangan sah
    method: 'POST',
    url: '/api/notifications/whatsapp/webhook',
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig },
    payload,
  })
  assert.equal(okHook.statusCode, 200)  // Diterima 200
  assert.equal(okHook.json().updated, 1)  // Satu baris pengaturan diperbarui
  assert.equal(store.tables.user_notification_settings[0].whatsapp_last_inbound_at, '2026-11-23T14:00:00.000Z')  // Waktu pesan masuk terakhir tersimpan, memperpanjang jendela 24 jam

  // notifyApplicationStatus mengirim ke WA user walaupun Telegram operator mati
  const dispatcher = new NotificationDispatcherService(kapso, async () => ({ ok: false }), ON)  // Dispatcher dengan Kapso, fallback mati
  const notifyRes = await notifyApplicationStatus(  // Kirim notifikasi status lamaran
    store.db,
    { sendTelegram: async () => ({ ok: false, error: 'telegram not configured' }) },  // Telegram sengaja gagal
    { userId: USER_ID, applicationId: 'app-1' },
    { dispatcher }
  )
  assert.deepEqual(notifyRes, { sent: true, status: 'submitted' })  // Terkirim dengan status submitted
  assert.equal(store.tables.application_logs[0].platform, 'whatsapp')  // Log aplikasi mencatat platform whatsapp
})
