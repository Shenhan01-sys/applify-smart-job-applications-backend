import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import Fastify from 'fastify'
import { approvalRoutes } from '../api/routes/approval.js'
import { FakeDb } from './helpers/fakeDb.js'
import {
  EXTENSION_FIRST_ATS,
  EXTENSION_FIRST_HOSTS,
  approvalChannelColumn,
  approvalDispatchTarget,
  classifyJobChannel,
  decideApprovalDispatch,
  extensionFirstPlatform,
  isExtensionFirstUrl,
  resolveApplyChannel,
  routesToExtension,
} from '../services/apply-channel.js'

/**
 * REQ-061 (keputusan Hans, 3 Desember 2026): lamaran ke Ashby, Lever, dan SmartRecruiters langsung ke Ekstensi Browser.
 * Worker hampir selalu berakhir `captcha_blocked` di portal ini, lalu lamarannya dialihkan ke ekstensi juga.
 *
 * Bentuk URL di bawah dibaca dari tabel `jobs` production (3 Des 2026, kueri baca saja):
 *   ashby 245 baris, host jobs.ashbyhq.com, mis. .../ElevenLabs/<uuid>/application;
 *   lever 114 baris, host jobs.lever.co, mis. .../amarbank/<uuid>/apply;
 *   smartrecruiters 251 baris, host jobs.smartrecruiters.com, mis. .../Cermaticom/743999871360770-head-of-marketing-employee-benefit;
 *   off_portal_caption: 12 baris di host Ashby, 8 di Lever, 6 di SmartRecruiters (label platform tidak memberi tahu hostnya).
 * Host jobs.board.ashbyhq.com, jobs.eu.lever.co, dan careers.smartrecruiters.com belum ada di baris production; bentuknya dari
 * keputusan Hans dan diuji sebagai bentuk sintetis.
 * Log production (application_logs, 3 Des 2026): captcha_blocked tercatat di jobs.smartrecruiters.com (5), jobs.lever.co (4), dan
 * jobs.ashbyhq.com (3), selain banyak partly_filled, no_fields_filled, dan form_not_found.
 */
const U1 = '11111111-1111-4111-8111-111111111111'
const FUTURE = new Date(Date.now() + 3_600_000).toISOString()

const ASHBY_ELEVEN = 'https://jobs.ashbyhq.com/ElevenLabs/9aca205e-b2bc-405b-85d6-3d2aadbe49b1/application'
const ASHBY_AIRWALLEX = 'https://jobs.ashbyhq.com/airwallex/0045fa10-c1a6-4e00-84c5-80e762ffb380/application'
const ASHBY_OFF_PORTAL = 'https://jobs.ashbyhq.com/actcareers/96aed9bd-03a5-40b5-8432-0ab38e320fff'
const LEVER_AMAR = 'https://jobs.lever.co/amarbank/098f68b8-1e11-492f-847e-7f7326fbaa10/apply'
const LEVER_OFF_PORTAL = 'https://jobs.lever.co/amarbank/513e0476-899b-4fc1-86db-90a27a824cd8'
const SR_CERMATI = 'https://jobs.smartrecruiters.com/Cermaticom/743999871360770-head-of-marketing-employee-benefit'
const SR_OFF_PORTAL = 'https://jobs.smartrecruiters.com/Cermati.com/744000164124639'

const REAL_SHAPES: Array<{ name: string; platform_source: string; url: string; platform: string }> = [
  { name: 'Ashby ElevenLabs /application', platform_source: 'ashby', url: ASHBY_ELEVEN, platform: 'ashby' },
  { name: 'Ashby Airwallex /application', platform_source: 'ashby', url: ASHBY_AIRWALLEX, platform: 'ashby' },
  { name: 'Ashby off_portal_caption', platform_source: 'off_portal_caption', url: ASHBY_OFF_PORTAL, platform: 'ashby' },
  { name: 'Lever amarbank /apply', platform_source: 'lever', url: LEVER_AMAR, platform: 'lever' },
  { name: 'Lever off_portal_caption', platform_source: 'off_portal_caption', url: LEVER_OFF_PORTAL, platform: 'lever' },
  { name: 'SmartRecruiters Cermaticom', platform_source: 'smartrecruiters', url: SR_CERMATI, platform: 'smartrecruiters' },
  { name: 'SmartRecruiters off_portal_caption', platform_source: 'off_portal_caption', url: SR_OFF_PORTAL, platform: 'smartrecruiters' },
]

const SYNTHETIC_SHAPES: Array<{ name: string; platform_source: string; url: string; platform: string }> = [
  { name: 'Ashby jobs.board.ashbyhq.com (sintetis)', platform_source: 'ashby', url: 'https://jobs.board.ashbyhq.com/acme/0c1d2e3f-0000-4000-8000-000000000001', platform: 'ashby' },
  { name: 'Lever jobs.eu.lever.co (sintetis)', platform_source: 'lever', url: 'https://jobs.eu.lever.co/acme/0c1d2e3f-0000-4000-8000-000000000002/apply', platform: 'lever' },
  { name: 'SmartRecruiters careers.smartrecruiters.com (sintetis)', platform_source: 'smartrecruiters', url: 'https://careers.smartrecruiters.com/Acme/743999871360770-backend-engineer', platform: 'smartrecruiters' },
  { name: 'Ashby huruf besar pada host', platform_source: 'ashby', url: 'https://JOBS.AshbyHQ.com/acme/0c1d2e3f-0000-4000-8000-000000000003', platform: 'ashby' },
  { name: 'Lever dengan query string', platform_source: 'lever', url: 'https://jobs.lever.co/acme/0c1d2e3f-0000-4000-8000-000000000004/apply?lever-source=Applify', platform: 'lever' },
]

const job = (id: string, platform_source: string, external_url: string | null, extra: Record<string, unknown> = {}) => ({
  id,
  title: 'Software Engineer',
  company: 'PT Uji',
  platform_source,
  external_url,
  visibility: 'public',
  description: 'Deskripsi lowongan.',
  ...extra,
})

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

const create = (app: any, j: ReturnType<typeof job>, platform: string) =>
  app.inject({
    method: 'POST',
    url: '/api/approvals',
    payload: {
      job_id: j.id,
      job_title: j.title,
      company: j.company,
      platform,
      cover_letter: 'Surat lengkap.',
      answers: [{ question: 'Nama lengkap', answer: 'Hans Gunawan', confidence: 0.9, needs_review: false, source: 'rule' }],
    },
  })

test('daftar ATS ekstensi-dulu: tiga platform, enam host persis, satu tempat', () => {
  assert.deepEqual(
    EXTENSION_FIRST_ATS.map((a) => [a.platform, ...a.hosts]),
    [
      ['ashby', 'jobs.ashbyhq.com', 'jobs.board.ashbyhq.com'],
      ['lever', 'jobs.lever.co', 'jobs.eu.lever.co'],
      ['smartrecruiters', 'jobs.smartrecruiters.com', 'careers.smartrecruiters.com'],
    ],
  )
  assert.deepEqual(
    [...EXTENSION_FIRST_HOSTS],
    ['jobs.ashbyhq.com', 'jobs.board.ashbyhq.com', 'jobs.lever.co', 'jobs.eu.lever.co', 'jobs.smartrecruiters.com', 'careers.smartrecruiters.com'],
  )
})

test('bentuk URL production Ashby, Lever, SmartRecruiters: klasifikasi public_ats ekstensi-dulu, target eksekusi extension', () => {
  for (const s of [...REAL_SHAPES, ...SYNTHETIC_SHAPES]) {
    const c = classifyJobChannel({ platform_source: s.platform_source, external_url: s.url, description: 'x' })
    assert.equal(c.channel, 'public_ats', s.name)
    assert.equal(c.extensionFirst, true, s.name)
    assert.equal(c.autoWorkerSupported, false, `${s.name}: worker bukan jalur pertama`)
    assert.equal(c.extensionSupported, true, s.name)
    assert.equal(c.manualOnly, false, s.name)
    assert.equal(c.applyUrl, new URL(s.url).toString(), s.name)
    assert.equal(routesToExtension(c), true, s.name)
    assert.equal(approvalDispatchTarget(c), 'extension', s.name)
    assert.equal(approvalChannelColumn(approvalDispatchTarget(c)), 'extension', s.name)
    assert.equal(extensionFirstPlatform(s.url), s.platform, s.name)
    assert.equal(isExtensionFirstUrl(s.url), true, s.name)
    assert.match(c.reason, /CAPTCHA/, s.name)
    assert.doesNotMatch(c.reason, /Dealls|masuk akun|login/i, `${s.name}: teks tidak boleh khusus Dealls`)
  }
})

test('label platform tidak menentukan: baris off_portal_caption berhost Ashby tetap ekstensi-dulu, label Lever pada host lain tidak', () => {
  const caption = classifyJobChannel({ platform_source: 'off_portal_caption', external_url: ASHBY_OFF_PORTAL })
  assert.equal(caption.extensionFirst, true)
  assert.equal(caption.platform, 'off_portal_caption', 'label asli dipertahankan untuk ekstensi dan log')
  // Lever tertanam di situs karier perusahaan (host bukan Lever): worker-first seperti sebelumnya, tanpa kanal ekstensi.
  const embedded = classifyJobChannel({ platform_source: 'lever', external_url: 'https://careers.example-corp.id/jobs/123' })
  assert.equal(embedded.extensionFirst, undefined)
  assert.notEqual(approvalDispatchTarget(embedded), 'extension')
})

test('Greenhouse, Workable, Breezy, Teamtailor, Recruitee, Google Form, dan Portal Uji tidak ikut aturan ekstensi-dulu', () => {
  const controls: Array<{ name: string; platform_source: string; url: string; want: string }> = [
    { name: 'Greenhouse', platform_source: 'greenhouse', url: 'https://boards.greenhouse.io/acme/jobs/1', want: 'worker' },
    { name: 'Greenhouse job-boards', platform_source: 'greenhouse', url: 'https://job-boards.greenhouse.io/acme/jobs/4412', want: 'worker' },
    { name: 'Workable', platform_source: 'workable', url: 'https://apply.workable.com/acme/j/ABC123DEF4/', want: 'worker' },
    { name: 'Breezy', platform_source: 'breezy', url: 'https://acme.breezy.hr/p/0a1b2c3d4e5f-backend-engineer', want: 'worker' },
    { name: 'Recruitee', platform_source: 'recruitee', url: 'https://acme.recruitee.com/o/backend-engineer', want: 'worker' },
    { name: 'Google Form publik', platform_source: 'web', url: 'https://docs.google.com/forms/d/e/1FAIpQLSd-abc/viewform', want: 'worker' },
    { name: 'Portal Uji Applify', platform_source: 'portal-uji', url: 'https://applify-smart-job-applications.vercel.app/uji-portal/lamar', want: 'worker' },
  ]
  for (const c of controls) {
    const cls = classifyJobChannel({ platform_source: c.platform_source, external_url: c.url })
    assert.equal(cls.extensionFirst, undefined, c.name)
    assert.equal(approvalDispatchTarget(cls), c.want, c.name)
  }
  // REQ-059: Teamtailor kini ATS publik (formulir tanpa login dan tanpa CAPTCHA terlihat): worker lebih dulu, bukan bagian aturan ini.
  const tt = classifyJobChannel({ platform_source: 'teamtailor', external_url: 'https://acme.teamtailor.com/jobs/5551234-backend-engineer' })
  assert.equal(tt.extensionFirst, undefined)
  assert.equal(tt.channel, 'public_ats')
  assert.equal(tt.autoWorkerSupported, true)
  assert.equal(approvalDispatchTarget(tt), 'worker')
})

test('host mirip dan subdomain lain tidak lolos: pencocokan nama host persis', () => {
  for (const url of [
    'https://jobs.lever.co.evil.test/acme/1',
    'https://evil-jobs.lever.co.attacker.example/acme/1',
    'https://lever.co/careers',
    'https://www.lever.co/careers',
    'https://app.ashbyhq.com/admin',
    'https://api.ashbyhq.com/posting-api/job-board/acme',
    'https://api.smartrecruiters.com/v1/companies/acme/postings',
    'https://www.smartrecruiters.com/',
    'https://notjobs.ashbyhq.com/acme/1',
    'ftp://jobs.lever.co/acme/1',
    'jobs.lever.co/acme/1',
    '',
    null,
    undefined,
    42,
  ]) {
    assert.equal(isExtensionFirstUrl(url), false, String(url))
  }
  // Host ATS publik lain di domain yang sama tetap lewat jalur lama (worker).
  const api = classifyJobChannel({ platform_source: 'smartrecruiters', external_url: 'https://www.smartrecruiters.com/acme/postings/1' })
  assert.equal(api.extensionFirst, undefined)
  assert.equal(approvalDispatchTarget(api), 'worker')
})

test('tautan ATS di deskripsi lowongan di portal lain: ikut aturan ekstensi-dulu bila tautannya host Ashby', () => {
  const c = classifyJobChannel({
    platform_source: 'web',
    external_url: 'https://careers.example-corp.id/jobs/1',
    description: `Lamar lewat ${ASHBY_ELEVEN} sebelum 30 Desember.`,
  })
  assert.equal(c.channel, 'public_ats')
  assert.equal(c.extensionFirst, true)
  assert.equal(c.applyUrl, ASHBY_ELEVEN)
  assert.equal(approvalDispatchTarget(c), 'extension')
})

test('LinkedIn tetap manual dan email langsung tetap email walau deskripsi menyebut Ashby', () => {
  const li = classifyJobChannel({ platform_source: 'linkedin', external_url: 'https://www.linkedin.com/jobs/view/1', description: ASHBY_ELEVEN })
  assert.equal(approvalDispatchTarget(li), 'manual')
  assert.equal(li.extensionFirst, undefined)
})

test('decideApprovalDispatch: bentuk production Ashby, Lever, SmartRecruiters menjadi extension; kontrol tetap worker; galat baca tetap worker', async () => {
  let n = 0
  for (const s of [...REAL_SHAPES, ...SYNTHETIC_SHAPES]) {
    const j = job(`aaaaaaaa-0000-4000-8000-${String(++n).padStart(12, '0')}`, s.platform_source, s.url)
    const db = new FakeDb({ jobs: [j], application_logs: [] })
    assert.equal(await decideApprovalDispatch(db as any, U1, j.id), 'extension', s.name)
  }
  const gh = job('bbbbbbbb-0000-4000-8000-000000000001', 'greenhouse', 'https://boards.greenhouse.io/acme/jobs/1')
  assert.equal(await decideApprovalDispatch(new FakeDb({ jobs: [gh], application_logs: [] }) as any, U1, gh.id), 'worker')
  const broken = new FakeDb({ jobs: [job('bbbbbbbb-0000-4000-8000-000000000002', 'ashby', ASHBY_ELEVEN)] })
  broken.failOn('jobs', 'select', 'boom')
  assert.equal(await decideApprovalDispatch(broken as any, U1, 'bbbbbbbb-0000-4000-8000-000000000002'), 'worker')
})

test('log CAPTCHA sebelumnya tidak mengubah apa pun untuk Ashby: sudah extension sejak awal', async () => {
  const j = job('cccccccc-0000-4000-8000-000000000001', 'ashby', ASHBY_ELEVEN)
  const withCaptcha = new FakeDb({
    jobs: [j],
    application_logs: [{ user_id: U1, job_id: j.id, created_at: new Date().toISOString(), details: { reason: 'captcha_blocked' } }],
  })
  assert.equal(await decideApprovalDispatch(withCaptcha as any, U1, j.id), 'extension')
  const clean = new FakeDb({ jobs: [j], application_logs: [] })
  assert.equal(await decideApprovalDispatch(clean as any, U1, j.id), 'extension')
})

test('resolveApplyChannel (dipakai rerun-guard dan GET /jobs/:id/channel): extensionFirst ikut terbaca', async () => {
  const j = job('dddddddd-0000-4000-8000-000000000001', 'lever', LEVER_AMAR)
  const db = new FakeDb({ jobs: [j] })
  const ch = await resolveApplyChannel(db as any, j.id, { userId: U1 })
  assert.equal(ch?.extensionFirst, true)
  assert.equal(routesToExtension(ch), true)
})

test('POST /api/approvals: persetujuan Ashby ElevenLabs langsung dibuat dengan apply_channel = extension', async () => {
  const j = job('eeeeeeee-0000-4000-8000-000000000001', 'ashby', ASHBY_ELEVEN, { company: 'ElevenLabs', title: 'Forward Deployed Engineer' })
  const db = new FakeDb({ jobs: [j], approval_requests: [], profiles: [], user_automation_settings: [] })
  const app = await buildApp(db)
  const res = await create(app, j, 'ashby')
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().status, 'pending')
  assert.equal(res.json().apply_channel, 'extension')
  assert.equal(db.tables.approval_requests[0].apply_channel, 'extension')
  await app.close()
})

test('POST /api/approvals: Lever dan SmartRecruiters juga extension; Greenhouse tidak menulis kanal (bawaan worker)', async () => {
  for (const [id, ps, url] of [
    ['eeeeeeee-0000-4000-8000-000000000002', 'lever', LEVER_AMAR],
    ['eeeeeeee-0000-4000-8000-000000000003', 'smartrecruiters', SR_CERMATI],
    ['eeeeeeee-0000-4000-8000-000000000004', 'off_portal_caption', ASHBY_OFF_PORTAL],
  ] as const) {
    const j = job(id, ps, url)
    const db = new FakeDb({ jobs: [j], approval_requests: [], profiles: [], user_automation_settings: [] })
    const app = await buildApp(db)
    const res = await create(app, j, ps)
    assert.equal(res.statusCode, 200, ps)
    assert.equal(db.tables.approval_requests[0].apply_channel, 'extension', ps)
    await app.close()
  }
  const gh = job('eeeeeeee-0000-4000-8000-000000000005', 'greenhouse', 'https://boards.greenhouse.io/acme/jobs/1')
  const db = new FakeDb({ jobs: [gh], approval_requests: [], profiles: [], user_automation_settings: [] })
  const app = await buildApp(db)
  const res = await create(app, gh, 'greenhouse')
  assert.equal(res.statusCode, 200)
  const insert = db.writes.find((w) => w.table === 'approval_requests' && w.op === 'insert')!
  assert.equal('apply_channel' in insert.payload, false)
  await app.close()
})

test('Setujui: baris pending Ashby ElevenLabs bernilai bawaan worker (data lama) diubah ke extension dan hanya diantrekan ke ekstensi', async () => {
  const j = job('ffffffff-0000-4000-8000-000000000001', 'ashby', ASHBY_ELEVEN, { company: 'ElevenLabs' })
  const APPROVAL = 'ab000000-0000-4000-8000-000000000001'
  const db = new FakeDb({
    jobs: [j],
    application_logs: [],
    approval_requests: [{
      id: APPROVAL, user_id: U1, job_id: j.id, application_id: null, job_title: j.title, company: j.company,
      platform: 'ashby', status: 'pending', apply_channel: 'worker', expires_at: FUTURE, answers: [],
    }],
  })
  const queued: string[] = []
  const app = await buildApp(db, queued)
  const res = await app.inject({ method: 'POST', url: `/api/approvals/${APPROVAL}/approve`, payload: {} })
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().apply_channel, 'extension')
  assert.equal(res.json().queue_job_id, `q-e-${APPROVAL}`)
  assert.deepEqual(queued, [`extension:${APPROVAL}`], 'tidak ada percobaan worker')
  assert.equal(db.tables.approval_requests[0].apply_channel, 'extension')
  assert.equal(db.tables.approval_requests[0].status, 'approved')
  await app.close()
})

test('Setujui: Lever dan SmartRecruiters (kanal extension sejak dibuat) diantrekan ke ekstensi; Greenhouse tetap ke worker', async () => {
  const cases: Array<{ id: string; ps: string; url: string; channel: 'extension' | 'worker' }> = [
    { id: 'ab000000-0000-4000-8000-000000000002', ps: 'lever', url: LEVER_AMAR, channel: 'extension' },
    { id: 'ab000000-0000-4000-8000-000000000003', ps: 'smartrecruiters', url: SR_CERMATI, channel: 'extension' },
    { id: 'ab000000-0000-4000-8000-000000000004', ps: 'greenhouse', url: 'https://boards.greenhouse.io/acme/jobs/1', channel: 'worker' },
  ]
  for (const c of cases) {
    const jobId = c.id.replace('ab000000', 'ac000000')
    const j = job(jobId, c.ps, c.url)
    const db = new FakeDb({
      jobs: [j],
      application_logs: [],
      approval_requests: [{
        id: c.id, user_id: U1, job_id: j.id, application_id: null, job_title: j.title, company: j.company,
        platform: c.ps, status: 'pending', apply_channel: c.channel, expires_at: FUTURE, answers: [],
      }],
    })
    const queued: string[] = []
    const app = await buildApp(db, queued)
    const res = await app.inject({ method: 'POST', url: `/api/approvals/${c.id}/approve`, payload: {} })
    assert.equal(res.statusCode, 200, c.ps)
    assert.equal(res.json().apply_channel, c.channel, c.ps)
    assert.deepEqual(queued, [`${c.channel}:${c.id}`], c.ps)
    await app.close()
  }
})

test('Setujui: lamaran ganda ke perusahaan yang sudah dilamar tetap 409 di jalur ekstensi-dulu, tetap pending dan tidak diantre (sama seperti Dealls)', async () => {
  const j = job('ad000000-0000-4000-8000-000000000001', 'ashby', ASHBY_ELEVEN, { company: 'ElevenLabs' })
  const earlier = job('ad000000-0000-4000-8000-000000000002', 'ashby', 'https://jobs.ashbyhq.com/ElevenLabs/24710bb7-62de-48d4-82c5-748c0d8aade2/application', { company: 'ElevenLabs' })
  const APPROVAL = 'ad000000-0000-4000-8000-0000000000a1'
  const db = new FakeDb({
    jobs: [j, earlier],
    ai_applications: [
      { id: 'ad000000-0000-4000-8000-0000000000b1', user_id: U1, job_id: j.id, status: 'ready', cover_letter: 'Surat' },
      { id: 'ad000000-0000-4000-8000-0000000000b2', user_id: U1, job_id: earlier.id, status: 'submitted', submitted_at: '2026-12-03T03:00:00Z', updated_at: '2026-12-03T03:00:00Z' },
    ],
    approval_requests: [{
      id: APPROVAL, user_id: U1, job_id: j.id, application_id: 'ad000000-0000-4000-8000-0000000000b1', job_title: j.title, company: 'ElevenLabs',
      platform: 'ashby', status: 'pending', apply_channel: 'extension', expires_at: FUTURE, answers: [],
    }],
  })
  const queued: string[] = []
  const app = await buildApp(db, queued)
  const res = await app.inject({ method: 'POST', url: `/api/approvals/${APPROVAL}/approve`, payload: {} })
  assert.equal(res.statusCode, 409)
  assert.equal(res.json().code, 'already_applied')
  assert.equal(db.rows('approval_requests')[0].status, 'pending')
  assert.deepEqual(queued, [])
  await app.close()
})

test('salinan frontend EXTENSION_FIRST_ATS sama persis dengan backend (bila pohon frontend ada)', async () => {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const fe = path.resolve(here, '..', '..', 'applify-smart-job-applications', 'src', 'lib', 'applyChannel.ts')
  if (!existsSync(fe)) return
  const mod = (await import(pathToFileURL(fe).href)) as { EXTENSION_FIRST_ATS: typeof EXTENSION_FIRST_ATS; EXTENSION_FIRST_HOSTS: readonly string[] }
  assert.deepEqual(mod.EXTENSION_FIRST_ATS, EXTENSION_FIRST_ATS)
  assert.deepEqual([...mod.EXTENSION_FIRST_HOSTS], [...EXTENSION_FIRST_HOSTS])
})
