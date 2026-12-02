import test from 'node:test'
import assert from 'node:assert/strict'
import { buildApp, issueToken, makeExtensionTestDb, OTHER_USER_ID, USER_ID } from './extension-test-db.js'
import { createSubmitClassifier, SUBMIT_CLASSIFY_MAX_TEXT, type SubmitClassifier, type SubmitClassifyLlm, type SubmitClassifyRequest } from '../services/submit-classifier.service.js'

const NOW = new Date('2026-12-03T12:00:00Z')
const FUTURE = '2026-12-04T12:00:00Z'
const APPROVAL = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1'
const OTHER_APPROVAL = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb2'
const PENDING_APPROVAL = 'cccccccc-cccc-cccc-cccc-ccccccccccc3'
const URL_CLASSIFY = '/api/extension/classify-submit'
const PAGE_URL = 'https://jobs.ashbyhq.com/acme/1234/application'

const ASHBY = 'Success Your application was successfully submitted.'
const DEALLS =
  "Congrats! You are now a priority candidate! Sit back and relax. You'll receive the result in the app notification & the registered email within 14 days."

function setup(classifier?: SubmitClassifier, extra: { logs?: any[] } = {}) {
  const store = makeExtensionTestDb({
    approval_requests: [
      { id: APPROVAL, user_id: USER_ID, job_id: 'job-1', application_id: 'app-1', status: 'approved', expires_at: FUTURE },
      { id: OTHER_APPROVAL, user_id: OTHER_USER_ID, job_id: 'job-1', application_id: 'app-2', status: 'approved', expires_at: FUTURE },
      { id: PENDING_APPROVAL, user_id: USER_ID, job_id: 'job-1', application_id: 'app-3', status: 'pending', expires_at: FUTURE },
    ],
    jobs: [{ id: 'job-1', title: 'Backend Engineer', company: 'Acme', platform_source: 'ashby', external_url: 'https://jobs.ashbyhq.com/acme/1234' }],
    application_logs: extra.logs ?? [],
  })
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, now: () => NOW.getTime(), submitClassifier: classifier })
  return { store, app }
}

/** Penggolong tiruan yang mencatat setiap pemanggilan dan menjawab `answer`. */
function spy(answer: Awaited<ReturnType<SubmitClassifier>> = { verdict: 'unknown', confidence: 0.1, evidence: '', model: 'spy' }) {
  const calls: SubmitClassifyRequest[] = []
  const classifier: SubmitClassifier = async (req) => {
    calls.push(req)
    return answer
  }
  return { calls, classifier }
}

const body = (extra: Record<string, unknown> = {}) => ({
  approvalId: APPROVAL,
  pageUrl: PAGE_URL,
  newText: ASHBY,
  signals: { controlPresent: false, urlChanged: false, network: 'none' },
  ...extra,
})

async function post(app: ReturnType<typeof buildApp>, payload: unknown, token?: string) {
  const t = token ?? (await issueToken(app))
  return app.inject({ method: 'POST', url: URL_CLASSIFY, headers: { authorization: `Bearer ${t}` }, payload: payload as any })
}

test('POST /classify-submit: tanpa token ekstensi 401 dan penggolong tidak dipanggil', async () => {
  const { classifier, calls } = spy()
  const { app } = setup(classifier)
  const res = await app.inject({ method: 'POST', url: URL_CLASSIFY, payload: body() })
  assert.equal(res.statusCode, 401)
  const bad = await app.inject({ method: 'POST', url: URL_CLASSIFY, headers: { authorization: 'Bearer bukan-token' }, payload: body() })
  assert.equal(bad.statusCode, 401)
  assert.equal(calls.length, 0)
})

test('POST /classify-submit: persetujuan milik pengguna lain atau tidak ada -> 404, tanpa memanggil AI', async () => {
  const { classifier, calls } = spy()
  const { app } = setup(classifier)
  const other = await post(app, body({ approvalId: OTHER_APPROVAL }))
  assert.equal(other.statusCode, 404)
  assert.equal(other.json().code, 'approval_not_found')
  const missing = await post(app, body({ approvalId: 'dddddddd-dddd-dddd-dddd-ddddddddddd4' }))
  assert.equal(missing.statusCode, 404)
  assert.equal(calls.length, 0)
})

test('POST /classify-submit: persetujuan belum approved -> 409', async () => {
  const { classifier, calls } = spy()
  const { app } = setup(classifier)
  const res = await post(app, body({ approvalId: PENDING_APPROVAL }))
  assert.equal(res.statusCode, 409)
  assert.equal(res.json().code, 'approval_not_approved')
  assert.equal(calls.length, 0)
})

test('POST /classify-submit: persetujuan yang sudah dipakai kirim -> 409', async () => {
  const { classifier, calls } = spy()
  const { app } = setup(classifier, {
    logs: [{ id: 'l1', user_id: USER_ID, job_id: 'job-1', status: 'success', created_at: '2026-12-03T11:00:00Z', details: { approval_request_id: APPROVAL } }],
  })
  const res = await post(app, body())
  assert.equal(res.statusCode, 409)
  assert.equal(res.json().code, 'approval_already_used')
  assert.equal(calls.length, 0)
})

test('POST /classify-submit: persetujuan yang baru kedaluwarsa sesudah klik tetap boleh digolongkan (klik sudah terjadi)', async () => {
  const { classifier, calls } = spy()
  const store = makeExtensionTestDb({
    approval_requests: [{ id: APPROVAL, user_id: USER_ID, job_id: 'job-1', application_id: 'app-1', status: 'approved', expires_at: '2026-12-03T11:59:58Z' }],
  })
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, now: () => NOW.getTime(), submitClassifier: classifier })
  assert.equal((await post(app, body())).statusCode, 200)
  assert.equal(calls.length, 1)
})

test('POST /classify-submit: teks kosong atau hanya spasi atau bukan string -> 422 empty_text', async () => {
  const { classifier, calls } = spy()
  const { app } = setup(classifier)
  const token = await issueToken(app)
  for (const newText of ['', '   \n\t ', undefined, null, 123, ['x']]) {
    const res = await post(app, body({ newText }), token)
    assert.equal(res.statusCode, 422, String(newText))
    assert.equal(res.json().code, 'empty_text')
  }
  assert.equal(calls.length, 0)
})

test('POST /classify-submit: approvalId atau pageUrl hilang atau approvalId bukan UUID -> 400', async () => {
  const { classifier, calls } = spy()
  const { app } = setup(classifier)
  const token = await issueToken(app)
  assert.equal((await post(app, body({ approvalId: undefined }), token)).statusCode, 400)
  assert.equal((await post(app, body({ pageUrl: '' }), token)).statusCode, 400)
  const notUuid = await post(app, body({ approvalId: '../../etc/passwd' }), token)
  assert.equal(notUuid.statusCode, 400)
  assert.equal(notUuid.json().code, 'invalid_approval_id')
  assert.equal(calls.length, 0)
})

test('POST /classify-submit: teks dipotong 2000 karakter, dirapikan, dan sinyal dinormalkan sebelum sampai ke penggolong', async () => {
  const { classifier, calls } = spy()
  const { app } = setup(classifier)
  const res = await post(app, body({ newText: `  ${'abc '.repeat(2_000)}`, signals: { controlPresent: 'ya', urlChanged: true, network: 'weird', extra: 1 } }))
  assert.equal(res.statusCode, 200)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].userId, USER_ID)
  assert.ok(calls[0].newText.length <= SUBMIT_CLASSIFY_MAX_TEXT)
  assert.equal(calls[0].newText, calls[0].newText.trim())
  assert.deepEqual(calls[0].signals, { controlPresent: null, urlChanged: true, network: 'none' })

  const noSignals = await post(app, { approvalId: APPROVAL, pageUrl: PAGE_URL, newText: ASHBY })
  assert.equal(noSignals.statusCode, 200)
  assert.deepEqual(calls[1].signals, { controlPresent: null, urlChanged: null, network: 'none' })
})

test('POST /classify-submit: jalur sukses teks Ashby nyata dengan llm tiruan -> {verdict, confidence, evidence, model}', async () => {
  const seen: Array<Parameters<SubmitClassifyLlm>[0]> = []
  const rateCalls: unknown[][] = []
  const lines: string[] = []
  const classifier = createSubmitClassifier({
    guard: { checkActionRateLimit: async (...args: unknown[]) => void rateCalls.push(args) },
    llm: async (p) => {
      seen.push(p)
      return { text: JSON.stringify({ verdict: 'submitted', confidence: 0.95, evidence: 'Your application was successfully submitted.' }), model: 'fake-model' }
    },
    log: (l) => lines.push(l),
  })
  const { app, store } = setup(classifier)
  const res = await post(app, body({ newText: ASHBY }))
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.json(), { verdict: 'submitted', confidence: 0.95, evidence: 'Your application was successfully submitted.', model: 'fake-model' })
  assert.equal(rateCalls.length, 1)
  assert.equal(rateCalls[0][0], USER_ID)
  assert.equal(rateCalls[0][1], 'extension_submit_classify')
  assert.equal(seen.length, 1)
  assert.match(seen[0].user, /Success Your application was successfully submitted\./)
  assert.equal(lines.length, 1)
  assert.doesNotMatch(lines[0], /successfully submitted/)
  assert.equal(store.tables.application_logs.length, 0, 'klasifikasi tidak menulis log lamaran; jejaknya dicatat lewat report-run')
})

test('POST /classify-submit: jalur sukses teks Dealls nyata dengan llm tiruan', async () => {
  const classifier = createSubmitClassifier({
    guard: { checkActionRateLimit: async () => {} },
    llm: async () => ({
      text: JSON.stringify({ verdict: 'submitted', confidence: 0.9, evidence: 'Congrats! You are now a priority candidate!' }),
      model: 'fake-model',
    }),
    log: () => {},
  })
  const { app } = setup(classifier)
  const res = await post(app, body({ pageUrl: 'https://dealls.com/jobs/x/apply', newText: DEALLS, signals: { controlPresent: null, urlChanged: false, network: 'none' } }))
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.json(), { verdict: 'submitted', confidence: 0.9, evidence: 'Congrats! You are now a priority candidate!', model: 'fake-model' })
})

test('POST /classify-submit: email dan nomor telepon di teks tidak sampai ke model lewat rute', async () => {
  const seen: Array<Parameters<SubmitClassifyLlm>[0]> = []
  const classifier = createSubmitClassifier({
    guard: { checkActionRateLimit: async () => {} },
    llm: async (p) => {
      seen.push(p)
      return { text: JSON.stringify({ verdict: 'unknown', confidence: 0.1, evidence: '' }), model: 'm' }
    },
    log: () => {},
  })
  const { app } = setup(classifier)
  const res = await post(app, body({ newText: 'Receipt sent to budi@example.com, call +62 812 3456 7890' }))
  assert.equal(res.statusCode, 200)
  assert.doesNotMatch(`${seen[0].system}${seen[0].user}`, /budi@example\.com|3456 7890/)
})

test('POST /classify-submit: kegagalan AI (batas laju, JSON rusak, timeout) tetap 200 verdict unknown dengan reason, tidak pernah 500', async () => {
  const { AiAccessError } = await import('../services/ai-guard.service.js')
  const cases: Array<{ name: string; classifier: SubmitClassifier; reason: string }> = [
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
  for (const c of cases) {
    const { app } = setup(c.classifier)
    const res = await post(app, body())
    assert.equal(res.statusCode, 200, c.name)
    assert.deepEqual(res.json(), { verdict: 'unknown', confidence: 0, model: null, reason: c.reason }, c.name)
  }
})

test('POST /classify-submit: database gagal membaca persetujuan -> 500 approval_lookup_failed, penggolong tidak dipanggil', async () => {
  const { classifier, calls } = spy()
  const store = makeExtensionTestDb({}, { failTables: { approval_requests: { code: '57P01', message: 'db down' } } })
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, now: () => NOW.getTime(), submitClassifier: classifier })
  const res = await post(app, body())
  assert.equal(res.statusCode, 500)
  assert.equal(res.json().code, 'approval_lookup_failed')
  assert.equal(calls.length, 0)
})
