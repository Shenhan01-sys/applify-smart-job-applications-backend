// Tes integrasi ringan untuk api/routes/notifications.ts: rute Telegram (tes kirim, status lamaran) dengan Fastify sungguhan dan Telegram palsu.
// Jenis: HTTP-level via app.inject (tanpa port); sendTelegram diganti fungsi palsu supaya tidak ada pesan nyata. Jalankan: npx tsx --test tests/notifications-route.test.ts
// Padanan Laravel: feature test ($this->postJson(...)->assertStatus(429)) dengan Notification::fake() dan Carbon::setTestNow() untuk waktu beku.
// beforeEach/afterEach = setUp/tearDown PHPUnit; mock.timers = pembeku jam (mirip Carbon::setTestNow).
import { test, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import Fastify, { type FastifyInstance } from 'fastify'  // Fastify: kerangka HTTP backend
import { notificationsService } from '../services/notifications.service.ts'  // layanan notifikasi (sendTelegram akan dipalsukan)
import { notificationRoutes, TELEGRAM_TEST_MESSAGE, TELEGRAM_TEST_COOLDOWN_MS } from '../api/routes/notifications.ts'  // plugin rute dan dua konstanta: isi pesan tes tetap dan masa jeda antar tes kirim

/**
 * HTTP-level check of the Telegram routes. Telegram is a fake: sendTelegram is replaced, so nothing is sent.
 * The chat is shared by the whole deployment, so a logged-in user must not be able to post text to it.
 */

let app: FastifyInstance  // app dan data bersama antar test
let sent: string[]  // pesan yang "terkirim" ke Telegram palsu
let currentUser: { id: string } | undefined  // pengguna yang sedang login (undefined = belum login)
const realSend = notificationsService.sendTelegram.bind(notificationsService)  // simpan fungsi asli supaya bisa dipulihkan sesudah tiap test

// Pembantu: bangun aplikasi Fastify dengan pengait yang menaruh pengguna palsu di request (menggantikan middleware auth).
async function build() {
  const a = Fastify()
  a.addHook('preHandler', async (req) => {  // pengait preHandler jalan sebelum handler rute
    if (currentUser) (req as any).user = currentUser
  })
  await a.register(notificationRoutes, { prefix: '/api/notifications' })  // daftarkan rute notifikasi di awalan /api/notifications
  return a
}

// setUp: kosongkan penampung, login sebagai u1, ganti sendTelegram dengan perekam, lalu bangun aplikasi.
beforeEach(async () => {
  sent = []
  currentUser = { id: 'u1' }
  ;(notificationsService as any).sendTelegram = async (m: string) => {  // Telegram palsu: simpan pesan dan balas sukses
    sent.push(m)
    return { ok: true }
  }
  app = await build()
})

// tearDown: pulihkan fungsi asli, reset jam palsu, tutup aplikasi.
afterEach(async () => {
  ;(notificationsService as any).sendTelegram = realSend
  mock.timers.reset()
  await app.close()
})

// Perilaku: rute kirim teks bebas sudah dihapus (404) agar pengguna tidak bisa menulis teks ke chat bersama.
test('POST /telegram (teks bebas) sudah dihapus: 404 dan tidak ada pesan ke Telegram', async () => {
  const res = await app.inject({ method: 'POST', url: '/api/notifications/telegram', payload: { message: 'pesan bebas dari pengguna' } })  // permintaan dengan teks bebas
  assert.equal(res.statusCode, 404)  // 404 Not Found
  assert.equal(sent.length, 0)  // tidak ada pesan terkirim
})

// Perilaku: tes kirim memakai pesan tetap; teks dari pengguna diabaikan.
test('POST /telegram/test: isi pesan tetap, teks dari pengguna diabaikan', async () => {
  const res = await app.inject({ method: 'POST', url: '/api/notifications/telegram/test', payload: { message: 'SPAM <b>x</b>', text: 'lain' } })
  assert.equal(res.statusCode, 200)  // 200 OK
  assert.deepEqual(res.json(), { success: true })  // balasan sukses
  assert.deepEqual(sent, [TELEGRAM_TEST_MESSAGE])  // pesan yang dikirim adalah pesan tetap
  assert.doesNotMatch(sent[0], /u1|SPAM/)  // tidak memuat id pengguna atau teks spam
})

// Perilaku: tanpa login dibalas 401 dan tidak ada pesan.
test('POST /telegram/test tanpa login: 401 dan tidak ada pesan', async () => {
  currentUser = undefined  // hapus pengguna login
  const res = await app.inject({ method: 'POST', url: '/api/notifications/telegram/test' })
  assert.equal(res.statusCode, 401)  // 401 Unauthorized
  assert.equal(sent.length, 0)
})

// Perilaku: satu tes kirim per menit per pengguna (429 dengan Retry-After); pengguna lain tidak terpengaruh.
test('POST /telegram/test: satu kali per menit per pengguna (429 + Retry-After), pengguna lain tidak terpengaruh', async () => {
  mock.timers.enable({ apis: ['Date'], now: 1_000_000 })  // bekukan Date di 1.000.000 ms (mock timers)
  const hit = () => app.inject({ method: 'POST', url: '/api/notifications/telegram/test' })  // pembantu: panggil rute tes kirim

  assert.equal((await hit()).statusCode, 200)  // panggilan pertama berhasil
  mock.timers.setTime(1_000_000 + 10_000)  // majukan jam 10 detik
  const blocked = await hit()
  assert.equal(blocked.statusCode, 429)  // panggilan kedua ditolak 429
  assert.equal(blocked.headers['retry-after'], '50')  // Retry-After 50 detik (sisa dari 60)
  assert.equal(sent.length, 1)  // tetap hanya satu pesan

  currentUser = { id: 'u2' }  // ganti ke pengguna u2
  assert.equal((await hit()).statusCode, 200)  // u2 tidak terkena batas
  assert.equal(sent.length, 2)

  currentUser = { id: 'u1' }
  mock.timers.setTime(1_000_000 + TELEGRAM_TEST_COOLDOWN_MS)  // majukan jam sampai masa jeda habis
  assert.equal((await hit()).statusCode, 200)  // u1 boleh lagi
  assert.equal(sent.length, 3)
})

// Perilaku: bila Telegram tidak terkonfigurasi atau gagal, rute membalas 503.
test('POST /telegram/test: Telegram tidak terkonfigurasi atau gagal membalas 503', async () => {
  ;(notificationsService as any).sendTelegram = async () => ({ ok: false, error: 'telegram not configured' })  // Telegram palsu yang gagal
  const res = await app.inject({ method: 'POST', url: '/api/notifications/telegram/test' })
  assert.equal(res.statusCode, 503)  // 503 Service Unavailable
  assert.equal(res.json().success, false)  // success false di body
})

// Perilaku: rute status lamaran tanpa login dibalas 401.
test('POST /application-status tanpa login: 401', async () => {
  currentUser = undefined
  const res = await app.inject({ method: 'POST', url: '/api/notifications/application-status', payload: { application_id: 'a1' } })
  assert.equal(res.statusCode, 401)  // 401
  assert.equal(sent.length, 0)
})

// Perilaku: rute status lamaran tanpa application_id dibalas 400.
test('POST /application-status tanpa application_id: 400', async () => {
  const res = await app.inject({ method: 'POST', url: '/api/notifications/application-status', payload: {} })
  assert.equal(res.statusCode, 400)  // 400 Bad Request
  assert.equal(sent.length, 0)  // tidak ada pesan
})
