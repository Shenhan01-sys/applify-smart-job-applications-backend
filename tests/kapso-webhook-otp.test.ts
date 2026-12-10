// Tes integrasi untuk webhook Kapso dan OTP template: memastikan tanda tangan dihitung dari byte mentah isi permintaan,
// semua penolakan 401 sama persis (tidak membocorkan alasan), event keluar tidak membuka jendela 24 jam, dan OTP di luar jendela
// memakai template AUTHENTICATION. Sumber: services/kapso-whatsapp.service.ts, services/notification-dispatcher.service.ts, api/routes/notifications.ts.
// Jenis tes: integrasi dengan Fastify `inject`, fetch tiruan, dan DB tiruan. Jalankan: `npx tsx --test tests/kapso-webhook-otp.test.ts`.
// Padanan Laravel: feature test webhook dengan middleware verifikasi HMAC, plus `Http::fake()` untuk pengiriman.
import test from 'node:test'  // Runner tes bawaan Node
import assert from 'node:assert/strict'  // Assertion strict
import crypto from 'node:crypto'  // HMAC untuk membuat tanda tangan uji
import Fastify from 'fastify'  // Fastify untuk rute webhook asli
import {  // Fungsi dan layanan yang diuji
  extractInboundWebhookPhones,
  KapsoWhatsAppService,
  verifyKapsoWebhookRequest,
  verifyKapsoWebhookSignature,
} from '../services/kapso-whatsapp.service.js'
import { requestWhatsappVerificationOtp } from '../services/notification-dispatcher.service.js'
import { whatsappWebhookRoutes } from '../api/routes/notifications.js'  // Rute webhook WhatsApp
import { makeExtensionTestDb, USER_ID } from './extension-test-db.js'  // Database tiruan dan ID pengguna uji

const ON = { NOTIFICATIONS_ENABLED: 'true', NOTIFY_OTP_PEPPER: 'test-otp-pepper-xyz' }  // Sakelar notifikasi dan pepper OTP palsu
const SECRET = 'kapso-webhook-secret-2026'  // Rahasia webhook palsu untuk uji
const signRaw = (raw: string | Buffer) => crypto.createHmac('sha256', SECRET).update(raw).digest('hex')  // Pembantu: HMAC-SHA256 heksadesimal dari byte mentah

// Perilaku: tanda tangan Kapso dihitung dari byte mentah; format salah, tanpa header, dan payload berubah satu byte semuanya
// ditolak dengan jawaban 401 yang identik. Kenapa penting: kalau jawaban berbeda, penyerang bisa menebak bagian mana yang salah.
test('Webhook Kapso: X-Webhook-Signature memakai raw body bytes, tolak format salah, dan semua 401 identik tanpa bocor alasan', async () => {
  const store = makeExtensionTestDb({  // Pengguna dengan WhatsApp terverifikasi
    user_notification_settings: [
      { user_id: USER_ID, whatsapp_phone: '+6281234567890', whatsapp_verified: true, whatsapp_enabled: true },
    ],
  })

  const app = Fastify()  // Aplikasi Fastify
  const T_HOOK = new Date('2026-11-24T01:00:00Z')  // Jam tetap untuk hasil `updated`
  await app.register(whatsappWebhookRoutes, {  // Pasang rute webhook dengan rahasia uji
    prefix: '/api/notifications',
    db: store.db,  // Database tiruan
    env: { KAPSO_WEBHOOK_SECRET: SECRET },  // Rahasia webhook uji
    now: () => T_HOOK,  // Jam tetap
  })

  // Byte mentah sengaja berspasi khusus; bila di-serialize ulang, hash-nya pasti berubah.
  // Raw bytes dengan spasi khusus (bila di-re-serialize JSON.stringify, hash-nya pasti berubah).
  const rawPayload = '{\n  "type": "whatsapp.message.received",\n  "batch": true,\n  "data": [\n    {\n      "message": {\n        "id": "wamid.1",\n        "kapso": { "direction": "inbound", "phone_number": "+6281234567890" }\n      },\n      "conversation": { "id": "conv_1", "phone_number": "+6281234567890" }\n    }\n  ]\n}'
  const kapsoHex = signRaw(Buffer.from(rawPayload, 'utf8'))  // Tanda tangan benar untuk byte asli

  // Skenario 1: tanpa header tanda tangan.
  // 1. Tanpa header signature -> 401 identik
  const rMissing = await app.inject({  // Kirim POST ke webhook
    method: 'POST',  // Metode POST seperti webhook asli
    url: '/api/notifications/whatsapp/webhook',  // Alamat rute webhook
    headers: { 'content-type': 'application/json' },  // Tanpa header tanda tangan
    payload: rawPayload,  // Isi mentah
  })
  // Skenario 2: header X-Webhook-Signature memakai prefix `sha256=`, padahal prefix itu hanya untuk X-Hub-Signature-256.
  // 2. X-Webhook-Signature memakai prefix sha256= -> ditolak (prefix sha256= hanya untuk X-Hub-Signature-256)
  const rBadPrefix = await app.inject({  // Kirim POST
    method: 'POST',  // Metode POST
    url: '/api/notifications/whatsapp/webhook',  // Alamat rute webhook
    headers: { 'content-type': 'application/json', 'x-webhook-signature': `sha256=${kapsoHex}` },  // Header Kapso dengan prefix yang salah
    payload: rawPayload,  // Isi mentah
  })
  // Skenario 3: X-Hub-Signature-256 tanpa prefix `sha256=` harus ditolak.
  // 3. X-Hub-Signature-256 tanpa prefix sha256= -> ditolak
  const rMetaNoPrefix = await app.inject({  // Kirim POST
    method: 'POST',  // Metode POST
    url: '/api/notifications/whatsapp/webhook',  // Alamat rute webhook
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': kapsoHex },  // Header gaya Meta tanpa prefix
    payload: rawPayload,  // Isi mentah
  })
  // Skenario 4: panjang tanda tangan berbeda; harus ditolak tanpa membuat timingSafeEqual melempar galat.
  // 4. Panjang beda -> ditolak tanpa melempar timingSafeEqual
  const rShort = await app.inject({  // Kirim POST
    method: 'POST',  // Metode POST
    url: '/api/notifications/whatsapp/webhook',  // Alamat rute webhook
    headers: { 'content-type': 'application/json', 'x-webhook-signature': 'deadbeef' },  // Tanda tangan terlalu pendek
    payload: rawPayload,  // Isi mentah
  })
  // Skenario 5: isi di-serialize ulang (byte berubah) sedangkan tanda tangan dari byte asli.
  // 5. Payload berubah 1 byte (re-serialized) terhadap signature bytes asli -> ditolak
  const rTamperedBytes = await app.inject({  // Kirim POST
    method: 'POST',  // Metode POST
    url: '/api/notifications/whatsapp/webhook',  // Alamat rute webhook
    headers: { 'content-type': 'application/json', 'x-webhook-signature': kapsoHex },  // Tanda tangan dari byte asli
    payload: JSON.stringify(JSON.parse(rawPayload)),  // Isi diserialisasi ulang, byte berubah
  })

  for (const r of [rMissing, rBadPrefix, rMetaNoPrefix, rShort, rTamperedBytes]) {  // Kelima skenario gagal
    assert.equal(r.statusCode, 401)  // Semua status 401
    assert.deepEqual(r.json(), { error: 'Invalid webhook signature' })  // Isi jawaban sama persis, tanpa alasan
  }

  // Skenario 6: tanda tangan Kapso asli dan payload batch memperbarui `whatsapp_last_inbound_at`.
  // 6. Kapso native X-Webhook-Signature + batch payload memperbarui whatsapp_last_inbound_at
  const okBatch = await app.inject({  // Kirim POST
    method: 'POST',  // Metode POST
    url: '/api/notifications/whatsapp/webhook',  // Alamat rute webhook
    headers: {  // Header lengkap versi Kapso
      'content-type': 'application/json',
      'x-webhook-event': 'whatsapp.message.received',  // Jenis event: pesan masuk
      'x-webhook-signature': kapsoHex,  // Tanda tangan sah
    },
    payload: rawPayload,  // Isi mentah asli
  })
  assert.equal(okBatch.statusCode, 200)  // Diterima 200
  assert.deepEqual(okBatch.json(), { ok: true, updated: 1 })  // Satu baris diperbarui
  assert.equal(store.tables.user_notification_settings[0].whatsapp_last_inbound_at, T_HOOK.toISOString())  // Waktu pesan masuk tersimpan dari jam tiruan

  // Skenario 7: event keluar (pesan terkirim) tidak boleh membuka jendela 24 jam karena bukan balasan pengguna.
  // 7. Webhook event outbound (whatsapp.message.sent) TIDAK boleh membuka jendela 24 jam
  const outboundRaw = JSON.stringify({  // Muatan event keluar
    type: 'whatsapp.message.sent',  // Jenis event: pesan terkirim
    message: { kapso: { direction: 'outbound', phone_number: '+6281234567890' } },  // Arah keluar
    conversation: { phone_number: '+6281234567890' },  // Percakapan dengan nomor pengguna
  })
  const okOutbound = await app.inject({  // Kirim POST dengan tanda tangan sah
    method: 'POST',  // Metode POST
    url: '/api/notifications/whatsapp/webhook',  // Alamat rute webhook
    headers: {
      'content-type': 'application/json',
      'x-webhook-event': 'whatsapp.message.sent',
      'x-webhook-signature': signRaw(outboundRaw),  // Tanda tangan dihitung untuk isi keluar
    },
    payload: outboundRaw,  // Isi event keluar
  })
  assert.equal(okOutbound.statusCode, 200)  // Diterima 200
  assert.deepEqual(okOutbound.json(), { ok: true, updated: 0 })  // Tidak ada baris yang diperbarui

  // Skenario 8: pembantu diuji langsung.
  // 8. Helper unit langsung
  assert.equal(verifyKapsoWebhookRequest(Buffer.from(rawPayload), { 'X-Webhook-Signature': kapsoHex }, SECRET), true)  // Header Kapso asli diterima
  assert.equal(verifyKapsoWebhookRequest(Buffer.from(rawPayload), { 'X-Hub-Signature-256': `sha256=${kapsoHex}` }, SECRET), true)  // Header gaya Meta dengan prefix diterima
  assert.equal(verifyKapsoWebhookSignature(rawPayload, kapsoHex, SECRET), true)  // Fungsi tanda tangan teks diterima
  assert.deepEqual(extractInboundWebhookPhones({ data: [{ message: { kapso: { direction: 'inbound' } }, conversation: { business_scoped_user_id: 'bsuid-1' } }] }), [])  // Ekstrak nomor hanya dari pesan masuk
  await app.close()  // Tutup aplikasi
})

// Perilaku: OTP di luar jendela 24 jam dikirim memakai template AUTHENTICATION dengan komponen body dan tombol; tanpa nama template OTP ditolak.
// Kenapa penting: template umum tidak boleh dipakai untuk OTP, dan Meta mewajibkan format template khusus untuk kode verifikasi.
test('OTP WhatsApp di luar jendela 24 jam memakai template AUTHENTICATION (KAPSO_OTP_TEMPLATE_NAME) dengan komponen body + button', async () => {
  const sentPayloads: any[] = []  // Muatan yang dikirim ke API
  const fakeFetch: typeof fetch = (async (_u: any, init: any) => {  // Fetch tiruan
    sentPayloads.push(JSON.parse(init.body))  // Catat muatan
    return new Response(JSON.stringify({ messages: [{ id: 'wamid.auth' }] }), { status: 200 })  // Balasan sukses tiruan
  }) as typeof fetch  // Fetch dianggap bertipe fetch

  const now = new Date('2026-11-24T02:00:00Z')  // Jam acuan
  const store = makeExtensionTestDb({ user_notification_settings: [], notification_verification_codes: [] })  // Database tiruan kosong

  // Skenario 1: tidak ada nama template OTP (hanya template umum), sehingga harus ditolak.
  // 1. Tanpa KAPSO_OTP_TEMPLATE_NAME (walaupun KAPSO_TEMPLATE_NAME ada): tolak di luar 24 jam, tidak menjejali template umum
  const noOtpTpl = new KapsoWhatsAppService(fakeFetch, {  // Layanan tanpa KAPSO_OTP_TEMPLATE_NAME
    ...ON,  // Salin sakelar notifikasi
    KAPSO_API_KEY: 'k',  // Kunci API palsu
    KAPSO_PHONE_NUMBER_ID: 'pn-1',  // ID nomor telepon palsu
    KAPSO_TEMPLATE_NAME: 'applify_status_id',  // Template umum untuk status, bukan untuk OTP
  })
  await assert.rejects(  // Permintaan OTP harus ditolak
    () => requestWhatsappVerificationOtp(store.db, noOtpTpl, USER_ID, '081234567890', now, ON),  // Panggil minta OTP
    (e: any) => e.statusCode === 502 && e.code === 'whatsapp_send_failed'  // Galat 502 dengan kode whatsapp_send_failed
  )
  assert.equal(sentPayloads.length, 0)  // Tidak ada pesan yang dikirim

  // Skenario 2: dengan template OTP, dikirim komponen body dan tombol url berisi kode saja.
  // 2. Dengan KAPSO_OTP_TEMPLATE_NAME: kirim template AUTHENTICATION (body + button sub_type url index 0) berisi hanya kode OTP
  const withOtpTpl = new KapsoWhatsAppService(fakeFetch, {  // Layanan dengan template OTP berbahasa Indonesia
    ...ON,  // Salin sakelar notifikasi
    KAPSO_API_KEY: 'k',  // Kunci API palsu
    KAPSO_PHONE_NUMBER_ID: 'pn-1',  // ID nomor telepon palsu
    KAPSO_TEMPLATE_NAME: 'applify_status_id',  // Template umum
    KAPSO_OTP_TEMPLATE_NAME: 'applify_auth_otp',  // Template khusus OTP
    KAPSO_OTP_TEMPLATE_LANG: 'id',  // Bahasa template OTP
  })
  const store2 = makeExtensionTestDb({ user_notification_settings: [], notification_verification_codes: [] })  // Database tiruan kedua
  const out = await requestWhatsappVerificationOtp(store2.db, withOtpTpl, USER_ID, '081234567890', now, ON)  // Minta OTP
  assert.equal(out.sent, true)  // Terkirim
  assert.equal(out.mode, 'template')  // Mode template
  assert.equal(sentPayloads.length, 1)  // Satu pesan dikirim

  const req = sentPayloads[0]  // Muatan yang dikirim
  assert.equal(req.type, 'template')  // Tipe template
  assert.equal(req.template.name, 'applify_auth_otp')  // Nama template OTP
  assert.equal(req.template.language.code, 'id')  // Kode bahasa id
  assert.equal(req.template.components.length, 2)  // Dua komponen: body dan tombol
  assert.equal(req.template.components[0].type, 'body')  // Komponen pertama body
  const otp = req.template.components[0].parameters[0].text  // Ambil kode OTP dari body
  assert.match(otp, /^\d{6}$/)  // Kode enam digit
  assert.deepEqual(req.template.components[1], {  // Komponen kedua tombol url berisi kode yang sama
    type: 'button',  // Komponen bertipe tombol
    sub_type: 'url',  // Sub-tipe url (format Meta untuk template autentikasi)
    index: '0',  // Indeks tombol pertama
    parameters: [{ type: 'text', text: otp }],  // Parameter berisi kode OTP yang sama
  })

  // Skenario 3: tombol dimatikan lewat konfigurasi, hanya komponen body.
  // 3. Tanpa tombol (KAPSO_OTP_TEMPLATE_INCLUDE_BUTTON=false): hanya komponen body
  const bodyOnly = new KapsoWhatsAppService(fakeFetch, {  // Layanan tanpa tombol
    ...ON,  // Salin sakelar notifikasi
    KAPSO_API_KEY: 'k',  // Kunci API palsu
    KAPSO_PHONE_NUMBER_ID: 'pn-1',  // ID nomor telepon palsu
    KAPSO_OTP_TEMPLATE_NAME: 'applify_auth_otp_plain',  // Template OTP tanpa tombol
    KAPSO_OTP_TEMPLATE_INCLUDE_BUTTON: 'false',  // Tombol dimatikan
  })
  const rPlain = await bodyOnly.sendOtp({ to: '081234567890', code: '654321', lastInboundAt: null, now })  // Kirim OTP langsung
  assert.equal(rPlain.ok, true)  // Berhasil
  assert.equal(sentPayloads[1].template.components.length, 1)  // Hanya satu komponen
  assert.deepEqual(sentPayloads[1].template.components[0], {  // Komponen body berisi kode
    type: 'body',  // Komponen body
    parameters: [{ type: 'text', text: '654321' }],  // Berisi kode OTP uji
  })
})
