// Tes integrasi untuk route POST /api/extension/auto-submit-stop (api/routes/extension): ekstensi melapor bahwa pengiriman otomatis berhenti di tengah jalan (tab hilang, butuh input, dan sebagainya).
// Yang dijamin: laporan hanya dari token sah, untuk persetujuan milik pengguna yang sudah approved dan belum dipakai kirim; satu laporan per tugas antrean; pesan dipotong; pertanyaan dibawa dari log sebelumnya.
// Database dipalsukan dengan makeExtensionTestDb. Padanan Laravel: feature test POST dengan actingAs dan token API. Jalankan: npx tsx --test tests/extension-auto-submit-stop.test.ts
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { buildApp, issueToken, makeExtensionTestDb, OTHER_USER_ID, USER_ID } from './extension-test-db.js'  // Impor buildApp, issueToken, makeExtensionTestDb, OTHER_USER_ID,... dari ./extension-test-db.js

const NOW = new Date('2026-12-01T12:00:00Z')  // Waktu acuan tetap
const FUTURE = new Date('2026-12-02T12:00:00Z').toISOString()  // Kedaluwarsa besok
const APPROVAL = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1'  // Konstanta data uji APPROVAL
const QUEUE_JOB = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb1'  // Konstanta data uji QUEUE_JOB
const URL_STOP = '/api/extension/auto-submit-stop'  // Konstanta data uji URL_STOP

// Menyiapkan database dan aplikasi ekstensi dengan persetujuan approved
function setup(extra: { approvalStatus?: string; logs?: any[]; approvalOwner?: string } = {}) {
  const store = makeExtensionTestDb({  // Siapkan database palsu di memori
    approval_requests: [
      {
        id: APPROVAL,  // Field id pada data uji
        user_id: extra.approvalOwner ?? USER_ID,  // Field user_id pada data uji
        job_id: 'job-1',  // Field job_id pada data uji
        application_id: 'app-1',  // Field application_id pada data uji
        status: extra.approvalStatus ?? 'approved',  // Field status pada data uji
        expires_at: FUTURE,  // Field expires_at pada data uji
        job_title: 'Data Intern',  // Field job_title pada data uji
        company: 'Acme',  // Field company pada data uji
      },
    ],
    jobs: [{ id: 'job-1', title: 'Data Intern', company: 'Acme', platform_source: 'workable', external_url: 'https://apply.workable.com/acme/j/1/' }],  // Field jobs pada data uji
    application_logs: extra.logs ?? [],  // Field application_logs pada data uji
    ai_applications: [{ id: 'app-1', user_id: USER_ID, status: 'ready' }],  // Field ai_applications pada data uji
  })
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, now: () => NOW.getTime() })  // Aplikasi ekstensi uji dengan jam tetap
  return { store, app }
}

const stopLogs = (store: ReturnType<typeof makeExtensionTestDb>) =>  // Pembantu: ambil log berhenti dari database palsu
  store.tables.application_logs.filter((l: any) => l.details?.reason === 'auto_submit_stopped')

// Tes: tanpa token ekstensi ditolak 401 dan tidak menulis log
test('POST /auto-submit-stop: tanpa token ekstensi ditolak 401 dan tidak menulis log', async () => {
  const { store, app } = setup()  // Siapkan
  const res = await app.inject({ method: 'POST', url: URL_STOP, payload: { approvalId: APPROVAL, code: 'tab_gone', message: 'Tab hilang.' } })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
  assert.equal(res.statusCode, 401)  // Cek: res.statusCode sama dengan 401
  assert.equal(store.tables.application_logs.length, 0)  // Cek: store.tables.application_logs.length sama dengan 0
})

// Tes: persetujuan milik pengguna dan approved menghasilkan satu baris log ready
test('POST /auto-submit-stop: persetujuan milik pengguna dan approved -> satu baris log ready dengan alasan, kode, pesan, channel', async () => {
  const { store, app } = setup({  // Siapkan
    logs: [
      {
        user_id: USER_ID,  // Field user_id pada data uji
        job_id: 'job-1',  // Field job_id pada data uji
        action: 'apply',  // Field action pada data uji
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
  const token = await issueToken(app)  // Token ekstensi
  const res = await app.inject({  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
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
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  assert.deepEqual(res.json(), { ok: true, recorded: true })  // Cek: res.json() berisi sama persis dengan { ok: true, recorded: true }

  const rows = stopLogs(store)  // Log berhenti
  assert.equal(rows.length, 1)  // Cek: rows.length sama dengan 1
  const row = rows[0]  // Baris pertama
  assert.equal(row.user_id, USER_ID)  // Cek: row.user_id sama dengan USER_ID
  assert.equal(row.job_id, 'job-1')  // Cek: row.job_id sama dengan 'job-1'
  assert.equal(row.status, 'ready')  // Cek: row.status sama dengan 'ready'
  assert.equal(row.action, 'apply')  // Cek: row.action sama dengan 'apply'
  assert.equal(row.platform, 'workable')  // Cek: row.platform sama dengan 'workable'
  assert.equal(row.job_title, 'Data Intern')  // Cek: row.job_title sama dengan 'Data Intern'
  assert.equal(row.details.channel, 'extension')  // Cek: row.details.channel sama dengan 'extension'
  assert.equal(row.details.reason, 'auto_submit_stopped')  // Cek: row.details.reason sama dengan 'auto_submit_stopped'
  assert.equal(row.details.auto_submit_code, 'missing_required_fields')  // Cek: row.details.auto_submit_code sama dengan 'missing_required_fields'
  assert.equal(row.details.auto_submit_message, 'Masih ada kolom wajib yang belum terisi di halaman. Lengkapi dulu.')
  assert.equal(row.details.auto_submit_gate, 'submit_gate')  // Cek: row.details.auto_submit_gate sama dengan 'submit_gate'
  assert.equal(row.details.approval_request_id, APPROVAL)  // Cek: row.details.approval_request_id sama dengan APPROVAL
  assert.equal(row.details.application_id, 'app-1')  // Cek: row.details.application_id sama dengan 'app-1'
  assert.equal(row.details.queue_job_id, QUEUE_JOB)  // Cek: row.details.queue_job_id sama dengan QUEUE_JOB
  assert.equal(row.details.submit_clicked, false)  // Cek: row.details.submit_clicked sama dengan false
  // Bukti dari log ready sebelumnya ikut. Pertanyaan tidak ikut untuk alasan selain needs_input / run_state_cleared.
  assert.equal(row.details.fields_filled, 16)
  assert.deepEqual(row.details.screenshots, { filled: { path: 'u/ext-1/filled.png' }, after: null })
  assert.equal(row.details.questions, undefined)  // Cek: row.details.questions sama dengan undefined
  // Tidak ada efek samping lain: status lamaran dan antrean tidak berubah, tidak ada klaim.
  assert.equal(store.tables.ai_applications[0].status, 'ready')
  assert.equal(store.tables.approval_submit_claims.length, 0)  // Cek: store.tables.approval_submit_claims.length sama dengan 0
  assert.equal(store.uploads.length, 0)  // Cek: store.uploads.length sama dengan 0
})

// Tes: needs_input dan run_state_cleared membawa pertanyaan dari log ready sebelumnya
test('POST /auto-submit-stop: needs_input dan run_state_cleared membawa questions dari log ready sebelumnya, alasan lain tidak', async () => {
  const questions = [{ key: 'q1', label: 'Saya setuju dengan kebijakan privasi', required: true, type: 'checkbox' }]  // Pertanyaan yang tercatat di log
  const { store, app } = setup({  // Siapkan dengan log ready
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
  const token = await issueToken(app)  // Token ekstensi
  const post = (code: string, queueJobId: string) =>  // Pembantu: kirim laporan henti
    app.inject({
      method: 'POST',
      url: URL_STOP,
      headers: { authorization: `Bearer ${token}` },
      payload: { approvalId: APPROVAL, code, message: 'Berhenti.', queueJobId },
    })
  const byQueue = (id: string) => stopLogs(store).find((l: any) => l.details.queue_job_id === id)  // Pembantu: cari log berdasarkan id antrean

  assert.deepEqual((await post('needs_input', QUEUE_JOB)).json(), { ok: true, recorded: true })
  const needs = byQueue(QUEUE_JOB)  // Log needs_input
  assert.deepEqual(needs.details.questions, questions)  // Cek: needs.details.questions berisi sama persis dengan questions
  assert.equal(needs.details.fields_filled, 3)  // Cek: needs.details.fields_filled sama dengan 3

  const CLEARED_JOB = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb2'  // Konstanta data uji CLEARED_JOB
  assert.deepEqual((await post('run_state_cleared', CLEARED_JOB)).json(), { ok: true, recorded: true })
  assert.deepEqual(byQueue(CLEARED_JOB).details.questions, questions)  // Cek: byQueue(CLEARED_JOB).details.questions berisi sama persis dengan questions

  const OTHER_JOB = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb3'  // Konstanta data uji OTHER_JOB
  assert.deepEqual((await post('tab_gone', OTHER_JOB)).json(), { ok: true, recorded: true })
  assert.equal(byQueue(OTHER_JOB).details.questions, undefined)  // Cek: byQueue(OTHER_JOB).details.questions sama dengan undefined
  assert.equal(byQueue(OTHER_JOB).details.fields_filled, 3)  // Cek: byQueue(OTHER_JOB).details.fields_filled sama dengan 3
})

// Tes: needs_input tanpa pertanyaan di log ready sebelumnya tidak menambah daftar pertanyaan
test('POST /auto-submit-stop: needs_input tanpa questions di log ready sebelumnya tidak menambah field questions', async () => {
  const { store, app } = setup({  // Siapkan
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
  const token = await issueToken(app)  // Token ekstensi
  const res = await app.inject({  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
    method: 'POST',
    url: URL_STOP,
    headers: { authorization: `Bearer ${token}` },
    payload: { approvalId: APPROVAL, code: 'needs_input', message: 'Jawab dulu.' },
  })
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  const row = stopLogs(store)[0]  // Baris log
  assert.equal('questions' in row.details, false)  // Cek: 'questions' in row.details sama dengan false
  assert.equal(row.details.fields_filled, 2)  // Cek: row.details.fields_filled sama dengan 2
})

// Tes: laporan kedua untuk tugas antrean yang sama tidak menulis baris baru
test('POST /auto-submit-stop: laporan kedua untuk tugas antrean yang sama tidak menulis baris baru', async () => {
  const { store, app } = setup()  // Siapkan
  const token = await issueToken(app)  // Token ekstensi
  const send = () =>  // Pembantu: kirim laporan
    app.inject({
      method: 'POST',
      url: URL_STOP,
      headers: { authorization: `Bearer ${token}` },
      payload: { approvalId: APPROVAL, code: 'tab_gone', message: 'Tab lowongan sudah tidak ada.', queueJobId: QUEUE_JOB },
    })
  assert.deepEqual((await send()).json(), { ok: true, recorded: true })  // Cek: (await send()).json() berisi sama persis dengan { ok: true, recorded: true }
  assert.deepEqual((await send()).json(), { ok: true, recorded: false })  // Cek: (await send()).json() berisi sama persis dengan { ok: true, recorded: false }
  assert.equal(stopLogs(store).length, 1)  // Cek: stopLogs(store).length sama dengan 1
})

// Tes: persetujuan pengguna lain 404, belum approved 409, lowongan tidak cocok ditolak
test('POST /auto-submit-stop: persetujuan milik pengguna lain 404, belum approved 409, lowongan lain 409, tanpa log', async () => {
  const other = setup({ approvalOwner: OTHER_USER_ID })  // Persetujuan milik pengguna lain
  const otherToken = await issueToken(other.app)  // Token ekstensi
  const notMine = await other.app.inject({  // Kirim laporan
    method: 'POST',
    url: URL_STOP,
    headers: { authorization: `Bearer ${otherToken}` },
    payload: { approvalId: APPROVAL, code: 'tab_gone', message: 'Tab hilang.' },
  })
  assert.equal(notMine.statusCode, 404)  // Cek: notMine.statusCode sama dengan 404
  assert.equal(notMine.json().code, 'approval_not_found')  // Cek: notMine.json().code sama dengan 'approval_not_found'
  assert.equal(other.store.tables.application_logs.length, 0)  // Cek: other.store.tables.application_logs.length sama dengan 0

  const pending = setup({ approvalStatus: 'pending' })  // Persetujuan masih pending
  const pendingToken = await issueToken(pending.app)  // Token ekstensi
  const notApproved = await pending.app.inject({  // Kirim laporan
    method: 'POST',
    url: URL_STOP,
    headers: { authorization: `Bearer ${pendingToken}` },
    payload: { approvalId: APPROVAL, code: 'tab_gone', message: 'Tab hilang.' },
  })
  assert.equal(notApproved.statusCode, 409)  // Cek: notApproved.statusCode sama dengan 409
  assert.equal(notApproved.json().code, 'approval_not_approved')  // Cek: notApproved.json().code sama dengan 'approval_not_approved'
  assert.equal(pending.store.tables.application_logs.length, 0)  // Cek: pending.store.tables.application_logs.length sama dengan 0

  const mismatch = setup()  // Lowongan tidak cocok
  const mismatchToken = await issueToken(mismatch.app)  // Token ekstensi
  const wrongJob = await mismatch.app.inject({  // Kirim laporan
    method: 'POST',
    url: URL_STOP,
    headers: { authorization: `Bearer ${mismatchToken}` },
    payload: { approvalId: APPROVAL, jobId: 'job-lain', code: 'tab_gone', message: 'Tab hilang.' },
  })
  assert.equal(wrongJob.statusCode, 409)  // Cek: wrongJob.statusCode sama dengan 409
  assert.equal(wrongJob.json().code, 'approval_job_mismatch')  // Cek: wrongJob.json().code sama dengan 'approval_job_mismatch'
  assert.equal(mismatch.store.tables.application_logs.length, 0)  // Cek: mismatch.store.tables.application_logs.length sama dengan 0
})

// Tes: persetujuan yang sudah dipakai kirim ditolak 409
test('POST /auto-submit-stop: persetujuan yang sudah dipakai kirim ditolak 409', async () => {
  const { store, app } = setup({  // Siapkan
    logs: [{ user_id: USER_ID, job_id: 'job-1', action: 'apply', status: 'success', details: { approval_request_id: APPROVAL } }],
  })
  const token = await issueToken(app)  // Token ekstensi
  const res = await app.inject({  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
    method: 'POST',
    url: URL_STOP,
    headers: { authorization: `Bearer ${token}` },
    payload: { approvalId: APPROVAL, code: 'tab_gone', message: 'Tab hilang.' },
  })
  assert.equal(res.statusCode, 409)  // Cek: res.statusCode sama dengan 409
  assert.equal(res.json().code, 'approval_already_used')  // Cek: res.json().code sama dengan 'approval_already_used'
  assert.equal(stopLogs(store).length, 0)  // Cek: stopLogs(store).length sama dengan 0
})

// Tes: kode atau pesan tidak sah ditolak 400; approvalId bukan UUID ditolak
test('POST /auto-submit-stop: kode atau pesan tidak sah ditolak 400, approvalId bukan UUID ditolak', async () => {
  const { store, app } = setup()  // Siapkan
  const token = await issueToken(app)  // Token ekstensi
  const post = (payload: Record<string, unknown>) =>  // Pembantu: kirim payload
    app.inject({ method: 'POST', url: URL_STOP, headers: { authorization: `Bearer ${token}` }, payload })

  const badCode = await post({ approvalId: APPROVAL, code: 'Bad Code!', message: 'x' })  // Kode buruk
  assert.equal(badCode.statusCode, 400)  // Cek: badCode.statusCode sama dengan 400
  assert.equal(badCode.json().code, 'invalid_code')  // Cek: badCode.json().code sama dengan 'invalid_code'
  const noMessage = await post({ approvalId: APPROVAL, code: 'tab_gone', message: '   ' })  // Pesan kosong
  assert.equal(noMessage.statusCode, 400)  // Cek: noMessage.statusCode sama dengan 400
  assert.equal(noMessage.json().code, 'invalid_message')  // Cek: noMessage.json().code sama dengan 'invalid_message'
  const badApproval = await post({ approvalId: 'bukan-uuid', code: 'tab_gone', message: 'x' })  // approvalId bukan UUID
  assert.equal(badApproval.statusCode, 400)  // Cek: badApproval.statusCode sama dengan 400
  assert.equal(badApproval.json().code, 'invalid_approval_id')  // Cek: badApproval.json().code sama dengan 'invalid_approval_id'
  assert.equal(store.tables.application_logs.length, 0)  // Cek: store.tables.application_logs.length sama dengan 0

  // Pesan panjang dipotong 300 karakter.
  const long = await post({ approvalId: APPROVAL, code: 'tab_gone', message: 'a'.repeat(1000) })
  assert.equal(long.statusCode, 200)  // Cek: long.statusCode sama dengan 200
  assert.equal(stopLogs(store)[0].details.auto_submit_message.length, 300)  // Cek: stopLogs(store)[0].details.auto_submit_message.length sama dengan 300
})
