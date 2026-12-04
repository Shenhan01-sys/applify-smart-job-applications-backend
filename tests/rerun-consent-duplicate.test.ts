import test from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import { approvalRoutes } from '../api/routes/approval.js'
import { duplicateReplyForApproval } from '../services/duplicate-application-guard.js'
import { makeExtensionTestDb, USER_ID, OTHER_USER_ID } from './extension-test-db.js'

/**
 * `POST /api/approvals/:id/rerun` dan `POST /api/approvals/:id/extension-consent` mengantrekan lagi persetujuan yang sudah
 * disetujui. Keduanya harus memakai penjaga lamaran ganda yang sama dengan `approve` dan `authorize-submit` (409
 * `already_applied`, fail closed), serta tetap menolak persetujuan yang kedaluwarsa atau sudah dipakai kirim.
 */

const FUTURE = new Date(Date.now() + 3600_000).toISOString()
const PAST = new Date(Date.now() - 3600_000).toISOString()
const APPROVAL = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa0001'
const JOB = '22222222-2222-4222-8222-222222222301'
const JOB_SAME_COMPANY = '22222222-2222-4222-8222-222222222302'
const JOB_OTHER_COMPANY = '22222222-2222-4222-8222-222222222303'
const JOB_SAME_POSITION = '22222222-2222-4222-8222-222222222304'

const jobs = [
  { id: JOB, title: 'Backend Engineer', company: 'Acme', platform_source: 'jobstreet', external_url: 'https://id.jobstreet.com/id/job/1', description: '' },
  { id: JOB_SAME_COMPANY, title: 'Data Engineer', company: 'PT Acme Tbk', platform_source: 'jobstreet', external_url: 'https://id.jobstreet.com/id/job/2', description: '' },
  { id: JOB_OTHER_COMPANY, title: 'Analyst', company: 'Initech', platform_source: 'jobstreet', external_url: 'https://id.jobstreet.com/id/job/3', description: '' },
  { id: JOB_SAME_POSITION, title: 'Backend Engineer', company: 'PT Acme Tbk', platform_source: 'jobstreet', external_url: 'https://id.jobstreet.com/id/job/4', description: '' },
]

const approval = (over: Record<string, any> = {}) => ({
  id: APPROVAL,
  user_id: USER_ID,
  job_id: JOB,
  application_id: 'app-1',
  job_title: 'Backend Engineer',
  company: 'Acme',
  platform: 'jobstreet',
  status: 'approved',
  apply_channel: 'extension',
  expires_at: FUTURE,
  ...over,
})

const sentApp = (over: Record<string, any> = {}) => ({
  id: 'app-sent',
  user_id: USER_ID,
  job_id: JOB_OTHER_COMPANY,
  status: 'submitted',
  submitted_at: '2026-11-20T03:00:00Z',
  updated_at: '2026-11-20T03:00:00Z',
  ...over,
})

async function build(seed: Record<string, any[]> = {}, options: Parameters<typeof makeExtensionTestDb>[1] = {}) {
  const store = makeExtensionTestDb(
    { jobs, ai_applications: [{ id: 'app-1', user_id: USER_ID, job_id: JOB, status: 'pending_approval' }], approval_requests: [approval()], ...seed },
    options
  )
  const app = Fastify()
  app.addHook('preHandler', async (req: any) => {
    req.user = { id: USER_ID }
  })
  await app.register(approvalRoutes, { prefix: '/api/approvals', db: store.db, guard: { checkActionRateLimit: async () => ({ allowed: true }) as any } })
  return { store, app }
}

const rerun = (app: any) => app.inject({ method: 'POST', url: `/api/approvals/${APPROVAL}/rerun`, payload: {} })
const consent = (app: any) => app.inject({ method: 'POST', url: `/api/approvals/${APPROVAL}/extension-consent`, payload: {} })
const queued = (store: any) => store.tables.automation_queue.filter((r: any) => r.payload?.approval_request_id === APPROVAL)

for (const [name, call] of [
  ['rerun', rerun],
  ['extension-consent', consent],
] as const) {
  test(`${name}: lowongan sama yang sudah terkirim = 409 already_applied, tidak ada antrean`, async () => {
    const { store, app } = await build({ ai_applications: [{ id: 'app-1', user_id: USER_ID, job_id: JOB, status: 'pending_approval' }, sentApp({ job_id: JOB })] })
    const res = await call(app)
    assert.equal(res.statusCode, 409, res.body)
    assert.equal(res.json().code, 'already_applied')
    assert.match(res.json().error, /sudah mengirim lamaran ke Acme/)
    assert.equal(queued(store).length, 0)
  })

  test(`${name} (UAT-065): posisi sama di perusahaan sama (beda job_id) yang sudah terkirim = 409 already_applied`, async () => {
    const { store, app } = await build({
      ai_applications: [{ id: 'app-1', user_id: USER_ID, job_id: JOB, status: 'pending_approval' }, sentApp({ job_id: JOB_SAME_POSITION, status: 'follow_up' })],
    })
    const res = await call(app)
    assert.equal(res.statusCode, 409, res.body)
    assert.equal(res.json().code, 'already_applied')
    assert.equal(queued(store).length, 0)
  })

  test(`${name} (UAT-065): perusahaan sama dengan posisi berbeda diperbolehkan masuk antrean`, async () => {
    const { store, app } = await build({
      ai_applications: [{ id: 'app-1', user_id: USER_ID, job_id: JOB, status: 'pending_approval' }, sentApp({ job_id: JOB_SAME_COMPANY, status: 'follow_up' })],
    })
    const res = await call(app)
    assert.equal(res.statusCode, 200, res.body)
    assert.equal(queued(store).length, 1)
  })

  test(`${name}: perusahaan lain, draf, dan lamaran pengguna lain tidak menghalangi`, async () => {
    const { store, app } = await build({
      ai_applications: [
        { id: 'app-1', user_id: USER_ID, job_id: JOB, status: 'pending_approval' },
        sentApp({ id: 'a-other-company' }),
        sentApp({ id: 'a-draft', job_id: JOB_SAME_COMPANY, status: 'draft' }),
        sentApp({ id: 'a-foreign', job_id: JOB, user_id: OTHER_USER_ID }),
      ],
    })
    const res = await call(app)
    assert.equal(res.statusCode, 200, res.body)
    assert.equal(queued(store).length, 1)
  })

  test(`${name}: baris lamaran milik persetujuan ini sendiri tidak dihitung ganda`, async () => {
    const { store, app } = await build({ ai_applications: [{ id: 'app-1', user_id: USER_ID, job_id: JOB, status: 'submitted', submitted_at: '2026-11-20T03:00:00Z' }] })
    const res = await call(app)
    assert.equal(res.statusCode, 200, res.body)
    assert.equal(queued(store).length, 1)
  })

  test(`${name}: gagal membaca lamaran = ditolak 500 duplicate_check_failed (fail closed), tidak ada antrean`, async () => {
    const { store, app } = await build({}, { failTables: { ai_applications: { code: '57014', message: 'timeout' } } })
    const res = await call(app)
    assert.equal(res.statusCode, 500, res.body)
    assert.equal(res.json().code, 'duplicate_check_failed')
    assert.equal(queued(store).length, 0)
  })

  test(`${name}: persetujuan kedaluwarsa dan yang sudah dipakai kirim tetap ditolak sebelum antre (kanal ekstensi)`, async () => {
    const expired = await build({ approval_requests: [approval({ expires_at: PAST })] })
    assert.equal((await call(expired.app)).statusCode, 410)
    assert.equal(queued(expired.store).length, 0)

    const used = await build({
      application_logs: [{ id: 'l1', user_id: USER_ID, status: 'success', details: { approval_request_id: APPROVAL } }],
    })
    assert.equal((await call(used.app)).statusCode, 409)
    assert.equal(queued(used.store).length, 0)

    const unverified = await build({
      application_logs: [{ id: 'l2', user_id: USER_ID, status: 'submit_unverified', details: { approval_request_id: APPROVAL } }],
    })
    assert.equal((await call(unverified.app)).statusCode, 409)
    assert.equal(queued(unverified.store).length, 0)

    const closed = await build({
      application_logs: [{ id: 'l3', user_id: USER_ID, status: 'incomplete', details: { approval_request_id: APPROVAL, reason: 'user_closed' } }],
    })
    assert.equal((await call(closed.app)).statusCode, 409)
    assert.equal(queued(closed.store).length, 0)
  })
}

test('duplicateReplyForApproval: tanpa lowongan dan tanpa perusahaan lolos; posisi sama dari lowongan menang atas nama di persetujuan', async () => {
  const { store } = await build({ ai_applications: [sentApp({ job_id: JOB_SAME_POSITION })] })
  assert.equal(await duplicateReplyForApproval(store.db, USER_ID, {}), null)
  // Nama di persetujuan salah ketik, tetapi lowongannya milik Acme + Backend Engineer: tetap dikenali ganda lewat tabel jobs.
  const viaJob = await duplicateReplyForApproval(store.db, USER_ID, { job_id: JOB, company: 'Nama Salah', job_title: 'Judul Salah' })
  assert.equal(viaJob?.status, 409)
  assert.equal(viaJob?.body.code, 'already_applied')
  // Tanpa lowongan, perusahaan + judul posisi dari persetujuan dipakai; judul berbeda lolos.
  const viaName = await duplicateReplyForApproval(store.db, USER_ID, { company: 'Acme', job_title: 'Backend Engineer' })
  assert.equal(viaName?.status, 409)
  assert.equal(await duplicateReplyForApproval(store.db, USER_ID, { company: 'Acme', job_title: 'Data Engineer' }), null)
})

test('duplicateReplyForApproval: galat membaca jobs juga fail closed', async () => {
  const { store } = await build({}, { failTables: { jobs: { code: '57014', message: 'timeout' } } })
  const reply = await duplicateReplyForApproval(store.db, USER_ID, { job_id: JOB, company: 'Acme' })
  assert.equal(reply?.status, 500)
  assert.equal(reply?.body.code, 'duplicate_check_failed')
})
