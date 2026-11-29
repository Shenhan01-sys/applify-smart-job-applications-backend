import test from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import { FakeDb } from './helpers/fakeDb.ts'
import { approvalRoutes } from '../api/routes/approval.js'
import { buildApp, issueToken, makeExtensionTestDb, USER_ID, OTHER_USER_ID } from './extension-test-db.js'
import {
  DuplicateCheckError,
  duplicateApplicationMessage,
  findSubmittedDuplicate,
  formatIndonesianDate,
  normalizeCompanyName,
} from '../services/duplicate-application-guard.js'

/**
 * Penjaga lamaran ganda: satu pengguna tidak mengirim dua kali ke lowongan atau perusahaan yang sama.
 * Dipasang di `authorize-submit` ekstensi dan `POST /api/approvals/:id/approve`.
 */

// ---- normalizeCompanyName --------------------------------------------------------------------------------

test('normalizeCompanyName: contoh dari audit menjadi sama', () => {
  assert.equal(normalizeCompanyName('GoTo Group'), normalizeCompanyName('GoToGroup'))
  assert.equal(normalizeCompanyName('GoTo Group'), 'goto')
  assert.equal(normalizeCompanyName('Amar Bank'), 'amarbank')
  assert.equal(normalizeCompanyName('Amar Bank'), normalizeCompanyName('AmarBank'))
  assert.equal(normalizeCompanyName('Cermati.com'), 'cermati')
  assert.equal(normalizeCompanyName('Cermati.com'), normalizeCompanyName('Cermati'))
})

test('normalizeCompanyName: kata badan usaha, career, domain, aksen, dan tanda baca dibuang', () => {
  assert.equal(normalizeCompanyName('PT Bank Jago Tbk.'), 'bankjago')
  assert.equal(normalizeCompanyName('PT. Bank Jago, Tbk'), 'bankjago')
  assert.equal(normalizeCompanyName('Acme Inc.'), 'acme')
  assert.equal(normalizeCompanyName('Acme Ltd'), 'acme')
  assert.equal(normalizeCompanyName('Shopee Careers'), 'shopee')
  assert.equal(normalizeCompanyName('Shopee Career'), 'shopee')
  assert.equal(normalizeCompanyName('ShopeeCareers'), 'shopee')
  assert.equal(normalizeCompanyName('Kita.id'), 'kita')
  assert.equal(normalizeCompanyName('Kita.co.id'), 'kita')
  assert.equal(normalizeCompanyName('Société Générale'), 'societegenerale')
  assert.equal(normalizeCompanyName('  GOTO   group '), 'goto')
})

test('normalizeCompanyName: perusahaan berbeda tetap berbeda, termasuk nama yang memuat kata buangan di dalamnya', () => {
  assert.notEqual(normalizeCompanyName('Amar Bank'), normalizeCompanyName('Bank Jago'))
  assert.notEqual(normalizeCompanyName('GoTo'), normalizeCompanyName('Gojek'))
  assert.equal(normalizeCompanyName('Zinc'), 'zinc')
  assert.equal(normalizeCompanyName('Ptolemy'), 'ptolemy')
  assert.equal(normalizeCompanyName('Incubator'), 'incubator')
  assert.equal(normalizeCompanyName('Groupon'), 'groupon')
  assert.equal(normalizeCompanyName('Careerbuilder'), 'careerbuilder')
})

test('normalizeCompanyName: nama yang habis dibuang memakai bentuk tersambung; bukan string menghasilkan kosong', () => {
  assert.equal(normalizeCompanyName('Group'), 'group')
  assert.equal(normalizeCompanyName('PT'), 'pt')
  assert.equal(normalizeCompanyName(''), '')
  assert.equal(normalizeCompanyName('   '), '')
  assert.equal(normalizeCompanyName(null), '')
  assert.equal(normalizeCompanyName(undefined), '')
  assert.equal(normalizeCompanyName(42), '')
})

// ---- tanggal dan pesan -----------------------------------------------------------------------------------

test('formatIndonesianDate: tanggal WIB berbahasa Indonesia; tidak terbaca = kosong', () => {
  assert.equal(formatIndonesianDate('2026-11-28T10:00:00Z'), '28 November 2026')
  // 20:00 UTC = 03:00 WIB hari berikutnya
  assert.equal(formatIndonesianDate('2026-11-28T20:00:00Z'), '29 November 2026')
  assert.equal(formatIndonesianDate('2026-01-05T00:00:00Z'), '5 Januari 2026')
  assert.equal(formatIndonesianDate(null), '')
  assert.equal(formatIndonesianDate('bukan tanggal'), '')
})

test('duplicateApplicationMessage: kalimat Indonesia sesuai spesifikasi', () => {
  const match = { kind: 'same_company', applicationId: 'a', jobId: 'j', company: 'GoTo', submittedAt: '2026-11-28T10:00:00Z' } as const
  assert.equal(
    duplicateApplicationMessage(match, 'GoTo Group'),
    'Kamu sudah mengirim lamaran ke GoTo Group pada 28 November 2026. Lamaran tidak dikirim lagi agar tidak dobel.'
  )
  assert.equal(
    duplicateApplicationMessage(match, ''),
    'Kamu sudah mengirim lamaran ke GoTo pada 28 November 2026. Lamaran tidak dikirim lagi agar tidak dobel.'
  )
  assert.equal(
    duplicateApplicationMessage({ ...match, submittedAt: null }, 'GoTo'),
    'Kamu sudah mengirim lamaran ke GoTo sebelumnya. Lamaran tidak dikirim lagi agar tidak dobel.'
  )
})

// ---- findSubmittedDuplicate ------------------------------------------------------------------------------

function guardDb() {
  return makeExtensionTestDb({
    jobs: [
      { id: 'job-a', company: 'GoTo Group' },
      { id: 'job-b', company: 'Amar Bank' },
      { id: 'job-c', company: 'Cermati.com' },
    ],
    ai_applications: [
      { id: 'app-a', user_id: USER_ID, job_id: 'job-a', status: 'submitted', submitted_at: '2026-11-20T03:00:00Z', updated_at: '2026-11-20T03:00:00Z' },
      { id: 'app-b', user_id: USER_ID, job_id: 'job-b', status: 'draft', updated_at: '2026-11-21T03:00:00Z' },
      { id: 'app-c', user_id: USER_ID, job_id: 'job-c', status: 'responded', submitted_at: '2026-11-10T03:00:00Z', updated_at: '2026-11-22T03:00:00Z' },
      { id: 'app-o', user_id: OTHER_USER_ID, job_id: 'job-b', status: 'submitted', submitted_at: '2026-11-19T03:00:00Z', updated_at: '2026-11-19T03:00:00Z' },
    ],
  })
}

test('findSubmittedDuplicate: lowongan sama yang sudah terkirim = same_job', async () => {
  const { db } = guardDb()
  const m = await findSubmittedDuplicate(db, USER_ID, { jobId: 'job-a', company: 'Perusahaan Lain' })
  assert.equal(m?.kind, 'same_job')
  assert.equal(m?.applicationId, 'app-a')
  assert.equal(m?.submittedAt, '2026-11-20T03:00:00Z')
})

test('findSubmittedDuplicate: lowongan lain di perusahaan yang sama (nama berbeda penulisan) = same_company', async () => {
  const { db } = guardDb()
  const m = await findSubmittedDuplicate(db, USER_ID, { jobId: 'job-z', company: 'GoToGroup' })
  assert.equal(m?.kind, 'same_company')
  assert.equal(m?.applicationId, 'app-a')
  assert.equal(m?.company, 'GoTo Group')
  const cermati = await findSubmittedDuplicate(db, USER_ID, { jobId: 'job-z', company: 'Cermati' })
  assert.equal(cermati?.kind, 'same_company')
  assert.equal(cermati?.applicationId, 'app-c', 'status responded berarti sudah terkirim')
})

test('findSubmittedDuplicate: draf tidak dihitung, perusahaan lain lolos, pengguna lain tidak dihitung', async () => {
  const { db } = guardDb()
  assert.equal(await findSubmittedDuplicate(db, USER_ID, { jobId: 'job-b', company: 'Amar Bank' }), null, 'app-b masih draf')
  assert.equal(await findSubmittedDuplicate(db, USER_ID, { jobId: 'job-new', company: 'Tokopedia' }), null)
  // app-o milik pengguna lain ke job-b, tidak boleh memblokir pengguna ini.
  assert.equal(await findSubmittedDuplicate(db, USER_ID, { jobId: 'job-b', company: 'Amar Bank' }), null)
})

test('findSubmittedDuplicate: baris milik persetujuan yang diperiksa dikecualikan', async () => {
  const { db } = guardDb()
  assert.equal(await findSubmittedDuplicate(db, USER_ID, { jobId: 'job-a', company: 'GoTo Group', excludeApplicationId: 'app-a' }), null)
})

test('findSubmittedDuplicate: closed hanya dihitung bila punya submitted_at', async () => {
  const { db, tables } = guardDb()
  tables.jobs.push({ id: 'job-d', company: 'Bukalapak' }, { id: 'job-e', company: 'Tokopedia' })
  tables.ai_applications.push(
    { id: 'app-d', user_id: USER_ID, job_id: 'job-d', status: 'closed', submitted_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-02T00:00:00Z' },
    { id: 'app-e', user_id: USER_ID, job_id: 'job-e', status: 'closed', submitted_at: null, updated_at: '2026-11-02T00:00:00Z' }
  )
  assert.equal((await findSubmittedDuplicate(db, USER_ID, { jobId: 'x', company: 'Bukalapak' }))?.applicationId, 'app-d')
  assert.equal(await findSubmittedDuplicate(db, USER_ID, { jobId: 'x', company: 'Tokopedia' }), null)
})

test('findSubmittedDuplicate: nama perusahaan kosong tidak pernah cocok dengan perusahaan lain', async () => {
  const { db, tables } = guardDb()
  tables.jobs.push({ id: 'job-n', company: '' })
  tables.ai_applications.push({ id: 'app-n', user_id: USER_ID, job_id: 'job-n', status: 'submitted', submitted_at: '2026-11-23T00:00:00Z', updated_at: '2026-11-23T00:00:00Z' })
  assert.equal(await findSubmittedDuplicate(db, USER_ID, { jobId: 'job-x', company: '' }), null)
  assert.equal(await findSubmittedDuplicate(db, USER_ID, { jobId: 'job-x', company: null }), null)
})

test('findSubmittedDuplicate: galat database dilempar sebagai DuplicateCheckError (fail closed)', async () => {
  const { db } = makeExtensionTestDb({}, { failTables: { ai_applications: { code: 'XX000', message: 'boom' } } })
  await assert.rejects(() => findSubmittedDuplicate(db, USER_ID, { jobId: 'j', company: 'Acme' }), DuplicateCheckError)
  const second = makeExtensionTestDb(
    { ai_applications: [{ id: 'a', user_id: USER_ID, job_id: 'j1', status: 'submitted', updated_at: '2026-11-01T00:00:00Z' }] },
    { failTables: { jobs: { code: 'XX000', message: 'boom' } } }
  )
  await assert.rejects(() => findSubmittedDuplicate(second.db, USER_ID, { jobId: 'j2', company: 'Acme' }), DuplicateCheckError)
})

// ---- authorize-submit ------------------------------------------------------------------------------------

const NOW = new Date('2026-11-23T12:00:00Z')
const FUTURE = '2026-11-24T12:00:00Z'
const APPROVAL = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1'
const PAGE_URL = 'https://www.kalibrr.com/c/acme/jobs/1/apply'

async function authorizeSetup(extra: Partial<Record<string, any[]>> = {}) {
  const store = makeExtensionTestDb({
    approval_requests: [
      { id: APPROVAL, user_id: USER_ID, job_id: 'job-1', application_id: 'app-1', status: 'approved', expires_at: FUTURE, job_title: 'Backend', company: 'Acme' },
    ],
    jobs: [
      { id: 'job-1', platform_source: 'kalibrr', title: 'Backend Engineer', company: 'Acme', external_url: 'https://www.kalibrr.com/c/acme/jobs/1' },
      { id: 'job-2', platform_source: 'kalibrr', title: 'Data Engineer', company: 'Acme Inc.', external_url: 'https://www.kalibrr.com/c/acme/jobs/2' },
      { id: 'job-3', platform_source: 'kalibrr', title: 'Designer', company: 'Beta Corp', external_url: 'https://www.kalibrr.com/c/beta/jobs/3' },
    ],
    ai_applications: [{ id: 'app-1', user_id: USER_ID, job_id: 'job-1', status: 'draft' }],
    subscriptions: [{ user_id: USER_ID, ai_model_tier: 'free' }],
    ...extra,
  })
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, now: () => NOW.getTime() })
  const token = await issueToken(app)
  const authorize = () =>
    app.inject({
      method: 'POST',
      url: '/api/extension/authorize-submit',
      headers: { authorization: `Bearer ${token}` },
      payload: { approvalId: APPROVAL, jobId: 'job-1', pageUrl: PAGE_URL, missingRequiredCount: 0 },
    })
  return { store, authorize }
}

test('authorize-submit: lowongan yang sama sudah terkirim di baris lain = 409 already_applied tanpa klaim', async () => {
  const { store, authorize } = await authorizeSetup({
    ai_applications: [
      { id: 'app-1', user_id: USER_ID, job_id: 'job-1', status: 'draft' },
      { id: 'app-old', user_id: USER_ID, job_id: 'job-1', status: 'submitted', submitted_at: '2026-11-20T03:00:00Z', updated_at: '2026-11-20T03:00:00Z' },
    ],
  })
  const res = await authorize()
  assert.equal(res.statusCode, 409)
  assert.equal(res.json().code, 'already_applied')
  assert.equal(
    res.json().error,
    'Kamu sudah mengirim lamaran ke Acme pada 20 November 2026. Lamaran tidak dikirim lagi agar tidak dobel.'
  )
  assert.equal(store.tables.approval_submit_claims.length, 0, 'penolakan terjadi sebelum klaim diambil')
})

test('authorize-submit: perusahaan yang sama pada lowongan lain (nama beda penulisan) = 409 already_applied', async () => {
  const { store, authorize } = await authorizeSetup({
    ai_applications: [
      { id: 'app-1', user_id: USER_ID, job_id: 'job-1', status: 'draft' },
      { id: 'app-old', user_id: USER_ID, job_id: 'job-2', status: 'follow_up', submitted_at: '2026-11-18T03:00:00Z', updated_at: '2026-11-22T03:00:00Z' },
    ],
  })
  const res = await authorize()
  assert.equal(res.statusCode, 409)
  assert.equal(res.json().code, 'already_applied')
  assert.match(res.json().error, /^Kamu sudah mengirim lamaran ke Acme pada 18 November 2026\./)
  assert.equal(store.tables.approval_submit_claims.length, 0)
})

test('authorize-submit: lamaran terkirim ke perusahaan lain tidak memblokir, klaim diambil', async () => {
  const { store, authorize } = await authorizeSetup({
    ai_applications: [
      { id: 'app-1', user_id: USER_ID, job_id: 'job-1', status: 'draft' },
      { id: 'app-old', user_id: USER_ID, job_id: 'job-3', status: 'submitted', submitted_at: '2026-11-20T03:00:00Z', updated_at: '2026-11-20T03:00:00Z' },
    ],
  })
  const res = await authorize()
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().authorized, true)
  assert.equal(store.tables.approval_submit_claims.length, 1)
})

test('authorize-submit: lamaran perusahaan yang sama tetapi masih draf, atau milik pengguna lain, tidak memblokir', async () => {
  const { authorize } = await authorizeSetup({
    ai_applications: [
      { id: 'app-1', user_id: USER_ID, job_id: 'job-1', status: 'draft' },
      { id: 'app-draft', user_id: USER_ID, job_id: 'job-2', status: 'ready', updated_at: '2026-11-20T03:00:00Z' },
      { id: 'app-other', user_id: OTHER_USER_ID, job_id: 'job-2', status: 'submitted', submitted_at: '2026-11-20T03:00:00Z', updated_at: '2026-11-20T03:00:00Z' },
    ],
  })
  assert.equal((await authorize()).statusCode, 200)
})

test('authorize-submit: baris ai_applications milik persetujuan ini sendiri tidak dihitung ganda', async () => {
  const { authorize } = await authorizeSetup({
    ai_applications: [{ id: 'app-1', user_id: USER_ID, job_id: 'job-1', status: 'submitted', submitted_at: '2026-11-20T03:00:00Z', updated_at: '2026-11-20T03:00:00Z' }],
  })
  assert.equal((await authorize()).statusCode, 200)
})

test('authorize-submit: galat membaca ai_applications menolak kirim (500 duplicate_check_failed), tanpa klaim', async () => {
  const store = makeExtensionTestDb(
    {
      approval_requests: [{ id: APPROVAL, user_id: USER_ID, job_id: 'job-1', application_id: 'app-1', status: 'approved', expires_at: FUTURE, company: 'Acme' }],
      jobs: [{ id: 'job-1', platform_source: 'kalibrr', title: 'Backend', company: 'Acme', external_url: 'https://www.kalibrr.com/c/acme/jobs/1' }],
      subscriptions: [{ user_id: USER_ID, ai_model_tier: 'free' }],
    },
    { failTables: { ai_applications: { code: 'XX000', message: 'deadlock detected host=db.internal' } } }
  )
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, now: () => NOW.getTime() })
  const token = await issueToken(app)
  const res = await app.inject({
    method: 'POST',
    url: '/api/extension/authorize-submit',
    headers: { authorization: `Bearer ${token}` },
    payload: { approvalId: APPROVAL, jobId: 'job-1', pageUrl: PAGE_URL, missingRequiredCount: 0 },
  })
  assert.equal(res.statusCode, 500)
  assert.equal(res.json().code, 'duplicate_check_failed')
  assert.ok(!/deadlock|db\.internal/.test(res.body), 'teks galat database tidak boleh sampai ke klien')
  assert.equal(store.tables.approval_submit_claims.length, 0)
})

// ---- POST /api/approvals/:id/approve ---------------------------------------------------------------------

const A_USER = '11111111-1111-4111-8111-111111111111'
const A_JOB = '22222222-2222-4222-8222-222222222222'
const A_JOB_OLD = '22222222-2222-4222-8222-222222222223'
const A_APP = '33333333-3333-4333-8333-333333333333'
const A_APP_OLD = '33333333-3333-4333-8333-333333333334'
const A_APPROVAL = '44444444-4444-4444-8444-444444444444'
const A_FUTURE = new Date(Date.now() + 3_600_000).toISOString()

async function approveWith(oldCompany: string, oldStatus: string, jobPlatform = 'greenhouse') {
  const db = new FakeDb({
    jobs: [
      { id: A_JOB, title: 'Backend Engineer', company: 'GoTo Group', platform_source: jobPlatform, external_url: 'https://boards.greenhouse.io/goto/jobs/1', description: 'Apply' },
      { id: A_JOB_OLD, title: 'Data Engineer', company: oldCompany, platform_source: 'greenhouse', external_url: 'https://boards.greenhouse.io/x/jobs/2', description: 'Apply' },
    ],
    ai_applications: [
      { id: A_APP, user_id: A_USER, job_id: A_JOB, status: 'ready', cover_letter: 'Surat' },
      { id: A_APP_OLD, user_id: A_USER, job_id: A_JOB_OLD, status: oldStatus, submitted_at: '2026-11-15T03:00:00Z', updated_at: '2026-11-15T03:00:00Z' },
    ],
    approval_requests: [
      {
        id: A_APPROVAL, user_id: A_USER, job_id: A_JOB, application_id: A_APP, job_title: 'Backend Engineer',
        company: 'GoTo Group', platform: jobPlatform, cover_letter: 'Surat', status: 'pending', expires_at: A_FUTURE,
      },
    ],
  })
  const queued: string[] = []
  const queue = {
    async addApprovedApplyJob() { queued.push('worker'); return { id: 'q-w' } },
    async addApprovedExtensionApplyJob() { queued.push('extension'); return { id: 'q-e' } },
  }
  const app = Fastify()
  app.addHook('preHandler', async (req: any) => { req.user = { id: A_USER } })
  await app.register(approvalRoutes, { prefix: '/api/approvals', db: db as any, queue: queue as any, guard: { checkActionRateLimit: async () => {} } })
  const res = await app.inject({ method: 'POST', url: `/api/approvals/${A_APPROVAL}/approve`, payload: {} })
  await app.close()
  return { res, db, queued }
}

test('approve: perusahaan yang sama sudah dilamar = 409 already_applied, persetujuan tetap pending dan tidak diantrekan', async () => {
  const { res, db, queued } = await approveWith('GoToGroup', 'submitted')
  assert.equal(res.statusCode, 409)
  assert.equal(res.json().code, 'already_applied')
  assert.match(res.json().error, /^Kamu sudah mengirim lamaran ke GoTo Group pada 15 November 2026\. Lamaran tidak dikirim lagi agar tidak dobel\.$/)
  assert.equal(db.rows('approval_requests')[0].status, 'pending')
  assert.deepEqual(queued, [])
})

test('approve: perusahaan lain atau lamaran lama masih draf = disetujui dan diantrekan seperti biasa', async () => {
  const other = await approveWith('Amar Bank', 'submitted')
  assert.equal(other.res.statusCode, 200)
  assert.deepEqual(other.queued, ['worker'])
  assert.equal(other.db.rows('approval_requests')[0].status, 'approved')

  const draft = await approveWith('GoToGroup', 'draft')
  assert.equal(draft.res.statusCode, 200)
  assert.deepEqual(draft.queued, ['worker'])
})
