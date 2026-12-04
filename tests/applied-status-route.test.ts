import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import Fastify, { type FastifyInstance } from 'fastify'
import { FakeDb } from './helpers/fakeDb.ts'
import { jobRoutes, APPLIED_STATUS_LIMIT_PER_MINUTE } from '../api/routes/jobs.ts'

/** UAT-023: rute POST /api/jobs/applied-status dengan FakeDb (galat, batas laju, jawaban tanpa penanda). Tanpa jaringan. */

const USER = '00000000-0000-4000-8000-0000000000a1'
const JOB = '10000000-0000-4000-8000-000000000006'
let app: FastifyInstance
let db: FakeDb
let user: { id: string } | undefined
let clock: number

beforeEach(async () => {
  user = { id: USER }
  clock = 1_000_000
  db = new FakeDb({
    jobs: [{ id: JOB, company: 'Insider One', title: 'Software Engineer - (AI Native)', platform_source: 'lever', external_url: 'https://jobs.lever.co/insiderone/x/apply', description: 'x' }],
    ai_applications: [{ id: 'a1', user_id: USER, job_id: JOB, status: 'submitted', submitted_at: '2026-12-03T09:47:53.601Z', updated_at: '2026-12-03T09:47:56.684Z' }],
  })
  app = Fastify()
  app.addHook('preHandler', async (req) => {
    if (user) (req as any).user = user
  })
  await app.register(jobRoutes, { prefix: '/api/jobs', db: db as any, now: () => clock })
})
afterEach(async () => {
  await app.close()
})

const call = (job_ids: unknown) => app.inject({ method: 'POST', url: '/api/jobs/applied-status', payload: { job_ids } })

test('200 { statuses } berisi penanda lowongan yang sudah dilamar', async () => {
  const res = await call([JOB])
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().statuses[JOB].sent.kind, 'same_job')
  assert.equal(res.json().statuses[JOB].sent.date_label, '3 Desember 2026')
})

test('tanpa pengguna: 401', async () => {
  user = undefined
  assert.equal((await call([JOB])).statusCode, 401)
})

for (const table of ['ai_applications', 'jobs', 'approval_requests']) {
  test(`galat membaca ${table}: 500 applied_status_failed, bukan "tidak ada penanda"`, async () => {
    db.failOn(table, 'select', 'boom')
    const res = await call([JOB])
    assert.equal(res.statusCode, 500)
    assert.equal(res.json().code, 'applied_status_failed')
    assert.doesNotMatch(res.body, /boom/, 'pesan galat database tidak bocor ke klien')
  })
}

test(`batas laju: panggilan ke-${APPLIED_STATUS_LIMIT_PER_MINUTE + 1} dalam semenit = 429 dengan Retry-After, lalu pulih`, async () => {
  for (let i = 0; i < APPLIED_STATUS_LIMIT_PER_MINUTE; i++) assert.equal((await call([JOB])).statusCode, 200)
  const blocked = await call([JOB])
  assert.equal(blocked.statusCode, 429)
  assert.ok(Number(blocked.headers['retry-after']) >= 1)
  clock += 61_000
  assert.equal((await call([JOB])).statusCode, 200)
})
