import test from 'node:test'
import assert from 'node:assert/strict'
import { buildSubmitCheck } from '../services/extension-runner.js'
import { buildApp, issueToken, makeExtensionTestDb, USER_ID } from './extension-test-db.js'

const PAGE_URL = 'https://jobs.ashbyhq.com/acme/1234/application'

const base = (extra: Record<string, unknown> = {}) => buildSubmitCheck(extra, 'submitted', PAGE_URL) as Record<string, unknown>

test('submit_check: tanpa jejak keputusan semua kunci baru null (lapor lama tetap sah)', () => {
  const c = base({ confirmationPhrase: 'Thank you' })
  assert.equal(c.verdict, 'confirmed')
  assert.equal(c.confirmation_phrase, 'Thank you')
  assert.equal(c.form_gone, null)
  assert.equal(c.decided_by, null)
  assert.equal(c.network, null)
  assert.equal(c.ai, null)
  assert.equal(c.status_text, null)
  assert.equal(buildSubmitCheck(undefined, 'submit_unverified', PAGE_URL)?.decided_by, null)
})

test('submit_check: outcome yang bukan hasil kirim tetap null', () => {
  assert.equal(buildSubmitCheck({ decidedBy: 'ai' }, 'ready' as any, PAGE_URL), null)
})

test('submit_check: form_gone hanya boolean persis, selain itu null', () => {
  assert.equal(base({ formGone: true }).form_gone, true)
  assert.equal(base({ formGone: false }).form_gone, false)
  for (const bad of ['true', 1, 0, null, {}, undefined]) assert.equal(base({ formGone: bad }).form_gone, null, String(bad))
})

test('submit_check: jejak lengkap Ashby (jaringan + DOM) disimpan dengan bentuk snake_case; verdict tetap dari outcome', () => {
  const c = buildSubmitCheck(
    {
      confirmationPhrase: 'Your application was successfully submitted.',
      controlPresent: false,
      urlChanged: false,
      formGone: true,
      decidedBy: 'network_dom',
      network: { signal: 'accepted', status: 200, host: 'jobs.ashbyhq.com' },
      statusText: 'Success Your application was successfully submitted.',
    },
    'submitted',
    PAGE_URL,
  )
  assert.deepEqual(c, {
    verdict: 'confirmed',
    confirmation_phrase: 'Your application was successfully submitted.',
    validation_messages: 0,
    control_present: false,
    url_changed: false,
    form_gone: true,
    before_path: null,
    after_path: '/acme/1234/application',
    decided_by: 'network_dom',
    network: { signal: 'accepted', status: 200, host: 'jobs.ashbyhq.com' },
    ai: null,
    status_text: 'Success Your application was successfully submitted.',
  })
})

test('submit_check: jejak AI disimpan terpisah (decided_by ai, ai.verdict, keyakinan, model) dan tidak mengubah verdict', () => {
  const c = buildSubmitCheck(
    {
      decidedBy: 'ai',
      network: { signal: 'none', status: null, host: null },
      ai: { verdict: 'submitted', confidence: 0.9, model: 'openai/gpt-oss-20b:free' },
      statusText: "Congrats! You are now a priority candidate! Sit back and relax.",
    },
    'submit_unverified',
    PAGE_URL,
  ) as Record<string, any>
  assert.equal(c.verdict, 'uncertain') // putusan hanya dari outcome
  assert.equal(c.decided_by, 'ai')
  assert.deepEqual(c.network, { signal: 'none', status: null, host: null })
  assert.deepEqual(c.ai, { verdict: 'submitted', confidence: 0.9, model: 'openai/gpt-oss-20b:free' })
  assert.equal(c.status_text, 'Congrats! You are now a priority candidate! Sit back and relax.')
})

test('submit_check: kunci snake_case dari ekstensi (decided_by, status_text) juga diterima', () => {
  const c = base({ decided_by: 'keyword', status_text: 'Terima kasih' })
  assert.equal(c.decided_by, 'keyword')
  assert.equal(c.status_text, 'Terima kasih')
})

test('submit_check: decided_by hanya keyword, url, network_dom, ai', () => {
  for (const ok of ['keyword', 'url', 'network_dom', 'ai']) assert.equal(base({ decidedBy: ok }).decided_by, ok)
  for (const bad of ['AI', 'network', 'dom', '', 7, null, {}, 'ai; drop table']) assert.equal(base({ decidedBy: bad }).decided_by, null, String(bad))
})

test('submit_check.network: sinyal tidak dikenal atau bukan objek = null; status 100-599 bulat; host hanya nama host', () => {
  assert.equal(base({ network: { signal: 'maybe', status: 200, host: 'a.com' } }).network, null)
  assert.equal(base({ network: 'accepted' }).network, null)
  assert.equal(base({ network: [] }).network, null)
  assert.equal(base({ network: { status: 200 } }).network, null)

  const status = (s: unknown) => (base({ network: { signal: 'rejected', status: s, host: null } }).network as any).status
  assert.equal(status(422), 422)
  assert.equal(status(100), 100)
  assert.equal(status(599), 599)
  for (const bad of [99, 600, 0, -1, 200.5, '200', NaN, Infinity, null, undefined]) assert.equal(status(bad), null, String(bad))

  const host = (h: unknown) => (base({ network: { signal: 'accepted', status: 200, host: h } }).network as any).host
  assert.equal(host('Jobs.AshbyHQ.com'), 'jobs.ashbyhq.com')
  assert.equal(host('  api.dealls.com  '), 'api.dealls.com')
  assert.equal(host('https://api.dealls.com/v1/apply?token=SECRET#x'), 'api.dealls.com', 'URL penuh dipangkas ke host: tanpa path dan query')
  assert.equal(host(`${'a'.repeat(101)}.com`), null, 'lebih dari 100 karakter: null, bukan dipotong')
  for (const bad of ['', 'bukan host!', 'a.com/path?token=1', 'a.com:8443', 'javascript:alert(1)', 'ftp://a.com', '-a.com', 'a..com', 42, null, {}]) {
    assert.equal(host(bad), null, String(bad))
  }
})

test('submit_check.ai: putusan tak dikenal atau keyakinan bukan angka = null; keyakinan dibatasi 0..1; model dipotong 80', () => {
  const ai = (v: unknown) => base({ ai: v }).ai as any
  assert.equal(ai({ verdict: 'yes', confidence: 0.5, model: 'm' }), null)
  assert.equal(ai({ verdict: 'submitted', confidence: '0.5', model: 'm' }), null)
  assert.equal(ai({ verdict: 'submitted', confidence: NaN, model: 'm' }), null)
  assert.equal(ai({ verdict: 'submitted', model: 'm' }), null)
  assert.equal(ai('submitted'), null)
  assert.equal(ai(null), null)

  assert.deepEqual(ai({ verdict: 'not_submitted', confidence: 7, model: 'm' }), { verdict: 'not_submitted', confidence: 1, model: 'm' })
  assert.deepEqual(ai({ verdict: 'unknown', confidence: -3, model: null }), { verdict: 'unknown', confidence: 0, model: null })
  assert.deepEqual(ai({ verdict: 'submitted', confidence: 0.123456, model: 42 }), { verdict: 'submitted', confidence: 0.12, model: null })
  assert.equal(ai({ verdict: 'submitted', confidence: 0.5, model: `  ${'m'.repeat(200)}\n` }).model.length, 80)
  // kunci lain tidak pernah disalin
  assert.deepEqual(Object.keys(ai({ verdict: 'submitted', confidence: 0.5, model: 'm', evidence: 'x', secret: 'y' })), ['verdict', 'confidence', 'model'])
})

test('submit_check.status_text: satu baris, dipotong 160, kosong atau bukan string = null', () => {
  assert.equal(base({ statusText: `  Baris\n\nkedua\t${'x'.repeat(300)}` }).status_text, `Baris kedua ${'x'.repeat(148)}`)
  assert.equal((base({ statusText: 'y'.repeat(500) }).status_text as string).length, 160)
  for (const bad of ['', '   ', 5, null, {}, undefined]) assert.equal(base({ statusText: bad }).status_text, null, String(bad))
})

test('report-run: jejak keputusan sampai ke application_logs.details.submit_check lewat rute', async () => {
  const approval = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1'
  const store = makeExtensionTestDb({
    approval_requests: [{ id: approval, user_id: USER_ID, job_id: 'job-1', application_id: 'app-1', status: 'approved', expires_at: '2026-11-24T12:00:00Z', job_title: 'Backend', company: 'Acme' }],
    jobs: [{ id: 'job-1', platform_source: 'ashby', title: 'Backend Engineer', company: 'Acme', external_url: 'https://jobs.ashbyhq.com/acme/1234' }],
    ai_applications: [{ id: 'app-1', user_id: USER_ID, job_id: 'job-1', status: 'draft' }],
    subscriptions: [{ user_id: USER_ID, ai_model_tier: 'free' }],
  })
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, now: () => new Date('2026-11-23T12:00:00Z').getTime() })
  const token = await issueToken(app)
  const post = (url: string, payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: `/api/extension/${url}`, headers: { authorization: `Bearer ${token}` }, payload })
  const auth = await post('authorize-submit', { approvalId: approval, jobId: 'job-1', pageUrl: PAGE_URL, missingRequiredCount: 0 })
  assert.equal(auth.statusCode, 200)
  const res = await post('report-run', {
    approvalId: approval,
    jobId: 'job-1',
    pageUrl: PAGE_URL,
    outcome: 'submitted',
    runId: auth.json().runId,
    filledCount: 5,
    submitCheck: {
      controlPresent: false,
      formGone: true,
      decidedBy: 'ai',
      network: { signal: 'none', status: null, host: 'jobs.ashbyhq.com' },
      ai: { verdict: 'submitted', confidence: 0.88, model: 'fake' },
      statusText: 'Success Your application was successfully submitted.',
    },
  })
  assert.equal(res.statusCode, 200)
  const check = store.tables.application_logs[0].details.submit_check
  assert.equal(check.verdict, 'confirmed')
  assert.equal(check.form_gone, true)
  assert.equal(check.decided_by, 'ai')
  assert.deepEqual(check.network, { signal: 'none', status: null, host: 'jobs.ashbyhq.com' })
  assert.deepEqual(check.ai, { verdict: 'submitted', confidence: 0.88, model: 'fake' })
  assert.equal(check.status_text, 'Success Your application was successfully submitted.')
})
