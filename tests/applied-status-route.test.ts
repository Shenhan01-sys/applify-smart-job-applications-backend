// FILE TES: tests/applied-status-route.test.ts. Menguji rute POST /api/jobs/applied-status di api/routes/jobs.ts: penanda lowongan yang sudah dilamar, galat database, dan batas laju.
// Jenis: tes integrasi Fastify (app.inject) dengan FakeDb (DB palsu in-memory); tanpa jaringan. Cara menjalankan: `npx tsx --test tests/applied-status-route.test.ts`.
// Padanan Laravel: feature test ($this->actingAs($user)->postJson('/api/jobs/applied-status', [...])) dengan RefreshDatabase dan RateLimiter.
import { test, beforeEach, afterEach } from 'node:test'  // test, beforeEach, afterEach bawaan node:test
import assert from 'node:assert/strict'  // assert strict
import Fastify, { type FastifyInstance } from 'fastify'  // Fastify: server uji
import { FakeDb } from './helpers/fakeDb.ts'  // DB palsu
import { jobRoutes, APPLIED_STATUS_LIMIT_PER_MINUTE } from '../api/routes/jobs.ts'  // rute jobs dan batas panggilan per menit

/** UAT-023: rute POST /api/jobs/applied-status dengan FakeDb (galat, batas laju, jawaban tanpa penanda). Tanpa jaringan. */

const USER = '00000000-0000-4000-8000-0000000000a1'  // id pengguna uji
const JOB = '10000000-0000-4000-8000-000000000006'  // id lowongan uji
let app: FastifyInstance  // app uji
let db: FakeDb  // DB palsu
let user: { id: string } | undefined  // pengguna login (undefined = tanpa login)
let clock: number  // jam tiruan (ms)

beforeEach(async () => {  // sebelum tiap tes
  user = { id: USER }  // pengguna login
  clock = 1_000_000  // jam awal
  db = new FakeDb({  // DB berisi satu lowongan dan satu lamaran terkirim
    jobs: [{ id: JOB, company: 'Insider One', title: 'Software Engineer - (AI Native)', platform_source: 'lever', external_url: 'https://jobs.lever.co/insiderone/x/apply', description: 'x' }],
    ai_applications: [{ id: 'a1', user_id: USER, job_id: JOB, status: 'submitted', submitted_at: '2026-12-03T09:47:53.601Z', updated_at: '2026-12-03T09:47:56.684Z' }],
  })
  app = Fastify()  // app baru
  app.addHook('preHandler', async (req) => {  // hook auth palsu
    if (user) (req as any).user = user  // pasang pengguna bila ada
  })
  await app.register(jobRoutes, { prefix: '/api/jobs', db: db as any, now: () => clock })  // pasang rute jobs dengan DB palsu dan jam tiruan
})
afterEach(async () => {  // sesudah tiap tes
  await app.close()  // tutup app
})

const call = (job_ids: unknown) => app.inject({ method: 'POST', url: '/api/jobs/applied-status', payload: { job_ids } })  // pembantu: panggil rute dengan daftar id lowongan

// Kasus: 200 berisi statuses dengan penanda lowongan yang sudah dilamar.
test('200 { statuses } berisi penanda lowongan yang sudah dilamar', async () => {
  const res = await call([JOB])  // panggil rute
  assert.equal(res.statusCode, 200)  // 200 OK
  assert.equal(res.json().statuses[JOB].sent.kind, 'same_job')  // jenis penanda: lowongan yang sama
  assert.equal(res.json().statuses[JOB].sent.date_label, '3 Desember 2026')  // tanggal kirim dalam bahasa Indonesia
})

// Kasus: tanpa pengguna login: 401.
test('tanpa pengguna: 401', async () => {
  user = undefined  // hapus pengguna
  assert.equal((await call([JOB])).statusCode, 401)  // 401
})

for (const table of ['ai_applications', 'jobs', 'approval_requests']) {  // satu kasus per tabel yang dibaca rute
  test(`galat membaca ${table}: 500 applied_status_failed, bukan "tidak ada penanda"`, async () => {  // paksa galat select pada tabel itu
    db.failOn(table, 'select', 'boom')  // panggil rute
    const res = await call([JOB])  // 500
    assert.equal(res.statusCode, 500)  // kode applied_status_failed
    assert.equal(res.json().code, 'applied_status_failed')  // pesan galat database tidak bocor ke klien
    assert.doesNotMatch(res.body, /boom/, 'pesan galat database tidak bocor ke klien')
  })
}

// Kasus: batas laju: panggilan melewati batas per menit = 429 dengan Retry-After, lalu pulih sesudah satu menit.
test(`batas laju: panggilan ke-${APPLIED_STATUS_LIMIT_PER_MINUTE + 1} dalam semenit = 429 dengan Retry-After, lalu pulih`, async () => {
  for (let i = 0; i < APPLIED_STATUS_LIMIT_PER_MINUTE; i++) assert.equal((await call([JOB])).statusCode, 200)  // panggilan sampai batas: semuanya 200
  const blocked = await call([JOB])  // satu lagi melewati batas
  assert.equal(blocked.statusCode, 429)  // 429
  assert.ok(Number(blocked.headers['retry-after']) >= 1)  // header Retry-After minimal 1 detik
  clock += 61_000  // maju 61 detik pada jam tiruan
  assert.equal((await call([JOB])).statusCode, 200)  // pulih: 200
})
