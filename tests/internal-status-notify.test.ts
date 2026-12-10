// Tes integrasi ringan: endpoint internal POST /api/internal/notifications/application-status (dipanggil worker saat status lamaran berubah) dan pengamanannya.
// Sumber yang diuji: api/routes/notifications.ts (verifyInternalBearer, internalNotificationRoutes), services/notification-dispatcher.service.ts, services/kapso-whatsapp.service.ts.
// Jenis: integrasi ringan (Fastify inject, DB tiruan extension-test-db, fetch palsu). Jalan: `npx tsx --test tests/internal-status-notify.test.ts`.
// Konsep: bearer token = rahasia bersama di header `Authorization: Bearer ...`; hanya worker yang tahu (padanan middleware auth:sanctum untuk endpoint internal). Spy = fungsi tiruan yang menghitung berapa kali dipanggil.
import test from 'node:test'  // test dari node:test
import assert from 'node:assert/strict'  // assert strict
import Fastify from 'fastify'  // Fastify: server uji
import { internalNotificationRoutes, verifyInternalBearer } from '../api/routes/notifications.ts'  // rute internal dan pemeriksa bearer
import { KapsoWhatsAppService } from '../services/kapso-whatsapp.service.ts'  // layanan WhatsApp (dipakai sebagai dependensi dispatcher; fetch-nya diganti spy)
import { NotificationDispatcherService, sendTransactionalEmailNotification } from '../services/notification-dispatcher.service.ts'  // dispatcher notifikasi dan pengirim email transaksional (Resend)
import { notificationsService } from '../services/notifications.service.ts'  // service Telegram yang metode kirimnya akan dibajak
import { makeExtensionTestDb, USER_ID } from './extension-test-db.ts'  // DB tiruan siap pakai dan id user uji

const APP_ID = 'app-notify-1'  // id lamaran uji
const JOB_ID = 'job-notify-1'  // id lowongan uji
const SECRET = 'svc-role-secret-for-worker-test-123'  // secret internal uji (panjang cukup agar lolos pemeriksaan minimal)

// seedNotifyDb: membuat DB tiruan berisi lowongan, lamaran berstatus tertentu, dan pengaturan notifikasi user (email boleh aktif atau mati).
function seedNotifyDb(status: 'ready' | 'submitted' | 'draft' = 'submitted', emailEnabled = true) {
  return makeExtensionTestDb(  // mengembalikan database tiruan siap pakai
    {
      jobs: [{ id: JOB_ID, title: 'Backend Engineer', company: 'PT Nusantara' }],  // satu lowongan fiktif
      ai_applications: [{ id: APP_ID, user_id: USER_ID, job_id: JOB_ID, status, follow_up_scheduled: '2026-11-28T00:00:00Z' }],  // lamaran milik user dengan status yang diminta
      user_notification_settings: [  // pengaturan notifikasi: WhatsApp mati, email sesuai argumen
        { user_id: USER_ID, whatsapp_phone: null, whatsapp_verified: false, whatsapp_enabled: false, email_enabled: emailEnabled },  // WhatsApp mati; email sesuai argumen
      ],
    },
    { authUsers: { [USER_ID]: { email: 'kandidat@contoh.test', email_confirmed_at: '2026-01-01T00:00:00Z' } } }  // data auth: email user terverifikasi
  )
}

// Perilaku: bearer salah, kependekan, atau tanpa secret dikonfigurasi ditolak (401 atau 503).
// Dicegah: siapa pun memicu notifikasi dengan menebak endpoint internal.
test('verifyInternalBearer & endpoint internal: tolak 401 tanpa/salah token dan 503 tanpa secret terkonfigurasi', async () => {
  assert.equal(verifyInternalBearer(undefined, SECRET), false)  // tanpa header: ditolak
  assert.equal(verifyInternalBearer('Bearer short', SECRET), false)  // token terlalu pendek: ditolak
  assert.equal(verifyInternalBearer(`Bearer ${SECRET}`, 'tiny'), false)  // secret terkonfigurasi terlalu pendek: ditolak
  assert.equal(verifyInternalBearer(`Bearer ${SECRET}`, SECRET), true)  // token sama dengan secret: diterima

  const store = seedNotifyDb()  // DB tiruan
  const appNoSecret = Fastify()  // server tanpa secret di env
  await appNoSecret.register(internalNotificationRoutes, {  // daftarkan rute dengan env kosong
    prefix: '/api/internal/notifications',  // awalan rute internal
    db: store.db,  // database tiruan
    env: {},  // env kosong: tanpa secret
  })
  const res503 = await appNoSecret.inject({  // kirim request dengan bearer
    method: 'POST',  // metode POST
    url: '/api/internal/notifications/application-status',  // alamat rute notifikasi status
    headers: { authorization: `Bearer ${SECRET}` },  // header bearer dengan secret uji
    payload: { user_id: USER_ID, application_id: APP_ID },  // isi: pengguna dan lamaran
  })
  assert.equal(res503.statusCode, 503)  // harapan: 503 (fitur belum dikonfigurasi)
  await appNoSecret.close()  // tutup server

  const appWithSecret = Fastify()  // server dengan secret
  await appWithSecret.register(internalNotificationRoutes, {
    prefix: '/api/internal/notifications',
    db: store.db,
    env: { INTERNAL_NOTIFY_SECRET: SECRET },  // env berisi secret
  })
  const res401 = await appWithSecret.inject({  // kirim dengan token salah
    method: 'POST',
    url: '/api/internal/notifications/application-status',
    headers: { authorization: 'Bearer wrong-token-value' },
    payload: { user_id: USER_ID, application_id: APP_ID },
  })
  assert.equal(res401.statusCode, 401)  // harapan: 401
  await appWithSecret.close()  // tutup server
})

// Perilaku: dispatch email Resend hanya saat NOTIFICATIONS_ENABLED=true, diam bila false, dan tidak mengirim Telegram ganda (skip_telegram).
// Dicegah: pengguna dapat email saat fitur dimatikan, atau notifikasi dobel untuk status yang sama.
test('POST /api/internal/notifications/application-status: dispatch Resend saat NOTIFICATIONS_ENABLED=true, diam saat false, tanpa Telegram ganda', async () => {
  const realTelegram = notificationsService.sendTelegram.bind(notificationsService)  // simpan sendTelegram asli
  let telegramCalls = 0  // penghitung Telegram
  ;(notificationsService as any).sendTelegram = async () => {  // ganti sendTelegram dengan spy
    telegramCalls++  // hitung panggilan
    return { ok: true }  // Telegram palsu sukses
  }

  try {  // try/finally: pulihkan sendTelegram asli
    // 1. NOTIFICATIONS_ENABLED tidak disetel / false -> 0 fetch ke Resend
    let resendCalls = 0  // penghitung panggilan Resend
    const spyFetch = (async (url: string | URL | Request, _init?: RequestInit) => {  // spy fetch: hitung dan jawab sukses
      resendCalls++  // naikkan penghitung Resend
      return new Response(JSON.stringify({ id: `em-${resendCalls}` }), { status: 200 })  // balas sukses palsu
    }) as typeof fetch

    const envOff = { RESEND_API_KEY: 're_test_key', NOTIFY_FROM_EMAIL: 'Applify <no-reply@applify.test>' }  // env tanpa NOTIFICATIONS_ENABLED
    const dispatcherOff = new NotificationDispatcherService(  // dispatcher dengan fetch spy
      new KapsoWhatsAppService(spyFetch, envOff),  // layanan WhatsApp dengan fetch pengintai
      (a, _f, e) => sendTransactionalEmailNotification(a, spyFetch, e),  // pengirim email memakai fetch pengintai
      envOff
    )
    const storeOff = seedNotifyDb('ready', true)  // DB: lamaran ready, email aktif
    const appOff = Fastify()  // server
    await appOff.register(internalNotificationRoutes, {  // daftarkan rute dengan dispatcher uji
      prefix: '/api/internal/notifications',  // awalan rute internal
      db: storeOff.db,  // database tiruan
      dispatcher: dispatcherOff,  // dispatcher uji
      env: { INTERNAL_NOTIFY_SECRET: SECRET },  // secret internal di env
    })
    const offRes = await appOff.inject({  // kirim notifikasi dengan skip_telegram
      method: 'POST',
      url: '/api/internal/notifications/application-status',
      headers: { authorization: `Bearer ${SECRET}` },
      payload: { user_id: USER_ID, application_id: APP_ID, skip_telegram: true },
    })
    assert.equal(offRes.statusCode, 200)  // harapan: 200
    assert.deepEqual(offRes.json(), { sent: false, reason: 'no_user_channels' })  // harapan: tidak terkirim (tidak ada kanal aktif)
    assert.equal(resendCalls, 0)  // harapan: 0 panggilan Resend
    assert.equal(telegramCalls, 0)  // harapan: 0 panggilan Telegram
    await appOff.close()  // tutup server

    // 2. NOTIFICATIONS_ENABLED=true -> email terkirim lewat dispatcher tiruan, tetap bebas duplikasi & skip Telegram
    const payloads: any[] = []  // penampung isi permintaan Resend
    const spyFetchOn = (async (url: string | URL | Request, init?: RequestInit) => {  // spy fetch yang merekam URL dan body
      resendCalls++  // naikkan penghitung
      payloads.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) })  // catat alamat dan isi permintaan
      return new Response(JSON.stringify({ id: `em-${resendCalls}` }), { status: 200 })  // balas sukses palsu
    }) as typeof fetch  // jawab sukses

    const envOn = {  // env dengan fitur aktif
      NOTIFICATIONS_ENABLED: 'true',  // fitur notifikasi aktif
      RESEND_API_KEY: 're_test_key',  // kunci Resend palsu
      NOTIFY_FROM_EMAIL: 'Applify <no-reply@applify.test>',
    }
    const dispatcherOn = new NotificationDispatcherService(  // dispatcher dengan spy baru
      new KapsoWhatsAppService(spyFetchOn, envOn),  // layanan WhatsApp dengan fetch pengintai baru
      (a, _f, e) => sendTransactionalEmailNotification(a, spyFetchOn, e),  // pengirim email memakai fetch pengintai baru
      envOn
    )
    const storeOn = seedNotifyDb('submitted', true)  // DB: lamaran submitted
    const appOn = Fastify()  // server
    await appOn.register(internalNotificationRoutes, {  // daftarkan rute
      prefix: '/api/internal/notifications',
      db: storeOn.db,
      dispatcher: dispatcherOn,  // dispatcher uji
      env: { INTERNAL_NOTIFY_SECRET: SECRET },  // secret internal di env
    })

    const onRes = await appOn.inject({  // kirim notifikasi
      method: 'POST',
      url: '/api/internal/notifications/application-status',
      headers: { authorization: `Bearer ${SECRET}` },
      payload: { user_id: USER_ID, application_id: APP_ID, skip_telegram: true },
    })
    assert.equal(onRes.statusCode, 200)  // harapan: 200
    assert.deepEqual(onRes.json(), { sent: true, status: 'submitted' })  // harapan: terkirim dengan status submitted
    assert.equal(resendCalls, 1)  // harapan: 1 panggilan Resend
    assert.equal(telegramCalls, 0)  // harapan: Telegram tetap 0
    assert.equal(payloads[0].url, 'https://api.resend.com/emails')  // harapan: tujuan Resend benar
    assert.deepEqual(payloads[0].body.to, ['kandidat@contoh.test'])  // harapan: penerima email user
    assert.match(payloads[0].body.text, /Backend Engineer.*PT Nusantara/)  // harapan: isi memuat judul dan perusahaan

    // Panggilan ulang pada status yang sama tidak mengirim email ganda
    const dupRes = await appOn.inject({  // kirim lagi
      method: 'POST',
      url: '/api/internal/notifications/application-status',
      headers: { authorization: `Bearer ${SECRET}` },
      payload: { user_id: USER_ID, application_id: APP_ID, skip_telegram: true },
    })
    assert.equal(dupRes.statusCode, 200)  // harapan: 200
    assert.deepEqual(dupRes.json(), { sent: false, reason: 'duplicate' })  // harapan: dilewati karena duplikat
    assert.equal(resendCalls, 1)  // harapan: Resend tidak dipanggil lagi
    await appOn.close()  // tutup server
  } finally {
    ;(notificationsService as any).sendTelegram = realTelegram  // pulihkan Telegram asli
  }
})

// Perilaku: kunci service role Supabase tidak boleh dipakai sebagai pengganti secret internal.
// Dicegah: kebocoran kunci service role memberi akses ke endpoint notifikasi.
test('rute internal: kunci service role tidak diterima sebagai pengganti INTERNAL_NOTIFY_SECRET', async () => {
  const app = Fastify()  // server
  await app.register(internalNotificationRoutes, { prefix: '/api/internal/notifications', env: { SUPABASE_SERVICE_ROLE_KEY: 'svc-key-1234567890' } })  // env hanya berisi kunci service role
  const res = await app.inject({  // kirim memakai kunci itu sebagai bearer
    method: 'POST',
    url: '/api/internal/notifications/application-status',
    headers: { authorization: 'Bearer svc-key-1234567890' },
    payload: { user_id: 'u', application_id: 'a' },
  })
  assert.equal(res.statusCode, 503)  // harapan: 503 (secret internal tidak terkonfigurasi)
  await app.close()  // tutup server
})

