import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dataProcessingConsentVerdict, isAutoCheckedConsentQuestion } from '../services/consent-auto-check.js'
import { autoConsentValue, sanitizeExtensionControls } from '../services/extension-planner.js'

// STATUS UAT-058: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/consent-auto-check-uat058.test.ts) | E2E BELUM
//
// UAT-058 (uji E2E 4 Des 2026, SmartRecruiters Cermati): kartu Persetujuan dari percobaan lama (sebelum REQ-065) tetap menanyakan persetujuan
// pemrosesan data dan menolak "Simpan jawaban dan jalankan ekstensi lagi" ("Lengkapi semua jawaban dulu"). Pertanyaan itu dibaca layar
// langsung dari `application_logs.details.questions` (bukan dari jawaban kartu yang disegarkan `refreshPendingApprovals`), jadi aturan REQ-065
// dipakai frontend lewat `isAutoCheckedConsentQuestion` (disalin byte demi byte ke frontend). Tes ini menjaga aturannya: baris log asli, batas
// pengecualian, dan kesepakatan dengan perencana (`autoConsentValue`): pertanyaan yang disembunyikan HARUS yang pasti dicentang perencana.

const fixture = JSON.parse(readFileSync(new URL('./fixtures/uat058-smartrecruiters-cermati-log.json', import.meta.url), 'utf8'))
const logged: Array<Record<string, unknown>> = fixture.log.details.questions
const consent = logged.find((q) => q.reason === 'consent')!

/** Kontrol ekstensi yang menghasilkan pertanyaan tercatat itu, dipakai membandingkan dengan keputusan perencana. */
const controlFor = (q: Record<string, unknown>) => {
  const options = Array.isArray(q.options) ? (q.options as string[]) : []
  const kind = q.kind === 'check' ? 'checkbox' : (q.kind as string)
  return sanitizeExtensionControls([
    {
      controlId: 'c1',
      kind,
      label: kind === 'radio' ? '' : String(q.label),
      groupLabel: kind === 'radio' ? String(q.label) : '',
      name: '',
      placeholder: '',
      inputType: kind,
      required: q.required !== false,
      options,
      currentValue: '',
      checked: false,
    },
  ])[0]
}

test('UAT-058: baris log asli Cermati: hanya persetujuan pemrosesan data yang disembunyikan, kolom tanpa label tetap', () => {
  assert.equal(logged.length, 3)
  assert.deepEqual(logged.map((q) => isAutoCheckedConsentQuestion(q)), [false, false, true])
  assert.equal(consent.kind, 'check')
  assert.equal(consent.required, true)
  assert.deepEqual(dataProcessingConsentVerdict(consent.label), { autoCheck: true })
})

test('UAT-058: perencana memang mencentang pertanyaan yang disembunyikan (aturan sama)', () => {
  assert.equal(autoConsentValue(controlFor(consent)), true)
})

test('UAT-058: persetujuan yang dikecualikan (pemasaran, data sensitif, pihak ketiga, kebenaran, syarat, masa depan) tetap ditanyakan', () => {
  assert.equal(fixture.negatives.length, 6)
  for (const n of fixture.negatives) {
    assert.equal(isAutoCheckedConsentQuestion(n.question), false, n.name)
    assert.deepEqual(dataProcessingConsentVerdict(n.question.label), { autoCheck: false, reason: n.expect }, n.name)
    assert.equal(autoConsentValue(controlFor(n.question)), null, `${n.name}: perencana juga tidak mencentang`)
  }
})

test('UAT-058: bentuk pertanyaan menentukan: harus bernalar consent, wajib, dan berbentuk kotak centang atau pilihan setuju', () => {
  const base = { ...consent }
  assert.equal(isAutoCheckedConsentQuestion(base), true)
  assert.equal(isAutoCheckedConsentQuestion({ ...base, reason: undefined }), false, 'tanpa alasan consent (log worker)')
  assert.equal(isAutoCheckedConsentQuestion({ ...base, reason: 'marketing_optin' }), false)
  assert.equal(isAutoCheckedConsentQuestion({ ...base, required: false }), false, 'opsional tidak menahan kartu')
  assert.equal(isAutoCheckedConsentQuestion({ ...base, required: undefined }), true, 'log lama tanpa required dianggap wajib')
  assert.equal(isAutoCheckedConsentQuestion({ ...base, kind: 'text' }), false, 'kolom teks bukan kotak persetujuan')
  assert.equal(isAutoCheckedConsentQuestion({ ...base, kind: 'file' }), false)
  assert.equal(isAutoCheckedConsentQuestion({ ...base, label: 'I agree' }), false, 'label umum tanpa teks privasi')
  assert.equal(isAutoCheckedConsentQuestion({ ...base, label: 'Kolom wajib tanpa label 2' }), false)
  for (const bad of [null, undefined, 'consent', 42, [], {}]) assert.equal(isAutoCheckedConsentQuestion(bad), false, JSON.stringify(bad))
})

test('UAT-058: teks bantu (context) dan pilihan ikut dinilai, jadi kata terlarang di sana menggugurkan', () => {
  const noLabel = { key: 'k', kind: 'check', label: 'Kolom wajib tanpa label 3', reason: 'consent', required: true }
  assert.equal(isAutoCheckedConsentQuestion({ ...noLabel, context: String(consent.label) }), true)
  assert.equal(isAutoCheckedConsentQuestion({ ...consent, context: 'I also want to receive the newsletter' }), false)
  assert.equal(isAutoCheckedConsentQuestion({ ...consent, context: 'Share my data with partners' }), false)
})

test('UAT-058: radio satu pilihan, radio atau dropdown ya/tidak sama dengan keputusan perencana', () => {
  const text = 'I consent to the processing of my personal data for recruitment purposes'
  const cases: Array<[Record<string, unknown>, boolean]> = [
    [{ kind: 'radio', label: text, options: ['I agree'] }, true],
    [{ kind: 'radio', label: text, options: ['Yes', 'No'] }, true],
    [{ kind: 'select', label: text, options: ['Ya', 'Tidak'] }, true],
    [{ kind: 'select', label: text, options: ['Tidak', 'Ya, saya setuju'] }, true],
    [{ kind: 'select', label: text, options: ['Yes'] }, false],
    [{ kind: 'radio', label: text, options: ['Yes', 'Maybe', 'No'] }, false],
    [{ kind: 'radio', label: text, options: ['Yes', 'Ya'] }, false],
    [{ kind: 'radio', label: text, options: ['Option A', 'Option B'] }, false],
    [{ kind: 'radio', label: text, options: ['Yes', 'No, and also send me promotions'] }, false],
  ]
  for (const [partial, expected] of cases) {
    const q = { key: 'k', reason: 'consent', required: true, ...partial }
    const plannerTicks = autoConsentValue(controlFor(q)) !== null
    assert.equal(isAutoCheckedConsentQuestion(q), expected, JSON.stringify(partial))
    // Aturan keamanan: pertanyaan hanya disembunyikan bila perencana pasti mencentangnya. Sebaliknya (perencana mencentang, kartu
    // tetap tampil) hanya membuat kartu menanyakan hal yang sudah dijawab sistem, tidak menghilangkan pertanyaan.
    if (isAutoCheckedConsentQuestion(q)) assert.equal(plannerTicks, true, `disembunyikan tetapi perencana tidak mencentang: ${JSON.stringify(partial)}`)
  }
})
