import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { sanitizeFilledFields } from '../services/extension-runner.js'
import { buildApp, issueToken, makeExtensionTestDb, USER_ID } from './extension-test-db.js'

// BL-026: nilai isian (termasuk jawaban AI panjang) sampai ke details.filled_fields tanpa dipotong di 80 karakter.
// Data nyata: tests/fixtures/bl026-insider-one.json (production run 2026-12-03 Lever Insider One, approval 45035c51).
// Log produksi hanya menyimpan label dan jenis; nilai dari known_real_values dibaca dari tangkapan layar dan jawaban
// tersimpan. Pasangan jawaban panjang dengan kolom tertentu adalah asumsi tes.

const REAL = JSON.parse(readFileSync(new URL('./fixtures/bl026-insider-one.json', import.meta.url), 'utf8'))
const STORED: Array<{ label: string; kind: string }> = REAL.filled_fields_as_stored
const LONG_AI: string = REAL.known_real_values.long_ai_text_example
const TOOLS_LABEL = 'Which AI assistants or AI-powered tools do you actively use?'
const HOW_LABEL = STORED.find((f) => f.label.startsWith('How do you use AI in your daily work?'))!.label

test('sanitizeFilledFields: jawaban AI nyata (1487 karakter, berparagraf) utuh, bukan dipotong 80 karakter', () => {
  assert.ok(LONG_AI.length > 1000 && LONG_AI.length <= 1500)
  const out = sanitizeFilledFields([
    { label: HOW_LABEL, kind: 'text', value: LONG_AI },
    { label: TOOLS_LABEL, kind: 'text', value: REAL.known_real_values[TOOLS_LABEL] },
    { label: 'Full name', kind: 'text', value: REAL.known_real_values['Full name'] },
  ])
  assert.equal(out[0].value, LONG_AI)
  assert.ok(!out[0].value!.endsWith('…'))
  assert.ok(out[0].value!.includes('\n\n'), 'baris kosong antarparagraf dipertahankan')
  assert.equal(out[1].value, 'Claude, Google Gemini, Groq, Composio, MCP, Langfuse')
  assert.equal(out[2].value, 'Hans Gunawan')
  // Label nyata tetap dipotong di 120 karakter seperti sebelumnya.
  assert.ok(out[0].label.length <= 120)
})

test('sanitizeFilledFields: nilai di atas 1500 karakter dipotong dengan elipsis; label tetap dipotong 120', () => {
  const [f] = sanitizeFilledFields([{ label: 'L'.repeat(300), kind: 'text', value: `${'a'.repeat(1499)} ${'b'.repeat(300)}` }])
  assert.equal(f.label.length, 120)
  assert.ok(f.value!.length <= 1500)
  assert.ok(f.value!.endsWith('…'))
  assert.ok(f.value!.startsWith('a'.repeat(100)))
})

test('sanitizeFilledFields: baris baru dipertahankan, spasi dan karakter kontrol dirapikan, tiga baris kosong jadi satu', () => {
  const [f] = sanitizeFilledFields([{ label: 'Catatan', kind: 'text', value: '  satu  \r\n\r\n\r\n\r\n  dua \t tiga \u0007 empat  ' }])
  assert.equal(f.value, 'satu\n\ndua tiga empat')
})

test('sanitizeFilledFields: centang, label rahasia, dan nilai bukan teks tetap tanpa nilai; unggahan hanya nama berkas', () => {
  const out = sanitizeFilledFields([
    { label: 'I agree to the privacy policy', kind: 'check', value: 'true' },
    { label: 'Password', kind: 'text', value: 'hunter2-SECRET' },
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
  const json = JSON.stringify(out)
  for (const secret of ['hunter2-SECRET', 'rahasia-SANDI', '1234"', '55555', 'C:\\\\Users']) assert.ok(!json.includes(secret), secret)
})

test('sanitizeFilledFields: seluruh label produksi nyata lolos tanpa kehilangan jenis (dengan nilai dari fixture bila ada)', () => {
  const out = sanitizeFilledFields(
    STORED.map((f) => {
      const known = REAL.known_real_values[f.label]
      return known ? { ...f, value: known } : f
    }),
  )
  assert.equal(out.length, STORED.length)
  assert.deepEqual(out.map((f) => f.kind), STORED.map((f) => f.kind))
  for (const f of out) assert.ok(f.value === undefined || f.value.length > 0)
})

// ---------- Jalur penuh: report-run -> application_logs.details.filled_fields ----------

const NOW = new Date('2026-12-03T05:00:00Z')
const FUTURE = '2026-12-03T12:00:00Z'
const APPROVAL = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1'
const PAGE_URL = 'https://jobs.lever.co/insiderone/6dd0d0a4/apply'

test('report-run: jawaban AI panjang dari ekstensi tersimpan utuh di details.filled_fields; centang dan rahasia tanpa nilai', async () => {
  const store = makeExtensionTestDb({
    approval_requests: [{ id: APPROVAL, user_id: USER_ID, job_id: 'job-1', application_id: 'app-1', status: 'approved', expires_at: FUTURE, job_title: 'Software Engineer - (AI Native)', company: 'Insider One' }],
    jobs: [{ id: 'job-1', platform_source: 'lever', title: 'Software Engineer - (AI Native)', company: 'Insider One', external_url: 'https://jobs.lever.co/insiderone/6dd0d0a4' }],
    ai_applications: [{ id: 'app-1', user_id: USER_ID, job_id: 'job-1', status: 'draft' }],
    subscriptions: [{ user_id: USER_ID, ai_model_tier: 'free' }],
  })
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, now: () => NOW.getTime() })
  const token = await issueToken(app)
  const res = await app.inject({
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
  assert.equal(res.statusCode, 200)
  const fields = store.tables.application_logs[0].details.filled_fields
  assert.equal(fields[0].value, 'Hans Gunawan')
  assert.equal(fields[1].value, LONG_AI)
  assert.equal('value' in fields[2], false)
  assert.equal('value' in fields[3], false)
  assert.ok(!JSON.stringify(fields).includes('hunter2-SECRET'))
})
