// Berkas tes ini menguji: services/extension-planner.js. Isinya 5 skenario uji memakai node:test (padanan PHPUnit atau Pest di Laravel).
// Cara kerja: database Supabase dipalsukan di memori; route dites lewat app.inject (permintaan HTTP palsu tanpa jaringan); model AI dipalsukan (stub).
// Jalankan: npx tsx --test tests/extension-routes.test.ts
// Mock berarti objek pengganti agar tes tidak memanggil layanan sungguhan (padanan Http::fake atau Queue::fake di Laravel).
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { ExtensionPlanner } from '../services/extension-planner.js'  // Impor ExtensionPlanner dari ../services/extension-planner.js
import { buildApp, makeExtensionTestDb, OTHER_USER_ID, USER_ID, VALID_PNG_BASE64 } from './extension-test-db.js'  // Impor buildApp, makeExtensionTestDb, OTHER_USER_ID, USER_ID, VA... dari ./extension-test-db.js

// Skenario uji: POST /api/extension/token & GET /pending-approvals: mengeluarkan token scoped dan memfilter LinkedIn/yang terpakai
test('POST /api/extension/token & GET /pending-approvals: mengeluarkan token scoped dan memfilter LinkedIn/yang terpakai', async () => {
  const now = new Date('2026-11-23T12:00:00Z')  // Buat objek Date
  const future = new Date('2026-11-24T12:00:00Z').toISOString()  // Buat objek Date
  const store = makeExtensionTestDb({  // Siapkan database palsu di memori
    approval_requests: [
      { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1', user_id: USER_ID, job_id: 'job-kalibrr', application_id: 'app-1', status: 'approved', expires_at: future, cover_letter: 'Halo tim' },  // Baris data uji dengan id aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1
      { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2', user_id: USER_ID, job_id: 'job-linkedin', application_id: 'app-2', status: 'approved', expires_at: future },  // Baris data uji dengan id aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2
      { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa3', user_id: USER_ID, job_id: 'job-used', application_id: 'app-3', status: 'approved', expires_at: future },  // Baris data uji dengan id aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa3
    ],
    jobs: [
      { id: 'job-kalibrr', title: 'Backend Engineer', company: 'Acme', platform_source: 'kalibrr', external_url: 'https://www.kalibrr.com/c/acme/jobs/1', description: '' },  // Baris data uji dengan id job-kalibrr
      { id: 'job-linkedin', title: 'Staff Dev', company: 'Beta', platform_source: 'linkedin', external_url: 'https://www.linkedin.com/jobs/view/123', description: '' },  // Baris data uji dengan id job-linkedin
      { id: 'job-used', title: 'QA', company: 'Gamma', platform_source: 'glints', external_url: 'https://glints.com/id/opportunities/jobs/1', description: '' },  // Baris data uji dengan id job-used
    ],
    application_logs: [
      { user_id: USER_ID, job_id: 'job-used', action: 'apply', status: 'success', details: { approval_request_id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa3' } },  // Baris data uji
    ],
  })

  const noAuthApp = buildApp({ db: store.db, primaryUserId: null, now: () => now.getTime() })  // Panggil buildApp
  const unauthRes = await noAuthApp.inject({ method: 'POST', url: '/api/extension/token' })  // Panggil noAuthApp.inject
  assert.equal(unauthRes.statusCode, 401)  // Cek: unauthRes.statusCode sama dengan 401

  const app = buildApp({ db: store.db, primaryUserId: USER_ID, now: () => now.getTime() })  // Aplikasi ekstensi uji dengan database palsu
  const tokRes = await app.inject({ method: 'POST', url: '/api/extension/token' })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
  assert.equal(tokRes.statusCode, 200)  // Cek: tokRes.statusCode sama dengan 200
  const { token } = tokRes.json()  // Panggil tokRes.json

  const listRes = await app.inject({  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
    method: 'GET',  // Field method pada data uji
    url: '/api/extension/pending-approvals',  // Field url pada data uji
    headers: { authorization: `Bearer ${token}` },  // Field headers pada data uji
  })
  assert.equal(listRes.statusCode, 200)  // Cek: listRes.statusCode sama dengan 200
  const { items } = listRes.json()  // Panggil listRes.json
  assert.equal(items.length, 1)  // Cek: items.length sama dengan 1
  assert.equal(items[0].approvalId, 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1')  // Cek: items[0].approvalId sama dengan 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1'
  assert.equal(items[0].channel, 'auth_portal')  // Cek: items[0].channel sama dengan 'auth_portal'
})

// Skenario uji: POST /api/extension/plan-form: menolak LinkedIn, memblokir ai_prohibited tanpa memanggil AI, dan merencanakan radio+saved+AI
test('POST /api/extension/plan-form: menolak LinkedIn, memblokir ai_prohibited tanpa memanggil AI, dan merencanakan radio+saved+AI', async () => {
  const now = new Date('2026-11-23T12:00:00Z')  // Buat objek Date
  const future = new Date('2026-11-24T12:00:00Z').toISOString()  // Buat objek Date
  const approvalId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1'
  let aiCalls = 0  // Variabel penampung aiCalls
  let capturedPrompt = ''  // Variabel penampung capturedPrompt

  const planner = new ExtensionPlanner(  // Planner dengan pemanggil model AI palsu (stub)
    async (req) => {
      aiCalls++
      capturedPrompt = req.user
      assert.match(req.system, /<untrusted_form_controls>/)  // Cek: req.system cocok dengan pola /<untrusted_form_controls>/
      return {
        model: 'mock-model',  // Field model pada data uji
        text: JSON.stringify({
          actions: [
            { controlId: 'c-city', value: '{{city}}' },  // Balasan model: isi c-city dengan '{{city}}'
            { controlId: 'c-secret', value: 'hack' },  // Balasan model: isi c-secret dengan 'hack'
          ],
        }),
      }
    },
    () => now.getTime()
  )

  const store = makeExtensionTestDb({  // Siapkan database palsu di memori
    approval_requests: [
      { id: approvalId, user_id: USER_ID, job_id: 'job-1', application_id: 'app-1', status: 'approved', expires_at: future, cover_letter: 'Surat' },  // Baris data uji
    ],
    jobs: [{ id: 'job-1', title: 'Backend', company: 'Acme', description: 'Node.js role' }],  // Field jobs pada data uji
    profiles: [{ id: USER_ID, full_name: 'Budi Santoso', location: 'Jakarta Selatan, Indonesia', phone: '0812345' }],  // Field profiles pada data uji
    user_automation_settings: [{ user_id: USER_ID, email: 'budi@example.id', require_visa: 'No', use_ai: true }],  // Field user_automation_settings pada data uji
    user_form_answers: [{ user_id: USER_ID, question_key: 'are you willing to relocate', question_label: 'Are you willing to relocate?', answer: 'Yes' }],  // Field user_form_answers pada data uji
  })

  const app = buildApp({ db: store.db, primaryUserId: USER_ID, planner, now: () => now.getTime() })  // Aplikasi ekstensi uji dengan database palsu
  const { token } = (await app.inject({ method: 'POST', url: '/api/extension/token' })).json()

  // 1. LinkedIn ditolak keras (403).
  const liRes = await app.inject({
    method: 'POST',  // Field method pada data uji
    url: '/api/extension/plan-form',  // Field url pada data uji
    headers: { authorization: `Bearer ${token}` },  // Field headers pada data uji
    payload: { approvalId, pageUrl: 'https://www.linkedin.com/jobs/view/1', controls: [] },  // Field payload pada data uji
  })
  assert.equal(liRes.statusCode, 403)  // Cek: liRes.statusCode sama dengan 403
  assert.equal(liRes.json().code, 'linkedin_manual_only')  // Cek: liRes.json().code sama dengan 'linkedin_manual_only'
  assert.equal(aiCalls, 0)  // Cek: aiCalls sama dengan 0

  // 2. Canonical / larangan AI berhenti tanpa mengisi atau memanggil AI.
  const noAiRes = await app.inject({
    method: 'POST',  // Field method pada data uji
    url: '/api/extension/plan-form',  // Field url pada data uji
    headers: { authorization: `Bearer ${token}` },  // Field headers pada data uji
    payload: {
      approvalId,
      pageUrl: 'https://jobs.canonical.com/apply/1',  // Field pageUrl pada data uji
      noticeText: 'Please confirm your application is written in your own words without artificial intelligence.',  // Field noticeText pada data uji
      controls: [{ controlId: 'c1', kind: 'textarea', label: 'Why Canonical?', required: true }],  // Field controls pada data uji
    },
  })
  assert.equal(noAiRes.statusCode, 200)  // Cek: noAiRes.statusCode sama dengan 200
  assert.equal(noAiRes.json().blocked, 'ai_prohibited')  // Cek: noAiRes.json().blocked sama dengan 'ai_prohibited'
  assert.equal(noAiRes.json().actions.length, 0)  // Cek: noAiRes.json().actions.length sama dengan 0
  assert.equal(aiCalls, 0)  // Cek: aiCalls sama dengan 0

  // 3. Perencanaan normal: password/secret dibuang, radio memakai jawaban tersimpan, token disubstitusi, pertanyaan wajib sisa dicatat.
  const okRes = await app.inject({
    method: 'POST',  // Field method pada data uji
    url: '/api/extension/plan-form',  // Field url pada data uji
    headers: { authorization: `Bearer ${token}` },  // Field headers pada data uji
    payload: {
      approvalId,
      pageUrl: 'https://www.kalibrr.com/c/acme/jobs/1/apply',  // Field pageUrl pada data uji
      controls: [
        { controlId: 'c-pass', kind: 'text', inputType: 'password', label: 'Password', required: true },  // Kontrol uji c-pass: jenis text, label Password
        { controlId: 'c-secret', kind: 'text', label: 'Account OTP Code', required: false },  // Kontrol uji c-secret: jenis text, label Account OTP Code
        { controlId: 'c-name', kind: 'text', label: 'Full Name', required: true },  // Kontrol uji c-name: jenis text, label Full Name
        { controlId: 'c-reloc', kind: 'radio', groupLabel: 'Are you willing to relocate?', label: 'Yes / No', options: ['Yes', 'No'], required: true },  // Kontrol uji c-reloc: jenis radio, label Yes / No
        { controlId: 'c-city', kind: 'text', label: 'Current City', required: true },  // Kontrol uji c-city: jenis text, label Current City
        { controlId: 'c-custom', kind: 'textarea', label: 'Describe a distributed system project', required: true },  // Kontrol uji c-custom: jenis textarea, label Describe a distributed system project
      ],
    },
  })
  assert.equal(okRes.statusCode, 200)  // Cek: okRes.statusCode sama dengan 200
  const planned = okRes.json()  // Panggil okRes.json
  assert.equal(planned.blocked, null)  // Cek: planned.blocked sama dengan null
  assert.equal(aiCalls, 1)  // Cek: aiCalls sama dengan 1
  assert.match(capturedPrompt, /<untrusted_form_controls>/)  // Cek: capturedPrompt cocok dengan pola /<untrusted_form_controls>/
  assert.ok(!capturedPrompt.includes('c-pass'))  // Cek: capturedPrompt.includes('c-pass') bernilai salah
  assert.ok(!planned.actions.some((a: any) => a.controlId === 'c-pass' || a.controlId === 'c-secret'))
  assert.deepEqual(planned.actions.find((a: any) => a.controlId === 'c-name'), { controlId: 'c-name', kind: 'text', value: 'Budi Santoso', source: 'fact' })
  assert.deepEqual(planned.actions.find((a: any) => a.controlId === 'c-reloc'), { controlId: 'c-reloc', kind: 'radio', value: 'Yes', source: 'saved' })
  assert.deepEqual(planned.actions.find((a: any) => a.controlId === 'c-city'), { controlId: 'c-city', kind: 'text', value: 'Jakarta Selatan', source: 'ai' })
  // Kolom wajib yang tersisa lebih dulu, lalu kontrol rahasia opsional sebagai `secret_skip` (tidak diisi, tidak ke AI).
  assert.deepEqual(planned.pendingQuestions, [
    { key: 'describe a distributed system project', label: 'Describe a distributed system project', kind: 'textarea', required: true },  // Baris data uji
    { key: 'account otp code', label: 'Account OTP Code', kind: 'secret_skip', required: false },  // Baris data uji
  ])
  assert.deepEqual(planned.fileTargets, [])  // Cek: planned.fileTargets berisi sama persis dengan []
  assert.equal(planned.aiError, null)  // Cek: planned.aiError sama dengan null
})

// Skenario uji: authorize-submit & report-run: 1 approval = 1 submission, validasi PNG magic bytes, upload ke folder userId, majukan ai_applications
test('authorize-submit & report-run: 1 approval = 1 submission, validasi PNG magic bytes, upload ke folder userId, majukan ai_applications', async () => {
  const now = new Date('2026-11-23T12:00:00Z')  // Buat objek Date
  const future = new Date('2026-11-24T12:00:00Z').toISOString()  // Buat objek Date
  const approvalId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1'

  const store = makeExtensionTestDb({  // Siapkan database palsu di memori
    approval_requests: [
      { id: approvalId, user_id: USER_ID, job_id: 'job-1', application_id: 'app-1', status: 'approved', expires_at: future },  // Baris data uji
      { id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb2', user_id: OTHER_USER_ID, job_id: 'job-2', application_id: 'app-2', status: 'approved', expires_at: future },  // Baris data uji dengan id bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb2
    ],
    jobs: [{ id: 'job-1', platform_source: 'kalibrr', title: 'BE', company: 'Acme', external_url: 'https://www.kalibrr.com/c/acme/jobs/1' }],  // Field jobs pada data uji
    ai_applications: [{ id: 'app-1', user_id: USER_ID, job_id: 'job-1', status: 'draft' }],  // Field ai_applications pada data uji
    subscriptions: [{ user_id: USER_ID, ai_model_tier: 'free' }],  // Field subscriptions pada data uji
  })

  const app = buildApp({ db: store.db, primaryUserId: USER_ID, now: () => now.getTime() })  // Aplikasi ekstensi uji dengan database palsu
  const { token } = (await app.inject({ method: 'POST', url: '/api/extension/token' })).json()

  // Kolom wajib masih ada -> 409
  const incompleteAuth = await app.inject({
    method: 'POST',  // Field method pada data uji
    url: '/api/extension/authorize-submit',  // Field url pada data uji
    headers: { authorization: `Bearer ${token}` },  // Field headers pada data uji
    payload: { approvalId, jobId: 'job-1', pageUrl: 'https://www.kalibrr.com/apply', missingRequiredCount: 2 },  // Field payload pada data uji
  })
  assert.equal(incompleteAuth.statusCode, 409)  // Cek: incompleteAuth.statusCode sama dengan 409

  // Otorisasi sah -> 200
  const okAuth = await app.inject({
    method: 'POST',  // Field method pada data uji
    url: '/api/extension/authorize-submit',  // Field url pada data uji
    headers: { authorization: `Bearer ${token}` },  // Field headers pada data uji
    payload: { approvalId, jobId: 'job-1', pageUrl: 'https://www.kalibrr.com/apply', missingRequiredCount: 0 },
  })
  assert.equal(okAuth.statusCode, 200)  // Cek: okAuth.statusCode sama dengan 200
  assert.equal(okAuth.json().authorized, true)  // Cek: okAuth.json().authorized sama dengan true

  // Laporan non-kirim dengan file bukan PNG asli ditolak (400) dan tidak menulis log.
  const badPngRes = await app.inject({
    method: 'POST',
    url: '/api/extension/report-run',
    headers: { authorization: `Bearer ${token}` },
    payload: {
      approvalId,
      jobId: 'job-1',
      pageUrl: 'https://www.kalibrr.com/apply',
      outcome: 'ready',
      filledCount: 5,
      filledScreenshot: Buffer.from('<script>alert(1)</script>').toString('base64'),
    },
  })
  assert.equal(badPngRes.statusCode, 400)  // Cek: badPngRes.statusCode sama dengan 400
  assert.equal(badPngRes.json().code, 'invalid_screenshot_png')  // Cek: badPngRes.json().code sama dengan 'invalid_screenshot_png'
  assert.equal(store.tables.application_logs.length, 0)  // Cek: store.tables.application_logs.length sama dengan 0

  // Pelaporan submitted pertama berhasil + upload ke `${USER_ID}/ext-...` + status app maju ke `submitted`
  const firstReport = await app.inject({
    method: 'POST',
    url: '/api/extension/report-run',
    headers: { authorization: `Bearer ${token}` },
    payload: {
      approvalId,
      jobId: 'job-1',
      pageUrl: 'https://www.kalibrr.com/c/acme/jobs/1/submitted?secret=query',
      outcome: 'submitted',
      filledCount: 6,
      remainingRequired: 0,
      filledScreenshot: `data:image/png;base64,${VALID_PNG_BASE64}`,
      afterScreenshot: VALID_PNG_BASE64,
    },
  })
  assert.equal(firstReport.statusCode, 200)  // Cek: firstReport.statusCode sama dengan 200
  const reportBody = firstReport.json()  // Panggil firstReport.json
  assert.equal(reportBody.logStatus, 'success')  // Cek: reportBody.logStatus sama dengan 'success'
  assert.equal(reportBody.applicationStatus, 'submitted')  // Cek: reportBody.applicationStatus sama dengan 'submitted'
  assert.ok(reportBody.screenshots.filledPath?.startsWith(`${USER_ID}/ext-`))  // Cek: reportBody.screenshots.filledPath?.startsWith(`${USER_ID}/ext-`) bernilai benar
  assert.ok(reportBody.screenshots.afterPath?.startsWith(`${USER_ID}/ext-`))  // Cek: reportBody.screenshots.afterPath?.startsWith(`${USER_ID}/ext-`) bernilai benar
  assert.equal(store.uploads.length, 2)  // Cek: store.uploads.length sama dengan 2
  assert.equal(store.uploads[0].bucket, 'agent-screenshots')  // Cek: store.uploads[0].bucket sama dengan 'agent-screenshots'
  assert.equal(store.uploads[0].contentType, 'image/png')  // Cek: store.uploads[0].contentType sama dengan 'image/png'
  assert.equal(store.tables.ai_applications[0].status, 'submitted')  // Cek: store.tables.ai_applications[0].status sama dengan 'submitted'
  // Pastikan query string yang sensitif dibuang dari final_url di log
  assert.equal(store.tables.application_logs[0].details.final_url, 'https://www.kalibrr.com/c/acme/jobs/1/submitted')

  // Approval yang sama dipakai lagi -> ditolak (409 approval_already_used)!
  const replayAuth = await app.inject({
    method: 'POST',
    url: '/api/extension/authorize-submit',
    headers: { authorization: `Bearer ${token}` },
    payload: { approvalId, jobId: 'job-1', pageUrl: 'https://www.kalibrr.com/apply', missingRequiredCount: 0 },
  })
  assert.equal(replayAuth.statusCode, 409)  // Cek: replayAuth.statusCode sama dengan 409
  assert.equal(replayAuth.json().code, 'approval_already_used')  // Cek: replayAuth.json().code sama dengan 'approval_already_used'

  const replayReport = await app.inject({  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
    method: 'POST',
    url: '/api/extension/report-run',
    headers: { authorization: `Bearer ${token}` },
    payload: { approvalId, jobId: 'job-1', pageUrl: 'https://www.kalibrr.com/apply', outcome: 'submitted', filledCount: 6 },
  })
  assert.equal(replayReport.statusCode, 409)  // Cek: replayReport.statusCode sama dengan 409
})

// Skenario uji: plan-form: kolom polos "Name" (_systemfield_name) diisi full_name, tetapi "High School Name" dan "Company Name" tidak
test('plan-form: kolom polos "Name" (_systemfield_name) diisi full_name, tetapi "High School Name" dan "Company Name" tidak', async () => {
  const now = new Date('2026-11-23T12:00:00Z')  // Buat objek Date
  const future = new Date('2026-11-24T12:00:00Z').toISOString()  // Buat objek Date
  const approvalId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa9'
  const planner = new ExtensionPlanner(  // Planner dengan pemanggil model AI palsu (stub)
    async () => ({ model: 'test-model', text: '{"actions":[]}' }),
    () => now.getTime()
  )
  const store = makeExtensionTestDb({  // Siapkan database palsu di memori
    approval_requests: [{ id: approvalId, user_id: USER_ID, job_id: 'job-1', application_id: 'app-1', status: 'approved', expires_at: future }],
    jobs: [{ id: 'job-1', title: 'SDK Engineer', company: 'Supabase', description: '' }],
    profiles: [{ id: USER_ID, full_name: 'Hans Gunawan', location: 'Yogyakarta, Indonesia' }],
  })
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, planner, now: () => now.getTime() })  // Aplikasi ekstensi uji dengan database palsu
  const { token } = (await app.inject({ method: 'POST', url: '/api/extension/token' })).json()

  const res = await app.inject({  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
    method: 'POST',
    url: '/api/extension/plan-form',
    headers: { authorization: `Bearer ${token}` },
    payload: {
      approvalId,
      pageUrl: 'https://jobs.ashbyhq.com/supabase/test/application',
      controls: [
        { controlId: 'c-name', kind: 'text', name: '_systemfield_name', label: 'Name', required: true },  // Kontrol uji c-name: jenis text, label Name
        { controlId: 'c-hs', kind: 'text', label: 'High School Name', required: true },  // Kontrol uji c-hs: jenis text, label High School Name
        { controlId: 'c-co', kind: 'text', label: 'Company Name', required: false },  // Kontrol uji c-co: jenis text, label Company Name
      ],
    },
  })
  assert.equal(res.statusCode, 200, res.body)  // Cek: res.statusCode sama dengan 200
  const body = res.json()  // Panggil res.json
  assert.deepEqual(body.actions.find((a: any) => a.controlId === 'c-name'), {
    controlId: 'c-name',
    kind: 'text',
    value: 'Hans Gunawan',
    source: 'fact',
  })
  assert.equal(body.actions.find((a: any) => a.controlId === 'c-hs'), undefined)  // Cek: body.actions.find((a: any) => a.controlId === 'c-hs') sama dengan undefined
  assert.equal(body.actions.find((a: any) => a.controlId === 'c-co'), undefined)  // Cek: body.actions.find((a: any) => a.controlId === 'c-co') sama dengan undefined
})

// Skenario uji: plan-form: kolom berlabel "Portofolio (Link) if any :" diisi portfolio_url secara deterministik
test('plan-form: kolom berlabel "Portofolio (Link) if any :" diisi portfolio_url secara deterministik', async () => {
  const now = new Date('2026-11-23T12:00:00Z')  // Buat objek Date
  const future = new Date('2026-11-24T12:00:00Z').toISOString()  // Buat objek Date
  const approvalId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa8'
  const planner = new ExtensionPlanner(  // Planner dengan pemanggil model AI palsu (stub)
    async () => ({ model: 'test-model', text: '{"actions":[]}' }),
    () => now.getTime()
  )
  const store = makeExtensionTestDb({  // Siapkan database palsu di memori
    approval_requests: [{ id: approvalId, user_id: USER_ID, job_id: 'job-1', application_id: 'app-1', status: 'approved', expires_at: future }],
    jobs: [{ id: 'job-1', title: 'AI-Native Software Engineer', company: 'BIOTA Smart Home', description: '' }],
    profiles: [{ id: USER_ID, full_name: 'Hans Gunawan', portfolio_url: 'https://hans-porto-web.vercel.app' }],
  })
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, planner, now: () => now.getTime() })  // Aplikasi ekstensi uji dengan database palsu
  const { token } = (await app.inject({ method: 'POST', url: '/api/extension/token' })).json()

  const res = await app.inject({  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
    method: 'POST',
    url: '/api/extension/plan-form',
    headers: { authorization: `Bearer ${token}` },
    payload: {
      approvalId,
      pageUrl: 'https://apply.workable.com/j/test',
      controls: [
        { controlId: 'c-porto', kind: 'text', label: 'Portofolio (Link) if any :', required: true },  // Kontrol uji c-porto: jenis text, label Portofolio (Link) if any :
      ],
    },
  })
  assert.equal(res.statusCode, 200, res.body)  // Cek: res.statusCode sama dengan 200
  assert.deepEqual(res.json().actions.find((a: any) => a.controlId === 'c-porto'), {
    controlId: 'c-porto',
    kind: 'text',
    value: 'https://hans-porto-web.vercel.app',
    source: 'fact',
  })
})
