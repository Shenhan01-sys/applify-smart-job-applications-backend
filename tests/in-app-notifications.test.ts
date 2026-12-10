// Tes unit/integrasi ringan: notifikasi di dalam aplikasi (lonceng): migrasi SQL DRAFT, sanitasi tautan, perilaku saat tabel belum ada, rute /in-app, dan pencatatan saat status lamaran berubah.
// Sumber yang diuji: services/in-app-notifications.service.ts, api/routes/notifications.ts, services/application-status.service.ts, dan file migrasi DRAFT user_notifications.
// Jenis: unit + integrasi (Fastify `app.inject`, FakeDb); satu tes membaca file SQL sebagai teks. Jalan: `npx tsx --test tests/in-app-notifications.test.ts`.
// Konsep: `app.inject` = request HTTP palsu tanpa jaringan (padanan `getJson()` Laravel). FakeDb = tabel di memori (padanan SQLite in-memory).
import { test } from 'node:test'  // test (node:test)
import assert from 'node:assert/strict'  // assert strict (===)
import { readFileSync } from 'node:fs'  // readFileSync: baca file SQL sebagai teks
import path from 'node:path'  // path: susun path file
import Fastify from 'fastify'  // Fastify: server uji
import { FakeDb } from './helpers/fakeDb.ts'  // FakeDb: database tiruan di memori
import { notificationRoutes } from '../api/routes/notifications.ts'  // rute notifikasi
import {
  createInAppNotification,
  listInAppNotifications,
  markInAppNotificationsRead,
  sanitizeInternalHref,
} from '../services/in-app-notifications.service.ts'  // fungsi service: buat, daftar, tandai terbaca, dan sanitasi tautan internal
import { notifyApplicationStatus } from '../services/application-status.service.ts'  // notifyApplicationStatus: dipanggil saat status lamaran berubah

const U1 = '11111111-1111-4111-8111-111111111111'  // id user A
const U2 = '22222222-2222-4222-8222-222222222222'  // id user B
const N1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'  // id notifikasi 1
const N2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'  // id notifikasi 2

// Perilaku: migrasi DRAFT bisa dijalankan berulang (IF NOT EXISTS), tidak merusak data, dan hanya mengizinkan pemilik membaca (SELECT).
// Dicegah: migrasi menghapus tabel atau membuka RLS terlalu lebar sehingga user melihat notifikasi orang lain.
test('DRAFT_2026-11-26_user_notifications.sql idempoten, non-destruktif, dan SELECT-only untuk pemilik', () => {
  const sql = readFileSync(  // baca file SQL migrasi
    path.resolve(import.meta.dirname, '../../database/migrations/DRAFT_2026-11-26_user_notifications.sql'),
    'utf8'
  )
  const run = sql  // buang baris komentar SQL agar yang dicek hanya perintah
    .split('\n')
    .filter((l) => !l.trim().startsWith('--'))
    .join('\n')
  assert.match(run, /CREATE TABLE IF NOT EXISTS public\.user_notifications/i)  // harapan: CREATE TABLE IF NOT EXISTS (aman diulang)
  assert.match(run, /FOR SELECT\s+TO authenticated\s+USING \(auth\.uid\(\) = user_id\)/i)  // harapan: policy SELECT hanya untuk pemilik (auth.uid() = user_id)
  assert.doesNotMatch(run, /\b(DROP TABLE|TRUNCATE|DELETE FROM)\b/i)  // harapan: tidak ada DROP TABLE, TRUNCATE, atau DELETE FROM
})

// Perilaku: sanitizeInternalHref hanya menerima path internal; URL eksternal, protokol-relatif, dan javascript: ditolak.
// Dicegah: notifikasi berisi tautan phishing atau XSS yang diklik pengguna.
test('sanitizeInternalHref menolak URL eksternal dan skrip, menerima path internal saja', () => {
  assert.equal(sanitizeInternalHref('/approvals'), '/approvals')  // path internal diterima apa adanya
  assert.equal(sanitizeInternalHref('https://evil.example/x'), null)  // URL https eksternal ditolak (null)
  assert.equal(sanitizeInternalHref('//evil.example/x'), null)  // URL tanpa skema (//) ditolak
  assert.equal(sanitizeInternalHref('javascript:alert(1)'), null)  // skema javascript: ditolak
})

// Perilaku: sebelum migrasi dijalankan (tabel belum ada), service tidak crash tetapi mengembalikan migrationPending.
// Dicegah: seluruh aplikasi error saat fitur notifikasi dipasang sebelum tabelnya dibuat.
test('in-app notifications: degradasi bersih saat tabel user_notifications belum ada (pra-migrasi)', async () => {
  const missingErr = { code: '42P01', message: 'relation "public.user_notifications" does not exist' }  // error Postgres 42P01 (relation does not exist)
  const dbMissing = {  // database palsu yang selalu mengeluarkan error itu
    from() {
      let mode: 'select' | 'update' = 'select'  // mode query (select atau update)
      return {
        select() {  // select: bila sedang update kembalikan error, selain itu lanjut rantai
          if (mode === 'update') return Promise.resolve({ data: null, error: missingErr })  // mode update: kembalikan error tabel hilang
          return this  // select biasa: kembalikan this agar bisa disambung
        },
        insert: async () => ({ error: missingErr }),  // insert: error tabel hilang
        update() {  // update: ubah mode
          mode = 'update'  // tandai mode update
          return this
        },
        eq() { return this },  // eq/is/in/order: hanya meneruskan rantai
        is() { return this },
        in() { return this },
        order() { return this },
        limit: async () => ({ data: null, error: missingErr }),  // limit mengakhiri rantai dengan error tabel hilang
      }
    },
  }

  const ins = await createInAppNotification(dbMissing as any, {  // buat notifikasi saat tabel hilang
    userId: U1,
    event: 'submitted',
    title: 'Applify: Terkirim',
    body: 'Lamaran Anda sudah dikirim.',
  })
  assert.deepEqual(ins, { ok: false, migrationPending: true })  // harapan: ok false dan migrationPending true

  const list = await listInAppNotifications(dbMissing as any, U1)  // daftar notifikasi saat tabel hilang
  assert.deepEqual(list, { items: [], unreadCount: 0, migrationPending: true })  // harapan: daftar kosong, 0 belum dibaca, migrationPending true

  const readRes = await markInAppNotificationsRead(dbMissing as any, U1, { all: true })  // tandai terbaca saat tabel hilang
  assert.deepEqual(readRes, { updated: 0, migrationPending: true })  // harapan: 0 diubah, migrationPending true
})

// Perilaku: GET /in-app dan POST /in-app/read hanya melihat milik user sendiri, menghitung unread, dan menandai terbaca; id yang bukan UUID diabaikan.
// Dicegah: user A melihat atau mengubah notifikasi user B.
test('GET /in-app & POST /in-app/read mengisolasi per user, menghitung unread, dan menandai terbaca', async () => {
  // FakeDb awal: 2 notifikasi milik U1 (satu belum dibaca) dan 1 milik U2.
  const db = new FakeDb({
    user_notifications: [
      { id: N1, user_id: U1, event: 'ready', title: 'Siap', body: 'Periksa persetujuan', href: '/approvals', metadata: {}, read_at: null, created_at: '2026-11-26T09:00:00Z' },
      { id: N2, user_id: U1, event: 'submitted', title: 'Terkirim', body: 'Lamaran terkirim', href: '/applications', metadata: {}, read_at: '2026-11-26T08:00:00Z', created_at: '2026-11-26T08:00:00Z' },
      { id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', user_id: U2, event: 'submitted', title: 'Milik U2', body: 'Rahasia U2', href: '/applications', metadata: {}, read_at: null, created_at: '2026-11-26T09:05:00Z' },
    ],
  })

  const app = Fastify()  // server Fastify uji
  let activeUser: string | null = U1  // user aktif bisa diganti (null = tanpa login)
  app.addHook('preHandler', async (req) => {  // hook auth palsu: pasang user bila ada
    if (activeUser) (req as any).user = { id: activeUser }  // pasang user dari variabel
  })
  await app.register(notificationRoutes, { db: db as any })  // daftarkan rute notifikasi

  const unauth = await (async () => {  // uji tanpa login
    activeUser = null  // simulasi anonim
    return app.inject({ method: 'GET', url: '/in-app' })  // minta daftar notifikasi
  })()
  assert.equal(unauth.statusCode, 401)  // harapan: 401
  activeUser = U1  // kembalikan ke user U1

  const res1 = await app.inject({ method: 'GET', url: '/in-app' })  // minta daftar sebagai U1
  assert.equal(res1.statusCode, 200)  // harapan: 200
  const body1 = res1.json()  // isi balasan
  assert.equal(body1.migrationPending, false)  // harapan: migrasi tidak pending
  assert.equal(body1.items.length, 2)  // harapan: 2 item (hanya milik U1)
  assert.equal(body1.unreadCount, 1)  // harapan: 1 belum dibaca

  const readOne = await app.inject({  // tandai satu id valid dan satu id bukan UUID
    method: 'POST',
    url: '/in-app/read',
    payload: { ids: [N1, 'bukan-uuid'] },
  })
  assert.equal(readOne.statusCode, 200)  // harapan: 200
  assert.equal(readOne.json().updated, 1)  // harapan: hanya 1 baris berubah

  const res2 = await app.inject({ method: 'GET', url: '/in-app' })  // ambil daftar lagi
  assert.equal(res2.json().unreadCount, 0)  // harapan: belum dibaca = 0
  // Baris milik U2 tetap tidak tersentuh
  assert.equal(db.tables.user_notifications.find((r) => r.user_id === U2)?.read_at, null)  // harapan: baris U2 tidak tersentuh (read_at masih null)
})

// Perilaku: notifyApplicationStatus juga mencatat notifikasi in-app untuk pemilik lamaran dengan tautan ke /approvals.
// Dicegah: pengguna hanya dapat Telegram tetapi tidak melihat apa-apa di dalam aplikasi.
test('notifyApplicationStatus mencatat notifikasi in-app untuk pemilik lamaran', async () => {
  // FakeDb awal: satu lamaran siap, satu lowongan, tabel log dan notifikasi kosong.
  const db = new FakeDb({
    ai_applications: [{ id: 'app-1', user_id: U1, job_id: 'job-1', status: 'ready', follow_up_scheduled: null }],
    jobs: [{ id: 'job-1', title: 'Backend Engineer', company: 'PT Contoh' }],
    application_logs: [],
    user_notifications: [],
  })

  const out = await notifyApplicationStatus(  // panggil dengan DB palsu dan pengirim Telegram palsu (selalu sukses)
    db as any,
    { sendTelegram: async () => ({ ok: true }) },  // pengirim Telegram palsu
    { userId: U1, applicationId: 'app-1' }  // user dan lamaran yang dikabari
  )
  assert.equal(out.sent, true)  // harapan: pesan terkirim
  assert.equal(db.tables.user_notifications.length, 1)  // harapan: satu notifikasi in-app tercatat
  assert.equal(db.tables.user_notifications[0].user_id, U1)  // harapan: milik U1
  assert.equal(db.tables.user_notifications[0].href, '/approvals')  // harapan: tautan ke /approvals
})
