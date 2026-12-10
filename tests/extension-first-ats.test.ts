// Tes integrasi untuk aturan "ekstensi dulu" pada tiga ATS publik (Ashby, Lever, SmartRecruiters): classifyJobChannel, decideApprovalDispatch, resolveApplyChannel (services/apply-channel.ts), route /api/approvals, dan salinan konstanta EXTENSION_FIRST_ATS di frontend.
// Aturan: lowongan di enam host ATS itu langsung dirutekan ke ekstensi (bukan worker); Greenhouse, Workable, dan lainnya tetap worker; host mirip tidak lolos; LinkedIn tetap manual; email langsung tetap email.
// Database dan antrean dipalsukan (FakeDb dan objek pencatat). Padanan Laravel: feature test dengan Queue::fake. Jalankan dengan npx tsx --test pada berkas tes ini.
import { test } from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { existsSync } from 'node:fs'  // Impor existsSync dari node:fs
import path from 'node:path'  // Impor path dari node:path
import { fileURLToPath, pathToFileURL } from 'node:url'  // Impor fileURLToPath, pathToFileURL dari node:url
import Fastify from 'fastify'  // Impor Fastify dari fastify
import { approvalRoutes } from '../api/routes/approval.js'  // Impor approvalRoutes dari ../api/routes/approval.js
import { FakeDb } from './helpers/fakeDb.js'  // Impor FakeDb dari ./helpers/fakeDb.js
import {  // Impor fungsi dan konstanta kanal dari apply-channel
  EXTENSION_FIRST_ATS,  // Impor EXTENSION_FIRST_ATS
  EXTENSION_FIRST_HOSTS,  // Impor EXTENSION_FIRST_HOSTS
  approvalChannelColumn,  // Impor approvalChannelColumn
  approvalDispatchTarget,  // Impor approvalDispatchTarget
  classifyJobChannel,  // Impor classifyJobChannel
  decideApprovalDispatch,  // Impor decideApprovalDispatch
  extensionFirstPlatform,  // Impor extensionFirstPlatform
  isExtensionFirstUrl,  // Impor isExtensionFirstUrl
  resolveApplyChannel,  // Impor resolveApplyChannel
  routesToExtension,  // Impor routesToExtension
} from '../services/apply-channel.js'  // Sumber impor: ../services/apply-channel.js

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
const FUTURE = new Date(Date.now() + 3_600_000).toISOString()  // Waktu kedaluwarsa di masa depan

const ASHBY_ELEVEN = 'https://jobs.ashbyhq.com/ElevenLabs/9aca205e-b2bc-405b-85d6-3d2aadbe49b1/application'  // Konstanta data uji ASHBY_ELEVEN
const ASHBY_AIRWALLEX = 'https://jobs.ashbyhq.com/airwallex/0045fa10-c1a6-4e00-84c5-80e762ffb380/application'  // Konstanta data uji ASHBY_AIRWALLEX
const ASHBY_OFF_PORTAL = 'https://jobs.ashbyhq.com/actcareers/96aed9bd-03a5-40b5-8432-0ab38e320fff'  // Konstanta data uji ASHBY_OFF_PORTAL
const LEVER_AMAR = 'https://jobs.lever.co/amarbank/098f68b8-1e11-492f-847e-7f7326fbaa10/apply'  // Konstanta data uji LEVER_AMAR
const LEVER_OFF_PORTAL = 'https://jobs.lever.co/amarbank/513e0476-899b-4fc1-86db-90a27a824cd8'  // Konstanta data uji LEVER_OFF_PORTAL
const SR_CERMATI = 'https://jobs.smartrecruiters.com/Cermaticom/743999871360770-head-of-marketing-employee-benefit'  // Konstanta data uji SR_CERMATI
const SR_OFF_PORTAL = 'https://jobs.smartrecruiters.com/Cermati.com/744000164124639'  // Konstanta data uji SR_OFF_PORTAL

const REAL_SHAPES: Array<{ name: string; platform_source: string; url: string; platform: string }> = [  // Bentuk URL nyata dari production (Ashby, Lever, SmartRecruiters)
  { name: 'Ashby ElevenLabs /application', platform_source: 'ashby', url: ASHBY_ELEVEN, platform: 'ashby' },
  { name: 'Ashby Airwallex /application', platform_source: 'ashby', url: ASHBY_AIRWALLEX, platform: 'ashby' },
  { name: 'Ashby off_portal_caption', platform_source: 'off_portal_caption', url: ASHBY_OFF_PORTAL, platform: 'ashby' },
  { name: 'Lever amarbank /apply', platform_source: 'lever', url: LEVER_AMAR, platform: 'lever' },
  { name: 'Lever off_portal_caption', platform_source: 'off_portal_caption', url: LEVER_OFF_PORTAL, platform: 'lever' },
  { name: 'SmartRecruiters Cermaticom', platform_source: 'smartrecruiters', url: SR_CERMATI, platform: 'smartrecruiters' },
  { name: 'SmartRecruiters off_portal_caption', platform_source: 'off_portal_caption', url: SR_OFF_PORTAL, platform: 'smartrecruiters' },
]

const SYNTHETIC_SHAPES: Array<{ name: string; platform_source: string; url: string; platform: string }> = [  // Bentuk URL sintetis tambahan
  { name: 'Ashby jobs.board.ashbyhq.com (sintetis)', platform_source: 'ashby', url: 'https://jobs.board.ashbyhq.com/acme/0c1d2e3f-0000-4000-8000-000000000001', platform: 'ashby' },
  { name: 'Lever jobs.eu.lever.co (sintetis)', platform_source: 'lever', url: 'https://jobs.eu.lever.co/acme/0c1d2e3f-0000-4000-8000-000000000002/apply', platform: 'lever' },
  { name: 'SmartRecruiters careers.smartrecruiters.com (sintetis)', platform_source: 'smartrecruiters', url: 'https://careers.smartrecruiters.com/Acme/743999871360770-backend-engineer', platform: 'smartrecruiters' },
  { name: 'Ashby huruf besar pada host', platform_source: 'ashby', url: 'https://JOBS.AshbyHQ.com/acme/0c1d2e3f-0000-4000-8000-000000000003', platform: 'ashby' },
  { name: 'Lever dengan query string', platform_source: 'lever', url: 'https://jobs.lever.co/acme/0c1d2e3f-0000-4000-8000-000000000004/apply?lever-source=Applify', platform: 'lever' },
]

const job = (id: string, platform_source: string, external_url: string | null, extra: Record<string, unknown> = {}) => ({  // Pembuat baris lowongan uji
  id,
  title: 'Software Engineer',
  company: 'PT Uji',
  platform_source,
  external_url,
  visibility: 'public',
  description: 'Deskripsi lowongan.',
  ...extra,
})

// Membangun app Fastify uji dengan antrean palsu yang mencatat id
async function buildApp(db: FakeDb, queued: string[] = []) {
  const app = Fastify({ logger: false })  // Aplikasi Fastify
  app.addHook('preHandler', async (req: any) => {
    req.user = { id: U1, email: 'hans@example.id' }
  })
  const queue: any = {  // Antrean palsu
    addApprovedApplyJob: async (_u: string, id: string) => (queued.push(`worker:${id}`), { id: `q-w-${id}` }),
    addApprovedExtensionApplyJob: async (_u: string, id: string) => (queued.push(`extension:${id}`), { id: `q-e-${id}` }),
  }
  await app.register(approvalRoutes, { prefix: '/api/approvals', db, queue, guard: { checkActionRateLimit: async () => {} } })  // Daftarkan route persetujuan
  return app
}

const create = (app: any, j: ReturnType<typeof job>, platform: string) =>  // Pembantu: buat persetujuan untuk satu lowongan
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

// Tes: daftar ATS ekstensi-dulu terdiri dari tiga platform dan enam host persis, di satu tempat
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

// Tes: bentuk URL production Ashby, Lever, SmartRecruiters diklasifikasikan public_ats ekstensi-dulu
test('bentuk URL production Ashby, Lever, SmartRecruiters: klasifikasi public_ats ekstensi-dulu, target eksekusi extension', () => {
  for (const s of [...REAL_SHAPES, ...SYNTHETIC_SHAPES]) {  // Untuk tiap bentuk URL
    const c = classifyJobChannel({ platform_source: s.platform_source, external_url: s.url, description: 'x' })  // Klasifikasikan
    assert.equal(c.channel, 'public_ats', s.name)  // Cek: c.channel sama dengan 'public_ats'
    assert.equal(c.extensionFirst, true, s.name)  // Cek: c.extensionFirst sama dengan true
    assert.equal(c.autoWorkerSupported, false, `${s.name}: worker bukan jalur pertama`)  // Cek: c.autoWorkerSupported sama dengan false
    assert.equal(c.extensionSupported, true, s.name)  // Cek: c.extensionSupported sama dengan true
    assert.equal(c.manualOnly, false, s.name)  // Cek: c.manualOnly sama dengan false
    assert.equal(c.applyUrl, new URL(s.url).toString(), s.name)  // Cek: c.applyUrl sama dengan new URL(s.url).toString()
    assert.equal(routesToExtension(c), true, s.name)  // Cek: routesToExtension(c) sama dengan true
    assert.equal(approvalDispatchTarget(c), 'extension', s.name)  // Cek: approvalDispatchTarget(c) sama dengan 'extension'
    assert.equal(approvalChannelColumn(approvalDispatchTarget(c)), 'extension', s.name)  // Cek: approvalChannelColumn(approvalDispatchTarget(c)) sama dengan 'extension'
    assert.equal(extensionFirstPlatform(s.url), s.platform, s.name)  // Cek: extensionFirstPlatform(s.url) sama dengan s.platform
    assert.equal(isExtensionFirstUrl(s.url), true, s.name)  // Cek: isExtensionFirstUrl(s.url) sama dengan true
    assert.match(c.reason, /CAPTCHA/, s.name)  // Cek: c.reason cocok dengan pola /CAPTCHA/
    assert.doesNotMatch(c.reason, /Dealls|masuk akun|login/i, `${s.name}: teks tidak boleh khusus Dealls`)  // Cek: c.reason tidak cocok dengan pola /Dealls|masuk akun|login/i
  }
})

// Tes: label platform tidak menentukan; baris dengan host Ashby tetap ekstensi-dulu
test('label platform tidak menentukan: baris off_portal_caption berhost Ashby tetap ekstensi-dulu, label Lever pada host lain tidak', () => {
  const caption = classifyJobChannel({ platform_source: 'off_portal_caption', external_url: ASHBY_OFF_PORTAL })  // Klasifikasikan baris berlabel off_portal_caption
  assert.equal(caption.extensionFirst, true)  // Cek: caption.extensionFirst sama dengan true
  assert.equal(caption.platform, 'off_portal_caption', 'label asli dipertahankan untuk ekstensi dan log')  // Cek: caption.platform sama dengan 'off_portal_caption' (label asli dipertahankan untuk ekstensi dan log)
  // Lever tertanam di situs karier perusahaan (host bukan Lever): worker-first seperti sebelumnya, tanpa kanal ekstensi.
  const embedded = classifyJobChannel({ platform_source: 'lever', external_url: 'https://careers.example-corp.id/jobs/123' })
  assert.equal(embedded.extensionFirst, undefined)  // Cek: embedded.extensionFirst sama dengan undefined
  assert.notEqual(approvalDispatchTarget(embedded), 'extension')  // Cek: approvalDispatchTarget(embedded) tidak sama dengan 'extension'
})

// Tes: Greenhouse, Workable, Breezy, Teamtailor, Recruitee, Google Form, dan Portal Uji tidak ikut aturan ini
test('Greenhouse, Workable, Breezy, Teamtailor, Recruitee, Google Form, dan Portal Uji tidak ikut aturan ekstensi-dulu', () => {
  const controls: Array<{ name: string; platform_source: string; url: string; want: string }> = [  // Kontrol yang harus tetap worker atau lainnya
    { name: 'Greenhouse', platform_source: 'greenhouse', url: 'https://boards.greenhouse.io/acme/jobs/1', want: 'worker' },
    { name: 'Greenhouse job-boards', platform_source: 'greenhouse', url: 'https://job-boards.greenhouse.io/acme/jobs/4412', want: 'worker' },
    { name: 'Workable', platform_source: 'workable', url: 'https://apply.workable.com/acme/j/ABC123DEF4/', want: 'worker' },
    { name: 'Breezy', platform_source: 'breezy', url: 'https://acme.breezy.hr/p/0a1b2c3d4e5f-backend-engineer', want: 'worker' },
    { name: 'Recruitee', platform_source: 'recruitee', url: 'https://acme.recruitee.com/o/backend-engineer', want: 'worker' },
    { name: 'Google Form publik', platform_source: 'web', url: 'https://docs.google.com/forms/d/e/1FAIpQLSd-abc/viewform', want: 'worker' },
    { name: 'Portal Uji Applify', platform_source: 'portal-uji', url: 'https://applify-smart-job-applications.vercel.app/uji-portal/lamar', want: 'worker' },
  ]
  for (const c of controls) {  // Untuk tiap kontrol
    const cls = classifyJobChannel({ platform_source: c.platform_source, external_url: c.url })  // Klasifikasikan
    assert.equal(cls.extensionFirst, undefined, c.name)  // Cek: cls.extensionFirst sama dengan undefined
    assert.equal(approvalDispatchTarget(cls), c.want, c.name)  // Cek: approvalDispatchTarget(cls) sama dengan c.want
  }
  // REQ-059: Teamtailor kini ATS publik (formulir tanpa login dan tanpa CAPTCHA terlihat): worker lebih dulu, bukan bagian aturan ini.
  const tt = classifyJobChannel({ platform_source: 'teamtailor', external_url: 'https://acme.teamtailor.com/jobs/5551234-backend-engineer' })
  assert.equal(tt.extensionFirst, undefined)  // Cek: tt.extensionFirst sama dengan undefined
  assert.equal(tt.channel, 'public_ats')  // Cek: tt.channel sama dengan 'public_ats'
  assert.equal(tt.autoWorkerSupported, true)  // Cek: tt.autoWorkerSupported sama dengan true
  assert.equal(approvalDispatchTarget(tt), 'worker')  // Cek: approvalDispatchTarget(tt) sama dengan 'worker'
})

// Tes: host mirip dan subdomain lain tidak lolos; pencocokan nama host persis
test('host mirip dan subdomain lain tidak lolos: pencocokan nama host persis', () => {
  for (const url of [  // Untuk tiap URL tiruan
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
    assert.equal(isExtensionFirstUrl(url), false, String(url))  // Cek: isExtensionFirstUrl(url) sama dengan false
  }
  // Host ATS publik lain di domain yang sama tetap lewat jalur lama (worker).
  const api = classifyJobChannel({ platform_source: 'smartrecruiters', external_url: 'https://www.smartrecruiters.com/acme/postings/1' })
  assert.equal(api.extensionFirst, undefined)  // Cek: api.extensionFirst sama dengan undefined
  assert.equal(approvalDispatchTarget(api), 'worker')  // Cek: approvalDispatchTarget(api) sama dengan 'worker'
})

// Tes: tautan ATS di deskripsi lowongan di portal lain mengikuti aturan ekstensi-dulu bila tautannya sah
test('tautan ATS di deskripsi lowongan di portal lain: ikut aturan ekstensi-dulu bila tautannya host Ashby', () => {
  const c = classifyJobChannel({  // Klasifikasikan
    platform_source: 'web',
    external_url: 'https://careers.example-corp.id/jobs/1',
    description: `Lamar lewat ${ASHBY_ELEVEN} sebelum 30 Desember.`,
  })
  assert.equal(c.channel, 'public_ats')  // Cek: c.channel sama dengan 'public_ats'
  assert.equal(c.extensionFirst, true)  // Cek: c.extensionFirst sama dengan true
  assert.equal(c.applyUrl, ASHBY_ELEVEN)  // Cek: c.applyUrl sama dengan ASHBY_ELEVEN
  assert.equal(approvalDispatchTarget(c), 'extension')  // Cek: approvalDispatchTarget(c) sama dengan 'extension'
})

// Tes: LinkedIn tetap manual dan email langsung tetap email walau deskripsi menyebut Ashby
test('LinkedIn tetap manual dan email langsung tetap email walau deskripsi menyebut Ashby', () => {
  const li = classifyJobChannel({ platform_source: 'linkedin', external_url: 'https://www.linkedin.com/jobs/view/1', description: ASHBY_ELEVEN })  // Klasifikasikan LinkedIn
  assert.equal(approvalDispatchTarget(li), 'manual')  // Cek: approvalDispatchTarget(li) sama dengan 'manual'
  assert.equal(li.extensionFirst, undefined)  // Cek: li.extensionFirst sama dengan undefined
})

// Tes: decideApprovalDispatch memberi extension untuk bentuk production Ashby, Lever, SmartRecruiters
test('decideApprovalDispatch: bentuk production Ashby, Lever, SmartRecruiters menjadi extension; kontrol tetap worker; galat baca tetap worker', async () => {
  let n = 0  // Penghitung id
  for (const s of [...REAL_SHAPES, ...SYNTHETIC_SHAPES]) {  // Untuk tiap bentuk URL
    const j = job(`aaaaaaaa-0000-4000-8000-${String(++n).padStart(12, '0')}`, s.platform_source, s.url)  // Lowongan uji
    const db = new FakeDb({ jobs: [j], application_logs: [] })  // Siapkan database palsu di memori
    assert.equal(await decideApprovalDispatch(db as any, U1, j.id), 'extension', s.name)  // Cek: await decideApprovalDispatch(db, U1, j.id) sama dengan 'extension'
  }
  const gh = job('bbbbbbbb-0000-4000-8000-000000000001', 'greenhouse', 'https://boards.greenhouse.io/acme/jobs/1')  // Greenhouse tetap worker
  assert.equal(await decideApprovalDispatch(new FakeDb({ jobs: [gh], application_logs: [] }) as any, U1, gh.id), 'worker')
  const broken = new FakeDb({ jobs: [job('bbbbbbbb-0000-4000-8000-000000000002', 'ashby', ASHBY_ELEVEN)] })  // Database gagal: jatuh ke worker
  broken.failOn('jobs', 'select', 'boom')  // Paksa operasi select pada tabel jobs gagal (fault injection)
  assert.equal(await decideApprovalDispatch(broken as any, U1, 'bbbbbbbb-0000-4000-8000-000000000002'), 'worker')
})

// Tes: log CAPTCHA sebelumnya tidak mengubah apa pun untuk Ashby (sudah extension sejak awal)
test('log CAPTCHA sebelumnya tidak mengubah apa pun untuk Ashby: sudah extension sejak awal', async () => {
  const j = job('cccccccc-0000-4000-8000-000000000001', 'ashby', ASHBY_ELEVEN)  // Lowongan Ashby
  const withCaptcha = new FakeDb({  // Database dengan log CAPTCHA
    jobs: [j],
    application_logs: [{ user_id: U1, job_id: j.id, created_at: new Date().toISOString(), details: { reason: 'captcha_blocked' } }],
  })
  assert.equal(await decideApprovalDispatch(withCaptcha as any, U1, j.id), 'extension')  // Cek: await decideApprovalDispatch(withCaptcha, U1, j.id) sama dengan 'extension'
  const clean = new FakeDb({ jobs: [j], application_logs: [] })  // Database tanpa log
  assert.equal(await decideApprovalDispatch(clean as any, U1, j.id), 'extension')  // Cek: await decideApprovalDispatch(clean, U1, j.id) sama dengan 'extension'
})

// Tes: resolveApplyChannel (dipakai rerun-guard dan GET jobs/:id/channel) ikut menandai extensionFirst
test('resolveApplyChannel (dipakai rerun-guard dan GET /jobs/:id/channel): extensionFirst ikut terbaca', async () => {
  const j = job('dddddddd-0000-4000-8000-000000000001', 'lever', LEVER_AMAR)  // Lowongan Lever
  const db = new FakeDb({ jobs: [j] })  // Siapkan database palsu di memori
  const ch = await resolveApplyChannel(db as any, j.id, { userId: U1 })  // Hitung kanal
  assert.equal(ch?.extensionFirst, true)  // Cek: ch?.extensionFirst sama dengan true
  assert.equal(routesToExtension(ch), true)  // Cek: routesToExtension(ch) sama dengan true
})

// Tes: POST /api/approvals untuk Ashby langsung dibuat dengan apply_channel extension
test('POST /api/approvals: persetujuan Ashby ElevenLabs langsung dibuat dengan apply_channel = extension', async () => {
  const j = job('eeeeeeee-0000-4000-8000-000000000001', 'ashby', ASHBY_ELEVEN, { company: 'ElevenLabs', title: 'Forward Deployed Engineer' })  // Lowongan Ashby
  const db = new FakeDb({ jobs: [j], approval_requests: [], profiles: [], user_automation_settings: [] })  // Siapkan database palsu di memori
  const app = await buildApp(db)  // Bangun aplikasi Fastify uji
  const res = await create(app, j, 'ashby')  // Buat persetujuan
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  assert.equal(res.json().status, 'pending')  // Cek: res.json().status sama dengan 'pending'
  assert.equal(res.json().apply_channel, 'extension')  // Cek: res.json().apply_channel sama dengan 'extension'
  assert.equal(db.tables.approval_requests[0].apply_channel, 'extension')  // Cek: db.tables.approval_requests[0].apply_channel sama dengan 'extension'
  await app.close()  // Tutup aplikasi Fastify uji agar proses tes bisa selesai
})

// Tes: Lever dan SmartRecruiters juga extension; Greenhouse tidak menulis kanal
test('POST /api/approvals: Lever dan SmartRecruiters juga extension; Greenhouse tidak menulis kanal (bawaan worker)', async () => {
  for (const [id, ps, url] of [  // Untuk tiap platform
    ['eeeeeeee-0000-4000-8000-000000000002', 'lever', LEVER_AMAR],
    ['eeeeeeee-0000-4000-8000-000000000003', 'smartrecruiters', SR_CERMATI],
    ['eeeeeeee-0000-4000-8000-000000000004', 'off_portal_caption', ASHBY_OFF_PORTAL],
  ] as const) {
    const j = job(id, ps, url)  // Lowongan
    const db = new FakeDb({ jobs: [j], approval_requests: [], profiles: [], user_automation_settings: [] })  // Siapkan database palsu di memori
    const app = await buildApp(db)  // Bangun aplikasi Fastify uji
    const res = await create(app, j, ps)  // Buat persetujuan
    assert.equal(res.statusCode, 200, ps)  // Cek: res.statusCode sama dengan 200
    assert.equal(db.tables.approval_requests[0].apply_channel, 'extension', ps)  // Cek: db.tables.approval_requests[0].apply_channel sama dengan 'extension'
    await app.close()  // Tutup aplikasi Fastify uji agar proses tes bisa selesai
  }
  const gh = job('eeeeeeee-0000-4000-8000-000000000005', 'greenhouse', 'https://boards.greenhouse.io/acme/jobs/1')  // Lowongan Greenhouse
  const db = new FakeDb({ jobs: [gh], approval_requests: [], profiles: [], user_automation_settings: [] })  // Siapkan database palsu di memori
  const app = await buildApp(db)  // Bangun aplikasi Fastify uji
  const res = await create(app, gh, 'greenhouse')  // Buat persetujuan
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  const insert = db.writes.find((w) => w.table === 'approval_requests' && w.op === 'insert')!  // Payload INSERT
  assert.equal('apply_channel' in insert.payload, false)  // Cek: 'apply_channel' in insert.payload sama dengan false
  await app.close()  // Tutup aplikasi Fastify uji agar proses tes bisa selesai
})

// Tes: Setujui baris pending Ashby bernilai bawaan worker (data lama) diubah ke extension dan diantrekan ke ekstensi
test('Setujui: baris pending Ashby ElevenLabs bernilai bawaan worker (data lama) diubah ke extension dan hanya diantrekan ke ekstensi', async () => {
  const j = job('ffffffff-0000-4000-8000-000000000001', 'ashby', ASHBY_ELEVEN, { company: 'ElevenLabs' })  // Lowongan Ashby
  const APPROVAL = 'ab000000-0000-4000-8000-000000000001'  // Konstanta data uji APPROVAL
  const db = new FakeDb({  // Siapkan database palsu di memori
    jobs: [j],
    application_logs: [],
    approval_requests: [{
      id: APPROVAL, user_id: U1, job_id: j.id, application_id: null, job_title: j.title, company: j.company,
      platform: 'ashby', status: 'pending', apply_channel: 'worker', expires_at: FUTURE, answers: [],
    }],
  })
  const queued: string[] = []  // Daftar antrean
  const app = await buildApp(db, queued)  // Bangun aplikasi Fastify uji
  const res = await app.inject({ method: 'POST', url: `/api/approvals/${APPROVAL}/approve`, payload: {} })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  assert.equal(res.json().apply_channel, 'extension')  // Cek: res.json().apply_channel sama dengan 'extension'
  assert.equal(res.json().queue_job_id, `q-e-${APPROVAL}`)  // Cek: res.json().queue_job_id sama dengan `q-e-${APPROVAL}`
  assert.deepEqual(queued, [`extension:${APPROVAL}`], 'tidak ada percobaan worker')  // Cek: queued berisi sama persis dengan [`extension:${APPROVAL}`] (tidak ada percobaan worker)
  assert.equal(db.tables.approval_requests[0].apply_channel, 'extension')  // Cek: db.tables.approval_requests[0].apply_channel sama dengan 'extension'
  assert.equal(db.tables.approval_requests[0].status, 'approved')  // Cek: db.tables.approval_requests[0].status sama dengan 'approved'
  await app.close()  // Tutup aplikasi Fastify uji agar proses tes bisa selesai
})

// Tes: Setujui Lever dan SmartRecruiters (kanal extension sejak dibuat) diantrekan ke ekstensi
test('Setujui: Lever dan SmartRecruiters (kanal extension sejak dibuat) diantrekan ke ekstensi; Greenhouse tetap ke worker', async () => {
  const cases: Array<{ id: string; ps: string; url: string; channel: 'extension' | 'worker' }> = [  // Daftar kasus
    { id: 'ab000000-0000-4000-8000-000000000002', ps: 'lever', url: LEVER_AMAR, channel: 'extension' },
    { id: 'ab000000-0000-4000-8000-000000000003', ps: 'smartrecruiters', url: SR_CERMATI, channel: 'extension' },
    { id: 'ab000000-0000-4000-8000-000000000004', ps: 'greenhouse', url: 'https://boards.greenhouse.io/acme/jobs/1', channel: 'worker' },
  ]
  for (const c of cases) {  // Untuk tiap kasus
    const jobId = c.id.replace('ab000000', 'ac000000')  // ID lowongan turunan
    const j = job(jobId, c.ps, c.url)  // Lowongan
    const db = new FakeDb({  // Siapkan database palsu di memori
      jobs: [j],
      application_logs: [],
      approval_requests: [{
        id: c.id, user_id: U1, job_id: j.id, application_id: null, job_title: j.title, company: j.company,
        platform: c.ps, status: 'pending', apply_channel: c.channel, expires_at: FUTURE, answers: [],
      }],
    })
    const queued: string[] = []  // Daftar antrean
    const app = await buildApp(db, queued)  // Bangun aplikasi Fastify uji
    const res = await app.inject({ method: 'POST', url: `/api/approvals/${c.id}/approve`, payload: {} })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
    assert.equal(res.statusCode, 200, c.ps)  // Cek: res.statusCode sama dengan 200
    assert.equal(res.json().apply_channel, c.channel, c.ps)  // Cek: res.json().apply_channel sama dengan c.channel
    assert.deepEqual(queued, [`${c.channel}:${c.id}`], c.ps)  // Cek: queued berisi sama persis dengan [`${c.channel}:${c.id}`]
    await app.close()  // Tutup aplikasi Fastify uji agar proses tes bisa selesai
  }
})

// Tes: lamaran ganda ke perusahaan yang sudah dilamar tetap 409 di jalur ekstensi-dulu
test('Setujui: lamaran ganda ke perusahaan yang sudah dilamar tetap 409 di jalur ekstensi-dulu, tetap pending dan tidak diantre (sama seperti Dealls)', async () => {
  const j = job('ad000000-0000-4000-8000-000000000001', 'ashby', ASHBY_ELEVEN, { company: 'ElevenLabs' })  // Lowongan baru
  const earlier = job('ad000000-0000-4000-8000-000000000002', 'ashby', 'https://jobs.ashbyhq.com/ElevenLabs/24710bb7-62de-48d4-82c5-748c0d8aade2/application', { company: 'ElevenLabs' })  // Lowongan lama yang sudah dilamar
  const APPROVAL = 'ad000000-0000-4000-8000-0000000000a1'  // Konstanta data uji APPROVAL
  const db = new FakeDb({  // Siapkan database palsu di memori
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
  const queued: string[] = []  // Daftar antrean
  const app = await buildApp(db, queued)  // Bangun aplikasi Fastify uji
  const res = await app.inject({ method: 'POST', url: `/api/approvals/${APPROVAL}/approve`, payload: {} })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
  assert.equal(res.statusCode, 409)  // Cek: res.statusCode sama dengan 409
  assert.equal(res.json().code, 'already_applied')  // Cek: res.json().code sama dengan 'already_applied'
  assert.equal(db.rows('approval_requests')[0].status, 'pending')  // Cek: db.rows('approval_requests')[0].status sama dengan 'pending'
  assert.deepEqual(queued, [])  // Cek: queued berisi sama persis dengan []
  await app.close()  // Tutup aplikasi Fastify uji agar proses tes bisa selesai
})

// Tes: salinan frontend EXTENSION_FIRST_ATS sama persis dengan backend (bila pohon frontend ada)
test('salinan frontend EXTENSION_FIRST_ATS sama persis dengan backend (bila pohon frontend ada)', async () => {
  const here = path.dirname(fileURLToPath(import.meta.url))  // Folder tes saat ini
  const fe = path.resolve(here, '..', '..', 'applify-smart-job-applications', 'src', 'lib', 'applyChannel.ts')  // Path salinan di frontend
  if (!existsSync(fe)) return
  const mod = (await import(pathToFileURL(fe).href)) as { EXTENSION_FIRST_ATS: typeof EXTENSION_FIRST_ATS; EXTENSION_FIRST_HOSTS: readonly string[] }  // Impor dinamis salinan
  assert.deepEqual(mod.EXTENSION_FIRST_ATS, EXTENSION_FIRST_ATS)  // Cek: mod.EXTENSION_FIRST_ATS berisi sama persis dengan EXTENSION_FIRST_ATS
  assert.deepEqual([...mod.EXTENSION_FIRST_HOSTS], [...EXTENSION_FIRST_HOSTS])  // Cek: [...mod.EXTENSION_FIRST_HOSTS] berisi sama persis dengan [...EXTENSION_FIRST_HOSTS]
})
