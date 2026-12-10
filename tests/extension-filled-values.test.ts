// Tes unit dan integrasi untuk sanitizeFilledFields (services/extension-filled-values) dan route report-run: nilai isian yang dilaporkan ekstensi disimpan di details.filled_fields dengan aturan penyaringan.
// Aturan: jawaban AI panjang (sampai 1500 karakter) utuh, kelebihan dipotong dengan elipsis, baris baru dipertahankan, kotak centang dan label rahasia tidak membawa nilai, dan label nyata produksi lolos tanpa kehilangan jenis.
// Fixture JSON baris nyata dari satu lowongan (tidak diubah). Database dipalsukan dengan makeExtensionTestDb. Padanan Laravel: unit test sanitasi dan feature test. Jalankan dengan npx tsx --test pada berkas tes ini.
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { readFileSync } from 'node:fs'  // Impor readFileSync dari node:fs
import { sanitizeFilledFields } from '../services/extension-runner.js'  // Impor sanitizeFilledFields dari ../services/extension-runner.js
import { buildApp, issueToken, makeExtensionTestDb, USER_ID } from './extension-test-db.js'  // Impor buildApp, issueToken, makeExtensionTestDb, USER_ID dari ./extension-test-db.js

// BL-026: nilai isian (termasuk jawaban AI panjang) sampai ke details.filled_fields tanpa dipotong di 80 karakter.
// Data nyata: tests/fixtures/bl026-insider-one.json (production run 2026-12-03 Lever Insider One, approval 45035c51).
// Log produksi hanya menyimpan label dan jenis; nilai dari known_real_values dibaca dari tangkapan layar dan jawaban
// tersimpan. Pasangan jawaban panjang dengan kolom tertentu adalah asumsi tes.

const REAL = JSON.parse(readFileSync(new URL('./fixtures/bl026-insider-one.json', import.meta.url), 'utf8'))  // Baca fixture baris nyata
const STORED: Array<{ label: string; kind: string }> = REAL.filled_fields_as_stored  // Daftar isian tersimpan di produksi
const LONG_AI: string = REAL.known_real_values.long_ai_text_example  // Contoh teks AI panjang dari fixture
const TOOLS_LABEL = 'Which AI assistants or AI-powered tools do you actively use?'  // Konstanta data uji TOOLS_LABEL
const HOW_LABEL = STORED.find((f) => f.label.startsWith('How do you use AI in your daily work?'))!.label  // Label pertanyaan penggunaan AI

// Tes: jawaban AI nyata (1487 karakter, berparagraf) utuh, tidak dipotong 80 karakter
test('sanitizeFilledFields: jawaban AI nyata (1487 karakter, berparagraf) utuh, bukan dipotong 80 karakter', () => {
  assert.ok(LONG_AI.length > 1000 && LONG_AI.length <= 1500)  // Cek: LONG_AI.length > 1000 && LONG_AI.length <= 1500 bernilai benar
  const out = sanitizeFilledFields([  // Saring
    { label: HOW_LABEL, kind: 'text', value: LONG_AI },  // Baris data uji
    { label: TOOLS_LABEL, kind: 'text', value: REAL.known_real_values[TOOLS_LABEL] },  // Baris data uji
    { label: 'Full name', kind: 'text', value: REAL.known_real_values['Full name'] },  // Baris data uji
  ])
  assert.equal(out[0].value, LONG_AI)  // Cek: out[0].value sama dengan LONG_AI
  assert.ok(!out[0].value!.endsWith('…'))  // Cek: out[0].value!.endsWith('…') bernilai salah
  assert.ok(out[0].value!.includes('\n\n'), 'baris kosong antarparagraf dipertahankan')  // Cek: out[0].value!.includes('\n\n') bernilai benar (baris kosong antarparagraf dipertahankan)
  assert.equal(out[1].value, 'Claude, Google Gemini, Groq, Composio, MCP, Langfuse')  // Cek: out[1].value sama dengan 'Claude, Google Gemini, Groq, Composio, MCP, Langfuse'
  assert.equal(out[2].value, 'Hans Gunawan')  // Cek: out[2].value sama dengan 'Hans Gunawan'
  // Label nyata tetap dipotong di 120 karakter seperti sebelumnya.
  assert.ok(out[0].label.length <= 120)
})

// Tes: nilai di atas 1500 karakter dipotong dengan elipsis; label tetap dipotong
test('sanitizeFilledFields: nilai di atas 1500 karakter dipotong dengan elipsis; label tetap dipotong 120', () => {
  const [f] = sanitizeFilledFields([{ label: 'L'.repeat(300), kind: 'text', value: `${'a'.repeat(1499)} ${'b'.repeat(300)}` }])  // Saring satu isian panjang
  assert.equal(f.label.length, 120)  // Cek: f.label.length sama dengan 120
  assert.ok(f.value!.length <= 1500)  // Cek: f.value!.length <= 1500 bernilai benar
  assert.ok(f.value!.endsWith('…'))  // Cek: f.value!.endsWith('…') bernilai benar
  assert.ok(f.value!.startsWith('a'.repeat(100)))  // Cek: f.value!.startsWith('a'.repeat(100)) bernilai benar
})

// Tes: baris baru dipertahankan, spasi dan karakter kontrol dirapikan, tiga baris kosong menjadi dua
test('sanitizeFilledFields: baris baru dipertahankan, spasi dan karakter kontrol dirapikan, tiga baris kosong jadi satu', () => {
  const [f] = sanitizeFilledFields([{ label: 'Catatan', kind: 'text', value: '  satu  \r\n\r\n\r\n\r\n  dua \t tiga \u0007 empat  ' }])  // Saring
  assert.equal(f.value, 'satu\n\ndua tiga empat')  // Cek: f.value sama dengan 'satu\n\ndua tiga empat'
})

// Tes: kotak centang, label rahasia, dan nilai bukan teks tetap tanpa nilai; unggah berkas tanpa nilai
test('sanitizeFilledFields: centang, label rahasia, dan nilai bukan teks tetap tanpa nilai; unggahan hanya nama berkas', () => {
  const out = sanitizeFilledFields([  // Saring
    { label: 'I agree to the privacy policy', kind: 'check', value: 'true' },  // Baris data uji
    { label: 'Password', kind: 'text', value: 'hunter2-SECRET' },  // Baris data uji
    { label: 'Kata sandi', kind: 'text', value: 'rahasia-SANDI' },
    { label: 'Enter your PIN', kind: 'text', value: '1234' },
    { label: 'One-time passcode', kind: 'text', value: '55555' },
    { label: 'Resume/CV', kind: 'upload', value: 'C:\\Users\\hans\\Hans-Gunawan-Resume.pdf' },
    { label: 'Current location', kind: 'text', value: { nested: true } },
    { label: 'Portfolio URL', kind: 'text', value: 12345 },
  ])
  assert.deepEqual(out.map((f) => [f.label, f.kind, f.value]), [
    ['I agree to the privacy policy', 'check', undefined],
    ['Password', 'text', undefined],
    ['Kata sandi', 'text', undefined],
    ['Enter your PIN', 'text', undefined],
    ['One-time passcode', 'text', undefined],
    ['Resume/CV', 'upload', 'Hans-Gunawan-Resume.pdf'],
    ['Current location', 'text', undefined],
    ['Portfolio URL', 'text', '12345'],
  ])
  const json = JSON.stringify(out)  // Serialisasi untuk mencari kebocoran
  for (const secret of ['hunter2-SECRET', 'rahasia-SANDI', '1234"', '55555', 'C:\\\\Users']) assert.ok(!json.includes(secret), secret)  // Ulangi untuk setiap data: cek: json.includes(secret) bernilai salah
})

// Tes: seluruh label produksi nyata lolos tanpa kehilangan jenis
test('sanitizeFilledFields: seluruh label produksi nyata lolos tanpa kehilangan jenis (dengan nilai dari fixture bila ada)', () => {
  const out = sanitizeFilledFields(  // Saring seluruh isian nyata
    STORED.map((f) => {
      const known = REAL.known_real_values[f.label]  // Nilai nyata yang diketahui
      return known ? { ...f, value: known } : f
    }),
  )
  assert.equal(out.length, STORED.length)  // Cek: out.length sama dengan STORED.length
  assert.deepEqual(out.map((f) => f.kind), STORED.map((f) => f.kind))  // Cek: out.map((f) => f.kind) berisi sama persis dengan STORED.map((f) => f.kind)
  for (const f of out) assert.ok(f.value === undefined || f.value.length > 0)  // Ulangi untuk setiap data: cek: f.value === undefined || f.value.length > 0 bernilai benar
})

// ---------- Jalur penuh: report-run -> application_logs.details.filled_fields ----------

const NOW = new Date('2026-12-03T05:00:00Z')  // Waktu acuan tetap
const FUTURE = '2026-12-03T12:00:00Z'  // Konstanta data uji FUTURE
const APPROVAL = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1'  // Konstanta data uji APPROVAL
const PAGE_URL = 'https://jobs.lever.co/insiderone/6dd0d0a4/apply'  // Konstanta data uji PAGE_URL

// Tes: report-run menyimpan jawaban AI panjang dari ekstensi utuh di details.filled_fields
test('report-run: jawaban AI panjang dari ekstensi tersimpan utuh di details.filled_fields; centang dan rahasia tanpa nilai', async () => {
  const store = makeExtensionTestDb({  // Siapkan database palsu di memori
    approval_requests: [{ id: APPROVAL, user_id: USER_ID, job_id: 'job-1', application_id: 'app-1', status: 'approved', expires_at: FUTURE, job_title: 'Software Engineer - (AI Native)', company: 'Insider One' }],
    jobs: [{ id: 'job-1', platform_source: 'lever', title: 'Software Engineer - (AI Native)', company: 'Insider One', external_url: 'https://jobs.lever.co/insiderone/6dd0d0a4' }],
    ai_applications: [{ id: 'app-1', user_id: USER_ID, job_id: 'job-1', status: 'draft' }],
    subscriptions: [{ user_id: USER_ID, ai_model_tier: 'free' }],
  })
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, now: () => NOW.getTime() })  // Aplikasi ekstensi uji
  const token = await issueToken(app)  // Token ekstensi
  const res = await app.inject({  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
    method: 'POST',
    url: '/api/extension/report-run',
    headers: { authorization: `Bearer ${token}` },
    payload: {
      approvalId: APPROVAL,
      jobId: 'job-1',
      pageUrl: PAGE_URL,
      outcome: 'ready',
      filledCount: 4,
      filledFields: [
        { label: 'Full name', kind: 'text', value: 'Hans Gunawan' },
        { label: HOW_LABEL, kind: 'text', value: LONG_AI },
        { label: 'I agree to the privacy policy', kind: 'check' },
        { label: 'Password', kind: 'text', value: 'hunter2-SECRET' },
      ],
    },
  })
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  const fields = store.tables.application_logs[0].details.filled_fields  // Isian yang tersimpan
  assert.equal(fields[0].value, 'Hans Gunawan')  // Cek: fields[0].value sama dengan 'Hans Gunawan'
  assert.equal(fields[1].value, LONG_AI)  // Cek: fields[1].value sama dengan LONG_AI
  assert.equal('value' in fields[2], false)  // Cek: 'value' in fields[2] sama dengan false
  assert.equal('value' in fields[3], false)  // Cek: 'value' in fields[3] sama dengan false
  assert.ok(!JSON.stringify(fields).includes('hunter2-SECRET'))  // Cek: JSON.stringify(fields).includes('hunter2-SECRET') bernilai salah
})
