// Tes integrasi untuk route POST /api/extension/classify-submit (api/routes/extension) dan createSubmitClassifier: menggolongkan teks halaman sesudah klik Submit menjadi sebuah verdict (kesimpulan) lewat model AI.
// Yang dijamin: hanya dari token sah dan persetujuan sah, teks dipotong dan email atau telepon disamarkan sebelum ke model, dan kegagalan AI menghasilkan verdict unknown dengan status 200, bukan galat.
// Model AI dipalsukan dengan fungsi llm tiruan (stub) dan spy yang menghitung panggilan. Teks halaman nyata (Ashby, Dealls) dipakai sebagai fixture. Padanan Laravel: Http::fake dan feature test. Jalankan: npx tsx --test tests/extension-classify-submit.test.ts
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { buildApp, issueToken, makeExtensionTestDb, OTHER_USER_ID, USER_ID } from './extension-test-db.js'  // Impor buildApp, issueToken, makeExtensionTestDb, OTHER_USER_ID,... dari ./extension-test-db.js
import { createSubmitClassifier, SUBMIT_CLASSIFY_MAX_TEXT, type SubmitClassifier, type SubmitClassifyLlm, type SubmitClassifyRequest } from '../services/submit-classifier.service.js'  // Impor createSubmitClassifier, SUBMIT_CLASSIFY_MAX_TEXT, type Su... dari ../services/submit-classifier.service.js

const NOW = new Date('2026-12-03T12:00:00Z')  // Waktu acuan tetap
const FUTURE = '2026-12-04T12:00:00Z'  // Konstanta data uji FUTURE
const APPROVAL = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1'  // Konstanta data uji APPROVAL
const OTHER_APPROVAL = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb2'  // Konstanta data uji OTHER_APPROVAL
const PENDING_APPROVAL = 'cccccccc-cccc-cccc-cccc-ccccccccccc3'  // Konstanta data uji PENDING_APPROVAL
const URL_CLASSIFY = '/api/extension/classify-submit'  // Konstanta data uji URL_CLASSIFY
const PAGE_URL = 'https://jobs.ashbyhq.com/acme/1234/application'  // Konstanta data uji PAGE_URL

const ASHBY = 'Success Your application was successfully submitted.'  // Konstanta data uji ASHBY
const DEALLS =  // Teks halaman sukses Dealls asli
  "Congrats! You are now a priority candidate! Sit back and relax. You'll receive the result in the app notification & the registered email within 14 days."

// Menyiapkan database dan aplikasi ekstensi dengan penggolong tertentu
function setup(classifier?: SubmitClassifier, extra: { logs?: any[] } = {}) {
  const store = makeExtensionTestDb({  // Siapkan database palsu di memori
    approval_requests: [
      { id: APPROVAL, user_id: USER_ID, job_id: 'job-1', application_id: 'app-1', status: 'approved', expires_at: FUTURE },
      { id: OTHER_APPROVAL, user_id: OTHER_USER_ID, job_id: 'job-1', application_id: 'app-2', status: 'approved', expires_at: FUTURE },
      { id: PENDING_APPROVAL, user_id: USER_ID, job_id: 'job-1', application_id: 'app-3', status: 'pending', expires_at: FUTURE },
    ],
    jobs: [{ id: 'job-1', title: 'Backend Engineer', company: 'Acme', platform_source: 'ashby', external_url: 'https://jobs.ashbyhq.com/acme/1234' }],
    application_logs: extra.logs ?? [],
  })
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, now: () => NOW.getTime(), submitClassifier: classifier })  // Aplikasi ekstensi uji dengan penggolong
  return { store, app }
}

/** Penggolong tiruan yang mencatat setiap pemanggilan dan menjawab `answer`. */
function spy(answer: Awaited<ReturnType<SubmitClassifier>> = { verdict: 'unknown', confidence: 0.1, evidence: '', model: 'spy' }) {
  const calls: SubmitClassifyRequest[] = []  // Catatan panggilan ke penggolong palsu
  const classifier: SubmitClassifier = async (req) => {  // Penggolong palsu yang mencatat permintaan
    calls.push(req)
    return answer
  }
  return { calls, classifier }
}

const body = (extra: Record<string, unknown> = {}) => ({  // Pembuat badan permintaan standar
  approvalId: APPROVAL,
  pageUrl: PAGE_URL,
  newText: ASHBY,
  signals: { controlPresent: false, urlChanged: false, network: 'none' },
  ...extra,
})

// Pembantu: POST ke classify-submit dengan token
async function post(app: ReturnType<typeof buildApp>, payload: unknown, token?: string) {
  const t = token ?? (await issueToken(app))  // Token ekstensi
  return app.inject({ method: 'POST', url: URL_CLASSIFY, headers: { authorization: `Bearer ${t}` }, payload: payload as any })
}

// Tes: tanpa token ekstensi 401 dan penggolong tidak dipanggil
test('POST /classify-submit: tanpa token ekstensi 401 dan penggolong tidak dipanggil', async () => {
  const { classifier, calls } = spy()  // Penggolong spy
  const { app } = setup(classifier)  // Siapkan
  const res = await app.inject({ method: 'POST', url: URL_CLASSIFY, payload: body() })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
  assert.equal(res.statusCode, 401)  // Cek: res.statusCode sama dengan 401
  const bad = await app.inject({ method: 'POST', url: URL_CLASSIFY, headers: { authorization: 'Bearer bukan-token' }, payload: body() })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
  assert.equal(bad.statusCode, 401)  // Cek: bad.statusCode sama dengan 401
  assert.equal(calls.length, 0)  // Cek: calls.length sama dengan 0
})

// Tes: persetujuan milik pengguna lain atau tidak ada menghasilkan 404, tanpa memanggil penggolong
test('POST /classify-submit: persetujuan milik pengguna lain atau tidak ada -> 404, tanpa memanggil AI', async () => {
  const { classifier, calls } = spy()  // Penggolong spy
  const { app } = setup(classifier)  // Siapkan
  const other = await post(app, body({ approvalId: OTHER_APPROVAL }))  // Persetujuan pengguna lain
  assert.equal(other.statusCode, 404)  // Cek: other.statusCode sama dengan 404
  assert.equal(other.json().code, 'approval_not_found')  // Cek: other.json().code sama dengan 'approval_not_found'
  const missing = await post(app, body({ approvalId: 'dddddddd-dddd-dddd-dddd-ddddddddddd4' }))  // Persetujuan tidak ada
  assert.equal(missing.statusCode, 404)  // Cek: missing.statusCode sama dengan 404
  assert.equal(calls.length, 0)  // Cek: calls.length sama dengan 0
})

// Tes: persetujuan belum approved menghasilkan 409
test('POST /classify-submit: persetujuan belum approved -> 409', async () => {
  const { classifier, calls } = spy()  // Penggolong spy
  const { app } = setup(classifier)  // Siapkan
  const res = await post(app, body({ approvalId: PENDING_APPROVAL }))  // Persetujuan pending
  assert.equal(res.statusCode, 409)  // Cek: res.statusCode sama dengan 409
  assert.equal(res.json().code, 'approval_not_approved')  // Cek: res.json().code sama dengan 'approval_not_approved'
  assert.equal(calls.length, 0)  // Cek: calls.length sama dengan 0
})

// Tes: persetujuan yang sudah dipakai kirim menghasilkan 409
test('POST /classify-submit: persetujuan yang sudah dipakai kirim -> 409', async () => {
  const { classifier, calls } = spy()  // Penggolong spy
  const { app } = setup(classifier, {  // Siapkan dengan log kirim
    logs: [{ id: 'l1', user_id: USER_ID, job_id: 'job-1', status: 'success', created_at: '2026-12-03T11:00:00Z', details: { approval_request_id: APPROVAL } }],
  })
  const res = await post(app, body())  // Kirim
  assert.equal(res.statusCode, 409)  // Cek: res.statusCode sama dengan 409
  assert.equal(res.json().code, 'approval_already_used')  // Cek: res.json().code sama dengan 'approval_already_used'
  assert.equal(calls.length, 0)  // Cek: calls.length sama dengan 0
})

// Tes: persetujuan yang baru kedaluwarsa sesudah klik tetap boleh digolongkan
test('POST /classify-submit: persetujuan yang baru kedaluwarsa sesudah klik tetap boleh digolongkan (klik sudah terjadi)', async () => {
  const { classifier, calls } = spy()  // Penggolong spy
  const store = makeExtensionTestDb({  // Siapkan database palsu di memori
    approval_requests: [{ id: APPROVAL, user_id: USER_ID, job_id: 'job-1', application_id: 'app-1', status: 'approved', expires_at: '2026-12-03T11:59:58Z' }],
  })
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, now: () => NOW.getTime(), submitClassifier: classifier })  // Aplikasi ekstensi uji
  assert.equal((await post(app, body())).statusCode, 200)  // Cek: (await post(app, body())).statusCode sama dengan 200
  assert.equal(calls.length, 1)  // Cek: calls.length sama dengan 1
})

// Tes: teks kosong, hanya spasi, atau bukan string menghasilkan 422 empty_text
test('POST /classify-submit: teks kosong atau hanya spasi atau bukan string -> 422 empty_text', async () => {
  const { classifier, calls } = spy()  // Penggolong spy
  const { app } = setup(classifier)  // Siapkan
  const token = await issueToken(app)  // Token ekstensi
  for (const newText of ['', '   \n\t ', undefined, null, 123, ['x']]) {  // Untuk berbagai teks tidak sah
    const res = await post(app, body({ newText }), token)  // Kirim
    assert.equal(res.statusCode, 422, String(newText))  // Cek: res.statusCode sama dengan 422
    assert.equal(res.json().code, 'empty_text')  // Cek: res.json().code sama dengan 'empty_text'
  }
  assert.equal(calls.length, 0)  // Cek: calls.length sama dengan 0
})

// Tes: approvalId atau pageUrl hilang, atau approvalId bukan UUID menghasilkan 400
test('POST /classify-submit: approvalId atau pageUrl hilang atau approvalId bukan UUID -> 400', async () => {
  const { classifier, calls } = spy()  // Penggolong spy
  const { app } = setup(classifier)  // Siapkan
  const token = await issueToken(app)  // Token ekstensi
  assert.equal((await post(app, body({ approvalId: undefined }), token)).statusCode, 400)  // Cek: (await post(app, body({ approvalId: undefined }), token)).statusCode sama dengan 400
  assert.equal((await post(app, body({ pageUrl: '' }), token)).statusCode, 400)  // Cek: (await post(app, body({ pageUrl: '' }), token)).statusCode sama dengan 400
  const notUuid = await post(app, body({ approvalId: '../../etc/passwd' }), token)  // approvalId bukan UUID
  assert.equal(notUuid.statusCode, 400)  // Cek: notUuid.statusCode sama dengan 400
  assert.equal(notUuid.json().code, 'invalid_approval_id')  // Cek: notUuid.json().code sama dengan 'invalid_approval_id'
  assert.equal(calls.length, 0)  // Cek: calls.length sama dengan 0
})

// Tes: teks dipotong 2000 karakter, dirapikan, dan sinyal dinormalkan sebelum ke penggolong
test('POST /classify-submit: teks dipotong 2000 karakter, dirapikan, dan sinyal dinormalkan sebelum sampai ke penggolong', async () => {
  const { classifier, calls } = spy()  // Penggolong spy
  const { app } = setup(classifier)  // Siapkan
  const res = await post(app, body({ newText: `  ${'abc '.repeat(2_000)}`, signals: { controlPresent: 'ya', urlChanged: true, network: 'weird', extra: 1 } }))  // Kirim teks panjang
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  assert.equal(calls.length, 1)  // Cek: calls.length sama dengan 1
  assert.equal(calls[0].userId, USER_ID)  // Cek: calls[0].userId sama dengan USER_ID
  assert.ok(calls[0].newText.length <= SUBMIT_CLASSIFY_MAX_TEXT)  // Cek: calls[0].newText.length <= SUBMIT_CLASSIFY_MAX_TEXT bernilai benar
  assert.equal(calls[0].newText, calls[0].newText.trim())  // Cek: calls[0].newText sama dengan calls[0].newText.trim()
  assert.deepEqual(calls[0].signals, { controlPresent: null, urlChanged: true, network: 'none' })

  const noSignals = await post(app, { approvalId: APPROVAL, pageUrl: PAGE_URL, newText: ASHBY })  // Tanpa sinyal
  assert.equal(noSignals.statusCode, 200)  // Cek: noSignals.statusCode sama dengan 200
  assert.deepEqual(calls[1].signals, { controlPresent: null, urlChanged: null, network: 'none' })
})

// Tes: jalur sukses teks Ashby nyata dengan llm tiruan menghasilkan verdict dan keyakinan
test('POST /classify-submit: jalur sukses teks Ashby nyata dengan llm tiruan -> {verdict, confidence, evidence, model}', async () => {
  const seen: Array<Parameters<SubmitClassifyLlm>[0]> = []  // Permintaan yang dilihat llm tiruan
  const rateCalls: unknown[][] = []  // Panggilan pembatas laju
  const lines: string[] = []  // Baris log
  const classifier = createSubmitClassifier({  // Penggolong asli dengan llm tiruan
    guard: { checkActionRateLimit: async (...args: unknown[]) => void rateCalls.push(args) },
    llm: async (p) => {
      seen.push(p)
      return { text: JSON.stringify({ verdict: 'submitted', confidence: 0.95, evidence: 'Your application was successfully submitted.' }), model: 'fake-model' }
    },
    log: (l) => lines.push(l),
  })
  const { app, store } = setup(classifier)  // Siapkan
  const res = await post(app, body({ newText: ASHBY }))  // Kirim teks Ashby
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  assert.deepEqual(res.json(), { verdict: 'submitted', confidence: 0.95, evidence: 'Your application was successfully submitted.', model: 'fake-model' })
  assert.equal(rateCalls.length, 1)  // Cek: rateCalls.length sama dengan 1
  assert.equal(rateCalls[0][0], USER_ID)  // Cek: rateCalls[0][0] sama dengan USER_ID
  assert.equal(rateCalls[0][1], 'extension_submit_classify')  // Cek: rateCalls[0][1] sama dengan 'extension_submit_classify'
  assert.equal(seen.length, 1)  // Cek: seen.length sama dengan 1
  assert.match(seen[0].user, /Success Your application was successfully submitted\./)  // Cek: seen[0].user cocok dengan pola /Success Your application was successfully submitted\./
  assert.equal(lines.length, 1)  // Cek: lines.length sama dengan 1
  assert.doesNotMatch(lines[0], /successfully submitted/)  // Cek: lines[0] tidak cocok dengan pola /successfully submitted/
  assert.equal(store.tables.application_logs.length, 0, 'klasifikasi tidak menulis log lamaran; jejaknya dicatat lewat report-run')  // Cek: store.tables.application_logs.length sama dengan 0 (klasifikasi tidak menulis log lamaran; jejaknya dicatat lewat report-run)
})

// Tes: jalur sukses teks Dealls nyata dengan llm tiruan
test('POST /classify-submit: jalur sukses teks Dealls nyata dengan llm tiruan', async () => {
  const classifier = createSubmitClassifier({  // Penggolong asli dengan llm tiruan
    guard: { checkActionRateLimit: async () => {} },
    llm: async () => ({
      text: JSON.stringify({ verdict: 'submitted', confidence: 0.9, evidence: 'Congrats! You are now a priority candidate!' }),
      model: 'fake-model',
    }),
    log: () => {},
  })
  const { app } = setup(classifier)  // Siapkan
  const res = await post(app, body({ pageUrl: 'https://dealls.com/jobs/x/apply', newText: DEALLS, signals: { controlPresent: null, urlChanged: false, network: 'none' } }))  // Kirim teks Dealls
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  assert.deepEqual(res.json(), { verdict: 'submitted', confidence: 0.9, evidence: 'Congrats! You are now a priority candidate!', model: 'fake-model' })
})

// Tes: email dan nomor telepon di teks tidak sampai ke model lewat route
test('POST /classify-submit: email dan nomor telepon di teks tidak sampai ke model lewat rute', async () => {
  const seen: Array<Parameters<SubmitClassifyLlm>[0]> = []  // Permintaan yang dilihat llm tiruan
  const classifier = createSubmitClassifier({  // Penggolong asli dengan llm tiruan
    guard: { checkActionRateLimit: async () => {} },
    llm: async (p) => {
      seen.push(p)
      return { text: JSON.stringify({ verdict: 'unknown', confidence: 0.1, evidence: '' }), model: 'm' }
    },
    log: () => {},
  })
  const { app } = setup(classifier)  // Siapkan
  const res = await post(app, body({ newText: 'Receipt sent to budi@example.com, call +62 812 3456 7890' }))  // Kirim teks berisi email dan telepon
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  assert.doesNotMatch(`${seen[0].system}${seen[0].user}`, /budi@example\.com|3456 7890/)  // Cek: `${seen[0].system}${seen[0].user}` tidak cocok dengan pola /budi@example\.com|3456 7890/
})

// Tes: kegagalan AI (batas laju, JSON rusak, timeout) tetap 200 dengan verdict unknown
test('POST /classify-submit: kegagalan AI (batas laju, JSON rusak, timeout) tetap 200 verdict unknown dengan reason, tidak pernah 500', async () => {
  const { AiAccessError } = await import('../services/ai-guard.service.js')  // Impor galat akses AI
  const cases: Array<{ name: string; classifier: SubmitClassifier; reason: string }> = [  // Daftar skenario galat
    {
      name: 'rate limit',
      reason: 'rate_limited',
      classifier: createSubmitClassifier({
        guard: { checkActionRateLimit: async () => { throw new AiAccessError(429, 'rate_limited', 'x', { retryAfterSec: 5 }) } },
        llm: async () => ({ text: '{}', model: 'm' }),
        log: () => {},
      }),
    },
    {
      name: 'json rusak',
      reason: 'bad_output',
      classifier: createSubmitClassifier({ guard: { checkActionRateLimit: async () => {} }, llm: async () => ({ text: '{bukan json', model: 'm' }), log: () => {} }),
    },
    {
      name: 'timeout',
      reason: 'ai_timeout',
      classifier: createSubmitClassifier({ guard: { checkActionRateLimit: async () => {} }, llm: () => new Promise(() => {}), budgetMs: 20, log: () => {} }),
    },
    {
      name: 'tanpa kunci',
      reason: 'ai_not_configured',
      classifier: createSubmitClassifier({ guard: { checkActionRateLimit: async () => {} }, env: {}, log: () => {} }),
    },
  ]
  for (const c of cases) {  // Untuk tiap skenario
    const { app } = setup(c.classifier)  // Siapkan
    const res = await post(app, body())  // Kirim
    assert.equal(res.statusCode, 200, c.name)  // Cek: res.statusCode sama dengan 200
    assert.deepEqual(res.json(), { verdict: 'unknown', confidence: 0, model: null, reason: c.reason }, c.name)
  }
})

// Tes: database gagal membaca persetujuan menghasilkan 500 approval_lookup_failed
test('POST /classify-submit: database gagal membaca persetujuan -> 500 approval_lookup_failed, penggolong tidak dipanggil', async () => {
  const { classifier, calls } = spy()  // Penggolong spy
  const store = makeExtensionTestDb({}, { failTables: { approval_requests: { code: '57P01', message: 'db down' } } })  // Siapkan database palsu di memori
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, now: () => NOW.getTime(), submitClassifier: classifier })  // Aplikasi ekstensi uji
  const res = await post(app, body())  // Kirim
  assert.equal(res.statusCode, 500)  // Cek: res.statusCode sama dengan 500
  assert.equal(res.json().code, 'approval_lookup_failed')  // Cek: res.json().code sama dengan 'approval_lookup_failed'
  assert.equal(calls.length, 0)  // Cek: calls.length sama dengan 0
})
