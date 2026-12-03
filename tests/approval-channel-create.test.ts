import { test } from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import { approvalRoutes } from '../api/routes/approval.js'
import { FakeDb } from './helpers/fakeDb.js'
import {
  approvalChannelColumn,
  approvalDispatchTarget,
  classifyJobChannel,
  decideApprovalDispatch,
} from '../services/apply-channel.js'

/**
 * BL-018 (kambuh 3 Desember 2026): persetujuan Dealls tercatat apply_channel = 'worker' padahal modal menulis
 * "Portal · Butuh Ekstensi". Sebab: kolom approval_requests.apply_channel bernilai bawaan 'worker' (NOT NULL), POST
 * /api/approvals tidak menulisnya, dan kanal baru diputuskan saat Setujui. Baris pending portal login karena itu selalu
 * tampak 'worker'. Sekarang kanal diputuskan sejak dibuat, dengan fungsi yang sama dengan Setujui.
 *
 * Bentuk baris asli: persetujuan cac42502 (status pending, platform dealls, apply_channel worker) dan lowongannya
 * 32f715e9 (platform_source dealls, source_type portal, external_url di dealls.com).
 */
const U1 = '11111111-1111-4111-8111-111111111111'
const JOB_ARTRA = '32f715e9-4878-4dcf-89f0-f56b809313b0'
const APPROVAL_ARTRA = 'cac42502-6124-4747-bb20-87257a9cfbf0'

const ARTRA_JOB = {
  id: JOB_ARTRA,
  title: 'QA Engineer [Internship for maternity leave]',
  company: 'PT Artra Intra Teknologi',
  platform_source: 'dealls',
  external_url: 'https://dealls.com/loker/qa-engineer-internship-for-maternity~pt-artra-intra-teknologi',
  source_type: 'portal',
  visibility: 'public',
  description: 'QA Engineer [Internship for maternity leave] — PT Artra Intra Teknologi',
}

const GREENHOUSE_JOB = {
  id: '22222222-2222-4222-8222-222222222222',
  title: 'Backend Engineer',
  company: 'PT Uji',
  platform_source: 'greenhouse',
  external_url: 'https://boards.greenhouse.io/acme/jobs/1',
  visibility: 'public',
}

async function buildApp(db: FakeDb, queued: string[] = []) {
  const app = Fastify({ logger: false })
  app.addHook('preHandler', async (req: any) => {
    req.user = { id: U1, email: 'hans@example.id' }
  })
  const queue: any = {
    addApprovedApplyJob: async (_u: string, id: string) => (queued.push(`worker:${id}`), { id: `q-w-${id}` }),
    addApprovedExtensionApplyJob: async (_u: string, id: string) => (queued.push(`extension:${id}`), { id: `q-e-${id}` }),
  }
  await app.register(approvalRoutes, { prefix: '/api/approvals', db, queue, guard: { checkActionRateLimit: async () => {} } })
  return app
}

const create = (app: any, job: typeof ARTRA_JOB | typeof GREENHOUSE_JOB, platform: string) =>
  app.inject({
    method: 'POST',
    url: '/api/approvals',
    payload: {
      job_id: job.id,
      job_title: job.title,
      company: job.company,
      platform,
      cover_letter: 'Surat lengkap.',
      answers: [{ question: 'Nama lengkap', answer: 'Hans Gunawan', confidence: 0.9, needs_review: false, source: 'rule' }],
    },
  })

test('bentuk baris Artra: label "Portal · Butuh Ekstensi" dan target eksekusi "extension" berasal dari satu klasifikasi', () => {
  const c = classifyJobChannel(ARTRA_JOB as any)
  assert.equal(c.channel, 'auth_portal')
  assert.equal(c.extensionSupported, true)
  assert.equal(c.manualOnly, false)
  assert.equal(approvalDispatchTarget(c), 'extension')
  assert.equal(approvalChannelColumn(approvalDispatchTarget(c)), 'extension')
})

test('approvalChannelColumn: hanya worker dan extension yang boleh masuk kolom (CHECK); email_direct dan manual tidak ditulis', () => {
  assert.equal(approvalChannelColumn('worker'), 'worker')
  assert.equal(approvalChannelColumn('extension'), 'extension')
  assert.equal(approvalChannelColumn('email_direct'), null)
  assert.equal(approvalChannelColumn('manual'), null)
})

test('POST /api/approvals: persetujuan Dealls Artra langsung dibuat dengan apply_channel = extension (bukan bawaan worker)', async () => {
  const db = new FakeDb({ jobs: [ARTRA_JOB], approval_requests: [], profiles: [], user_automation_settings: [] })
  const app = await buildApp(db)
  const res = await create(app, ARTRA_JOB, 'dealls')
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().status, 'pending')
  assert.equal(res.json().apply_channel, 'extension')
  assert.equal(db.tables.approval_requests[0].apply_channel, 'extension')
  await app.close()
})

test('POST /api/approvals: ATS publik (Greenhouse) tidak menulis kanal, jadi tetap nilai bawaan worker', async () => {
  const db = new FakeDb({ jobs: [GREENHOUSE_JOB], approval_requests: [], profiles: [], user_automation_settings: [] })
  const app = await buildApp(db)
  const res = await create(app, GREENHOUSE_JOB, 'greenhouse')
  assert.equal(res.statusCode, 200)
  const insert = db.writes.find((w) => w.table === 'approval_requests' && w.op === 'insert')!
  assert.equal('apply_channel' in insert.payload, false, 'worker adalah nilai bawaan kolom, tidak perlu ditulis')
  await app.close()
})

test('POST /api/approvals: kolom apply_channel belum ada di database lama, pembuatan tetap berhasil tanpa kolom itu', async () => {
  class OldSchemaDb extends FakeDb {
    from(table: string) {
      const q: any = super.from(table)
      if (table !== 'approval_requests') return q
      const insert = q.insert.bind(q)
      q.insert = (payload: any) => {
        if (payload && 'apply_channel' in payload) {
          const failing: any = { select: () => Promise.resolve({ data: null, error: { code: '42703', message: 'column "apply_channel" of relation "approval_requests" does not exist' } }) }
          return failing
        }
        return insert(payload)
      }
      return q
    }
  }
  const db = new OldSchemaDb({ jobs: [ARTRA_JOB], approval_requests: [], profiles: [], user_automation_settings: [] })
  const app = await buildApp(db)
  const res = await create(app, ARTRA_JOB, 'dealls')
  assert.equal(res.statusCode, 200)
  assert.equal(db.tables.approval_requests.length, 1)
  await app.close()
})

test('decideApprovalDispatch: fungsi yang sama untuk dibuat dan disetujui memberi target yang sama untuk portal, ATS, email, dan LinkedIn', async () => {
  const jobs = [
    { job: ARTRA_JOB, want: 'extension' },
    { job: { ...ARTRA_JOB, id: 'a1', platform_source: 'jobstreet', external_url: 'https://id.jobstreet.com/id/job/95902222' }, want: 'extension' },
    { job: { ...ARTRA_JOB, id: 'a2', platform_source: 'glints', external_url: 'https://glints.com/id/opportunities/jobs/x/123' }, want: 'extension' },
    { job: GREENHOUSE_JOB, want: 'worker' },
    { job: { ...ARTRA_JOB, id: 'a3', platform_source: 'linkedin', external_url: 'https://www.linkedin.com/jobs/view/1' }, want: 'manual' },
    { job: { ...ARTRA_JOB, id: 'a4', platform_source: 'web', external_url: null, description: 'Kirim CV ke hrd@artra.example.id' }, want: 'email_direct' },
  ]
  for (const { job, want } of jobs) {
    const db = new FakeDb({ jobs: [job], application_logs: [] })
    assert.equal(await decideApprovalDispatch(db as any, U1, job.id), want, `${job.platform_source}`)
  }
  // lowongan tidak ditemukan atau galat baca: cadangan worker, sama seperti perilaku Setujui sebelumnya
  assert.equal(await decideApprovalDispatch(new FakeDb({ jobs: [] }) as any, U1, 'tidak-ada'), 'worker')
  const broken = new FakeDb({ jobs: [ARTRA_JOB] })
  broken.failOn('jobs', 'select', 'boom')
  assert.equal(await decideApprovalDispatch(broken as any, U1, JOB_ARTRA), 'worker')
})

test('Setujui: baris pending Artra bernilai bawaan worker (data lama) diubah ke extension dan diantrekan ke ekstensi', async () => {
  const db = new FakeDb({
    jobs: [ARTRA_JOB],
    application_logs: [],
    approval_requests: [{
      id: APPROVAL_ARTRA, user_id: U1, job_id: JOB_ARTRA, application_id: null, job_title: ARTRA_JOB.title, company: ARTRA_JOB.company,
      platform: 'dealls', status: 'pending', apply_channel: 'worker', expires_at: new Date(Date.now() + 3_600_000).toISOString(), answers: [],
    }],
  })
  const queued: string[] = []
  const app = await buildApp(db, queued)
  const res = await app.inject({ method: 'POST', url: `/api/approvals/${APPROVAL_ARTRA}/approve`, payload: {} })
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().apply_channel, 'extension')
  assert.deepEqual(queued, [`extension:${APPROVAL_ARTRA}`])
  assert.equal(db.tables.approval_requests[0].apply_channel, 'extension')
  await app.close()
})

test('Setujui: baris dibuat sebagai extension tetapi lowongannya kini email langsung, kanal dikembalikan ke worker dan tidak diantrekan', async () => {
  const emailJob = { ...ARTRA_JOB, id: 'a9', platform_source: 'web', external_url: null, description: 'Kirim CV ke hrd@artra.example.id' }
  const db = new FakeDb({
    jobs: [emailJob],
    application_logs: [],
    approval_requests: [{
      id: APPROVAL_ARTRA, user_id: U1, job_id: 'a9', application_id: null, job_title: emailJob.title, company: emailJob.company,
      platform: 'web', status: 'pending', apply_channel: 'extension', expires_at: new Date(Date.now() + 3_600_000).toISOString(), answers: [],
    }],
  })
  const queued: string[] = []
  const app = await buildApp(db, queued)
  const res = await app.inject({ method: 'POST', url: `/api/approvals/${APPROVAL_ARTRA}/approve`, payload: {} })
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().apply_channel, 'email_direct')
  assert.deepEqual(queued, [])
  assert.equal(db.tables.approval_requests[0].apply_channel, 'worker')
  await app.close()
})
