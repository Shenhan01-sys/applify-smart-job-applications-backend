// Tes untuk services/notification-dispatcher.service.ts, kapso-whatsapp.service.ts, notifications.service.ts, after-reply.ts, dan rute notifications: pengerasan keamanan notifikasi.
// Jenis: unit + integrasi ringan (Fastify app.inject, fetch dan database dipalsukan lewat makeExtensionTestDb); tidak ada pesan nyata yang terkirim. Jalankan: npx tsx --test tests/notification-hardening.test.ts
// Konsep: sakelar NOTIFICATIONS_ENABLED, batas OTP harian dan percobaan atomik, OTP sekali pakai dengan pepper, email hanya ke email akun terkonfirmasi, dan galat penyedia tidak membocorkan isi.
// Padanan Laravel: feature test Notification::fake() dan RateLimiter, plus unit test class OTP dengan Carbon::setTestNow dan Http::fake().
import test from 'node:test'
import assert from 'node:assert/strict'  // assert versi ketat
import Fastify from 'fastify'  // Fastify untuk tes rute
import { KapsoWhatsAppService } from '../services/kapso-whatsapp.service.js'  // layanan WhatsApp Kapso (di sini dengan fetch palsu)
import { isTestRuntime, networkErrorCode, notificationsEnabled } from '../services/notifications-switch.js'  // sakelar notifikasi, penanda runtime tes, kode galat jaringan
// Fungsi dan konstanta dari dispatcher notifikasi:
import {
  getAccountEmail,  // ambil email akun terkonfirmasi
  hashVerificationOtp,  // hash OTP dengan pepper
  MAX_OTP_ATTEMPTS,  // batas percobaan OTP
  NotificationDispatcherService,  // dispatcher notifikasi pengguna
  OTP_DAILY_LIMIT_PER_PHONE,  // batas OTP harian per nomor
  OTP_DAILY_LIMIT_PER_USER,  // batas OTP harian per pengguna
  OTP_DAILY_WINDOW_MS,  // jendela 24 jam
  requestWhatsappVerificationOtp,  // minta OTP verifikasi WhatsApp
  sendTransactionalEmailNotification,  // kirim email transaksional
  updateUserNotificationSettings,  // ubah pengaturan notifikasi
  verifyWhatsappVerificationOtp,  // verifikasi OTP WhatsApp
} from '../services/notification-dispatcher.service.js'
import { notificationsService } from '../services/notifications.service.js'  // layanan Telegram
import { afterReplyFor, runAfterReplyTasks } from '../services/after-reply.js'  // tugas sesudah balasan terkirim
import { notificationRoutes } from '../api/routes/notifications.js'  // rute notifikasi
import { buildApp, issueToken, makeExtensionTestDb, OTHER_USER_ID, USER_ID } from './extension-test-db.js'  // pembantu tes ekstensi: aplikasi, token, database palsu

/** Semua uji di sini memakai fetch tiruan dan env suntikan: tidak ada jaringan, tidak ada pesan sungguhan. */

const ON = { NOTIFICATIONS_ENABLED: 'true', NOTIFY_OTP_PEPPER: 'test-pepper-not-a-secret' }  // env dasar: notifikasi aktif dan pepper OTP uji
const KAPSO_ENV = { ...ON, KAPSO_API_KEY: 'kapso-test-key', KAPSO_PHONE_NUMBER_ID: 'pn-1', KAPSO_SANDBOX_MODE: 'true' }  // env dengan kunci Kapso uji
const T0 = new Date('2026-11-23T12:00:00Z')  // waktu tetap uji
const MIN = 60 * 1000  // satu menit dalam milidetik
const OK_JSON = () => new Response(JSON.stringify({ messages: [{ id: 'wamid.1' }] }), { status: 200 })  // balasan sukses palsu dari Kapso

// Pembantu: tunggu sampai kondisi benar atau waktu habis.
const waitFor = async (cond: () => boolean, ms = 1500) => {
  const end = Date.now() + ms  // batas waktu
  while (!cond()) {  // ulang sampai kondisi benar
    if (Date.now() > end) throw new Error('waitFor timeout')  // lewat batas: gagal
    await new Promise((r) => setTimeout(r, 5))  // tunda 5 ms
  }
}

// -------------------------------------------------------------------------------------------------------------
// Sakelar, NODE_ENV=test, dan batas waktu (temuan 4)
// -------------------------------------------------------------------------------------------------------------

// Perilaku: sakelar NOTIFICATIONS_ENABLED hanya aktif untuk string "true"; bawaan mati dan mati di runtime tes.
test('sakelar: NOTIFICATIONS_ENABLED hanya aktif untuk string "true"; bawaan mati; NODE_ENV=test selalu mematikan', () => {
  assert.equal(notificationsEnabled({}), false)  // tanpa env: mati
  for (const v of ['', '1', 'TRUE', 'True', 'yes', 'on', 'false', 'truee', 'enabled']) {  // nilai lain selain "true" tetap mati
    assert.equal(notificationsEnabled({ NOTIFICATIONS_ENABLED: v }), false, v)  // hasil mati
  }
  assert.equal(notificationsEnabled({ NOTIFICATIONS_ENABLED: 'true' }), true)  // tepat "true": aktif
  assert.equal(notificationsEnabled({ NOTIFICATIONS_ENABLED: 'true', NODE_ENV: 'test' }), false)  // NODE_ENV production tetap aktif
  assert.equal(notificationsEnabled({ NOTIFICATIONS_ENABLED: 'true', NODE_ENV: ' TEST ' }), false)  // NODE_ENV test dimatikan
  // Proses uji ini sendiri (node --test) memakai process.env sungguhan: dianggap runtime uji, jadi tidak ada pengiriman.
  assert.equal(isTestRuntime(process.env), true)
  assert.equal(notificationsEnabled(process.env), false)  // env proses tes: mati
})

// Perilaku: tanpa sakelar atau saat NODE_ENV=test tidak ada fetch dari Kapso, Resend, atau OTP.
test('tanpa sakelar atau saat NODE_ENV=test: tidak ada fetch dari Kapso, Resend, dispatcher, OTP, maupun Telegram', async () => {
  let calls = 0  // penghitung fetch
  const spy = (async () => {  // fetch pengintai
    calls++  // hitung
    return OK_JSON()
  }) as typeof fetch  // tipe fetch
  const realFetch = globalThis.fetch  // simpan fetch asli
  globalThis.fetch = spy  // ganti fetch global

  try {  // try/finally pulihkan fetch
    const base = { KAPSO_API_KEY: 'k', KAPSO_PHONE_NUMBER_ID: 'p', KAPSO_SANDBOX_MODE: 'true', RESEND_API_KEY: 'r', NOTIFY_FROM_EMAIL: 'a@example.com', NOTIFY_OTP_PEPPER: 'x' }  // kunci penyedia ada, sakelar tidak aktif
    const envs = [  // empat kombinasi env
      base,  // tanpa sakelar
      { ...base, NOTIFICATIONS_ENABLED: '1' },  // sakelar "1"
      { ...base, NOTIFICATIONS_ENABLED: 'TRUE' },  // sakelar "TRUE"
      { ...base, NOTIFICATIONS_ENABLED: 'true', NODE_ENV: 'test' },  // sakelar aktif tapi NODE_ENV test
    ]
    for (const env of envs) {  // tiap env
      const store = makeExtensionTestDb(  // database palsu
        {
          user_notification_settings: [{ user_id: USER_ID, whatsapp_phone: '+6281234567890', whatsapp_verified: true, whatsapp_enabled: true, email_enabled: true }],  // pengaturan WhatsApp pengguna
          notification_verification_codes: [],  // tanpa kode OTP
        },
        { authUsers: { [USER_ID]: { email: 'me@example.com', email_confirmed_at: '2026-01-01T00:00:00Z' } } }
      )
      const kapso = new KapsoWhatsAppService(spy, env)  // layanan Kapso dengan fetch pengintai
      assert.deepEqual(await kapso.sendMessage({ to: '08123456789', body: 'x' }), { ok: false, error: 'notifications_disabled' })  // Kapso menolak kirim
      assert.deepEqual(await sendTransactionalEmailNotification({ to: 'u@example.com', subject: 's', text: 't' }, spy, env), {  // email menolak kirim
        ok: false,  // tidak terkirim
        error: 'notifications_disabled',  // alasan notifikasi dimatikan
      })
      const dispatcher = new NotificationDispatcherService(kapso, (a, f, e) => sendTransactionalEmailNotification(a, spy, e), env)  // dispatcher
      assert.deepEqual(await dispatcher.dispatchUserNotification(store.db, { userId: USER_ID, event: 'submitted', title: 't', plainMessage: 'm' }), { deliveredChannels: [] })  // dispatcher tidak mengirim
      await assert.rejects(  // OTP ditolak
        () => requestWhatsappVerificationOtp(store.db, kapso, USER_ID, '081234567890', T0, env),
        (e: any) => e.statusCode === 503 && e.code === 'notifications_disabled'  // 503 notifikasi dimatikan
      )
      assert.equal(store.tables.notification_verification_codes.length, 0)  // tidak ada kode OTP dibuat
    }
    // Telegram operator juga tidak mengirim apa pun di runtime uji.
    assert.deepEqual(await notificationsService.sendTelegram('halo'), { ok: false, error: 'telegram_disabled_in_test' })
    assert.equal(calls, 0)  // tidak ada fetch sama sekali
  } finally {
    globalThis.fetch = realFetch  // pulihkan fetch asli
  }
})

// Perilaku: semua fetch Kapso dan Resend membawa AbortSignal.timeout; galat waktu habis dipetakan ke kode tetap tanpa membocorkan detail.
test('semua fetch Kapso dan Resend membawa AbortSignal.timeout; galat waktu habis menjadi kode generik', async () => {
  const signals: Array<AbortSignal | undefined> = []  // sinyal yang tertangkap
  const capture = (async (_url: any, init: any) => {  // fetch penangkap
    signals.push(init?.signal)  // simpan sinyal
    return OK_JSON()
  }) as typeof fetch  // tipe fetch

  const kapso = new KapsoWhatsAppService(capture, KAPSO_ENV)  // layanan Kapso
  assert.equal((await kapso.sendMessage({ to: '08123456789', body: 'x', now: T0 })).ok, true)  // kirim pesan
  const resendEnv = { ...ON, RESEND_API_KEY: 'r', NOTIFY_FROM_EMAIL: 'a@example.com' }  // env Resend
  assert.equal((await sendTransactionalEmailNotification({ to: 'u@example.com', subject: 's', text: 't' }, capture, resendEnv)).ok, true)  // kirim email
  assert.equal(signals.length, 2)  // dua sinyal
  for (const sig of signals) {  // tiap sinyal
    assert.ok(sig instanceof AbortSignal)  // berupa AbortSignal
    assert.equal(sig.aborted, false)  // belum dibatalkan
  }

  const timeoutErr = Object.assign(new Error('The operation was aborted due to timeout with secret-detail'), { name: 'TimeoutError' })  // galat waktu habis
  const hang = (async () => {  // fetch yang melempar waktu habis
    throw timeoutErr
  }) as typeof fetch
  assert.deepEqual(await new KapsoWhatsAppService(hang, KAPSO_ENV).sendMessage({ to: '08123456789', body: 'x', now: T0 }), { ok: false, error: 'kapso_timeout' })  // Kapso: kode waktu habis
  assert.deepEqual(await sendTransactionalEmailNotification({ to: 'u@example.com', subject: 's', text: 't' }, hang, resendEnv), { ok: false, error: 'resend_timeout' })  // email: kode waktu habis
  assert.equal(networkErrorCode('kapso', new Error('ECONNRESET 10.0.0.1')), 'kapso_network_error')  // galat jaringan dipetakan tanpa alamat
})

// Perilaku: galat Kapso tidak membocorkan isi penyedia: kode generik di layanan dan 502 generik di rute.
test('galat Kapso tidak membocorkan isi penyedia: kode generik di layanan dan pesan tetap di rute OTP', async () => {
  const leaky = (async () =>  // Kapso membalas 400 berisi nomor
    new Response(JSON.stringify({ error: { message: 'Recipient +6281234567890 invalid, token abc123', code: 131030 } }), { status: 400 })) as typeof fetch
  const kapso = new KapsoWhatsAppService(leaky, KAPSO_ENV)  // layanan Kapso
  const res = await kapso.sendMessage({ to: '08123456789', body: 'x', now: T0 })  // kirim pesan
  assert.deepEqual(res, { ok: false, error: 'kapso_http_400' })  // hanya kode generik

  const store = makeExtensionTestDb({ user_notification_settings: [], notification_verification_codes: [] })  // database palsu
  const app = Fastify()  // aplikasi Fastify
  app.addHook('preHandler', async (req: any) => {  // pengait pengguna
    req.user = { id: USER_ID }  // pengguna login palsu
  })
  await app.register(notificationRoutes, { prefix: '/api/notifications', db: store.db, whatsapp: kapso, env: ON, now: () => T0 })  // daftarkan rute notifikasi
  const out = await app.inject({ method: 'POST', url: '/api/notifications/whatsapp/request-otp', payload: { phone: '081234567890' } })  // minta kirim tes WhatsApp
  assert.equal(out.statusCode, 502)  // 502 Bad Gateway
  assert.equal(out.json().code, 'whatsapp_send_failed')  // kode galat generik
  assert.doesNotMatch(out.body, /abc123|131030|kapso_http|\+6281234567890/i)  // isi penyedia dan nomor tidak bocor
})

// -------------------------------------------------------------------------------------------------------------
// Email penerima hanya dari akun Auth (temuan 2) dan tanpa Telegram per pengguna (nit)
// -------------------------------------------------------------------------------------------------------------

const ACCOUNT = { email: 'owner@example.com', email_confirmed_at: '2026-01-01T00:00:00Z' }  // akun Auth terkonfirmasi

// Perilaku: dispatcher mengirim email hanya ke email akun Auth terkonfirmasi, bukan kolom email_address yang bisa diubah penyerang.
test('dispatcher: email hanya ke email akun Auth terkonfirmasi, kolom email_address lama diabaikan', async () => {
  const sent: string[] = []  // alamat yang dikirimi
  const emailSpy = (async (a: { to: string }) => {  // pengintai email
    sent.push(a.to)  // catat alamat
    return { ok: true }  // sukses
  }) as typeof sendTransactionalEmailNotification
  const row = { user_id: USER_ID, email_enabled: true, email_address: 'attacker@evil.test', whatsapp_enabled: false }  // pengaturan dengan alamat penyerang
  const dispatch = (store: ReturnType<typeof makeExtensionTestDb>) =>  // pembantu: jalankan dispatcher
    new NotificationDispatcherService(new KapsoWhatsAppService(fetch, KAPSO_ENV), emailSpy, ON).dispatchUserNotification(store.db, {  // dispatcher dengan Kapso dan email pengintai
      userId: USER_ID,  // pengguna
      event: 'submitted',  // peristiwa terkirim
      title: 't',
      plainMessage: 'm',
    })

  const ok = await dispatch(makeExtensionTestDb({ user_notification_settings: [row] }, { authUsers: { [USER_ID]: ACCOUNT } }))  // akun terkonfirmasi
  assert.deepEqual(ok.deliveredChannels, ['email'])  // terkirim lewat email
  assert.deepEqual(sent, ['owner@example.com'])  // ke email akun, bukan alamat penyerang

  // Email akun belum dikonfirmasi, tidak ada di Auth, atau pengguna mematikan email: tidak ada pengiriman.
  const unconfirmed = await dispatch(makeExtensionTestDb({ user_notification_settings: [row] }, { authUsers: { [USER_ID]: { email: 'owner@example.com', email_confirmed_at: null } } }))
  const noAuth = await dispatch(makeExtensionTestDb({ user_notification_settings: [row] }))  // akun belum terkonfirmasi
  const off = await dispatch(makeExtensionTestDb({ user_notification_settings: [{ ...row, email_enabled: false }] }, { authUsers: { [USER_ID]: ACCOUNT } }))  // tanpa akun
  for (const r of [unconfirmed, noAuth, off]) assert.deepEqual(r.deliveredChannels, [])  // tidak ada yang terkirim
  assert.deepEqual(sent, ['owner@example.com'])  // daftar alamat tidak bertambah
  assert.equal(await getAccountEmail(makeExtensionTestDb({}, { authUsers: { [OTHER_USER_ID]: ACCOUNT } }).db, USER_ID), null)  // getAccountEmail tanpa akun: null
})

// Perilaku: pengaturan notifikasi dan PUT /preferences: emailAddress dan Telegram dari klien diabaikan; email selalu email akun.
test('updateUserNotificationSettings dan PUT /preferences: emailAddress dan Telegram dari klien diabaikan; email = email akun', async () => {
  const store = makeExtensionTestDb(  // database dengan akun terkonfirmasi
    { user_notification_settings: [{ user_id: USER_ID, whatsapp_verified: false, email_enabled: false }], notification_verification_codes: [] },
    { authUsers: { [USER_ID]: ACCOUNT } }
  )
  const app = Fastify()  // aplikasi Fastify
  app.addHook('preHandler', async (req: any) => {  // pengait pengguna
    req.user = { id: USER_ID }  // pengguna login palsu
  })
  await app.register(notificationRoutes, { prefix: '/api/notifications', db: store.db, env: ON, now: () => T0 })  // daftarkan rute notifikasi

  const put = await app.inject({  // kirim PUT preferensi
    method: 'PUT',  // metode PUT
    url: '/api/notifications/preferences',  // alamat rute
    payload: { emailEnabled: true, emailAddress: 'attacker@evil.test', telegramChatId: '12345', telegramEnabled: true },  // klien mencoba mengisi alamat penyerang dan Telegram
  })
  assert.equal(put.statusCode, 200)  // 200 OK
  const body = put.json()  // isi balasan
  assert.equal(body.emailAddress, 'owner@example.com')  // email dari akun
  assert.equal(body.emailEnabled, true)  // email diaktifkan
  assert.equal('telegramChatId' in body, false)  // tanpa chat Telegram di balasan
  assert.equal('telegramEnabled' in body, false)  // tanpa status Telegram di balasan
  const row = store.tables.user_notification_settings[0]  // baris tersimpan
  assert.equal(row.email_address, undefined)  // alamat penyerang tidak tersimpan
  assert.equal(row.telegram_chat_id, undefined)  // chat Telegram tidak tersimpan
  assert.equal(row.telegram_enabled, undefined)  // status Telegram tidak tersimpan

  const get = await app.inject({ method: 'GET', url: '/api/notifications/preferences' })  // baca preferensi
  assert.equal(get.json().emailAddress, 'owner@example.com')  // email akun

  // Tanpa email akun terkonfirmasi, email tidak bisa diaktifkan.
  const bare = makeExtensionTestDb({ user_notification_settings: [{ user_id: USER_ID }] })
  await assert.rejects(  // tanpa akun terkonfirmasi
    () => updateUserNotificationSettings(bare.db, USER_ID, { emailEnabled: true }, T0),  // aktifkan email
    (e: any) => e.statusCode === 400 && e.code === 'account_email_unavailable'  // galat 400 email akun tidak tersedia
  )
})

// -------------------------------------------------------------------------------------------------------------
// OTP (temuan 3 dan nit pepper)
// -------------------------------------------------------------------------------------------------------------

// Pembantu: alat uji OTP: Kapso palsu yang menangkap kode 6 digit, database palsu, dan penghitung kiriman.
function otpHarness(opts: { env?: Record<string, string | undefined> } = {}) {
  let lastCode = ''  // kode terakhir
  let sends = 0  // jumlah kiriman
  const fakeFetch = (async (_u: any, init: any) => {  // fetch palsu Kapso
    sends++  // hitung kiriman
    lastCode = String(JSON.parse(init.body).text?.body ?? '').match(/\b(\d{6})\b/)?.[1] ?? ''  // tangkap kode dari isi pesan
    return OK_JSON()  // balasan sukses
  }) as typeof fetch
  const env = opts.env ?? ON  // env yang dipakai
  const kapso = new KapsoWhatsAppService(fakeFetch, { ...KAPSO_ENV, ...env })  // layanan Kapso
  const store = makeExtensionTestDb({ user_notification_settings: [], notification_verification_codes: [] }, { authUsers: { [USER_ID]: ACCOUNT } })  // database palsu
  return { kapso, store, env, code: () => lastCode, sends: () => sends }  // kembalikan alat bantu
}

// Perilaku: batas OTP harian per pengguna (jendela bergulir 24 jam); permintaan ke-6 ditolak tanpa kiriman tambahan.
test('OTP: batas harian per pengguna (jendela bergulir 24 jam) dan tidak ada pengiriman sesudah batas', async () => {
  assert.equal(OTP_DAILY_LIMIT_PER_USER, 5)  // batas 5
  const h = otpHarness()  // alat uji
  for (let i = 0; i < OTP_DAILY_LIMIT_PER_USER; i++) {  // lima permintaan sah
    const at = new Date(T0.getTime() + i * 2 * MIN) // lewat cooldown 60 detik
    await requestWhatsappVerificationOtp(h.store.db, h.kapso, USER_ID, `08123456789${i}`.slice(0, 12), at, h.env)  // kirim OTP
  }
  assert.equal(h.sends(), OTP_DAILY_LIMIT_PER_USER)  // lima pesan terkirim
  const blockedAt = new Date(T0.getTime() + 12 * MIN)  // waktu keenam masih di jendela
  await assert.rejects(  // permintaan keenam ditolak
    () => requestWhatsappVerificationOtp(h.store.db, h.kapso, USER_ID, '081299990000', blockedAt, h.env),
    (e: any) => e.statusCode === 429 && e.code === 'otp_daily_limit'  // 429 batas harian
  )
  assert.equal(h.sends(), OTP_DAILY_LIMIT_PER_USER)  // tidak ada pesan baru
  assert.equal(h.store.tables.notification_verification_codes.length, OTP_DAILY_LIMIT_PER_USER)  // tidak ada kode baru

  // Sesudah semua permintaan lama keluar dari jendela 24 jam, pengguna boleh meminta lagi.
  const later = new Date(T0.getTime() + OTP_DAILY_WINDOW_MS + 11 * MIN)
  const again = await requestWhatsappVerificationOtp(h.store.db, h.kapso, USER_ID, '081299990000', later, h.env)  // sesudah jendela lewat boleh lagi
  assert.equal(again.sent, true)  // terkirim
})

// Perilaku: batas OTP harian per nomor lintas pengguna (banyak akun tidak bisa membanjiri satu korban).
test('OTP: batas harian per nomor lintas pengguna (banyak akun tidak bisa membanjiri satu nomor)', async () => {
  assert.equal(OTP_DAILY_LIMIT_PER_PHONE, 5)  // batas 5
  const h = otpHarness()  // alat uji
  const victim = '081234567890'  // nomor korban
  for (let i = 0; i < OTP_DAILY_LIMIT_PER_PHONE; i++) {  // lima akun berbeda ke nomor yang sama
    await requestWhatsappVerificationOtp(h.store.db, h.kapso, `user-${i}`, victim, new Date(T0.getTime() + i * 1000), h.env)  // kirim OTP
  }
  await assert.rejects(  // akun keenam ditolak
    () => requestWhatsappVerificationOtp(h.store.db, h.kapso, 'user-extra', victim, new Date(T0.getTime() + 10_000), h.env),
    (e: any) => e.statusCode === 429 && e.code === 'otp_daily_limit'  // 429 batas harian
  )
  assert.equal(h.sends(), OTP_DAILY_LIMIT_PER_PHONE)  // hanya lima pesan terkirim
  // Nomor lain milik pengguna yang sama tidak terkena batas nomor korban.
  const other = await requestWhatsappVerificationOtp(h.store.db, h.kapso, 'user-extra', '081377770000', new Date(T0.getTime() + 20_000), h.env)
  assert.equal(other.sent, true)  // nomor lain tidak terpengaruh
})

// Perilaku: percobaan OTP dinaikkan secara atomik; tebakan paralel tidak melewati batas dan kode benar tetap diblokir sesudahnya.
test('OTP: percobaan dinaikkan atomik; tebakan paralel tidak melewati batas dan kode benar sesudah batas ditolak', async () => {
  const h = otpHarness()  // alat uji
  await requestWhatsappVerificationOtp(h.store.db, h.kapso, USER_ID, '081234567890', T0, h.env)  // minta OTP
  const correct = h.code()  // kode benar
  const wrong = correct === '000000' ? '000001' : '000000'  // kode salah

  const results = await Promise.allSettled(  // sepuluh tebakan salah paralel
    Array.from({ length: 10 }, () => verifyWhatsappVerificationOtp(h.store.db, USER_ID, '081234567890', wrong, T0, h.env))  // kirim paralel
  )
  const codes = results.map((r) => (r.status === 'rejected' ? (r.reason as any).code : 'ok'))  // kode galat tiap tebakan
  assert.equal(codes.filter((c) => c === 'otp_mismatch').length, MAX_OTP_ATTEMPTS)  // hanya sebanyak batas yang dihitung salah
  assert.equal(codes.filter((c) => c === 'otp_too_many_attempts').length, 10 - MAX_OTP_ATTEMPTS)  // sisanya terlalu banyak percobaan
  assert.equal(h.store.tables.notification_verification_codes[0].attempts, MAX_OTP_ATTEMPTS)  // jumlah percobaan di database sama dengan batas

  // Kode yang benar pun ditolak sesudah batas, dan nomor tidak terverifikasi.
  await assert.rejects(
    () => verifyWhatsappVerificationOtp(h.store.db, USER_ID, '081234567890', correct, T0, h.env),  // kode benar sesudah batas
    (e: any) => e.statusCode === 429 && e.code === 'otp_too_many_attempts'  // tetap ditolak
  )
  assert.equal(h.store.tables.user_notification_settings.length, 0)  // nomor tidak terverifikasi
})

// Perilaku: kode OTP sekali pakai; verifikasi paralel dengan kode benar hanya satu yang berhasil.
test('OTP: kode hanya sekali pakai; verifikasi paralel dengan kode benar hanya satu yang berhasil', async () => {
  const h = otpHarness()  // alat uji
  await requestWhatsappVerificationOtp(h.store.db, h.kapso, USER_ID, '081234567890', T0, h.env)  // minta OTP
  const results = await Promise.allSettled(  // tiga verifikasi paralel
    Array.from({ length: 3 }, () => verifyWhatsappVerificationOtp(h.store.db, USER_ID, '081234567890', h.code(), T0, h.env))  // kode benar
  )
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)  // hanya satu berhasil
  const row = h.store.tables.notification_verification_codes[0]  // baris kode
  assert.ok(row.consumed_at) // baris dipertahankan (dihitung di batas harian), hanya ditandai terpakai
  assert.equal(h.store.tables.user_notification_settings[0].whatsapp_verified, true)  // nomor terverifikasi

  await assert.rejects(  // verifikasi ulang ditolak
    () => verifyWhatsappVerificationOtp(h.store.db, USER_ID, '081234567890', h.code(), T0, h.env),
    (e: any) => e.code === 'otp_not_found'  // kode tidak ditemukan
  )
})

// Perilaku: tanpa RPC atau RPC gagal, verifikasi ditolak 503 (gagal tertutup).
test('OTP: tanpa RPC atau RPC gagal, verifikasi ditolak 503 (gagal tertutup) dan percobaan tidak dihitung diam-diam', async () => {
  const h = otpHarness()  // alat uji
  await requestWhatsappVerificationOtp(h.store.db, h.kapso, USER_ID, '081234567890', T0, h.env)  // minta OTP
  const code = h.code()  // kode benar

  const noRpc = { ...h.store.db, rpc: undefined }  // tanpa RPC
  const missingFn = { ...h.store.db, rpc: async () => ({ data: null, error: { code: '42883', message: 'function does not exist' } }) }  // RPC fungsi hilang
  const throwing = { ...h.store.db, rpc: async () => { throw new Error('network') } }  // RPC melempar galat jaringan
  for (const db of [noRpc, missingFn, throwing]) {  // tiap kondisi
    await assert.rejects(  // verifikasi ditolak
      () => verifyWhatsappVerificationOtp(db as any, USER_ID, '081234567890', code, T0, h.env),
      (e: any) => e.statusCode === 503 && e.code === 'otp_attempts_unavailable'  // 503 percobaan tidak tersedia
    )
  }
  assert.equal(h.store.tables.user_notification_settings.length, 0) // kode benar sekalipun tidak memverifikasi
  assert.equal(h.store.tables.notification_verification_codes[0].consumed_at, undefined)  // kode tidak ditandai terpakai
})

// Perilaku: pepper wajib NOTIFY_OTP_PEPPER, tanpa cadangan ke kunci Kapso atau string tetap; hash berbeda bila pepper berbeda.
test('OTP: pepper wajib NOTIFY_OTP_PEPPER, tanpa fallback ke KAPSO_API_KEY atau kunci lain; kosong = gagal tertutup', async () => {
  const noPepper = { NOTIFICATIONS_ENABLED: 'true', KAPSO_API_KEY: 'kapso-test-key', SESSION_ENCRYPTION_KEY: 'super_secret_session_key_minimum_32_characters_long' }  // env tanpa pepper
  assert.throws(() => hashVerificationOtp(USER_ID, '+6281234567890', '123456', noPepper), (e: any) => e.statusCode === 503 && e.code === 'otp_not_configured')  // hash melempar
  assert.throws(() => hashVerificationOtp(USER_ID, '+6281234567890', '123456', { NOTIFY_OTP_PEPPER: '   ' }), (e: any) => e.code === 'otp_not_configured')  // hash melempar
  assert.notEqual(  // pepper berbeda: hash berbeda
    hashVerificationOtp(USER_ID, '+6281234567890', '123456', { NOTIFY_OTP_PEPPER: 'a' }),
    hashVerificationOtp(USER_ID, '+6281234567890', '123456', { NOTIFY_OTP_PEPPER: 'b' })
  )

  const h = otpHarness({ env: noPepper })  // alat uji tanpa pepper
  await assert.rejects(  // minta OTP ditolak
    () => requestWhatsappVerificationOtp(h.store.db, h.kapso, USER_ID, '081234567890', T0, noPepper),
    (e: any) => e.statusCode === 503 && e.code === 'otp_not_configured'  // 503 tidak dikonfigurasi
  )
  assert.equal(h.sends(), 0)  // tidak ada pesan
  assert.equal(h.store.tables.notification_verification_codes.length, 0)  // tidak ada kode
  await assert.rejects(  // verifikasi ditolak
    () => verifyWhatsappVerificationOtp(h.store.db, USER_ID, '081234567890', '123456', T0, noPepper),
    (e: any) => e.code === 'otp_not_configured'  // kode tidak dikonfigurasi
  )
})

// -------------------------------------------------------------------------------------------------------------
// Notifikasi sesudah balasan (temuan 4)
// -------------------------------------------------------------------------------------------------------------

// Perilaku: tugas sesudah balasan jalan setelah balasan terkirim dan galatnya ditelan.
test('afterReplyFor + runAfterReplyTasks: tugas jalan sesudah balasan terkirim dan galatnya ditelan', async () => {
  const app = Fastify()  // aplikasi Fastify
  let release!: () => void  // pembuka gerbang
  const gate = new Promise<void>((r) => (release = r))  // gerbang tugas
  let started = false  // penanda mulai
  let finished = false  // penanda selesai
  app.get('/x', { onResponse: runAfterReplyTasks }, async (request) => {  // rute dengan pengait onResponse
    const afterReply = afterReplyFor(request)  // pendaftar tugas
    afterReply(async () => {  // tugas pertama menunggu gerbang
      started = true  // mulai
      await gate  // tunggu gerbang
      finished = true  // selesai
    })
    afterReply(async () => {  // tugas kedua melempar galat
      throw new Error('galat tugas ditelan')  // galat ditelan
    })
    return { ok: true }  // balasan langsung
  })
  const res = await app.inject({ method: 'GET', url: '/x' })  // kirim permintaan
  assert.equal(res.statusCode, 200) // balasan datang walau tugas belum selesai
  await waitFor(() => started)  // tugas mulai
  assert.equal(finished, false)  // belum selesai
  release()  // buka gerbang
  await waitFor(() => finished)  // tugas selesai
  await app.close()  // tutup aplikasi
})

// Perilaku: pada report-run submitted notifikasi tidak ditunggu sebelum membalas; berjalan sesudahnya.
test('report-run submitted: notifikasi tidak ditunggu sebelum membalas; berjalan sesudahnya', async () => {
  const NOW = new Date('2026-11-23T12:00:00Z')  // waktu tetap
  const APPROVAL = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1'  // id persetujuan
  const PAGE_URL = 'https://www.kalibrr.com/c/acme/jobs/1/apply'  // alamat halaman lamaran
  const store = makeExtensionTestDb({  // database palsu
    approval_requests: [{ id: APPROVAL, user_id: USER_ID, job_id: 'job-1', application_id: 'app-1', status: 'approved', expires_at: '2026-11-24T12:00:00Z', job_title: 'Backend', company: 'Acme' }],  // persetujuan
    jobs: [{ id: 'job-1', platform_source: 'kalibrr', title: 'Backend Engineer', company: 'Acme', external_url: 'https://www.kalibrr.com/c/acme/jobs/1' }],  // lowongan
    ai_applications: [{ id: 'app-1', user_id: USER_ID, job_id: 'job-1', status: 'draft' }],  // lamaran
    subscriptions: [{ user_id: USER_ID, ai_model_tier: 'free' }],  // langganan gratis
  })
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, now: () => NOW.getTime() })  // aplikasi ekstensi
  const token = await issueToken(app)  // token ekstensi
  const post = (url: string, payload: Record<string, unknown>) =>  // pembantu POST ke rute ekstensi
    app.inject({ method: 'POST', url: `/api/extension/${url}`, headers: { authorization: `Bearer ${token}` }, payload })

  let release!: () => void  // pembuka gerbang
  const gate = new Promise<void>((r) => (release = r))  // gerbang
  let telegramCalls = 0  // penghitung panggilan Telegram
  const realSend = notificationsService.sendTelegram  // simpan Telegram asli
  ;(notificationsService as any).sendTelegram = async () => {  // ganti Telegram dengan palsu yang menunggu gerbang
    telegramCalls++  // hitung
    await gate  // tunggu gerbang
    return { ok: true }  // sukses
  }
  try {  // try/finally pulihkan Telegram
    const auth = await post('authorize-submit', { approvalId: APPROVAL, jobId: 'job-1', pageUrl: PAGE_URL, missingRequiredCount: 0 })  // izinkan kirim
    assert.equal(auth.statusCode, 200)  // 200 OK
    const res = await post('report-run', { approvalId: APPROVAL, jobId: 'job-1', pageUrl: PAGE_URL, outcome: 'submitted', runId: auth.json().runId, filledCount: 5 })  // lapor hasil kirim
    assert.equal(res.statusCode, 200) // tidak menunggu Telegram yang masih tertahan
    assert.equal(res.json().applicationStatus, 'submitted')  // status lamaran submitted

    await waitFor(() => telegramCalls === 1)  // Telegram dipanggil sekali walau gerbang belum dibuka
    assert.equal(store.tables.application_logs.filter((l) => l.action === 'status_notify').length, 0)  // log hanya menandai pengiriman
    release()  // buka gerbang
    await waitFor(() => store.tables.application_logs.some((l) => l.action === 'status_notify'))  // log notifikasi selesai
  } finally {
    ;(notificationsService as any).sendTelegram = realSend  // pulihkan Telegram asli
    release()  // buka gerbang
    await app.close()  // tutup aplikasi
  }
})
