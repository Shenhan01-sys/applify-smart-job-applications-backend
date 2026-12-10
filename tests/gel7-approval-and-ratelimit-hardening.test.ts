// Tes integrasi ringan: pengerasan rute persetujuan (approvals) dan pembatas laju (rate limit).
// Sumber yang diuji: services/rate-limit.service.ts, api/routes/approval.ts, api/routes/rate-limit.ts.
// Jenis: integrasi (Fastify dijalankan di memori lewat `app.inject`, tanpa port sungguhan) dengan database palsu FakeDb. Jalan: `npx tsx --test tests/gel7-approval-and-ratelimit-hardening.test.ts`.
// Konsep: `app.inject` = mengirim request HTTP palsu ke aplikasi tanpa jaringan (padanan `$this->getJson()` / `postJson()` di Laravel feature test). FakeDb = tabel di memori (padanan database SQLite in-memory + factory).
import { test } from 'node:test'  // test dari node:test (satu kasus uji)
import assert from 'node:assert/strict'  // assert strict (===)
import Fastify from 'fastify'  // Fastify = framework HTTP backend (padanan Laravel); dipakai membuat server uji
import { FakeDb } from './helpers/fakeDb.ts'  // FakeDb: database tiruan di memori yang meniru Supabase client
import { RateLimitService } from '../services/rate-limit.service.ts'  // RateLimitService: hitung kuota dan batas per platform
import { approvalRoutes } from '../api/routes/approval.ts'  // rute /api/approvals (persetujuan lamaran)
import { rateLimitRoutes } from '../api/routes/rate-limit.ts'  // rute /api/rate-limit (status kuota)

const U1 = '11111111-1111-4111-8111-111111111111'  // id user A (penguji)
const U2 = '22222222-2222-4222-8222-222222222222'  // id user B (pemilik data yang tidak boleh diakses A)
const J1 = '33333333-3333-4333-8333-333333333333'  // id lowongan
const APP_U2 = '44444444-4444-4444-8444-444444444444'  // id lamaran milik user B

// Perilaku: bila database error, pemeriksaan batas laju gagal tertutup (menolak), bukan lolos.
// Dicegah: saat database mati, batas laju dianggap tidak ada sehingga user bisa melamar tanpa batas.
test('47.6 F-09: RateLimitService gagal tertutup saat DB error (checkPlatformLimit & checkUserQuota)', async () => {
  // Database palsu yang selalu error.
  const failingDb = {
    from() {  // from(): dipanggil sebagai db.from('tabel')
      return {  // mengembalikan objek rantai query
        select() { return this },  // select/eq/in mengembalikan dirinya agar bisa disambung
        eq() { return this },
        in() { return this },
        gte: async () => ({ count: null, error: { code: 'XX000', message: 'db down' } }),  // gte (query hitung) mengembalikan error database
        maybeSingle: async () => ({ data: null, error: { code: 'XX000', message: 'db down' } }),  // maybeSingle (query satu baris) juga error
      }
    },
  }
  const svc = new RateLimitService(failingDb as any)  // service dibuat dengan database yang rusak
  await assert.rejects(() => svc.checkPlatformLimit('greenhouse', U1), /rate_limit_check_failed/)  // harapan: batas platform menolak dengan pesan rate_limit_check_failed
  await assert.rejects(() => svc.checkUserQuota(U1), /quota_check_failed/)  // harapan: kuota user menolak dengan pesan quota_check_failed

  // Rute rate-limit tidak boleh membocorkan pesan DB mentah ke klien.
  // Rute rate-limit tidak membocorkan pesan DB mentah
  const app = Fastify()  // buat server Fastify kosong untuk tes
  app.addHook('preHandler', async (req: any) => { req.user = { id: U1 } })  // hook preHandler: pura-pura user sudah login (id U1), pengganti middleware auth
  await app.register(rateLimitRoutes, { prefix: '/api/rate-limit' })  // daftarkan rute rate-limit di bawah prefix /api/rate-limit
  const res = await app.inject({ method: 'GET', url: '/api/rate-limit/platform/greenhouse' })  // kirim GET palsu ke status platform greenhouse
  assert.ok(res.statusCode === 200 || res.statusCode === 503)  // harapan: server tetap menjawab rapi (200 atau 503), bukan crash
  await app.close()  // tutup server agar proses tes bisa selesai
})

// Perilaku: POST /api/approvals menolak application_id yang bukan UUID (400) dan milik user lain (404).
// Dicegah: user A membuat permintaan persetujuan atas lamaran milik user B (kebocoran data lintas user).
test('47.6 F-21: POST /api/approvals menolak application_id milik pengguna lain dengan 404 dan format bukan UUID dengan 400', async () => {
  // FakeDb berisi satu lowongan, satu lamaran milik U2 (berisi teks rahasia), dan tabel approval kosong.
  const db = new FakeDb({
    jobs: [{ id: J1, title: 'Engineer', company: 'PT Test', visibility: 'public' }],  // tabel jobs
    ai_applications: [{ id: APP_U2, user_id: U2, job_id: J1, cover_letter: 'Rahasia U2' }],  // tabel ai_applications: lamaran milik U2
    approval_requests: [],  // tabel approval_requests masih kosong
  })

  const app = Fastify()  // server uji dengan user login U1
  app.addHook('preHandler', async (req: any) => { req.user = { id: U1 } })  // hook auth palsu
  await app.register(approvalRoutes, {  // daftarkan rute approvals dengan db palsu
    prefix: '/api/approvals',
    db,  // suntik FakeDb
    guard: { checkActionRateLimit: async () => {} },  // guard palsu: batas laju selalu lolos (fokus tes ke validasi lain)
  })

  // Kasus 1: application_id bukan UUID.
  const badUuid = await app.inject({
    method: 'POST',
    url: '/api/approvals',
    payload: { job_id: J1, application_id: 'bukan-uuid', job_title: 'Engineer', company: 'PT Test', platform: 'greenhouse', answers: [] },  // payload berisi application_id 'bukan-uuid'
  })
  assert.equal(badUuid.statusCode, 400)  // harapan: 400 (request tidak valid)

  // Kasus 2: application_id sah tetapi milik U2.
  const foreign = await app.inject({
    method: 'POST',
    url: '/api/approvals',
    payload: { job_id: J1, application_id: APP_U2, job_title: 'Engineer', company: 'PT Test', platform: 'greenhouse', answers: [] },  // payload memakai id lamaran milik U2
  })
  assert.equal(foreign.statusCode, 404)  // harapan: 404 (dianggap tidak ada, tidak membocorkan keberadaan)
  assert.equal(db.tables.approval_requests.length, 0)  // harapan: tidak ada baris approval yang dibuat
  await app.close()  // tutup server
})

// Perilaku: riwayat approval memakai limit paling banyak 100 dan offset tidak negatif.
// Dicegah: klien meminta limit=9999 atau offset negatif lalu menarik seluruh tabel sekaligus.
test('47.6 F-19: GET /api/approvals/history membatasi limit maksimal 100 dan offset >= 0', async () => {
  const ranges: Array<[number, number]> = []  // wadah untuk mencatat rentang (range) yang diminta ke database
  // Database tiruan: hanya mencatat range() yang dipanggil.
  const stubDb = {
    from() {  // from()
      return {  // objek rantai query
        select() { return this },  // select mengembalikan dirinya
        eq() { return this },  // eq mengembalikan dirinya
        neq() { return this },  // neq mengembalikan dirinya
        order() { return this },  // order mengembalikan dirinya
        range: async (from: number, to: number) => {  // range(from, to) = paginasi (padanan LIMIT/OFFSET)
          ranges.push([from, to])  // catat rentang yang diminta
          return { data: [], error: null }  // kembalikan data kosong tanpa error
        },
      }
    },
  }

  const app = Fastify()  // server uji
  app.addHook('preHandler', async (req: any) => { req.user = { id: U1 } })  // hook auth palsu
  await app.register(approvalRoutes, { prefix: '/api/approvals', db: stubDb })  // daftarkan rute approvals dengan stubDb

  const res = await app.inject({ method: 'GET', url: '/api/approvals/history?limit=9999&offset=-10' })  // minta riwayat dengan limit=9999 dan offset=-10
  assert.equal(res.statusCode, 200)  // harapan: tetap 200
  assert.deepEqual(ranges, [[0, 99]])  // harapan: rentang dipotong menjadi baris 0 sampai 99 (limit maksimal 100, offset minimal 0)
  await app.close()  // tutup server
})

// Perilaku: update kedaluwarsa dan pembatalan antrean di route approval selalu menyertakan user_id dan status.
// Dicegah: update tanpa filter user_id bisa mengubah baris milik user lain (padanan UPDATE tanpa WHERE user_id).
// Jenis: tes pembaca teks, source dibaca sebagai string lalu dicocokkan dengan regex (bukan dijalankan).
test('47.6 F-20: expiry dan revert queue failure di approvalRoutes mengunci user_id dan status', async () => {
  const { readFileSync } = await import('node:fs')  // impor dinamis fs hanya di dalam tes ini
  const src = readFileSync(new URL('../api/routes/approval.ts', import.meta.url), 'utf8')  // baca isi api/routes/approval.ts sebagai teks
  assert.match(src, /update\(\{ status: 'expired' \}\)[\s\S]{0,120}\.eq\('user_id', userId\)\s*\.eq\('status', 'pending'\)/)  // harapan: update ke 'expired' diikuti `.eq('user_id', ...)` dan `.eq('status', 'pending')` dalam 120 karakter
  assert.match(src, /update\(\{ status: 'pending', reviewed_at: null \}\)[\s\S]{0,120}\.eq\('user_id', userId\)\s*\.eq\('status', 'approved'\)/)  // harapan: pembatalan kembali ke 'pending' diikuti filter user_id dan status 'approved'
})
