// Berkas tes ini menguji: services/extension-runner.js. Isinya 7 skenario uji memakai node:test (padanan PHPUnit atau Pest di Laravel).
// Cara kerja: database Supabase dipalsukan di memori; route dites lewat app.inject (permintaan HTTP palsu tanpa jaringan).
// Jalankan: npx tsx --test tests/extension-report-files.test.ts
// Mock berarti objek pengganti agar tes tidak memanggil layanan sungguhan (padanan Http::fake atau Queue::fake di Laravel).
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { sanitizeFilesAttached, sanitizeFilledFields } from '../services/extension-runner.js'  // Impor sanitizeFilesAttached, sanitizeFilledFields dari ../services/extension-runner.js
import { buildApp, issueToken, makeExtensionTestDb, USER_ID } from './extension-test-db.js'  // Impor buildApp, issueToken, makeExtensionTestDb, USER_ID dari ./extension-test-db.js

const NOW = new Date('2026-11-24T05:00:00Z')  // Buat objek Date
const FUTURE = '2026-11-24T12:00:00Z'  // Konstanta data uji FUTURE
const APPROVAL = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1'  // Konstanta data uji APPROVAL
const PAGE_URL = 'https://www.kalibrr.com/c/acme/jobs/1/apply'  // Konstanta data uji PAGE_URL

async function setup() {  // Pembantu tes: fungsi setup
  const store = makeExtensionTestDb({  // Siapkan database palsu di memori
    approval_requests: [{ id: APPROVAL, user_id: USER_ID, job_id: 'job-1', application_id: 'app-1', status: 'approved', expires_at: FUTURE, job_title: 'Backend', company: 'Acme' }],  // Field approval_requests pada data uji
    jobs: [{ id: 'job-1', platform_source: 'kalibrr', title: 'Backend Engineer', company: 'Acme', external_url: 'https://www.kalibrr.com/c/acme/jobs/1' }],  // Field jobs pada data uji
    ai_applications: [{ id: 'app-1', user_id: USER_ID, job_id: 'job-1', status: 'draft' }],
    subscriptions: [{ user_id: USER_ID, ai_model_tier: 'free' }],
  })
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, now: () => NOW.getTime() })  // Aplikasi ekstensi uji dengan database palsu
  const token = await issueToken(app)  // Token ekstensi uji
  const report = (payload: Record<string, unknown>) =>  // Pembantu tes: fungsi report
    app.inject({
      method: 'POST',
      url: '/api/extension/report-run',
      headers: { authorization: `Bearer ${token}` },
      payload: { approvalId: APPROVAL, jobId: 'job-1', pageUrl: PAGE_URL, ...payload },
    })
  const authorize = () =>  // Pembantu tes: fungsi authorize
    app.inject({
      method: 'POST',
      url: '/api/extension/authorize-submit',
      headers: { authorization: `Bearer ${token}` },
      payload: { approvalId: APPROVAL, jobId: 'job-1', pageUrl: PAGE_URL, missingRequiredCount: 0 },
    })
  return { store, report, authorize }
}

// Skenario uji: sanitizeFilesAttached: empat jenis dikenal, nilai boolean; nama berkas, kunci asing, dan bentuk salah tidak disimpan
test('sanitizeFilesAttached: empat jenis dikenal, nilai boolean; nama berkas, kunci asing, dan bentuk salah tidak disimpan', () => {
  assert.deepEqual(sanitizeFilesAttached({ resume: true, cover_letter: 'surat-budi.pdf', transcript: false, portfolio: 0, evil: true, __proto__: { resume: true } }), {
    resume: true,
    cover_letter: true,
    transcript: false,
    portfolio: false,
  })
  assert.deepEqual(sanitizeFilesAttached(['resume', 'transcript', 'bogus', 7]), { resume: true, cover_letter: false, transcript: true, portfolio: false })
  assert.deepEqual(sanitizeFilesAttached({ resume: '  ' }), { resume: false, cover_letter: false, transcript: false, portfolio: false })
  for (const bad of [undefined, null, 'resume', 42, true]) assert.equal(sanitizeFilesAttached(bad), null, String(bad))  // Ulangi untuk setiap data: cek: sanitizeFilesAttached(bad) sama dengan null
})

// Skenario uji: sanitizeFilledFields: nilai untuk label rahasia tidak pernah disimpan (Password, PIN, CVV, nomor kartu, OTP, KTP), label dan jenis tetap
test('sanitizeFilledFields: nilai untuk label rahasia tidak pernah disimpan (Password, PIN, CVV, nomor kartu, OTP, KTP), label dan jenis tetap', () => {
  const out = sanitizeFilledFields([  // Panggil sanitizeFilledFields
    { label: 'Password', kind: 'text', value: 'hunter2' },  // Baris data uji
    { label: 'Enter your PIN', kind: 'text', value: '1234' },  // Baris data uji
    { label: 'CVV', kind: 'text', value: '987' },  // Baris data uji
    { label: 'Card number', kind: 'text', value: '4111111111111111' },  // Baris data uji
    { label: 'One-time passcode', kind: 'text', value: '55555' },  // Baris data uji
    { label: 'Security code', kind: 'text', value: '424242' },  // Baris data uji
    { label: 'KTP', kind: 'text', value: '3174000000000001' },  // Baris data uji
    { label: 'Shipping address', kind: 'text', value: 'Jl. Merdeka 1' },  // Baris data uji
    { label: 'Pinterest profile', kind: 'text', value: 'pinterest.com/budi' },  // Baris data uji
    { label: 'Notice period', kind: 'select', value: '1 month' },  // Baris data uji
    { label: 'Resume', kind: 'upload', value: '/tmp/applify/cv-budi.pdf' },  // Baris data uji
    { label: 'I agree', kind: 'check', value: 'true' },  // Baris data uji
  ])
  const json = JSON.stringify(out)
  for (const secret of ['hunter2', '1234', '987', '4111111111111111', '55555', '424242', '3174000000000001']) assert.ok(!json.includes(secret), secret)  // Ulangi untuk setiap data: cek: json.includes(secret) bernilai salah
  assert.deepEqual(out.slice(0, 7).map((f) => [f.label, f.kind, 'value' in f]), [
    ['Password', 'text', false],
    ['Enter your PIN', 'text', false],
    ['CVV', 'text', false],
    ['Card number', 'text', false],
    ['One-time passcode', 'text', false],
    ['Security code', 'text', false],
    ['KTP', 'text', false],
  ])
  // Kata yang hanya mirip tidak lagi menghapus nilai.
  assert.equal(out[7].value, 'Jl. Merdeka 1')
  assert.equal(out[8].value, 'pinterest.com/budi')  // Cek: out[8].value sama dengan 'pinterest.com/budi'
  assert.equal(out[9].value, '1 month')  // Cek: out[9].value sama dengan '1 month'
  assert.equal(out[10].value, 'cv-budi.pdf', 'unggahan hanya nama berkas')  // Cek: out[10].value sama dengan 'cv-budi.pdf' (unggahan hanya nama berkas)
  assert.equal('value' in out[11], false)  // Cek: 'value' in out[11] sama dengan false
})

// Skenario uji: report-run: filesAttached -> details.documents_attached, filledFields -> details.filled_fields (label dan jenis), tanpa nilai rahasia
test('report-run: filesAttached -> details.documents_attached, filledFields -> details.filled_fields (label dan jenis), tanpa nilai rahasia', async () => {
  const { store, report } = await setup()  // Panggil setup
  const res = await report({  // Panggil report
    outcome: 'ready',
    filledCount: 4,
    filesAttached: { resume: true, cover_letter: true, transcript: false },
    filledFields: [
      { label: 'Full Name', kind: 'text' },  // Baris data uji
      { label: 'Password', kind: 'text', value: 'hunter2-SECRET' },  // Baris data uji
      { label: 'Card number', kind: 'text', value: '4111111111111111' },  // Baris data uji
      { label: 'Resume', kind: 'upload', value: 'C:\\Users\\budi\\cv.pdf' },  // Baris data uji
    ],
  })
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  const log = store.tables.application_logs[0]
  assert.deepEqual(log.details.documents_attached, { resume: true, cover_letter: true, transcript: false, portfolio: false })
  assert.deepEqual(
    log.details.filled_fields.map((f: any) => [f.label, f.kind]),
    [['Full Name', 'text'], ['Password', 'text'], ['Card number', 'text'], ['Resume', 'upload']]
  )
  assert.deepEqual(log.details.fields_by_kind, { text: 3, select: 0, check: 0, upload: 1 })
  const everything = JSON.stringify(store.tables)
  assert.ok(!everything.includes('hunter2-SECRET'))  // Cek: everything.includes('hunter2-SECRET') bernilai salah
  assert.ok(!everything.includes('4111111111111111'))  // Cek: everything.includes('4111111111111111') bernilai salah
})

// Skenario uji: report-run: tanpa filesAttached kunci documents_attached tidak ditulis (klien lama tidak dianggap "tidak ada berkas")
test('report-run: tanpa filesAttached kunci documents_attached tidak ditulis (klien lama tidak dianggap "tidak ada berkas")', async () => {
  const { store, report } = await setup()  // Panggil setup
  assert.equal((await report({ outcome: 'ready', filledCount: 1 })).statusCode, 200)  // Cek: (await report({ outcome: 'ready', filledCount: 1 })).statusCode sama dengan 200
  assert.equal('documents_attached' in store.tables.application_logs[0].details, false)  // Cek: 'documents_attached' in store.tables.application_logs[0].details sama dengan false
  assert.equal((await report({ outcome: 'ready', filledCount: 1, filesAttached: 'resume' })).statusCode, 200)
  assert.equal('documents_attached' in store.tables.application_logs[1].details, false)  // Cek: 'documents_attached' in store.tables.application_logs[1].details sama dengan false
})

// Skenario uji: report-run: filesAttached ikut tersimpan pada laporan kirim (submitted)
test('report-run: filesAttached ikut tersimpan pada laporan kirim (submitted)', async () => {
  const { store, report, authorize } = await setup()  // Panggil setup
  const auth = await authorize()  // Panggil authorize
  assert.equal(auth.statusCode, 200)  // Cek: auth.statusCode sama dengan 200
  const res = await report({ outcome: 'submitted', runId: auth.json().runId, filledCount: 3, filesAttached: { resume: true } })  // Panggil report
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  assert.equal(store.tables.application_logs[0].status, 'success')  // Cek: store.tables.application_logs[0].status sama dengan 'success'
  assert.deepEqual(store.tables.application_logs[0].details.documents_attached, { resume: true, cover_letter: false, transcript: false, portfolio: false })
})

// Skenario uji: report-run: pertanyaan opsional dan kontrol rahasia dari plan-form dipisah; tidak ada yang rahasia di details.questions
test('report-run: pertanyaan opsional dan kontrol rahasia dari plan-form dipisah; tidak ada yang rahasia di details.questions', async () => {
  const { store, report } = await setup()  // Panggil setup
  const res = await report({  // Panggil report
    outcome: 'incomplete',
    filledCount: 2,
    // Angka lama = jumlah seluruh pertanyaan (termasuk opsional); yang jadi remaining_required hanya yang wajib.
    remainingRequired: 4,
    questions: [
      { key: 'why us', label: 'Why us?', kind: 'textarea', required: true },  // Baris data uji
      { key: 'nickname', label: 'Nickname', kind: 'text', required: false },  // Baris data uji
      { key: 'account password', label: 'Account password', kind: 'secret_skip', required: true },  // Baris data uji
      { key: 'security pin', label: 'Security PIN', kind: 'secret_skip', required: false },  // Baris data uji
    ],
  })
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  const d = store.tables.application_logs[0].details
  // Bentuk yang dibaca parser frontend: key, label, kind, options?; required adalah tambahan.
  assert.deepEqual(d.questions, [
    { key: 'why us', label: 'Why us?', kind: 'textarea', required: true },  // Baris data uji
    { key: 'nickname', label: 'Nickname', kind: 'text', required: false },  // Baris data uji
  ])
  assert.equal(d.questions_pending, 2)  // Cek: d.questions_pending sama dengan 2
  assert.deepEqual(d.secret_skipped, [
    { key: 'account password', label: 'Account password', required: true },  // Baris data uji
    { key: 'security pin', label: 'Security PIN', required: false },  // Baris data uji
  ])
  assert.deepEqual(d.remaining_required, ['Why us?', 'Account password'])  // Cek: d.remaining_required berisi sama persis dengan ['Why us?', 'Account password']
})

// Skenario uji: report-run: pertanyaan berkas (kind file) tersimpan di details.questions tanpa opsi, kuncinya dihitung ulang, dan ikut sisa wajib
test('report-run: pertanyaan berkas (kind file) tersimpan di details.questions tanpa opsi, kuncinya dihitung ulang, dan ikut sisa wajib', async () => {
  const { store, report } = await setup()  // Panggil setup
  const res = await report({  // Panggil report
    outcome: 'incomplete',
    filledCount: 1,
    remainingRequired: 1,
    questions: [
      { key: 'FORGED', label: 'Unggah CV secara manual', kind: 'file', required: true, options: ['Resume.pdf'] },  // Baris data uji
      { key: 'why us', label: 'Why us?', kind: 'textarea', required: false },  // Baris data uji
    ],
  })
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  const d = store.tables.application_logs[0].details
  assert.deepEqual(d.questions, [
    { key: 'unggah cv secara manual', label: 'Unggah CV secara manual', kind: 'file', required: true },  // Baris data uji
    { key: 'why us', label: 'Why us?', kind: 'textarea', required: false },  // Baris data uji
  ])
  assert.equal(d.questions_pending, 2)  // Cek: d.questions_pending sama dengan 2
  assert.ok(d.remaining_required.includes('Unggah CV secara manual'))  // Cek: d.remaining_required.includes('Unggah CV secara manual') bernilai benar
  assert.equal('secret_skipped' in d, false)  // Cek: 'secret_skipped' in d sama dengan false
})
