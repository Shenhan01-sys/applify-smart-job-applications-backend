import test from 'node:test'
import assert from 'node:assert/strict'
import { buildApp, issueToken, makeExtensionTestDb, OTHER_USER_ID, USER_ID } from './extension-test-db.js'

const NOW = new Date('2026-12-01T12:00:00Z')
const FUTURE = new Date('2026-12-02T12:00:00Z').toISOString()
const APPROVAL = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1'
const QUEUE_JOB = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb1'
const URL_STOP = '/api/extension/auto-submit-stop'

function setup(extra: { approvalStatus?: string; logs?: any[]; approvalOwner?: string } = {}) {
  const store = makeExtensionTestDb({
    approval_requests: [
      {
        id: APPROVAL,
        user_id: extra.approvalOwner ?? USER_ID,
        job_id: 'job-1',
        application_id: 'app-1',
        status: extra.approvalStatus ?? 'approved',
        expires_at: FUTURE,
        job_title: 'Data Intern',
        company: 'Acme',
      },
    ],
    jobs: [{ id: 'job-1', title: 'Data Intern', company: 'Acme', platform_source: 'workable', external_url: 'https://apply.workable.com/acme/j/1/' }],
    application_logs: extra.logs ?? [],
    ai_applications: [{ id: 'app-1', user_id: USER_ID, status: 'ready' }],
  })
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, now: () => NOW.getTime() })
  return { store, app }
}

const stopLogs = (store: ReturnType<typeof makeExtensionTestDb>) =>
  store.tables.application_logs.filter((l: any) => l.details?.reason === 'auto_submit_stopped')

test('POST /auto-submit-stop: tanpa token ekstensi ditolak 401 dan tidak menulis log', async () => {
  const { store, app } = setup()
  const res = await app.inject({ method: 'POST', url: URL_STOP, payload: { approvalId: APPROVAL, code: 'tab_gone', message: 'Tab hilang.' } })
  assert.equal(res.statusCode, 401)
  assert.equal(store.tables.application_logs.length, 0)
})

test('POST /auto-submit-stop: persetujuan milik pengguna dan approved -> satu baris log ready dengan alasan, kode, pesan, channel', async () => {
  const { store, app } = setup({
    logs: [
      {
        user_id: USER_ID,
        job_id: 'job-1',
        action: 'apply',
        status: 'ready',
        created_at: '2026-12-01T11:59:00Z',
        details: {
          channel: 'extension',
          reason: null,
          approval_request_id: APPROVAL,
          fields_filled: 16,
          filled_fields: [{ label: 'Full name', kind: 'text' }],
          screenshots: { filled: { path: 'u/ext-1/filled.png' }, after: null },
          questions: [{ key: 'q1', label: 'Pertanyaan lama' }],
        },
      },
    ],
  })
  const token = await issueToken(app)
  const res = await app.inject({
    method: 'POST',
    url: URL_STOP,
    headers: { authorization: `Bearer ${token}` },
    payload: {
      approvalId: APPROVAL,
      jobId: 'job-1',
      code: 'missing_required_fields',
      message: 'Masih ada kolom wajib yang belum terisi di halaman.\nLengkapi dulu.',
      gate: 'submit_gate',
      queueJobId: QUEUE_JOB,
    },
  })
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.json(), { ok: true, recorded: true })

  const rows = stopLogs(store)
  assert.equal(rows.length, 1)
  const row = rows[0]
  assert.equal(row.user_id, USER_ID)
  assert.equal(row.job_id, 'job-1')
  assert.equal(row.status, 'ready')
  assert.equal(row.action, 'apply')
  assert.equal(row.platform, 'workable')
  assert.equal(row.job_title, 'Data Intern')
  assert.equal(row.details.channel, 'extension')
  assert.equal(row.details.reason, 'auto_submit_stopped')
  assert.equal(row.details.auto_submit_code, 'missing_required_fields')
  assert.equal(row.details.auto_submit_message, 'Masih ada kolom wajib yang belum terisi di halaman. Lengkapi dulu.')
  assert.equal(row.details.auto_submit_gate, 'submit_gate')
  assert.equal(row.details.approval_request_id, APPROVAL)
  assert.equal(row.details.application_id, 'app-1')
  assert.equal(row.details.queue_job_id, QUEUE_JOB)
  assert.equal(row.details.submit_clicked, false)
  // Bukti dari log ready sebelumnya ikut. Pertanyaan tidak ikut untuk alasan selain needs_input / run_state_cleared.
  assert.equal(row.details.fields_filled, 16)
  assert.deepEqual(row.details.screenshots, { filled: { path: 'u/ext-1/filled.png' }, after: null })
  assert.equal(row.details.questions, undefined)
  // Tidak ada efek samping lain: status lamaran dan antrean tidak berubah, tidak ada klaim.
  assert.equal(store.tables.ai_applications[0].status, 'ready')
  assert.equal(store.tables.approval_submit_claims.length, 0)
  assert.equal(store.uploads.length, 0)
})

test('POST /auto-submit-stop: needs_input dan run_state_cleared membawa questions dari log ready sebelumnya, alasan lain tidak', async () => {
  const questions = [{ key: 'q1', label: 'Saya setuju dengan kebijakan privasi', required: true, type: 'checkbox' }]
  const { store, app } = setup({
    logs: [
      {
        user_id: USER_ID,
        job_id: 'job-1',
        action: 'apply',
        status: 'ready',
        created_at: '2026-12-01T11:59:00Z',
        details: { channel: 'extension', reason: null, approval_request_id: APPROVAL, fields_filled: 3, questions },
      },
    ],
  })
  const token = await issueToken(app)
  const post = (code: string, queueJobId: string) =>
    app.inject({
      method: 'POST',
      url: URL_STOP,
      headers: { authorization: `Bearer ${token}` },
      payload: { approvalId: APPROVAL, code, message: 'Berhenti.', queueJobId },
    })
  const byQueue = (id: string) => stopLogs(store).find((l: any) => l.details.queue_job_id === id)

  assert.deepEqual((await post('needs_input', QUEUE_JOB)).json(), { ok: true, recorded: true })
  const needs = byQueue(QUEUE_JOB)
  assert.deepEqual(needs.details.questions, questions)
  assert.equal(needs.details.fields_filled, 3)

  const CLEARED_JOB = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb2'
  assert.deepEqual((await post('run_state_cleared', CLEARED_JOB)).json(), { ok: true, recorded: true })
  assert.deepEqual(byQueue(CLEARED_JOB).details.questions, questions)

  const OTHER_JOB = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb3'
  assert.deepEqual((await post('tab_gone', OTHER_JOB)).json(), { ok: true, recorded: true })
  assert.equal(byQueue(OTHER_JOB).details.questions, undefined)
  assert.equal(byQueue(OTHER_JOB).details.fields_filled, 3)
})

test('POST /auto-submit-stop: needs_input tanpa questions di log ready sebelumnya tidak menambah field questions', async () => {
  const { store, app } = setup({
    logs: [
      {
        user_id: USER_ID,
        job_id: 'job-1',
        action: 'apply',
        status: 'ready',
        created_at: '2026-12-01T11:59:00Z',
        details: { channel: 'extension', reason: null, approval_request_id: APPROVAL, fields_filled: 2 },
      },
    ],
  })
  const token = await issueToken(app)
  const res = await app.inject({
    method: 'POST',
    url: URL_STOP,
    headers: { authorization: `Bearer ${token}` },
    payload: { approvalId: APPROVAL, code: 'needs_input', message: 'Jawab dulu.' },
  })
  assert.equal(res.statusCode, 200)
  const row = stopLogs(store)[0]
  assert.equal('questions' in row.details, false)
  assert.equal(row.details.fields_filled, 2)
})

test('POST /auto-submit-stop: laporan kedua untuk tugas antrean yang sama tidak menulis baris baru', async () => {
  const { store, app } = setup()
  const token = await issueToken(app)
  const send = () =>
    app.inject({
      method: 'POST',
      url: URL_STOP,
      headers: { authorization: `Bearer ${token}` },
      payload: { approvalId: APPROVAL, code: 'tab_gone', message: 'Tab lowongan sudah tidak ada.', queueJobId: QUEUE_JOB },
    })
  assert.deepEqual((await send()).json(), { ok: true, recorded: true })
  assert.deepEqual((await send()).json(), { ok: true, recorded: false })
  assert.equal(stopLogs(store).length, 1)
})

test('POST /auto-submit-stop: persetujuan milik pengguna lain 404, belum approved 409, lowongan lain 409, tanpa log', async () => {
  const other = setup({ approvalOwner: OTHER_USER_ID })
  const otherToken = await issueToken(other.app)
  const notMine = await other.app.inject({
    method: 'POST',
    url: URL_STOP,
    headers: { authorization: `Bearer ${otherToken}` },
    payload: { approvalId: APPROVAL, code: 'tab_gone', message: 'Tab hilang.' },
  })
  assert.equal(notMine.statusCode, 404)
  assert.equal(notMine.json().code, 'approval_not_found')
  assert.equal(other.store.tables.application_logs.length, 0)

  const pending = setup({ approvalStatus: 'pending' })
  const pendingToken = await issueToken(pending.app)
  const notApproved = await pending.app.inject({
    method: 'POST',
    url: URL_STOP,
    headers: { authorization: `Bearer ${pendingToken}` },
    payload: { approvalId: APPROVAL, code: 'tab_gone', message: 'Tab hilang.' },
  })
  assert.equal(notApproved.statusCode, 409)
  assert.equal(notApproved.json().code, 'approval_not_approved')
  assert.equal(pending.store.tables.application_logs.length, 0)

  const mismatch = setup()
  const mismatchToken = await issueToken(mismatch.app)
  const wrongJob = await mismatch.app.inject({
    method: 'POST',
    url: URL_STOP,
    headers: { authorization: `Bearer ${mismatchToken}` },
    payload: { approvalId: APPROVAL, jobId: 'job-lain', code: 'tab_gone', message: 'Tab hilang.' },
  })
  assert.equal(wrongJob.statusCode, 409)
  assert.equal(wrongJob.json().code, 'approval_job_mismatch')
  assert.equal(mismatch.store.tables.application_logs.length, 0)
})

test('POST /auto-submit-stop: persetujuan yang sudah dipakai kirim ditolak 409', async () => {
  const { store, app } = setup({
    logs: [{ user_id: USER_ID, job_id: 'job-1', action: 'apply', status: 'success', details: { approval_request_id: APPROVAL } }],
  })
  const token = await issueToken(app)
  const res = await app.inject({
    method: 'POST',
    url: URL_STOP,
    headers: { authorization: `Bearer ${token}` },
    payload: { approvalId: APPROVAL, code: 'tab_gone', message: 'Tab hilang.' },
  })
  assert.equal(res.statusCode, 409)
  assert.equal(res.json().code, 'approval_already_used')
  assert.equal(stopLogs(store).length, 0)
})

test('POST /auto-submit-stop: kode atau pesan tidak sah ditolak 400, approvalId bukan UUID ditolak', async () => {
  const { store, app } = setup()
  const token = await issueToken(app)
  const post = (payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: URL_STOP, headers: { authorization: `Bearer ${token}` }, payload })

  const badCode = await post({ approvalId: APPROVAL, code: 'Bad Code!', message: 'x' })
  assert.equal(badCode.statusCode, 400)
  assert.equal(badCode.json().code, 'invalid_code')
  const noMessage = await post({ approvalId: APPROVAL, code: 'tab_gone', message: '   ' })
  assert.equal(noMessage.statusCode, 400)
  assert.equal(noMessage.json().code, 'invalid_message')
  const badApproval = await post({ approvalId: 'bukan-uuid', code: 'tab_gone', message: 'x' })
  assert.equal(badApproval.statusCode, 400)
  assert.equal(badApproval.json().code, 'invalid_approval_id')
  assert.equal(store.tables.application_logs.length, 0)

  // Pesan panjang dipotong 300 karakter.
  const long = await post({ approvalId: APPROVAL, code: 'tab_gone', message: 'a'.repeat(1000) })
  assert.equal(long.statusCode, 200)
  assert.equal(stopLogs(store)[0].details.auto_submit_message.length, 300)
})
