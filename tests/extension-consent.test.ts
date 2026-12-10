// Tes integrasi untuk perutean persetujuan ke ekstensi: POST /api/approvals/:id/approve dan /extension-consent (api/routes/approval.ts), services/apply-channel.ts (routesToExtension, EXTENSION_HOST_DOMAINS), dan decideExtensionConsent.
// Aturan: portal berlogin masuk antrean extension_apply, ATS publik ke worker, email langsung dan LinkedIn tidak diantrekan, satu persetujuan hanya boleh punya satu tugas aktif, dan galat database tidak membuat kanal terkunci.
// Database dipalsukan dengan makeExtensionTestDb dan antrean tercatat di tabel automation_queue. Padanan Laravel: feature test dengan Queue::fake. Jalankan: npx tsx --test tests/extension-consent.test.ts
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import Fastify from 'fastify'  // Impor Fastify dari fastify
import { approvalRoutes } from '../api/routes/approval.js'  // Impor approvalRoutes dari ../api/routes/approval.js
import { classifyJobChannel, EXTENSION_HOST_DOMAINS, isExtensionUrl, routesToExtension } from '../services/apply-channel.js'  // Impor classifyJobChannel, EXTENSION_HOST_DOMAINS, isExtensionUr... dari ../services/apply-channel.js
import { decideExtensionConsent } from '../services/extension-consent.js'  // Impor decideExtensionConsent dari ../services/extension-consent.js
import { MAX_RUNS_PER_APPROVAL } from '../services/rerun-guard.js'  // Impor MAX_RUNS_PER_APPROVAL dari ../services/rerun-guard.js
import { makeExtensionTestDb, OTHER_USER_ID, USER_ID } from './extension-test-db.js'  // Impor makeExtensionTestDb, OTHER_USER_ID, USER_ID dari ./extension-test-db.js

/**
 * Routing ke ekstensi hanya untuk host yang bisa dibuka ekstensi, dan persetujuan portal butuh izin pengguna
 * (extension_auto_use atau POST /api/approvals/:id/extension-consent). Tanpa jaringan, DB tiruan.
 */

const FUTURE = new Date(Date.now() + 3600_000).toISOString()  // Kedaluwarsa satu jam lagi
const PAST = new Date(Date.now() - 3600_000).toISOString()  // Kedaluwarsa satu jam lalu

const JOB_PORTAL = '22222222-2222-4222-8222-222222222301'  // Konstanta data uji JOB_PORTAL
const JOB_ATS = '22222222-2222-4222-8222-222222222302'  // Konstanta data uji JOB_ATS
const JOB_UNKNOWN = '22222222-2222-4222-8222-222222222303'  // Konstanta data uji JOB_UNKNOWN
const JOB_LINKEDIN = '22222222-2222-4222-8222-222222222304'  // Konstanta data uji JOB_LINKEDIN
const JOB_EMAIL = '22222222-2222-4222-8222-222222222305'  // Konstanta data uji JOB_EMAIL

const APPROVAL = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa0001'  // Konstanta data uji APPROVAL

const jobs = [  // Lowongan uji: portal berlogin, situs tak dikenal, email langsung, ATS publik, LinkedIn
  { id: JOB_PORTAL, title: 'Backend Engineer', company: 'Acme', platform_source: 'jobstreet', external_url: 'https://id.jobstreet.com/id/job/1', description: '' },
  { id: JOB_ATS, title: 'Platform Engineer', company: 'Acme', platform_source: 'greenhouse', external_url: 'https://boards.greenhouse.io/acme/jobs/2', description: '' },
  { id: JOB_UNKNOWN, title: 'Analyst', company: 'Acme', platform_source: 'web', external_url: 'https://karir.acme.test/lowongan/3', description: '' },
  { id: JOB_LINKEDIN, title: 'PM', company: 'Acme', platform_source: 'linkedin', external_url: 'https://www.linkedin.com/jobs/view/4', description: '' },
  { id: JOB_EMAIL, title: 'Admin', company: 'Acme', platform_source: 'web', external_url: 'https://karir.acme.test/lowongan/5', description: 'Kirim CV ke hrd@acme.co.id' },
]

const approval = (over: Record<string, any> = {}) => ({  // Pembuat baris persetujuan uji
  id: APPROVAL,
  user_id: USER_ID,
  job_id: JOB_PORTAL,
  application_id: 'app-1',
  job_title: 'Backend Engineer',
  company: 'Acme',
  platform: 'jobstreet',
  status: 'pending',
  expires_at: FUTURE,
  ...over,
})

// Menyiapkan database dan aplikasi Fastify dengan route persetujuan
async function build(seed: Record<string, any[]> = {}, options: Parameters<typeof makeExtensionTestDb>[1] = {}, userId: string | null = USER_ID) {
  const store = makeExtensionTestDb(  // Siapkan database palsu di memori
    { jobs, ai_applications: [{ id: 'app-1', user_id: USER_ID, status: 'pending_approval' }], ...seed },
    options
  )
  const app = Fastify()  // Aplikasi Fastify
  app.addHook('preHandler', async (req: any) => {
    if (userId) req.user = { id: userId }
  })
  await app.register(approvalRoutes, {  // Daftarkan route persetujuan
    prefix: '/api/approvals',
    db: store.db,
    guard: { checkActionRateLimit: async () => ({ allowed: true }) as any },
  })
  return { store, app }
}

const approve = (app: any, id = APPROVAL) => app.inject({ method: 'POST', url: `/api/approvals/${id}/approve`, payload: {} })  // Pembantu: POST approve
const consent = (app: any, payload: unknown = {}, id = APPROVAL) =>  // Pembantu: POST extension-consent
  app.inject({ method: 'POST', url: `/api/approvals/${id}/extension-consent`, payload })
const queueOf = (store: any) => store.tables.automation_queue.filter((r: any) => r.payload?.approval_request_id === APPROVAL)  // Pembantu: baris antrean milik persetujuan

// ---- Routing berdasarkan host -------------------------------------------------------------------------

// Tes: EXTENSION_HOST_DOMAINS memuat portal login dan ATS dikenal, bukan LinkedIn atau situs acak
test('EXTENSION_HOST_DOMAINS memuat portal login dan ATS dikenal, bukan LinkedIn atau situs acak', () => {
  for (const d of ['jobstreet.co.id', 'glints.com', 'kalibrr.id', 'dealls.com', 'greenhouse.io', 'myworkdayjobs.com', 'keka.com']) {  // Ulangi untuk tiap data uji
    assert.ok(EXTENSION_HOST_DOMAINS.includes(d), d)  // Cek: EXTENSION_HOST_DOMAINS.includes(d) bernilai benar
  }
  assert.equal(isExtensionUrl('https://www.linkedin.com/jobs/view/1'), false)  // Cek: isExtensionUrl('https://www.linkedin.com/jobs/view/1') sama dengan false
  assert.equal(isExtensionUrl('https://karir.acme.test/x'), false)  // Cek: isExtensionUrl('https://karir.acme.test/x') sama dengan false
  assert.equal(isExtensionUrl('https://evil-jobstreet.com/x'), false)  // Cek: isExtensionUrl('https://evil-jobstreet.com/x') sama dengan false
  assert.equal(isExtensionUrl('https://id.jobstreet.com/x'), true)  // Cek: isExtensionUrl('https://id.jobstreet.com/x') sama dengan true
  assert.equal(isExtensionUrl('javascript:alert(1)'), false)  // Cek: isExtensionUrl('javascript:alert(1)') sama dengan false
  assert.equal(isExtensionUrl(null), false)  // Cek: isExtensionUrl(null) sama dengan false
})

// Tes: routesToExtension false untuk situs eksternal tak dikenal, email langsung di host asing, dan LinkedIn
test('routesToExtension: false untuk situs eksternal tak dikenal, email langsung di host asing, LinkedIn; true untuk portal login', () => {
  assert.equal(routesToExtension(classifyJobChannel({ external_url: 'https://karir.acme.test/lowongan/3' })), false)
  assert.equal(routesToExtension(classifyJobChannel({ external_url: 'https://karir.acme.test/x', description: 'Kirim ke hrd@acme.co.id' })), false)
  assert.equal(routesToExtension(classifyJobChannel({ external_url: 'https://www.linkedin.com/jobs/view/1' })), false)
  assert.equal(routesToExtension(classifyJobChannel({ external_url: 'https://id.jobstreet.com/id/job/1' })), true)
  assert.equal(routesToExtension(classifyJobChannel({ external_url: 'https://acme.myworkdayjobs.com/en/careers/job/1' })), true)
  // ATS publik diisi worker, bukan ekstensi.
  assert.equal(routesToExtension(classifyJobChannel({ external_url: 'https://boards.greenhouse.io/acme/jobs/2' })), false)
  assert.equal(routesToExtension(null), false)  // Cek: routesToExtension(null) sama dengan false
})

// Tes: situs eksternal tak dikenal tetap ke worker (apply), bukan extension_apply
test('approve: situs eksternal tak dikenal tetap ke worker (apply), bukan extension_apply', async () => {
  const { store, app } = await build({ approval_requests: [approval({ job_id: JOB_UNKNOWN })] })  // Siapkan
  const res = await approve(app)  // Setujui
  assert.equal(res.statusCode, 200, res.body)  // Cek: res.statusCode sama dengan 200
  assert.equal(res.json().apply_channel, 'worker')  // Cek: res.json().apply_channel sama dengan 'worker'
  assert.equal(res.json().extension_consent_required, undefined)  // Cek: res.json().extension_consent_required sama dengan undefined
  assert.equal(queueOf(store)[0].job_type, 'apply')  // Cek: queueOf(store)[0].job_type sama dengan 'apply'
  assert.equal(store.tables.approval_requests[0].apply_channel, 'worker')  // Cek: store.tables.approval_requests[0].apply_channel sama dengan 'worker'
})

// Tes: email langsung tidak diantrekan ke worker maupun ekstensi
test('approve: email langsung tidak diantrekan ke worker/ekstensi (E2E-01)', async () => {
  const { store, app } = await build({ approval_requests: [approval({ job_id: JOB_EMAIL })] })  // Siapkan
  const res = await approve(app)  // Setujui
  assert.equal(res.statusCode, 200, res.body)  // Cek: res.statusCode sama dengan 200
  assert.equal(res.json().apply_channel, 'email_direct')  // Cek: res.json().apply_channel sama dengan 'email_direct'
  assert.equal(res.json().extension_consent_required, undefined)  // Cek: res.json().extension_consent_required sama dengan undefined
  assert.equal(res.json().queue_job_id, null)  // Cek: res.json().queue_job_id sama dengan null
  assert.equal(queueOf(store).length, 0)  // Cek: queueOf(store).length sama dengan 0
})

// Tes: ATS publik ke worker; LinkedIn tidak diantrekan (manual)
test('approve: ATS publik ke worker; LinkedIn tidak diantrekan ke worker (manual, E2E-01), tanpa permintaan izin', async () => {
  const ats = await build({ approval_requests: [approval({ job_id: JOB_ATS })] })  // Siapkan ATS
  const resAts = await approve(ats.app)  // Setujui
  assert.equal(resAts.statusCode, 200, resAts.body)  // Cek: resAts.statusCode sama dengan 200
  assert.equal(resAts.json().apply_channel, 'worker', JOB_ATS)  // Cek: resAts.json().apply_channel sama dengan 'worker'
  assert.equal(resAts.json().extension_consent_required, undefined, JOB_ATS)  // Cek: resAts.json().extension_consent_required sama dengan undefined
  assert.equal(queueOf(ats.store)[0].job_type, 'apply', JOB_ATS)  // Cek: queueOf(ats.store)[0].job_type sama dengan 'apply'

  const li = await build({ approval_requests: [approval({ job_id: JOB_LINKEDIN })] })  // Siapkan LinkedIn
  const resLi = await approve(li.app)  // Setujui
  assert.equal(resLi.statusCode, 200, resLi.body)  // Cek: resLi.statusCode sama dengan 200
  assert.equal(resLi.json().apply_channel, 'manual', JOB_LINKEDIN)  // Cek: resLi.json().apply_channel sama dengan 'manual'
  assert.equal(resLi.json().extension_consent_required, undefined, JOB_LINKEDIN)  // Cek: resLi.json().extension_consent_required sama dengan undefined
  assert.equal(resLi.json().queue_job_id, null, JOB_LINKEDIN)  // Cek: resLi.json().queue_job_id sama dengan null
  assert.equal(queueOf(li.store).length, 0, JOB_LINKEDIN)  // Cek: queueOf(li.store).length sama dengan 0
})

// ---- Persetujuan kanal ekstensi langsung masuk antrean tanpa jeda izin ------------------------------------

// Tes: setujui portal login tanpa extension_auto_use langsung diantrekan ke extension_apply
test('approve portal login tanpa extension_auto_use: langsung diantrekan ke extension_apply tanpa meminta izin', async () => {
  const { store, app } = await build({ approval_requests: [approval()] })  // Siapkan
  const res = await approve(app)  // Setujui
  assert.equal(res.statusCode, 200, res.body)  // Cek: res.statusCode sama dengan 200
  const body = res.json()  // Isi respons
  assert.equal(body.success, true)  // Cek: body.success sama dengan true
  assert.equal(body.apply_channel, 'extension')  // Cek: body.apply_channel sama dengan 'extension'
  assert.equal(body.extension_consent_required, undefined)  // Cek: body.extension_consent_required sama dengan undefined
  assert.ok(body.queue_job_id)  // Cek: body.queue_job_id bernilai benar
  assert.equal(queueOf(store).length, 1)  // Cek: queueOf(store).length sama dengan 1
  assert.equal(queueOf(store)[0].job_type, 'extension_apply')  // Cek: queueOf(store)[0].job_type sama dengan 'extension_apply'
  assert.equal(store.tables.approval_requests[0].status, 'approved')  // Cek: store.tables.approval_requests[0].status sama dengan 'approved'
  assert.equal(store.tables.approval_requests[0].apply_channel, 'extension')  // Cek: store.tables.approval_requests[0].apply_channel sama dengan 'extension'
})

// Tes: setujui portal login dengan extension_auto_use false eksplisit tetap langsung diantrekan
test('approve portal login dengan extension_auto_use=false eksplisit: tetap langsung diantrekan', async () => {
  const { store, app } = await build({  // Siapkan
    approval_requests: [approval()],
    user_automation_settings: [{ id: 's1', user_id: USER_ID, extension_auto_use: false }],
  })
  const res = await approve(app)  // Setujui
  assert.equal(res.json().extension_consent_required, undefined)  // Cek: res.json().extension_consent_required sama dengan undefined
  assert.ok(res.json().queue_job_id)  // Cek: res.json().queue_job_id bernilai benar
  assert.equal(queueOf(store).length, 1)  // Cek: queueOf(store).length sama dengan 1
  assert.equal(queueOf(store)[0].job_type, 'extension_apply')  // Cek: queueOf(store)[0].job_type sama dengan 'extension_apply'
})

// Tes: setujui portal login dengan extension_auto_use true langsung extension_apply
test('approve portal login dengan extension_auto_use=true: langsung extension_apply', async () => {
  const { store, app } = await build({  // Siapkan
    approval_requests: [approval()],
    user_automation_settings: [{ id: 's1', user_id: USER_ID, extension_auto_use: true }],
  })
  const res = await approve(app)  // Setujui
  assert.equal(res.statusCode, 200, res.body)  // Cek: res.statusCode sama dengan 200
  assert.equal(res.json().apply_channel, 'extension')  // Cek: res.json().apply_channel sama dengan 'extension'
  assert.equal(res.json().extension_consent_required, undefined)  // Cek: res.json().extension_consent_required sama dengan undefined
  assert.ok(res.json().queue_job_id)  // Cek: res.json().queue_job_id bernilai benar
  assert.equal(queueOf(store)[0].job_type, 'extension_apply')  // Cek: queueOf(store)[0].job_type sama dengan 'extension_apply'
})

// Tes: setujui sebelum migrasi (kolom belum ada) tetap langsung diantrekan
test('approve sebelum migrasi (kolom extension_auto_use dan apply_channel belum ada): tetap langsung extension_apply', async () => {
  const { store, app } = await build(  // Siapkan dengan kolom yang hilang
    { approval_requests: [approval()] },
    { missingColumns: { user_automation_settings: ['extension_auto_use'], approval_requests: ['apply_channel'] } }
  )
  const res = await approve(app)  // Setujui
  assert.equal(res.statusCode, 200, res.body)  // Cek: res.statusCode sama dengan 200
  assert.equal(res.json().extension_consent_required, undefined)  // Cek: res.json().extension_consent_required sama dengan undefined
  assert.ok(res.json().queue_job_id)  // Cek: res.json().queue_job_id bernilai benar
  assert.equal(queueOf(store)[0].job_type, 'extension_apply')  // Cek: queueOf(store)[0].job_type sama dengan 'extension_apply'
  assert.equal(store.tables.approval_requests[0].status, 'approved')  // Cek: store.tables.approval_requests[0].status sama dengan 'approved'
})

// ---- POST /:id/extension-consent (tetap berfungsi untuk pengalihan manual/cadangan) -------------------

// Tes: persetujuan yang disetujui ulang manual diantrekan lewat extension-consent
test('extension-consent: persetujuan yang disetujui ulang manual diantrekan, payload sama dengan approve', async () => {
  const { store, app } = await build({ approval_requests: [approval({ status: 'approved', apply_channel: 'extension' })] })  // Siapkan
  const res = await consent(app, {})  // Panggil extension-consent
  assert.equal(res.statusCode, 200, res.body)  // Cek: res.statusCode sama dengan 200
  const body = res.json()  // Isi respons
  assert.equal(body.queued, true)  // Cek: body.queued sama dengan true
  assert.ok(body.queue_job_id)  // Cek: body.queue_job_id bernilai benar
  const rows = queueOf(store)  // Baris antrean
  assert.equal(rows.length, 1)  // Cek: rows.length sama dengan 1
  assert.equal(rows[0].job_type, 'extension_apply')  // Cek: rows[0].job_type sama dengan 'extension_apply'
  assert.equal(rows[0].status, 'pending')  // Cek: rows[0].status sama dengan 'pending'
  assert.equal(rows[0].user_id, USER_ID)  // Cek: rows[0].user_id sama dengan USER_ID
  assert.deepEqual(rows[0].payload, { job_id: JOB_PORTAL, application_id: 'app-1', approval_request_id: APPROVAL, approved: true })
  // Tanpa always: pilihan permanen tidak disimpan.
  assert.equal(store.tables.user_automation_settings.length, 0)
  assert.equal('extension_auto_use' in body, false)  // Cek: 'extension_auto_use' in body sama dengan false
})

// Tes: extension-consent always true menyimpan extension_auto_use; persetujuan berikutnya langsung diantrekan
test('extension-consent always:true menyimpan extension_auto_use, persetujuan berikutnya langsung diantrekan', async () => {
  const { store, app } = await build({ approval_requests: [approval({ status: 'approved', apply_channel: 'extension' })] })  // Siapkan
  const res = await consent(app, { always: true })  // Panggil dengan always true
  assert.equal(res.statusCode, 200, res.body)  // Cek: res.statusCode sama dengan 200
  assert.equal(res.json().extension_auto_use, true)  // Cek: res.json().extension_auto_use sama dengan true
  assert.equal(store.tables.user_automation_settings[0].user_id, USER_ID)  // Cek: store.tables.user_automation_settings[0].user_id sama dengan USER_ID
  assert.equal(store.tables.user_automation_settings[0].extension_auto_use, true)  // Cek: store.tables.user_automation_settings[0].extension_auto_use sama dengan true

  // Persetujuan kedua (lowongan sama tetapi baris lain) langsung diantrekan tanpa meminta izin.
  const second = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa0002'
  store.tables.approval_requests.push(approval({ id: second }))
  const res2 = await approve(app, second)  // Setujui persetujuan kedua
  assert.equal(res2.json().extension_consent_required, undefined)  // Cek: res2.json().extension_consent_required sama dengan undefined
  assert.ok(res2.json().queue_job_id)  // Cek: res2.json().queue_job_id bernilai benar
})

// Tes: always true memperbarui baris pengaturan yang sudah ada
test('extension-consent always:true memperbarui baris pengaturan yang sudah ada', async () => {
  const { store, app } = await build({  // Siapkan
    approval_requests: [approval({ status: 'approved', apply_channel: 'extension' })],
    user_automation_settings: [{ id: 's1', user_id: USER_ID, first_name: 'Budi', extension_auto_use: false }],
  })
  const res = await consent(app, { always: true })  // Panggil dengan always true
  assert.equal(res.statusCode, 200, res.body)  // Cek: res.statusCode sama dengan 200
  assert.equal(store.tables.user_automation_settings.length, 1)  // Cek: store.tables.user_automation_settings.length sama dengan 1
  assert.equal(store.tables.user_automation_settings[0].extension_auto_use, true)  // Cek: store.tables.user_automation_settings[0].extension_auto_use sama dengan true
  assert.equal(store.tables.user_automation_settings[0].first_name, 'Budi')  // Cek: store.tables.user_automation_settings[0].first_name sama dengan 'Budi'
})

// Tes: 409 bila sudah ada tugas apply atau extension_apply yang aktif
test('extension-consent: 409 bila sudah ada tugas apply atau extension_apply aktif', async () => {
  for (const job_type of ['apply', 'extension_apply']) {  // Untuk dua jenis tugas
    for (const status of ['pending', 'processing']) {  // Untuk dua status aktif
      const { store, app } = await build({  // Siapkan
        approval_requests: [approval({ status: 'approved', apply_channel: job_type === 'apply' ? 'worker' : 'extension' })],
        automation_queue: [{ id: 'q1', user_id: USER_ID, job_type, status, payload: { approval_request_id: APPROVAL } }],
      })
      const res = await consent(app, { always: true })  // Panggil
      assert.equal(res.statusCode, 409, `${job_type}/${status}`)  // Cek: res.statusCode sama dengan 409
      assert.equal(res.json().code, 'already_active')  // Cek: res.json().code sama dengan 'already_active'
      assert.equal(store.tables.automation_queue.length, 1)  // Cek: store.tables.automation_queue.length sama dengan 1
      assert.equal(store.tables.user_automation_settings.length, 0, 'pilihan permanen tidak disimpan bila gagal')  // Cek: store.tables.user_automation_settings.length sama dengan 0 (pilihan permanen tidak disimpan bila gagal)
    }
  }
})

// Tes: dua panggilan beruntun; yang kedua 409 dan antrean tetap satu
test('extension-consent: dua panggilan beruntun, yang kedua 409 dan antrean tetap satu', async () => {
  const { store, app } = await build({ approval_requests: [approval({ status: 'approved', apply_channel: 'extension' })] })  // Siapkan
  const a = await consent(app, {})  // Panggilan pertama
  const b = await consent(app, {})  // Panggilan kedua
  assert.equal(a.statusCode, 200)  // Cek: a.statusCode sama dengan 200
  assert.equal(b.statusCode, 409)  // Cek: b.statusCode sama dengan 409
  assert.equal(queueOf(store).length, 1)  // Cek: queueOf(store).length sama dengan 1
})

// Tes: dua permintaan bersamaan; tepat satu yang masuk antrean
test('extension-consent: dua permintaan bersamaan, tepat satu yang masuk antrean', async () => {
  const { store, app } = await build({ approval_requests: [approval({ status: 'approved', apply_channel: 'extension' })] })  // Siapkan
  const [a, b] = await Promise.all([consent(app, {}), consent(app, {})])  // Dua panggilan sekaligus
  assert.deepEqual([a.statusCode, b.statusCode].sort(), [200, 409])  // Cek: [a.statusCode, b.statusCode].sort() berisi sama persis dengan [200, 409]
  assert.equal(queueOf(store).length, 1)  // Cek: queueOf(store).length sama dengan 1
})

// Tes: 409 sesudah lamaran terkirim (log success) atau klaim kirim terpakai
test('extension-consent: 409 sesudah lamaran terkirim (log success) atau klaim kirim terpakai', async () => {
  const sent = await build({  // Skenario sudah terkirim
    approval_requests: [approval({ status: 'approved' })],
    application_logs: [{ id: 'l1', user_id: USER_ID, status: 'success', details: { approval_request_id: APPROVAL } }],
  })
  const r1 = await consent(sent.app, {})  // Panggil
  assert.equal(r1.statusCode, 409)  // Cek: r1.statusCode sama dengan 409
  assert.equal(r1.json().code, 'already_submitted')  // Cek: r1.json().code sama dengan 'already_submitted'
  assert.equal(queueOf(sent.store).length, 0)  // Cek: queueOf(sent.store).length sama dengan 0

  const claimed = await build({  // Skenario klaim terpakai
    approval_requests: [approval({ status: 'approved' })],
    approval_submit_claims: [{ approval_request_id: APPROVAL, status: 'claimed' }],
  })
  const r2 = await consent(claimed.app, {})  // Panggil
  assert.equal(r2.statusCode, 409)  // Cek: r2.statusCode sama dengan 409
  assert.equal(queueOf(claimed.store).length, 0)  // Cek: queueOf(claimed.store).length sama dengan 0
})

// Tes: kedaluwarsa 410, belum disetujui 409, bukan milik pengguna 404, tanpa login 401, dan id tidak sah 400
test('extension-consent: kedaluwarsa 410, belum disetujui 409, bukan milik pengguna 404, tanpa login 401, id rusak 400', async () => {
  const expired = await build({ approval_requests: [approval({ status: 'approved', expires_at: PAST })] })  // Kedaluwarsa
  assert.equal((await consent(expired.app, {})).statusCode, 410)  // Cek: (await consent(expired.app, {})).statusCode sama dengan 410
  assert.equal(queueOf(expired.store).length, 0)  // Cek: queueOf(expired.store).length sama dengan 0

  const pending = await build({ approval_requests: [approval({ status: 'pending' })] })  // Masih pending
  const rp = await consent(pending.app, {})  // Panggil
  assert.equal(rp.statusCode, 409)  // Cek: rp.statusCode sama dengan 409
  assert.equal(rp.json().code, 'not_approved')  // Cek: rp.json().code sama dengan 'not_approved'

  const rejected = await build({ approval_requests: [approval({ status: 'rejected' })] })  // Ditolak
  assert.equal((await consent(rejected.app, {})).statusCode, 409)  // Cek: (await consent(rejected.app, {})).statusCode sama dengan 409

  const foreign = await build({ approval_requests: [approval({ status: 'approved', user_id: OTHER_USER_ID })] })  // Milik pengguna lain
  const rf = await consent(foreign.app, {})  // Panggil
  assert.equal(rf.statusCode, 404)  // Cek: rf.statusCode sama dengan 404
  assert.equal(queueOf(foreign.store).length, 0)  // Cek: queueOf(foreign.store).length sama dengan 0

  const anon = await build({ approval_requests: [approval({ status: 'approved' })] }, {}, null)  // Tanpa login
  assert.equal((await consent(anon.app, {})).statusCode, 401)  // Cek: (await consent(anon.app, {})).statusCode sama dengan 401

  const bad = await build({ approval_requests: [approval({ status: 'approved' })] })  // Id tidak sah
  assert.equal((await consent(bad.app, {}, 'bukan-uuid')).statusCode, 400)  // Cek: (await consent(bad.app, {}, 'bukan-uuid')).statusCode sama dengan 400
})

// Tes: LinkedIn (manual saja) ditolak 409 manual_only
test('extension-consent: LinkedIn (manual saja) ditolak 409 manual_only', async () => {
  const { store, app } = await build({ approval_requests: [approval({ status: 'approved', job_id: JOB_LINKEDIN, apply_channel: 'worker' })] })  // Siapkan
  const res = await consent(app, {})  // Panggil
  assert.equal(res.statusCode, 409)  // Cek: res.statusCode sama dengan 409
  assert.equal(res.json().code, 'manual_only')  // Cek: res.json().code sama dengan 'manual_only'
  assert.equal(queueOf(store).length, 0)  // Cek: queueOf(store).length sama dengan 0
})

// Tes: host tak didukung ekstensi dan email_direct ditolak 409
test('extension-consent: host tak didukung ekstensi (JOB_UNKNOWN) dan email_direct ditolak 409 not_extension_channel (J5-02)', async () => {
  for (const job_id of [JOB_UNKNOWN, JOB_EMAIL]) {  // Untuk dua jenis lowongan
    const { store, app } = await build({  // Siapkan
      approval_requests: [approval({ status: 'approved', job_id, apply_channel: 'worker' })],
    })
    const res = await consent(app, { always: true })  // Panggil
    assert.equal(res.statusCode, 409, job_id)  // Cek: res.statusCode sama dengan 409
    assert.equal(res.json().code, 'not_extension_channel', job_id)  // Cek: res.json().code sama dengan 'not_extension_channel'
    assert.equal(queueOf(store).length, 0, job_id)  // Cek: queueOf(store).length sama dengan 0
    assert.equal(store.tables.user_automation_settings.length, 0, job_id)  // Cek: store.tables.user_automation_settings.length sama dengan 0
  }
})

// Tes: worker pada ATS dikenal berhenti auth_required, lalu dialihkan ke ekstensi
test('extension-consent: worker pada ATS dikenal (JOB_ATS) berhenti auth_required, belum terkirim: dialihkan ke ekstensi', async () => {
  const { store, app } = await build({  // Siapkan
    approval_requests: [approval({ status: 'approved', job_id: JOB_ATS, apply_channel: 'worker' })],
    automation_queue: [
      {
        id: 'q-old', user_id: USER_ID, job_type: 'apply', status: 'completed',
        payload: { approval_request_id: APPROVAL, job_id: JOB_ATS },
        result: { status: 'blocked', reason: 'auth_required' },
      },
    ],
    application_logs: [{ id: 'l1', user_id: USER_ID, status: 'blocked', details: { approval_request_id: APPROVAL, reason: 'auth_required' } }],
  })
  const res = await consent(app, { always: false })  // Panggil
  assert.equal(res.statusCode, 200, res.body)  // Cek: res.statusCode sama dengan 200
  const ext = store.tables.automation_queue.find((r: any) => r.job_type === 'extension_apply')  // Tugas extension_apply
  assert.ok(ext)  // Cek: ext bernilai benar
  assert.equal(ext.status, 'pending')  // Cek: ext.status sama dengan 'pending'
  assert.equal(store.tables.approval_requests[0].apply_channel, 'extension')  // Cek: store.tables.approval_requests[0].apply_channel sama dengan 'extension'
})

// Tes: kanal persetujuan dikembalikan bila antre gagal (tidak terkunci di kanal ekstensi)
test('extension-consent: kanal approval dikembalikan bila antre gagal (tidak terkunci di kanal ekstensi)', async () => {
  const { store, app } = await build(  // Siapkan
    { approval_requests: [approval({ status: 'approved', job_id: JOB_ATS, apply_channel: 'worker' })] },
    { failTables: { automation_queue: { code: 'XX000', message: 'boom' } } }
  )
  const res = await consent(app, {})  // Panggil
  assert.equal(res.statusCode, 500)  // Cek: res.statusCode sama dengan 500
  assert.equal(res.json().code, 'consent_failed')  // Cek: res.json().code sama dengan 'consent_failed'
  assert.doesNotMatch(res.body, /boom/)  // Cek: res.body tidak cocok dengan pola /boom/
  assert.equal(store.tables.approval_requests[0].apply_channel, 'worker')  // Cek: store.tables.approval_requests[0].apply_channel sama dengan 'worker'
})

// Tes: decideExtensionConsent mengikuti urutan aturan
test('decideExtensionConsent: urutan aturan', () => {
  const now = new Date('2026-11-24T10:00:00Z')  // Waktu acuan
  const base = { approval: { status: 'approved', expires_at: '2026-11-25T10:00:00Z', job_id: 'j' }, now, usedCount: 0, activeCount: 0, totalCount: 0 }  // Data dasar
  assert.deepEqual(decideExtensionConsent(base), { ok: true })  // Cek: decideExtensionConsent(base) berisi sama persis dengan { ok: true }
  assert.equal((decideExtensionConsent({ ...base, approval: null }) as any).status, 404)  // Cek: (decideExtensionConsent({ ...base, approval: null })).status sama dengan 404
  assert.equal((decideExtensionConsent({ ...base, usedCount: 1, activeCount: 1 }) as any).code, 'already_submitted')
  assert.equal((decideExtensionConsent({ ...base, activeCount: 1 }) as any).code, 'already_active')  // Cek: (decideExtensionConsent({ ...base, activeCount: 1 })).code sama dengan 'already_active'
  assert.equal((decideExtensionConsent({ ...base, totalCount: MAX_RUNS_PER_APPROVAL }) as any).status, 429)
})
