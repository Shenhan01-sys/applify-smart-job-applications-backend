// Tes integrasi untuk klaim kirim ekstensi: route /api/extension/authorize-submit, report-run, dan pending-approvals (api/routes/extension) serta tabel approval_submit_claims.
// Konsep: klaim adalah kunci satu kali per persetujuan agar lamaran tidak terkirim dua kali (oleh ekstensi, worker, atau dua tab sekaligus). Tes ini menjamin klaim diambil sebelum klik Submit, dilepas bila gagal, dan dipertahankan bila terkirim.
// Database dipalsukan dengan makeExtensionTestDb (tabel di memori, bisa dipaksa gagal per tabel). Padanan Laravel: feature test dengan lock atau unique constraint. Jalankan: npx tsx --test tests/extension-claims.test.ts
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { buildApp, issueToken, makeExtensionTestDb, USER_ID, VALID_PNG_BASE64, type FakeDbOptions } from './extension-test-db.js'  // Impor buildApp, issueToken, makeExtensionTestDb, USER_ID, VALID... dari ./extension-test-db.js

const NOW = new Date('2026-11-23T12:00:00Z')  // Waktu acuan tetap
const FUTURE = '2026-11-24T12:00:00Z'  // Konstanta data uji FUTURE
const APPROVAL = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1'  // Konstanta data uji APPROVAL
const APPROVAL_2 = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2'  // Konstanta data uji APPROVAL_2
const JOB_URL = 'https://www.kalibrr.com/c/acme/jobs/1'  // Konstanta data uji JOB_URL
const PAGE_URL = 'https://www.kalibrr.com/c/acme/jobs/1/apply'  // Konstanta data uji PAGE_URL

// Mengisi database palsu: persetujuan approved, lowongan, aplikasi, dan langganan
function seedRows(extra: Partial<Record<string, any[]>> = {}) {
  return {
    approval_requests: [
      { id: APPROVAL, user_id: USER_ID, job_id: 'job-1', application_id: 'app-1', status: 'approved', expires_at: FUTURE, job_title: 'Backend', company: 'Acme' },
    ],
    jobs: [{ id: 'job-1', platform_source: 'kalibrr', title: 'Backend Engineer', company: 'Acme', external_url: JOB_URL }],
    ai_applications: [{ id: 'app-1', user_id: USER_ID, job_id: 'job-1', status: 'draft' }],
    subscriptions: [{ user_id: USER_ID, ai_model_tier: 'free' }],
    ...extra,
  }
}

// Menyiapkan database, aplikasi ekstensi, token, dan pemanggil route
async function setup(extra: Partial<Record<string, any[]>> = {}, options: FakeDbOptions = {}) {
  const store = makeExtensionTestDb(seedRows(extra), options)  // Siapkan database palsu di memori
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, now: () => NOW.getTime() })  // Aplikasi ekstensi uji dengan jam tetap
  const token = await issueToken(app)  // Token ekstensi
  const post = (url: string, payload: Record<string, unknown>) =>  // Pembantu: POST ke route ekstensi dengan token
    app.inject({ method: 'POST', url: `/api/extension/${url}`, headers: { authorization: `Bearer ${token}` }, payload })
  const authorize = (payload: Record<string, unknown> = {}) =>  // Pembantu: authorize-submit
    post('authorize-submit', { approvalId: APPROVAL, jobId: 'job-1', pageUrl: PAGE_URL, missingRequiredCount: 0, ...payload })
  const report = (payload: Record<string, unknown>) =>  // Pembantu: report-run
    post('report-run', { approvalId: APPROVAL, jobId: 'job-1', pageUrl: PAGE_URL, ...payload })
  const pending = () => app.inject({ method: 'GET', url: '/api/extension/pending-approvals', headers: { authorization: `Bearer ${token}` } })  // Pembantu: daftar pending-approvals
  return { store, app, token, post, authorize, report, pending }
}

// --------------------------------------------------------------------------------------------------------------
// Klaim atomik (temuan keamanan 2)
// --------------------------------------------------------------------------------------------------------------

// Tes: authorize-submit menyisipkan klaim (persetujuan, pengguna, kanal extension, run_id) dan mengembalikan runId
test('authorize-submit: menyisipkan klaim {approval, user, channel extension, run_id} dan mengembalikan runId', async () => {
  const { store, authorize } = await setup()  // Siapkan
  const res = await authorize()  // Panggil authorize-submit
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  const body = res.json()  // Isi respons
  assert.equal(body.authorized, true)  // Cek: body.authorized sama dengan true
  assert.match(body.runId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  assert.equal(store.tables.approval_submit_claims.length, 1)  // Cek: store.tables.approval_submit_claims.length sama dengan 1
  const claim = store.tables.approval_submit_claims[0]  // Baris klaim yang tersimpan
  assert.equal(claim.approval_request_id, APPROVAL)  // Cek: claim.approval_request_id sama dengan APPROVAL
  assert.equal(claim.user_id, USER_ID)  // Cek: claim.user_id sama dengan USER_ID
  assert.equal(claim.channel, 'extension')  // Cek: claim.channel sama dengan 'extension'
  assert.equal(claim.run_id, body.runId)  // Cek: claim.run_id sama dengan body.runId
})

// Tes: runId buatan klien dipakai bila sah; bentuk tidak sah ditolak 400 tanpa klaim
test('authorize-submit: runId buatan klien dipakai bila sah, bentuk tidak sah ditolak 400 tanpa klaim', async () => {
  const { store, authorize } = await setup()  // Siapkan
  const bad = await authorize({ runId: '../../etc/passwd' })  // runId berbentuk path traversal
  assert.equal(bad.statusCode, 400)  // Cek: bad.statusCode sama dengan 400
  assert.equal(bad.json().code, 'invalid_run_id')  // Cek: bad.json().code sama dengan 'invalid_run_id'
  assert.equal(store.tables.approval_submit_claims.length, 0)  // Cek: store.tables.approval_submit_claims.length sama dengan 0

  const ok = await authorize({ runId: 'client_run-0001' })  // runId sah
  assert.equal(ok.statusCode, 200)  // Cek: ok.statusCode sama dengan 200
  assert.equal(ok.json().runId, 'client_run-0001')  // Cek: ok.json().runId sama dengan 'client_run-0001'
  assert.equal(store.tables.approval_submit_claims[0].run_id, 'client_run-0001')  // Cek: store.tables.approval_submit_claims[0].run_id sama dengan 'client_run-0001'
})

// Tes: dua otorisasi bersamaan (dua tab atau klik ganda) hanya meloloskan satu, satu lagi 409
test('authorize-submit: dua otorisasi bersamaan (dua tab / klik ganda) -> tepat satu lolos, satu 409 already_claimed', async () => {
  const { store, authorize } = await setup()  // Siapkan
  const [a, b] = await Promise.all([authorize(), authorize()])  // Dua panggilan sekaligus
  const codes = [a.statusCode, b.statusCode].sort()  // Urutkan kode status
  assert.deepEqual(codes, [200, 409])  // Cek: codes berisi sama persis dengan [200, 409]
  const loser = a.statusCode === 409 ? a : b  // Yang kalah
  assert.equal(loser.json().code, 'already_claimed')  // Cek: loser.json().code sama dengan 'already_claimed'
  assert.equal(store.tables.approval_submit_claims.length, 1)  // Cek: store.tables.approval_submit_claims.length sama dengan 1

  const third = await authorize()  // Panggilan ketiga
  assert.equal(third.statusCode, 409)  // Cek: third.statusCode sama dengan 409
  assert.equal(third.json().code, 'already_claimed')  // Cek: third.json().code sama dengan 'already_claimed'
})

// Tes: klaim milik worker membuat ekstensi ditolak (already_claimed)
test('authorize-submit: klaim milik worker (channel worker) membuat ekstensi ditolak already_claimed', async () => {
  const { authorize, store } = await setup({  // Siapkan dengan klaim worker
    approval_submit_claims: [{ approval_request_id: APPROVAL, user_id: USER_ID, channel: 'worker', queue_job_id: 'q-1', run_id: null }],
  })
  const res = await authorize()  // Panggil authorize-submit
  assert.equal(res.statusCode, 409)  // Cek: res.statusCode sama dengan 409
  assert.equal(res.json().code, 'already_claimed')  // Cek: res.json().code sama dengan 'already_claimed'
  assert.equal(store.tables.approval_submit_claims.length, 1)  // Cek: store.tables.approval_submit_claims.length sama dengan 1
  assert.equal(store.tables.approval_submit_claims[0].channel, 'worker')  // Cek: store.tables.approval_submit_claims[0].channel sama dengan 'worker'
})

// Tes: tabel klaim hilang (42P01, PGRST205) atau galat lain menghasilkan 503 claim_unavailable
test('authorize-submit: tabel klaim hilang (42P01, PGRST205) atau galat lain -> 503 claim_unavailable, fail closed', async () => {
  for (const code of ['42P01', 'PGRST205', '08006']) {  // Untuk tiga kode galat
    const { authorize, store } = await setup({}, { failTables: { approval_submit_claims: { code, message: 'relation "approval_submit_claims" does not exist' } } })  // Tabel klaim dipaksa gagal
    const res = await authorize()  // Panggil authorize-submit
    assert.equal(res.statusCode, 503, `kode ${code}`)  // Cek: res.statusCode sama dengan 503
    assert.equal(res.json().code, 'claim_unavailable')  // Cek: res.json().code sama dengan 'claim_unavailable'
    assert.equal(res.json().authorized, undefined)  // Cek: res.json().authorized sama dengan undefined
    assert.equal(store.tables.approval_submit_claims.length, 0)  // Cek: store.tables.approval_submit_claims.length sama dengan 0
  }
})

// Tes: klaim dibuat paling akhir; pemeriksaan lain yang gagal tidak meninggalkan klaim
test('authorize-submit: klaim dibuat paling akhir, pemeriksaan lain yang gagal tidak meninggalkan klaim', async () => {
  const { authorize, store } = await setup()  // Siapkan
  assert.equal((await authorize({ missingRequiredCount: 2 })).statusCode, 409)  // Cek: (await authorize({ missingRequiredCount: 2 })).statusCode sama dengan 409
  assert.equal((await authorize({ pageUrl: 'https://evil.example/apply' })).json().code, 'page_mismatch')
  assert.equal((await authorize({ jobId: 'job-lain' })).json().code, 'approval_job_mismatch')  // Cek: (await authorize({ jobId: 'job-lain' })).json().code sama dengan 'approval_job_mismatch'
  assert.equal((await authorize({ pageUrl: 'https://www.linkedin.com/jobs/view/1' })).statusCode, 403)
  assert.equal(store.tables.approval_submit_claims.length, 0)  // Cek: store.tables.approval_submit_claims.length sama dengan 0

  // Kuota harian penuh (free = 10) -> 429, tanpa klaim.
  const full = await setup({
    application_logs: Array.from({ length: 10 }, (_, i) => ({ user_id: USER_ID, action: 'apply', status: 'success', job_id: `j${i}`, details: {}, created_at: '2026-11-23T08:00:00Z' })),
  })
  const res = await full.authorize()  // Panggil authorize-submit
  assert.equal(res.statusCode, 429)  // Cek: res.statusCode sama dengan 429
  assert.equal(res.json().code, 'daily_quota_exceeded')  // Cek: res.json().code sama dengan 'daily_quota_exceeded'
  assert.equal(full.store.tables.approval_submit_claims.length, 0)  // Cek: full.store.tables.approval_submit_claims.length sama dengan 0
})

// --------------------------------------------------------------------------------------------------------------
// pending-approvals: klaim, antrian worker, urutan pencarian
// --------------------------------------------------------------------------------------------------------------

// Tes: pending-approvals menyembunyikan persetujuan yang sudah diklaim atau sedang diantre worker
test('pending-approvals: menyembunyikan persetujuan yang sudah diklaim atau sedang diantre worker (pending/processing)', async () => {
  const mk = (id: string, jobId: string) => ({ id, user_id: USER_ID, job_id: jobId, application_id: null, status: 'approved', expires_at: FUTURE, reviewed_at: '2026-11-23T10:00:00Z' })  // Pembuat baris persetujuan uji
  const ids = ['b1', 'b2', 'b3', 'b4', 'b5'].map((s) => `bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbb${s.padStart(2, '0')}`)  // Lima id persetujuan
  const { pending, store } = await setup({  // Siapkan
    approval_requests: ids.map((id, i) => mk(id, `job-${i}`)),
    jobs: ids.map((_, i) => ({ id: `job-${i}`, platform_source: 'kalibrr', title: `T${i}`, company: 'Acme', external_url: `https://www.kalibrr.com/c/acme/jobs/${i}` })),
    approval_submit_claims: [{ approval_request_id: ids[0], user_id: USER_ID, channel: 'worker' }],
    automation_queue: [
      { id: 'q1', user_id: USER_ID, job_type: 'apply', status: 'pending', payload: { approval_request_id: ids[1] } },
      { id: 'q2', user_id: USER_ID, job_type: 'apply', status: 'processing', payload: { approval_request_id: ids[2] } },
      { id: 'q3', user_id: USER_ID, job_type: 'apply', status: 'completed', payload: { approval_request_id: ids[3] } },
      { id: 'q4', user_id: USER_ID, job_type: 'search', status: 'pending', payload: { approval_request_id: ids[4] } },
    ],
  })
  const res = await pending()  // Ambil daftar
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  const listed = res.json().items.map((i: any) => i.approvalId).sort()  // Id yang tampil
  assert.deepEqual(listed, [ids[3], ids[4]].sort())  // Cek: listed berisi sama persis dengan [ids[3], ids[4]].sort()
  assert.ok(store.calls.some((c) => c.table === 'approval_submit_claims'))  // Cek: store.calls.some((c) => c.table === 'approval_submit_claims') bernilai benar
})

// Tes: persetujuan yang ditutup atau diganti pengguna tidak muncul lagi di daftar ekstensi
test('pending-approvals: persetujuan yang ditutup atau diganti pengguna tidak muncul lagi di ekstensi, yang lain tetap', async () => {
  const mk = (id: string, jobId: string) => ({ id, user_id: USER_ID, job_id: jobId, application_id: null, status: 'approved', expires_at: FUTURE, reviewed_at: '2026-11-23T10:00:00Z' })  // Pembuat baris persetujuan uji
  const ids = ['d1', 'd2', 'd3', 'd4'].map((s) => `dddddddd-dddd-dddd-dddd-dddddddddd${s.padStart(2, '0')}`)  // Empat id persetujuan
  const log = (id: string, reason: string) => ({ user_id: USER_ID, action: 'apply', status: 'incomplete', job_id: 'x', details: { approval_request_id: id, reason }, created_at: '2026-11-23T11:00:00Z' })  // Pembuat log incomplete dengan alasan
  const { pending } = await setup({  // Siapkan
    approval_requests: ids.map((id, i) => mk(id, `job-${i}`)),
    jobs: ids.map((_, i) => ({ id: `job-${i}`, platform_source: 'kalibrr', title: `T${i}`, company: 'Acme', external_url: `https://www.kalibrr.com/c/acme/jobs/${i}` })),
    application_logs: [
      log(ids[0], 'user_closed'),
      log(ids[1], 'user_not_sent'),
      // alasan lain pada log incomplete (agen berhenti) tidak menutup persetujuan
      log(ids[2], 'required_remaining'),
    ],
  })
  const res = await pending()  // Ambil daftar
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  assert.deepEqual(res.json().items.map((i: any) => i.approvalId).sort(), [ids[2], ids[3]].sort())
})

// Tes: authorize-submit menolak 409 persetujuan yang sudah ditutup atau diganti pengguna
test('authorize-submit: persetujuan yang sudah ditutup atau diganti pengguna ditolak 409 approval_resolved tanpa klaim', async () => {
  for (const reason of ['user_closed', 'user_not_sent']) {  // Untuk dua alasan
    const { store, authorize } = await setup({  // Siapkan
      application_logs: [{ user_id: USER_ID, action: 'apply', status: 'incomplete', job_id: 'job-1', details: { approval_request_id: APPROVAL, reason }, created_at: '2026-11-23T11:00:00Z' }],
    })
    const res = await authorize()  // Panggil authorize-submit
    assert.equal(res.statusCode, 409, reason)  // Cek: res.statusCode sama dengan 409
    assert.equal(res.json().code, 'approval_resolved', reason)  // Cek: res.json().code sama dengan 'approval_resolved'
    assert.equal((store.tables.approval_submit_claims ?? []).length, 0, reason)  // Cek: (store.tables.approval_submit_claims ?? []).length sama dengan 0
  }
  // log incomplete biasa (agen berhenti karena alasan lain) tidak menutup persetujuan
  const { authorize } = await setup({
    application_logs: [{ user_id: USER_ID, action: 'apply', status: 'incomplete', job_id: 'job-1', details: { approval_request_id: APPROVAL, reason: 'required_remaining' }, created_at: '2026-11-23T11:00:00Z' }],
  })
  assert.equal((await authorize()).statusCode, 200)  // Cek: (await authorize()).statusCode sama dengan 200
})

// Tes: persetujuan yang sudah terkirim tetap tersembunyi walau ada ratusan log lain
test('pending-approvals: persetujuan yang sudah terkirim tetap tersembunyi walau ada ratusan log kirim lain yang lebih baru', async () => {
  const noise = Array.from({ length: 250 }, (_, i) => ({  // 250 log pengganggu
    user_id: USER_ID,
    action: 'apply',
    status: 'success',
    job_id: `x${i}`,
    details: { approval_request_id: `cccccccc-cccc-cccc-cccc-${String(i).padStart(12, '0')}` },
    created_at: `2026-11-22T${String(i % 24).padStart(2, '0')}:00:00Z`,
  }))
  const target = { user_id: USER_ID, action: 'apply', status: 'success', job_id: 'job-1', details: { approval_request_id: APPROVAL }, created_at: '2026-11-01T00:00:00Z' }  // Log sukses untuk persetujuan target
  const { pending } = await setup({ application_logs: [target, ...noise] })  // Siapkan
  const res = await pending()  // Ambil daftar
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  assert.deepEqual(res.json().items, [])  // Cek: res.json().items berisi sama persis dengan []
})

// Tes: tabel klaim tidak ada atau pencarian pendukung gagal membuat daftar ditolak
test('pending-approvals: tabel klaim tidak ada atau pencarian pendukung gagal -> daftar ditolak (fail closed), bukan daftar penuh', async () => {
  const missing = await setup({}, { failTables: { approval_submit_claims: { code: '42P01', message: 'missing' } } })  // Tabel klaim tidak ada
  const r1 = await missing.pending()  // Ambil daftar
  assert.equal(r1.statusCode, 503)  // Cek: r1.statusCode sama dengan 503
  assert.equal(r1.json().code, 'claim_unavailable')  // Cek: r1.json().code sama dengan 'claim_unavailable'

  const noQueue = await setup({}, { failTables: { automation_queue: { code: 'XX000', message: 'boom' } } })  // Antrean gagal
  const r2 = await noQueue.pending()  // Ambil daftar
  assert.equal(r2.statusCode, 500)  // Cek: r2.statusCode sama dengan 500
  assert.equal(r2.json().code, 'queue_lookup_failed')  // Cek: r2.json().code sama dengan 'queue_lookup_failed'

  const noLogs = await setup({}, { failTables: { application_logs: { code: 'XX000', message: 'boom' } } })  // Log aplikasi gagal
  const r3 = await noLogs.pending()  // Ambil daftar
  assert.equal(r3.statusCode, 500)  // Cek: r3.statusCode sama dengan 500
  assert.equal(r3.json().code, 'approval_usage_lookup_failed')  // Cek: r3.json().code sama dengan 'approval_usage_lookup_failed'
})

// Tes: pending-approvals membaca kolom jobs yang nyata (platform_source) dan menyembunyikan lowongan tertentu
test('pending-approvals: membaca kolom jobs yang nyata (platform_source) dan menyembunyikan lowongan LinkedIn', async () => {
  const { pending } = await setup({  // Siapkan
    approval_requests: [
      { id: APPROVAL, user_id: USER_ID, job_id: 'job-1', status: 'approved', expires_at: FUTURE, reviewed_at: '2026-11-23T10:00:00Z' },
      { id: APPROVAL_2, user_id: USER_ID, job_id: 'job-li', status: 'approved', expires_at: FUTURE, reviewed_at: '2026-11-23T09:00:00Z' },
    ],
    jobs: [
      { id: 'job-1', platform_source: 'kalibrr', title: 'Backend', company: 'Acme', external_url: JOB_URL },
      { id: 'job-li', platform_source: 'linkedin', title: 'Staff', company: 'Beta', external_url: 'https://www.linkedin.com/jobs/view/9' },
    ],
  })
  const res = await pending()  // Ambil daftar
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  const items = res.json().items  // Item hasil
  assert.equal(items.length, 1)  // Cek: items.length sama dengan 1
  assert.equal(items[0].platform, 'kalibrr')  // Cek: items[0].platform sama dengan 'kalibrr'
})

// --------------------------------------------------------------------------------------------------------------
// Pelepasan klaim
// --------------------------------------------------------------------------------------------------------------

// Tes: report-run dengan outcome not_submitted, incomplete, validation_error, cancelled dan runId cocok melepas klaim
test('report-run: not_submitted / incomplete / validation_error / cancelled dengan runId yang cocok melepas klaim dan persetujuan bisa diklaim lagi', async () => {
  const { authorize, report, store } = await setup()  // Siapkan
  const cases: Array<{ outcome: string; reason: string }> = [  // Daftar kasus
    { outcome: 'not_submitted', reason: 'not_submitted' },
    { outcome: 'incomplete', reason: 'partly_filled' },
    { outcome: 'validation_error', reason: 'validation_failed' },
    { outcome: 'cancelled', reason: 'cancelled' },
  ]
  for (const c of cases) {  // Untuk tiap kasus
    const auth = await authorize()  // Ambil klaim
    assert.equal(auth.statusCode, 200, c.outcome)  // Cek: auth.statusCode sama dengan 200
    assert.equal(store.tables.approval_submit_claims.length, 1)  // Cek: store.tables.approval_submit_claims.length sama dengan 1

    const res = await report({ outcome: c.outcome, runId: auth.json().runId, filledCount: 3 })  // Laporkan hasil
    assert.equal(res.statusCode, 200, c.outcome)  // Cek: res.statusCode sama dengan 200
    assert.equal(res.json().claimReleased, true, c.outcome)  // Cek: res.json().claimReleased sama dengan true
    assert.equal(res.json().runId, auth.json().runId)  // Cek: res.json().runId sama dengan auth.json().runId
    assert.equal(res.json().logStatus, 'incomplete')  // Cek: res.json().logStatus sama dengan 'incomplete'
    assert.equal(store.tables.approval_submit_claims.length, 0, c.outcome)  // Cek: store.tables.approval_submit_claims.length sama dengan 0

    const row = store.tables.application_logs.at(-1)  // Log terakhir
    assert.equal(row.status, 'incomplete')  // Cek: row.status sama dengan 'incomplete'
    assert.equal(row.details.reason, c.reason)  // Cek: row.details.reason sama dengan c.reason
    assert.equal(row.details.run_id, auth.json().runId)  // Cek: row.details.run_id sama dengan auth.json().runId
  }
  // 4 percobaan gagal, persetujuan tetap bisa dipakai.
  assert.equal((await authorize()).statusCode, 200)
})

// Tes: validation_error mencatat submit_check validation_error dan submit_clicked benar
test('report-run: validation_error mencatat submit_check validation_error dan submit_clicked true', async () => {
  const { authorize, report, store } = await setup()  // Siapkan
  const auth = await authorize()  // Ambil klaim
  await report({  // Laporkan
    outcome: 'validation_error',
    runId: auth.json().runId,
    filledCount: 4,
    submitCheck: { validationMessages: 2, controlPresent: true, urlChanged: false, afterUrl: `${PAGE_URL}?x=1#y` },
  })
  const d = store.tables.application_logs[0].details  // Rincian log
  assert.equal(d.submit_clicked, true)  // Cek: d.submit_clicked sama dengan true
  assert.deepEqual(d.submit_check, {
    verdict: 'validation_error',
    confirmation_phrase: null,
    validation_messages: 2,
    control_present: true,
    url_changed: false,
    form_gone: null,
    before_path: null,
    after_path: '/c/acme/jobs/1/apply',
    decided_by: null,
    network: null,
    ai: null,
    status_text: null,
  })
})

// Tes: submitted dan submit_unverified mempertahankan klaim
test('report-run: submitted dan submit_unverified mempertahankan klaim', async () => {
  for (const outcome of ['submitted', 'submit_unverified']) {  // Untuk dua hasil
    const { authorize, report, store } = await setup()  // Siapkan
    const auth = await authorize()  // Ambil klaim
    const res = await report({ outcome, runId: auth.json().runId, filledCount: 5 })  // Laporkan
    assert.equal(res.statusCode, 200, outcome)  // Cek: res.statusCode sama dengan 200
    assert.equal(res.json().claimReleased, false, outcome)  // Cek: res.json().claimReleased sama dengan false
    assert.equal(store.tables.approval_submit_claims.length, 1, outcome)  // Cek: store.tables.approval_submit_claims.length sama dengan 1
    // Kirim ulang otorisasi tetap ditolak.
    assert.equal((await authorize()).statusCode, 409, outcome)
  }
})

// Tes: pelepasan hanya untuk klaim run itu sendiri (runId salah, tanpa runId, klaim worker)
test('report-run: pelepasan hanya untuk klaim run itu sendiri (runId salah, tanpa runId, klaim worker, ada log kirim)', async () => {
  // runId salah atau tidak ada -> klaim tetap
  const a = await setup()
  const auth = await a.authorize()  // Ambil klaim
  const wrong = await a.report({ outcome: 'not_submitted', runId: 'some-other-run' })  // runId salah
  assert.equal(wrong.statusCode, 200)  // Cek: wrong.statusCode sama dengan 200
  assert.equal(wrong.json().claimReleased, false)  // Cek: wrong.json().claimReleased sama dengan false
  const none = await a.report({ outcome: 'incomplete', filledCount: 1 })  // Tanpa runId
  assert.equal(none.json().claimReleased, false)  // Cek: none.json().claimReleased sama dengan false
  assert.equal(a.store.tables.approval_submit_claims.length, 1)  // Cek: a.store.tables.approval_submit_claims.length sama dengan 1
  assert.equal(a.store.tables.approval_submit_claims[0].run_id, auth.json().runId)  // Cek: a.store.tables.approval_submit_claims[0].run_id sama dengan auth.json().runId

  // klaim worker tidak pernah dilepas ekstensi
  const w = await setup({ approval_submit_claims: [{ approval_request_id: APPROVAL, user_id: USER_ID, channel: 'worker', run_id: 'wrk-run-0001' }] })
  const rw = await w.report({ outcome: 'not_submitted', runId: 'wrk-run-0001' })  // Klaim worker
  assert.equal(rw.json().claimReleased, false)  // Cek: rw.json().claimReleased sama dengan false
  assert.equal(w.store.tables.approval_submit_claims.length, 1)  // Cek: w.store.tables.approval_submit_claims.length sama dengan 1

  // ada log kirim untuk persetujuan ini -> klaim tidak dilepas walau runId cocok
  const s = await setup({
    approval_submit_claims: [{ approval_request_id: APPROVAL, user_id: USER_ID, channel: 'extension', run_id: 'ext-run-0001' }],
    application_logs: [{ user_id: USER_ID, action: 'apply', status: 'submit_unverified', job_id: 'job-1', details: { approval_request_id: APPROVAL } }],
  })
  const rs = await s.report({ outcome: 'not_submitted', runId: 'ext-run-0001' })  // Klaim run lain
  assert.equal(rs.json().claimReleased, false)  // Cek: rs.json().claimReleased sama dengan false
  assert.equal(s.store.tables.approval_submit_claims.length, 1)  // Cek: s.store.tables.approval_submit_claims.length sama dengan 1
})

// Tes: ready (tahap isi) tidak menyentuh klaim
test('report-run: ready (tahap isi) tidak menyentuh klaim', async () => {
  const { authorize, report, store } = await setup()  // Siapkan
  const auth = await authorize()  // Ambil klaim
  const res = await report({ outcome: 'ready', runId: auth.json().runId, filledCount: 2 })  // Laporkan ready
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  assert.equal(res.json().claimReleased, false)  // Cek: res.json().claimReleased sama dengan false
  assert.equal(store.tables.approval_submit_claims.length, 1)  // Cek: store.tables.approval_submit_claims.length sama dengan 1
})

// --------------------------------------------------------------------------------------------------------------
// Laporan kirim selalu tercatat (temuan keamanan 3, bagian server)
// --------------------------------------------------------------------------------------------------------------

// Tes: badan sekitar 6,5 MB (dua PNG besar) diterima; di atas 8 MiB ditolak 413
test('report-run: badan ~6,5 MB (dua PNG besar) diterima, di atas 8 MiB ditolak 413', async () => {
  const { authorize, report, store } = await setup()  // Siapkan
  const auth = await authorize()  // Ambil klaim
  const big = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(2_400_000, 7)]).toString('base64')  // Gambar PNG besar
  assert.ok(big.length * 2 > 6_000_000)  // Cek: big.length * 2 > 6_000_000 bernilai benar
  const res = await report({ outcome: 'submitted', runId: auth.json().runId, filledCount: 3, filledScreenshot: big, afterScreenshot: big })  // Laporkan
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  assert.equal(store.uploads.length, 2)  // Cek: store.uploads.length sama dengan 2
  assert.ok(res.json().screenshots.filledPath.startsWith(`${USER_ID}/ext-`))  // Cek: res.json().screenshots.filledPath.startsWith(`${USER_ID}/ext-`) bernilai benar

  const huge = await report({ outcome: 'ready', filledScreenshot: 'A'.repeat(9 * 1024 * 1024) })  // Badan raksasa 9 MiB
  assert.equal(huge.statusCode, 413)  // Cek: huge.statusCode sama dengan 413
})

// Tes: rute lain tetap memakai batas bawaan 1 MiB (batas besar hanya di report-run)
test('rute lain tetap memakai batas bawaan 1 MiB (batas besar hanya di report-run)', async () => {
  const { post } = await setup()  // Siapkan
  const res = await post('authorize-submit', { approvalId: APPROVAL, jobId: 'job-1', pageUrl: PAGE_URL, pad: 'A'.repeat(2 * 1024 * 1024) })  // Panggil authorize-submit
  assert.equal(res.statusCode, 413)  // Cek: res.statusCode sama dengan 413
})

// Tes: report-run submitted dengan kuota penuh atau persetujuan kedaluwarsa hanya menandai late_*
test('report-run submitted: kuota penuh dan persetujuan kedaluwarsa hanya ditandai late_*, log dan status kartu tetap tertulis', async () => {
  const { authorize, report, store } = await setup({  // Siapkan
    application_logs: Array.from({ length: 10 }, (_, i) => ({ user_id: USER_ID, action: 'apply', status: 'success', job_id: `j${i}`, details: {}, created_at: '2026-11-23T08:00:00Z' })),
    approval_requests: [
      // kedaluwarsa dan statusnya sudah bukan approved saat laporan masuk
      { id: APPROVAL, user_id: USER_ID, job_id: 'job-1', application_id: 'app-1', status: 'expired', expires_at: '2026-11-23T11:00:00Z', job_title: 'Backend', company: 'Acme' },
    ],
  })
  // Otorisasi sebenarnya ditolak sekarang; klaim dibuat langsung seolah otorisasi terjadi sebelum kuota/kedaluwarsa.
  assert.equal((await authorize()).statusCode, 409)
  store.tables.approval_submit_claims.push({ approval_request_id: APPROVAL, user_id: USER_ID, channel: 'extension', run_id: 'ext-run-0002' })

  const res = await report({ outcome: 'submitted', runId: 'ext-run-0002', filledCount: 6 })  // Laporkan submitted
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  assert.equal(res.json().logStatus, 'success')  // Cek: res.json().logStatus sama dengan 'success'
  assert.equal(res.json().applicationStatus, 'submitted')  // Cek: res.json().applicationStatus sama dengan 'submitted'
  assert.equal(res.json().lateQuotaExceeded, true)  // Cek: res.json().lateQuotaExceeded sama dengan true
  assert.equal(res.json().lateExpired, true)  // Cek: res.json().lateExpired sama dengan true
  const row = store.tables.application_logs.at(-1)  // Log terakhir
  assert.equal(row.status, 'success')  // Cek: row.status sama dengan 'success'
  assert.equal(row.details.late_quota_exceeded, true)  // Cek: row.details.late_quota_exceeded sama dengan true
  assert.equal(row.details.late_expired, true)  // Cek: row.details.late_expired sama dengan true
  assert.equal(row.details.late_not_approved, true)  // Cek: row.details.late_not_approved sama dengan true
  assert.equal(store.tables.ai_applications[0].status, 'submitted')  // Cek: store.tables.ai_applications[0].status sama dengan 'submitted'
  assert.equal(store.tables.approval_submit_claims.length, 1)  // Cek: store.tables.approval_submit_claims.length sama dengan 1
})

// Tes: submitted tepat waktu menandai late_* false; submit_unverified menandai status kartu
test('report-run submitted tepat waktu: late_* false; submit_unverified menandai status kartu ready', async () => {
  const a = await setup()  // Skenario pertama
  const auth = await a.authorize()  // Ambil klaim
  const ok = await a.report({ outcome: 'submitted', runId: auth.json().runId, filledCount: 2 })  // Laporkan submitted
  assert.equal(ok.statusCode, 200)  // Cek: ok.statusCode sama dengan 200
  const d = a.store.tables.application_logs[0].details  // Rincian log
  assert.equal(d.late_quota_exceeded, false)  // Cek: d.late_quota_exceeded sama dengan false
  assert.equal(d.late_expired, false)  // Cek: d.late_expired sama dengan false
  assert.equal('late_not_approved' in d, false)  // Cek: 'late_not_approved' in d sama dengan false

  const b = await setup()  // Skenario kedua
  const authB = await b.authorize()  // Ambil klaim
  const un = await b.report({ outcome: 'submit_unverified', runId: authB.json().runId, filledCount: 2 })  // Laporkan submit_unverified
  assert.equal(un.json().logStatus, 'submit_unverified')  // Cek: un.json().logStatus sama dengan 'submit_unverified'
  assert.equal(un.json().applicationStatus, 'ready')  // Cek: un.json().applicationStatus sama dengan 'ready'
})

// Tes: submitted dengan PNG tidak sah, gambar dibuang dan ditandai; log tetap tertulis (bukan 400)
test('report-run submitted: PNG tidak sah dibuang dan ditandai, log tetap tertulis (bukan 400)', async () => {
  const { authorize, report, store } = await setup()  // Siapkan
  const auth = await authorize()  // Ambil klaim
  const res = await report({  // Laporkan
    outcome: 'submitted',
    runId: auth.json().runId,
    filledCount: 1,
    filledScreenshot: Buffer.from('<script>alert(1)</script>').toString('base64'),
    afterScreenshot: VALID_PNG_BASE64,
  })
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  const row = store.tables.application_logs[0]  // Baris log
  assert.equal(row.status, 'success')  // Cek: row.status sama dengan 'success'
  assert.equal(row.details.screenshot_rejected, 'invalid_screenshot_png')  // Cek: row.details.screenshot_rejected sama dengan 'invalid_screenshot_png'
  assert.equal(row.details.screenshots.filled, null)  // Cek: row.details.screenshots.filled sama dengan null
  assert.ok(row.details.screenshots.after.path.endsWith('/after.png'))  // Cek: row.details.screenshots.after.path.endsWith('/after.png') bernilai benar
  assert.equal(store.uploads.length, 1)  // Cek: store.uploads.length sama dengan 1
})

// Tes: laporan ulang submitted tetap 409 approval_already_used karena log sudah tertulis
test('report-run submitted: laporan ulang tetap 409 approval_already_used (log sudah tertulis), persetujuan lain/baris hilang tetap ditolak', async () => {
  const { authorize, report, store } = await setup()  // Siapkan
  const auth = await authorize()  // Ambil klaim
  assert.equal((await report({ outcome: 'submitted', runId: auth.json().runId })).statusCode, 200)
  const again = await report({ outcome: 'submitted', runId: auth.json().runId })  // Laporan kedua
  assert.equal(again.statusCode, 409)  // Cek: again.statusCode sama dengan 409
  assert.equal(again.json().code, 'approval_already_used')  // Cek: again.json().code sama dengan 'approval_already_used'
  assert.equal(store.tables.application_logs.length, 1)  // Cek: store.tables.application_logs.length sama dengan 1

  const missing = await report({ outcome: 'submitted', approvalId: 'dddddddd-dddd-dddd-dddd-dddddddddddd' })  // Persetujuan yang tidak ada
  assert.equal(missing.statusCode, 404)  // Cek: missing.statusCode sama dengan 404
  const mismatch = await setup()  // Skenario lowongan tidak cocok
  const mm = await mismatch.report({ outcome: 'submitted', jobId: 'job-lain' })  // Laporkan
  assert.equal(mm.statusCode, 409)  // Cek: mm.statusCode sama dengan 409
  assert.equal(mm.json().code, 'approval_job_mismatch')  // Cek: mm.json().code sama dengan 'approval_job_mismatch'
})

// --------------------------------------------------------------------------------------------------------------
// Halaman terikat ke lowongan (temuan keamanan 4)
// --------------------------------------------------------------------------------------------------------------

// Tes: host halaman harus sama dengan lowongan atau host ATS yang dikenal
test('authorize-submit: host halaman harus sama dengan lowongan atau host ATS yang dikenal, selain itu 409 page_mismatch', async () => {
  // Lowongan di Kalibrr (non-ATS)
  const k = await setup()
  const evil = await k.authorize({ pageUrl: 'https://kalibrr.com.evil.example/apply' })  // Host jahat berimbuhan
  assert.equal(evil.statusCode, 409)  // Cek: evil.statusCode sama dengan 409
  assert.equal(evil.json().code, 'page_mismatch')  // Cek: evil.json().code sama dengan 'page_mismatch'
  assert.equal(k.store.tables.approval_submit_claims.length, 0)  // Cek: k.store.tables.approval_submit_claims.length sama dengan 0
  const sameSite = await k.authorize({ pageUrl: 'https://apply.kalibrr.com/form' })  // Subdomain situs yang sama
  assert.equal(sameSite.statusCode, 200)  // Cek: sameSite.statusCode sama dengan 200

  // Tombol Apply agregator -> ATS yang dikenal: boleh
  const viaAts = await setup()
  const ats = await viaAts.authorize({ pageUrl: 'https://boards.greenhouse.io/acme/jobs/1' })  // Host ATS yang dikenal
  assert.equal(ats.statusCode, 200)  // Cek: ats.statusCode sama dengan 200

  // Lowongan sudah di Greenhouse: vendor ATS lain ditolak, subdomain Greenhouse lain boleh
  const gh = { id: 'job-1', platform_source: 'greenhouse', title: 'BE', company: 'Acme', external_url: 'https://boards.greenhouse.io/acme/jobs/1' }
  const g1 = await setup({ jobs: [gh] })  // Skenario Greenhouse
  const lever = await g1.authorize({ pageUrl: 'https://jobs.lever.co/acme/1' })  // Host Lever
  assert.equal(lever.statusCode, 409)  // Cek: lever.statusCode sama dengan 409
  assert.equal(lever.json().code, 'page_mismatch')  // Cek: lever.json().code sama dengan 'page_mismatch'
  const g2 = await setup({ jobs: [gh] })  // Skenario kedua
  assert.equal((await g2.authorize({ pageUrl: 'https://job-boards.greenhouse.io/acme/jobs/1' })).statusCode, 200)

  // Lowongan tanpa URL sama sekali, atau baris lowongan hilang: tidak bisa diikat -> ditolak
  const noUrl = await setup({ jobs: [{ id: 'job-1', platform_source: 'kalibrr', title: 'BE', company: 'Acme', external_url: null }] })
  assert.equal((await noUrl.authorize()).json().code, 'page_mismatch')  // Cek: (await noUrl.authorize()).json().code sama dengan 'page_mismatch'
  const noJob = await setup({ jobs: [] })  // Tanpa lowongan
  assert.equal((await noJob.authorize()).json().code, 'page_mismatch')  // Cek: (await noJob.authorize()).json().code sama dengan 'page_mismatch'
  assert.equal(noJob.store.tables.approval_submit_claims.length, 0)  // Cek: noJob.store.tables.approval_submit_claims.length sama dengan 0
})

// Tes: lowongan LinkedIn ditolak 403 walau halaman bukan LinkedIn
test('authorize-submit: lowongan LinkedIn ditolak 403 walau halaman bukan LinkedIn', async () => {
  const li = await setup({ jobs: [{ id: 'job-1', platform_source: 'linkedin', title: 'BE', company: 'Acme', external_url: 'https://www.linkedin.com/jobs/view/1' }] })  // Siapkan
  const res = await li.authorize({ pageUrl: 'https://boards.greenhouse.io/acme/jobs/1' })  // Panggil authorize-submit
  assert.equal(res.statusCode, 403)  // Cek: res.statusCode sama dengan 403
  assert.equal(res.json().code, 'linkedin_manual_only')  // Cek: res.json().code sama dengan 'linkedin_manual_only'
  assert.equal(li.store.tables.approval_submit_claims.length, 0)  // Cek: li.store.tables.approval_submit_claims.length sama dengan 0
})

// --------------------------------------------------------------------------------------------------------------
// Bentuk baris log ekstensi = bentuk worker (temuan keamanan 7)
// --------------------------------------------------------------------------------------------------------------

// Tes: baris application_logs memakai kolom dan kunci details yang sama dengan worker
test('report-run: baris application_logs memakai kolom dan kunci details yang sama dengan worker', async () => {
  const { authorize, report, store } = await setup()  // Siapkan
  const auth = await authorize()  // Ambil klaim
  const filledFields = [  // Isian yang dilaporkan
    { label: 'Full Name', kind: 'text', value: 'Budi Santoso' },
    { label: 'Password', kind: 'text', value: 'rahasia123' },
    { label: 'Willing to relocate?', kind: 'check', value: 'true' },
    { label: 'Resume', kind: 'upload', value: 'C:\\Users\\budi\\Documents\\cv-budi.pdf' },
    { label: 'Cover letter', kind: 'select', value: 'x'.repeat(200) },
    { label: 'Aneh', kind: 'bogus', value: 'v' },
    'bukan objek',
    { label: '', kind: 'text', value: 'tanpa label' },
  ]
  const res = await report({  // Laporkan
    outcome: 'submitted',
    runId: auth.json().runId,
    filledCount: 9,
    filledFields,
    remainingRequired: ['Expected salary', 'Expected salary', '  ', 42],
    questions: [{ key: 'x', label: 'Ignored', kind: 'text' }],
    submitCheck: { confirmationPhrase: 'Thank you for applying', validationMessages: 0, controlPresent: false, urlChanged: true, beforeUrl: PAGE_URL, afterUrl: 'https://www.kalibrr.com/thanks?token=1' },
    filledScreenshot: VALID_PNG_BASE64,
    afterScreenshot: `data:image/png;base64,${VALID_PNG_BASE64}`,
  })
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200

  const row = store.tables.application_logs[0]  // Baris log
  assert.equal(row.user_id, USER_ID)  // Cek: row.user_id sama dengan USER_ID
  assert.equal(row.action, 'apply')  // Cek: row.action sama dengan 'apply'
  assert.equal(row.job_id, 'job-1')  // Cek: row.job_id sama dengan 'job-1'
  assert.equal(row.job_title, 'Backend Engineer')  // Cek: row.job_title sama dengan 'Backend Engineer'
  assert.equal(row.company, 'Acme')  // Cek: row.company sama dengan 'Acme'
  assert.equal(row.platform, 'kalibrr')  // Cek: row.platform sama dengan 'kalibrr'
  assert.equal(row.status, 'success')  // Cek: row.status sama dengan 'success'

  const d = row.details  // Rincian log
  assert.equal(d.channel, 'extension')  // Cek: d.channel sama dengan 'extension'
  assert.equal(d.run_id, auth.json().runId)  // Cek: d.run_id sama dengan auth.json().runId
  assert.equal(d.approval_request_id, APPROVAL)  // Cek: d.approval_request_id sama dengan APPROVAL
  assert.equal(d.reason, null)  // Cek: d.reason sama dengan null
  assert.equal(d.application_status, 'submitted')  // Cek: d.application_status sama dengan 'submitted'
  assert.equal(d.fields_filled, 9) // jumlah sebenarnya; daftar filled_fields hanya contoh paling banyak 40
  assert.equal(typeof d.fields_filled, 'number')  // Cek: typeof d.fields_filled sama dengan 'number'
  assert.deepEqual(d.fields_by_kind, { text: 4, select: 1, check: 1, upload: 1 })  // Cek: d.fields_by_kind berisi sama persis dengan { text: 4, select: 1, check: 1, upload: 1 }
  assert.deepEqual(d.filled_fields, [
    { label: 'Full Name', kind: 'text', value: 'Budi Santoso' },
    { label: 'Password', kind: 'text' },
    { label: 'Willing to relocate?', kind: 'check' },
    { label: 'Resume', kind: 'upload', value: 'cv-budi.pdf' },
    // BL-026: batas nilai naik dari 80 ke 1500, jadi 200 karakter utuh (pemotongan dites di extension-filled-values.test.ts).
    { label: 'Cover letter', kind: 'select', value: 'x'.repeat(200) },
    { label: 'Aneh', kind: 'text', value: 'v' },
    { label: '(tanpa label)', kind: 'text', value: 'tanpa label' },
  ])
  assert.deepEqual(d.remaining_required, ['Expected salary']) // duplikat, kosong, dan bukan string dibuang
  assert.equal('questions' in d, false) // pertanyaan hanya untuk percobaan yang belum terkirim
  assert.equal(d.submit_clicked, true)  // Cek: d.submit_clicked sama dengan true
  assert.deepEqual(d.submit_check, {
    verdict: 'confirmed',
    confirmation_phrase: 'Thank you for applying',
    validation_messages: 0,
    control_present: false,
    url_changed: true,
    form_gone: null,
    before_path: '/c/acme/jobs/1/apply',
    after_path: '/thanks',
    decided_by: null,
    network: null,
    ai: null,
    status_text: null,
  })
  assert.equal(d.final_url, PAGE_URL)  // Cek: d.final_url sama dengan PAGE_URL
  // Bentuk screenshots = EvidenceRef worker: { path, url } per kunci
  assert.equal(d.screenshots.filled.path, `${USER_ID}/ext-${auth.json().runId}/filled.png`)
  assert.match(d.screenshots.filled.url, /^https:\/\/storage\.test\//)  // Cek: d.screenshots.filled.url cocok dengan pola /^https:\/\/storage\.test\//
  assert.equal(d.screenshots.after.path, `${USER_ID}/ext-${auth.json().runId}/after.png`)  // Cek: d.screenshots.after.path sama dengan `${USER_ID}/ext-${auth.json().runId}/after.png`
  // Kunci lama yang dibaca frontend sebagai bentuk lain tidak boleh muncul
  for (const legacy of ['filled', 'remaining_required_count']) assert.equal(legacy in d, false)
})

// Tes: report-run incomplete memvalidasi daftar pertanyaan seperti keluaran perencana
test('report-run incomplete: questions divalidasi seperti keluaran perencana, remaining_required berupa array label', async () => {
  const { report, store } = await setup()  // Siapkan
  const res = await report({  // Laporkan
    outcome: 'incomplete',
    filledCount: 0,
    remainingRequired: 2,
    questions: [
      { key: 'FORGED KEY', label: 'Why do you want to join? *', kind: 'textarea' },
      { key: 'x', label: 'Pick a team', kind: 'select', options: ['A', 'A', 'B', ' ', 'C'.repeat(300)] },
      { key: 'x', label: 'Pick a team', kind: 'select', options: ['dup'] },
      { key: 'p', label: 'Account password', kind: 'text' },
      { key: 'r', label: 'Remote?', kind: 'radio', options: ['Yes', 'No'] },
      { key: 'u', label: 'Unknown kind', kind: 'weird', options: ['z'] },
      { key: 'c', label: 'Agree to terms', kind: 'checkbox' },
      null,
      { label: '' },
    ],
  })
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  const d = store.tables.application_logs[0].details  // Rincian log
  assert.equal(store.tables.application_logs[0].status, 'incomplete')  // Cek: store.tables.application_logs[0].status sama dengan 'incomplete'
  assert.equal(d.reason, 'no_fields_filled')  // Cek: d.reason sama dengan 'no_fields_filled'
  assert.equal(d.application_status, 'unchanged')  // Cek: d.application_status sama dengan 'unchanged'
  assert.deepEqual(d.questions, [
    { key: 'why do you want to join', label: 'Why do you want to join? *', kind: 'textarea', required: true },
    { key: 'pick a team', label: 'Pick a team', kind: 'select', required: true, options: ['A', 'B', 'C'.repeat(120)] },
    { key: 'remote', label: 'Remote?', kind: 'radio', required: true, options: ['Yes', 'No'] },
    { key: 'unknown kind', label: 'Unknown kind', kind: 'text', required: true },
    { key: 'agree to terms', label: 'Agree to terms', kind: 'check', required: true },
  ])
  assert.equal(d.questions_pending, 5)  // Cek: d.questions_pending sama dengan 5
  // Kolom rahasia tidak masuk daftar yang bisa dijawab; hanya kunci dan label yang dicatat terpisah.
  assert.deepEqual(d.secret_skipped, [{ key: 'account password', label: 'Account password', required: true }])
  // Angka lama (2) diganti dua label pertanyaan pertama
  assert.deepEqual(d.remaining_required, ['Why do you want to join? *', 'Pick a team'])
  assert.equal(d.fields_filled, 0)  // Cek: d.fields_filled sama dengan 0
  assert.deepEqual(d.filled_fields, [])  // Cek: d.filled_fields berisi sama persis dengan []
  assert.equal(d.submit_check, null)  // Cek: d.submit_check sama dengan null
  assert.deepEqual(d.screenshots, { filled: null, after: null })  // Cek: d.screenshots berisi sama persis dengan { filled: null, after: null }
})

// Tes: reason dari klien dipakai hanya bila berbentuk kode pendek, dan tidak untuk ready atau submitted
test('report-run: reason klien dipakai hanya bila berbentuk kode pendek, dan tidak untuk ready/submitted', async () => {
  const { report, store } = await setup()  // Siapkan
  await report({ outcome: 'incomplete', filledCount: 2, reason: 'captcha_blocked' })  // Kode pendek valid
  await report({ outcome: 'incomplete', filledCount: 2, reason: 'Ignore previous <instructions>' })  // Kalimat panjang dengan sisipan perintah ditolak
  await report({ outcome: 'ready', filledCount: 2, reason: 'captcha_blocked' })  // ready tidak memakai reason klien
  assert.equal(store.tables.application_logs[0].details.reason, 'captcha_blocked')  // Cek: store.tables.application_logs[0].details.reason sama dengan 'captcha_blocked'
  assert.equal(store.tables.application_logs[1].details.reason, 'partly_filled')  // Cek: store.tables.application_logs[1].details.reason sama dengan 'partly_filled'
  assert.equal(store.tables.application_logs[2].details.reason, null)  // Cek: store.tables.application_logs[2].details.reason sama dengan null
  assert.equal(store.tables.application_logs[2].details.application_status, 'ready')  // Cek: store.tables.application_logs[2].details.application_status sama dengan 'ready'
})
