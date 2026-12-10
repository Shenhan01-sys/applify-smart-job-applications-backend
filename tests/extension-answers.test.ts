// Tes integrasi untuk route POST /api/extension/answers (api/routes/extension): ekstensi menyimpan jawaban pertanyaan formulir ke tabel user_form_answers supaya dipakai lagi pada isian berikutnya.
// Yang dijamin: user_id selalu dari token, satu baris per pertanyaan (upsert), batas jumlah dan panjang, pertanyaan rahasia ditolak, dan galat database tidak bocor ke klien.
// Database dipalsukan dengan makeExtensionTestDb (tabel di memori, bisa dipaksa gagal per tabel). Padanan Laravel: feature test POST dengan updateOrCreate. Jalankan: npx tsx --test tests/extension-answers.test.ts
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { EXT_MAX_ANSWER_CHARS, EXT_MAX_ANSWERS } from '../services/extension-answers.js'  // Impor EXT_MAX_ANSWER_CHARS, EXT_MAX_ANSWERS dari ../services/extension-answers.js
import { ExtensionPlanner, questionKey } from '../services/extension-planner.js'  // Impor ExtensionPlanner, questionKey dari ../services/extension-planner.js
import { buildApp, issueToken, makeExtensionTestDb, OTHER_USER_ID, USER_ID, type FakeDbOptions } from './extension-test-db.js'  // Impor buildApp, issueToken, makeExtensionTestDb, OTHER_USER_ID,... dari ./extension-test-db.js

const NOW = new Date('2026-11-24T05:00:00Z')  // Waktu acuan tetap
const FUTURE = '2026-11-24T12:00:00Z'  // Konstanta data uji FUTURE
const APPROVAL = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1'  // Konstanta data uji APPROVAL
const OTHER_APPROVAL = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb2'  // Konstanta data uji OTHER_APPROVAL
const PENDING_APPROVAL = 'cccccccc-cccc-cccc-cccc-ccccccccccc3'  // Konstanta data uji PENDING_APPROVAL

// Mengisi database palsu dengan persetujuan approved, pending, dan milik pengguna lain
function seed(extra: Partial<Record<string, any[]>> = {}) {
  return {
    approval_requests: [
      { id: APPROVAL, user_id: USER_ID, job_id: 'job-1', application_id: 'app-1', status: 'approved', expires_at: FUTURE },
      { id: OTHER_APPROVAL, user_id: OTHER_USER_ID, job_id: 'job-1', application_id: 'app-2', status: 'approved', expires_at: FUTURE },
      { id: PENDING_APPROVAL, user_id: USER_ID, job_id: 'job-1', application_id: 'app-3', status: 'pending', expires_at: FUTURE },
    ],
    jobs: [{ id: 'job-1', platform_source: 'kalibrr', title: 'Backend Engineer', company: 'Acme', external_url: 'https://www.kalibrr.com/c/acme/jobs/1', description: '', location: 'Jakarta' }],
    profiles: [{ id: USER_ID, full_name: 'Budi Santoso' }],
    ...extra,
  }
}

// Menyiapkan database, aplikasi ekstensi, token, dan pemanggil POST
async function setup(extra: Partial<Record<string, any[]>> = {}, options: FakeDbOptions = {}) {
  const store = makeExtensionTestDb(seed(extra), options)  // Siapkan database palsu di memori
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, now: () => NOW.getTime() })  // Aplikasi ekstensi uji dengan jam tetap
  const token = await issueToken(app)  // Token ekstensi
  const post = (payload: unknown, headers: Record<string, string> = { authorization: `Bearer ${token}` }) =>  // Pembantu tes: fungsi post
    app.inject({ method: 'POST', url: '/api/extension/answers', headers, payload: payload as any })
  return { store, app, token, post }
}

// Tes: jawaban disimpan ke user_form_answers dengan questionKey sama, user_id dari token
test('answers: menyimpan ke user_form_answers dengan questionKey yang sama, user_id dari token, respons {saved}', async () => {
  const { post, store } = await setup()  // Siapkan
  const res = await post({  // Kirim jawaban
    approvalId: APPROVAL,
    answers: [
      { key: 'FORGED', label: 'Are you open to relocation? *', value: 'Yes' },
      { key: 'x', label: 'Expected salary (wajib)', value: '  15000000  ' },
    ],
  })
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  assert.deepEqual(res.json(), { saved: 2 })  // Cek: res.json() berisi sama persis dengan { saved: 2 }
  const rows = store.tables.user_form_answers  // Baris tersimpan
  assert.equal(rows.length, 2)  // Cek: rows.length sama dengan 2
  assert.deepEqual(
    rows.map((r) => ({ user_id: r.user_id, question_key: r.question_key, question_label: r.question_label, answer: r.answer, updated_at: r.updated_at })),
    [
      { user_id: USER_ID, question_key: 'are you open to relocation', question_label: 'Are you open to relocation? *', answer: 'Yes', updated_at: NOW.toISOString() },
      { user_id: USER_ID, question_key: 'expected salary', question_label: 'Expected salary (wajib)', answer: '15000000', updated_at: NOW.toISOString() },
    ]
  )
  // Kunci dari modul yang sama dengan perencana dan jawaban web.
  assert.equal(rows[0].question_key, questionKey('Are you open to relocation? *'))
})

// Tes: kunci unik per pengguna; jawaban baru memperbarui baris lama, bukan baris ganda
test('answers: kunci unik per pengguna, jawaban baru memperbarui baris lama (bukan baris ganda) dan baris pengguna lain tidak tersentuh', async () => {
  const { post, store } = await setup({  // Siapkan dengan baris lama
    user_form_answers: [
      { user_id: USER_ID, question_key: 'expected salary', question_label: 'Expected salary', answer: '10000000' },
      { user_id: OTHER_USER_ID, question_key: 'expected salary', question_label: 'Expected salary', answer: 'PUNYA ORANG LAIN' },
    ],
  })
  const res = await post({ approvalId: APPROVAL, answers: [{ key: 'k', label: 'Expected salary', value: '20000000' }, { key: 'k2', label: 'expected SALARY *', value: '25000000' }] })  // Kirim jawaban baru untuk kunci sama
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  assert.deepEqual(res.json(), { saved: 1 }, 'dua label dengan kunci sama dihitung satu, yang terakhir menang')  // Cek: res.json() berisi sama persis dengan { saved: 1 } (dua label dengan kunci sama dihitung satu, yang terakhir menang)
  const mine = store.tables.user_form_answers.filter((r) => r.user_id === USER_ID)  // Baris milik pengguna ini
  assert.equal(mine.length, 1)  // Cek: mine.length sama dengan 1
  assert.equal(mine[0].answer, '25000000')  // Cek: mine[0].answer sama dengan '25000000'
  assert.equal(store.tables.user_form_answers.find((r) => r.user_id === OTHER_USER_ID)?.answer, 'PUNYA ORANG LAIN')
})

// Tes: jawaban tersimpan dipakai planner pada isi ulang (kunci cocok dengan pertanyaan tertunda)
test('answers: jawaban yang disimpan dipakai perencana pada isi ulang (kunci cocok dengan pendingQuestions)', async () => {
  const { post, store } = await setup()  // Siapkan
  const planner = new ExtensionPlanner(async () => ({ model: 'm', text: '{"actions":[]}' }), () => NOW.getTime())  // Planner dengan model palsu yang tidak menjawab apa pun
  const controls = [{ controlId: 'c1', kind: 'select', label: 'Notice period', options: ['Immediately', '1 month', '3 months'], required: true }]  // Kontrol formulir uji
  const before = await planner.planForm({ db: store.db, userId: USER_ID, jobId: 'job-1', pageUrl: 'https://www.kalibrr.com/c/acme/jobs/1/apply', rawControls: controls })  // Rencana sebelum jawaban disimpan
  assert.equal(before.actions.length, 0)  // Cek: before.actions.length sama dengan 0
  const q = before.pendingQuestions[0]  // Pertanyaan tertunda pertama

  const res = await post({ approvalId: APPROVAL, answers: [{ key: q.key, label: q.label, value: '1 month' }] })  // Simpan jawaban untuk pertanyaan itu
  assert.deepEqual(res.json(), { saved: 1 })  // Cek: res.json() berisi sama persis dengan { saved: 1 }

  const after = await planner.planForm({ db: store.db, userId: USER_ID, jobId: 'job-1', pageUrl: 'https://www.kalibrr.com/c/acme/jobs/1/apply', rawControls: controls })  // Rencana sesudah jawaban disimpan
  assert.deepEqual(after.actions, [{ controlId: 'c1', kind: 'select', value: '1 month', source: 'saved' }])
  assert.deepEqual(after.pendingQuestions, [])  // Cek: after.pendingQuestions berisi sama persis dengan []
})

// Tes: terlalu banyak (lebih dari 30) atau terlalu panjang (lebih dari 2000) menghasilkan 400 dan tidak ada yang ditulis
test('answers: terlalu banyak (>30) atau terlalu panjang (>2000) -> 400, tidak ada yang ditulis', async () => {
  const { post, store } = await setup()  // Siapkan
  const many = Array.from({ length: EXT_MAX_ANSWERS + 1 }, (_, i) => ({ key: `k${i}`, label: `Question ${i}`, value: 'a' }))  // Jawaban melebihi batas jumlah
  const tooMany = await post({ approvalId: APPROVAL, answers: many })  // Kirim
  assert.equal(tooMany.statusCode, 400)  // Cek: tooMany.statusCode sama dengan 400
  assert.equal(tooMany.json().code, 'too_many_answers')  // Cek: tooMany.json().code sama dengan 'too_many_answers'

  const exactly30 = await post({ approvalId: APPROVAL, answers: many.slice(0, EXT_MAX_ANSWERS) })  // Tepat 30 diterima
  assert.equal(exactly30.statusCode, 200)  // Cek: exactly30.statusCode sama dengan 200
  assert.deepEqual(exactly30.json(), { saved: 30 })  // Cek: exactly30.json() berisi sama persis dengan { saved: 30 }
  store.tables.user_form_answers.length = 0

  const tooLong = await post({  // Jawaban terlalu panjang
    approvalId: APPROVAL,
    answers: [{ key: 'a', label: 'Fine question', value: 'ok' }, { key: 'b', label: 'Long question', value: 'x'.repeat(EXT_MAX_ANSWER_CHARS + 1) }],
  })
  assert.equal(tooLong.statusCode, 400)  // Cek: tooLong.statusCode sama dengan 400
  assert.equal(tooLong.json().code, 'answer_too_long')  // Cek: tooLong.json().code sama dengan 'answer_too_long'
  assert.equal(store.tables.user_form_answers.length, 0, 'validasi lebih dulu: jawaban yang sah ikut tidak tersimpan')  // Cek: store.tables.user_form_answers.length sama dengan 0 (validasi lebih dulu: jawaban yang sah ikut tidak tersimpan)

  const justRight = await post({ approvalId: APPROVAL, answers: [{ key: 'b', label: 'Long question', value: 'x'.repeat(EXT_MAX_ANSWER_CHARS) }] })  // Tepat batas panjang diterima
  assert.equal(justRight.statusCode, 200)  // Cek: justRight.statusCode sama dengan 200
  assert.equal(store.tables.user_form_answers[0].answer.length, EXT_MAX_ANSWER_CHARS)  // Cek: store.tables.user_form_answers[0].answer.length sama dengan EXT_MAX_ANSWER_CHARS
})

// Tes: bentuk salah menghasilkan 400 (bukan daftar, kosong, bukan objek, value bukan teks, tanpa label)
test('answers: bentuk salah -> 400 (bukan daftar, kosong, bukan objek, value bukan teks, tanpa label)', async () => {
  const { post, store } = await setup()  // Siapkan
  for (const answers of [undefined, null, 'x', {}, [], [null], ['teks'], [{ key: 'a', label: 'Q', value: 42 }], [{ key: 'a', label: '', value: 'x' }], [{ key: 'a', value: 'x' }], [{ label: '***', value: 'x' }]]) {  // Berbagai bentuk tidak sah
    const res = await post({ approvalId: APPROVAL, answers })  // Kirim
    assert.equal(res.statusCode, 400, JSON.stringify(answers))  // Cek: res.statusCode sama dengan 400
    assert.equal(res.json().code, 'invalid_answers', JSON.stringify(answers))  // Cek: res.json().code sama dengan 'invalid_answers'
  }
  assert.equal(store.tables.user_form_answers.length, 0)  // Cek: store.tables.user_form_answers.length sama dengan 0
})

// Tes: jawaban kosong dilewati tanpa galat; semuanya kosong menghasilkan saved 0
test('answers: jawaban kosong dilewati tanpa galat; semuanya kosong -> {saved: 0}', async () => {
  const { post, store } = await setup()  // Siapkan
  const mixed = await post({ approvalId: APPROVAL, answers: [{ key: 'a', label: 'Skipped question', value: '   ' }, { key: 'b', label: 'Answered question', value: 'Ya' }] })  // Campuran kosong dan isi
  assert.deepEqual(mixed.json(), { saved: 1 })  // Cek: mixed.json() berisi sama persis dengan { saved: 1 }
  const none = await post({ approvalId: APPROVAL, answers: [{ key: 'a', label: 'Skipped question', value: '' }] })  // Semua kosong
  assert.equal(none.statusCode, 200)  // Cek: none.statusCode sama dengan 200
  assert.deepEqual(none.json(), { saved: 0 })  // Cek: none.json() berisi sama persis dengan { saved: 0 }
  assert.equal(store.tables.user_form_answers.length, 1)  // Cek: store.tables.user_form_answers.length sama dengan 1
})

// Tes: butir bertanda kind file (unggah manual) dilewati tanpa galat dan tidak pernah disimpan
test('answers: butir bertanda kind file (unggah manual) dilewati tanpa galat dan tidak pernah disimpan', async () => {
  const { post, store } = await setup()  // Siapkan
  const only = await post({ approvalId: APPROVAL, answers: [{ key: 'f1', label: 'Unggah CV secara manual', kind: 'file' }] })  // Hanya butir file
  assert.equal(only.statusCode, 200)  // Cek: only.statusCode sama dengan 200
  assert.deepEqual(only.json(), { saved: 0 })  // Cek: only.json() berisi sama persis dengan { saved: 0 }
  const mixed = await post({  // Campuran file dan teks
    approvalId: APPROVAL,
    answers: [
      { key: 'f1', label: 'Unggah CV secara manual', kind: 'file', value: 'cv.pdf' },
      { key: 'b', label: 'Answered question', value: 'Ya' },
    ],
  })
  assert.deepEqual(mixed.json(), { saved: 1 })  // Cek: mixed.json() berisi sama persis dengan { saved: 1 }
  assert.deepEqual(store.tables.user_form_answers.map((r) => r.question_key), ['answered question'])
})

// Tes: jawaban untuk pertanyaan rahasia (password, PIN, OTP, CVV) ditolak 400 secret_question dan tidak disimpan
test('answers: jawaban untuk pertanyaan rahasia ditolak (400 secret_question) dan tidak pernah disimpan', async () => {
  const { post, store } = await setup()  // Siapkan
  for (const label of ['Password', 'Enter your PIN', 'One-time passcode', 'CVV', 'Kata sandi']) {  // Label rahasia
    const res = await post({ approvalId: APPROVAL, answers: [{ key: 'ok', label: 'Harmless question', value: 'a' }, { key: 'p', label: label, value: 'hunter2' }] })  // Kirim bersama pertanyaan biasa
    assert.equal(res.statusCode, 400, label)  // Cek: res.statusCode sama dengan 400
    assert.equal(res.json().code, 'secret_question', label)  // Cek: res.json().code sama dengan 'secret_question'
  }
  assert.equal(store.tables.user_form_answers.length, 0)  // Cek: store.tables.user_form_answers.length sama dengan 0
  // Kata yang hanya mirip tidak ditolak.
  const ok = await post({ approvalId: APPROVAL, answers: [{ key: 'a', label: 'Shipping address', value: 'Jl. Merdeka 1' }] })
  assert.deepEqual(ok.json(), { saved: 1 })  // Cek: ok.json() berisi sama persis dengan { saved: 1 }
})

// Tes: persetujuan pengguna lain 404, belum disetujui 409, bukan UUID 400 invalid_id
test('answers: persetujuan pengguna lain 404, belum disetujui 409, bukan UUID 400 invalid_id, tanpa token 401', async () => {
  const { post, store } = await setup()  // Siapkan
  const payload = (approvalId: unknown) => ({ approvalId, answers: [{ key: 'a', label: 'Some question', value: 'x' }] })  // Pembuat payload dengan approvalId tertentu

  const foreign = await post(payload(OTHER_APPROVAL))  // Persetujuan orang lain
  assert.equal(foreign.statusCode, 404)  // Cek: foreign.statusCode sama dengan 404
  assert.equal(foreign.json().code, 'approval_not_found')  // Cek: foreign.json().code sama dengan 'approval_not_found'

  const pending = await post(payload(PENDING_APPROVAL))  // Persetujuan pending
  assert.equal(pending.statusCode, 409)  // Cek: pending.statusCode sama dengan 409
  assert.equal(pending.json().code, 'approval_not_approved')  // Cek: pending.json().code sama dengan 'approval_not_approved'

  for (const bad of ['123', '', null, undefined, 7, 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaZ']) {  // ID tidak sah
    const res = await post(payload(bad))  // Kirim
    assert.equal(res.statusCode, 400, String(bad))  // Cek: res.statusCode sama dengan 400
    assert.equal(res.json().code, 'invalid_id', String(bad))  // Cek: res.json().code sama dengan 'invalid_id'
  }
  assert.equal((await post(payload(APPROVAL), {})).statusCode, 401)  // Cek: (await post(payload(APPROVAL), {})).statusCode sama dengan 401
  assert.equal(store.tables.user_form_answers.length, 0)  // Cek: store.tables.user_form_answers.length sama dengan 0
})

// Tes: token dicabut ditolak 401 token_revoked dan tidak ada yang tersimpan
test('answers: token dicabut ditolak (401 token_revoked) dan tidak ada yang tersimpan', async () => {
  const { post, app, store } = await setup()  // Siapkan
  const body = { approvalId: APPROVAL, answers: [{ key: 'a', label: 'Some question', value: 'x' }] }  // Isi permintaan
  assert.equal((await post(body)).statusCode, 200)  // Cek: (await post(body)).statusCode sama dengan 200
  store.tables.user_form_answers.length = 0

  assert.equal((await app.inject({ method: 'POST', url: '/api/extension/revoke-all' })).statusCode, 200)
  const res = await post(body)  // Kirim dengan token yang sudah dicabut
  assert.equal(res.statusCode, 401)  // Cek: res.statusCode sama dengan 401
  assert.equal(res.json().code, 'token_revoked')  // Cek: res.json().code sama dengan 'token_revoked'
  assert.equal(store.tables.user_form_answers.length, 0)  // Cek: store.tables.user_form_answers.length sama dengan 0
})

// Tes: tabel belum dimigrasi menghasilkan 503 answers_unavailable; galat lain 500 generik tanpa teks galat
test('answers: tabel belum dimigrasi 503 answers_unavailable; galat lain 500 generik tanpa teks galat database', async () => {
  const missing = await setup({}, { failTables: { user_form_answers: { code: '42P01', message: 'relation "user_form_answers" does not exist' } } })  // Database dengan tabel tidak ada (kode 42P01)
  const res = await missing.post({ approvalId: APPROVAL, answers: [{ key: 'a', label: 'Some question', value: 'x' }] })  // Kirim
  assert.equal(res.statusCode, 503)  // Cek: res.statusCode sama dengan 503
  assert.equal(res.json().code, 'answers_unavailable')  // Cek: res.json().code sama dengan 'answers_unavailable'

  const broken = await setup({}, { failTables: { user_form_answers: { code: 'XX000', message: 'deadlock detected on host db.internal password=hunter2' } } })  // Database dengan galat internal
  const bad = await broken.post({ approvalId: APPROVAL, answers: [{ key: 'a', label: 'Some question', value: 'x' }] })  // Kirim
  assert.equal(bad.statusCode, 500)  // Cek: bad.statusCode sama dengan 500
  assert.equal(bad.json().code, 'answers_save_failed')  // Cek: bad.json().code sama dengan 'answers_save_failed'
  assert.ok(!bad.body.includes('deadlock') && !bad.body.includes('hunter2') && !bad.body.includes('db.internal'))
})
