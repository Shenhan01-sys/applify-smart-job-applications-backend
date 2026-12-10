// Data uji: log asli lamaran SmartRecruiters Cermati yang disimpan sebagai fixture JSON (tidak diubah). Tidak ada mock; semua fungsi murni.
// Jalankan dengan npx tsx --test pada berkas tes ini.
// Tes unit untuk services/consent-auto-check (isAutoCheckedConsentQuestion, dataProcessingConsentVerdict, autoConsentValue): kartu pertanyaan persetujuan yang disembunyikan dari pengguna harus sama persis dengan yang dicentang planner.
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { readFileSync } from 'node:fs'  // Impor readFileSync dari node:fs
import { dataProcessingConsentVerdict, isAutoCheckedConsentQuestion } from '../services/consent-auto-check.js'  // Impor dataProcessingConsentVerdict, isAutoCheckedConsentQuestion dari ../services/consent-auto-check.js
import { autoConsentValue, sanitizeExtensionControls } from '../services/extension-planner.js'  // Impor autoConsentValue, sanitizeExtensionControls dari ../services/extension-planner.js

// STATUS UAT-058: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/consent-auto-check-uat058.test.ts) | E2E BELUM
//
// UAT-058 (uji E2E 4 Des 2026, SmartRecruiters Cermati): kartu Persetujuan dari percobaan lama (sebelum REQ-065) tetap menanyakan persetujuan
// pemrosesan data dan menolak "Simpan jawaban dan jalankan ekstensi lagi" ("Lengkapi semua jawaban dulu"). Pertanyaan itu dibaca layar
// langsung dari `application_logs.details.questions` (bukan dari jawaban kartu yang disegarkan `refreshPendingApprovals`), jadi aturan REQ-065
// dipakai frontend lewat `isAutoCheckedConsentQuestion` (disalin byte demi byte ke frontend). Tes ini menjaga aturannya: baris log asli, batas
// pengecualian, dan kesepakatan dengan perencana (`autoConsentValue`): pertanyaan yang disembunyikan HARUS yang pasti dicentang perencana.

const fixture = JSON.parse(readFileSync(new URL('./fixtures/uat058-smartrecruiters-cermati-log.json', import.meta.url), 'utf8'))  // Baca fixture log asli (isi file JSON)
const logged: Array<Record<string, unknown>> = fixture.log.details.questions  // Daftar pertanyaan yang tercatat di log
const consent = logged.find((q) => q.reason === 'consent')!  // Pertanyaan persetujuan di log

/** Kontrol ekstensi yang menghasilkan pertanyaan tercatat itu, dipakai membandingkan dengan keputusan perencana. */
const controlFor = (q: Record<string, unknown>) => {
  const options = Array.isArray(q.options) ? (q.options as string[]) : []  // Opsi jawaban sebagai larik teks
  const kind = q.kind === 'check' ? 'checkbox' : (q.kind as string)  // Jenis kontrol diterjemahkan ke istilah planner
  return sanitizeExtensionControls([  // Bersihkan kontrol seperti route sungguhan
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

// Tes: baris log asli Cermati; hanya persetujuan pemrosesan data yang disembunyikan, kolom tanpa label tetap tampil
test('UAT-058: baris log asli Cermati: hanya persetujuan pemrosesan data yang disembunyikan, kolom tanpa label tetap', () => {
  assert.equal(logged.length, 3)  // Cek: logged.length sama dengan 3
  assert.deepEqual(logged.map((q) => isAutoCheckedConsentQuestion(q)), [false, false, true])  // Hasil per pertanyaan: dua tampil, satu disembunyikan
  assert.equal(consent.kind, 'check')  // Cek: consent.kind sama dengan 'check'
  assert.equal(consent.required, true)  // Cek: consent.required sama dengan true
  assert.deepEqual(dataProcessingConsentVerdict(consent.label), { autoCheck: true })  // Cek: dataProcessingConsentVerdict(consent.label) berisi sama persis dengan { autoCheck: true }
})

// Tes: planner memang mencentang pertanyaan yang disembunyikan (aturan sama)
test('UAT-058: perencana memang mencentang pertanyaan yang disembunyikan (aturan sama)', () => {
  assert.equal(autoConsentValue(controlFor(consent)), true)  // Cek: autoConsentValue(controlFor(consent)) sama dengan true
})

// Tes: persetujuan yang dikecualikan (pemasaran, data sensitif, pihak ketiga, kebenaran, syarat, masa depan) tetap tampil
test('UAT-058: persetujuan yang dikecualikan (pemasaran, data sensitif, pihak ketiga, kebenaran, syarat, masa depan) tetap ditanyakan', () => {
  assert.equal(fixture.negatives.length, 6)  // Cek: fixture.negatives.length sama dengan 6
  for (const n of fixture.negatives) {  // Untuk tiap kasus negatif dari fixture
    assert.equal(isAutoCheckedConsentQuestion(n.question), false, n.name)  // Cek: isAutoCheckedConsentQuestion(n.question) sama dengan false
    assert.deepEqual(dataProcessingConsentVerdict(n.question.label), { autoCheck: false, reason: n.expect }, n.name)  // Keputusan harus tidak dicentang dengan alasan yang diharapkan
    assert.equal(autoConsentValue(controlFor(n.question)), null, `${n.name}: perencana juga tidak mencentang`)  // Cek: autoConsentValue(controlFor(n.question)) sama dengan null
  }
})

// Tes: bentuk pertanyaan menentukan; harus bernalar consent, wajib, dan berbentuk kotak centang atau radio
test('UAT-058: bentuk pertanyaan menentukan: harus bernalar consent, wajib, dan berbentuk kotak centang atau pilihan setuju', () => {
  const base = { ...consent }  // Salinan pertanyaan persetujuan
  assert.equal(isAutoCheckedConsentQuestion(base), true)  // Cek: isAutoCheckedConsentQuestion(base) sama dengan true
  assert.equal(isAutoCheckedConsentQuestion({ ...base, reason: undefined }), false, 'tanpa alasan consent (log worker)')  // Cek: isAutoCheckedConsentQuestion({ ...base, reason: undefined }) sama dengan false (tanpa alasan consent (log worker))
  assert.equal(isAutoCheckedConsentQuestion({ ...base, reason: 'marketing_optin' }), false)  // Cek: isAutoCheckedConsentQuestion({ ...base, reason: 'marketing_optin' }) sama dengan false
  assert.equal(isAutoCheckedConsentQuestion({ ...base, required: false }), false, 'opsional tidak menahan kartu')  // Cek: isAutoCheckedConsentQuestion({ ...base, required: false }) sama dengan false (opsional tidak menahan kartu)
  assert.equal(isAutoCheckedConsentQuestion({ ...base, required: undefined }), true, 'log lama tanpa required dianggap wajib')  // Cek: isAutoCheckedConsentQuestion({ ...base, required: undefined }) sama dengan true (log lama tanpa required dianggap wajib)
  assert.equal(isAutoCheckedConsentQuestion({ ...base, kind: 'text' }), false, 'kolom teks bukan kotak persetujuan')  // Cek: isAutoCheckedConsentQuestion({ ...base, kind: 'text' }) sama dengan false (kolom teks bukan kotak persetujuan)
  assert.equal(isAutoCheckedConsentQuestion({ ...base, kind: 'file' }), false)  // Cek: isAutoCheckedConsentQuestion({ ...base, kind: 'file' }) sama dengan false
  assert.equal(isAutoCheckedConsentQuestion({ ...base, label: 'I agree' }), false, 'label umum tanpa teks privasi')  // Cek: isAutoCheckedConsentQuestion({ ...base, label: 'I agree' }) sama dengan false (label umum tanpa teks privasi)
  assert.equal(isAutoCheckedConsentQuestion({ ...base, label: 'Kolom wajib tanpa label 2' }), false)  // Kolom wajib tanpa label bukan persetujuan
  for (const bad of [null, undefined, 'consent', 42, [], {}]) assert.equal(isAutoCheckedConsentQuestion(bad), false, JSON.stringify(bad))  // Ulangi untuk setiap data: cek: isAutoCheckedConsentQuestion(bad) sama dengan false
})

// Tes: teks bantu (context) dan pilihan ikut dinilai, jadi kata terlarang di sana menggugurkan
test('UAT-058: teks bantu (context) dan pilihan ikut dinilai, jadi kata terlarang di sana menggugurkan', () => {
  const noLabel = { key: 'k', kind: 'check', label: 'Kolom wajib tanpa label 3', reason: 'consent', required: true }  // Pertanyaan tanpa label
  assert.equal(isAutoCheckedConsentQuestion({ ...noLabel, context: String(consent.label) }), true)  // Konteks persetujuan data: ikut dicentang
  assert.equal(isAutoCheckedConsentQuestion({ ...consent, context: 'I also want to receive the newsletter' }), false)  // Konteks buletin: tidak dicentang
  assert.equal(isAutoCheckedConsentQuestion({ ...consent, context: 'Share my data with partners' }), false)  // Konteks berbagi data: tidak dicentang
})

// Tes: radio satu pilihan, radio atau dropdown ya/tidak sama dengan keputusan perencana
test('UAT-058: radio satu pilihan, radio atau dropdown ya/tidak sama dengan keputusan perencana', () => {
  const text = 'I consent to the processing of my personal data for recruitment purposes'  // Teks persetujuan data
  const cases: Array<[Record<string, unknown>, boolean]> = [  // Kasus: bentuk kontrol dan hasil yang diharapkan
    [{ kind: 'radio', label: text, options: ['I agree'] }, true],  // Radio satu pilihan setuju
    [{ kind: 'radio', label: text, options: ['Yes', 'No'] }, true],  // Radio Yes atau No
    [{ kind: 'select', label: text, options: ['Ya', 'Tidak'] }, true],
    [{ kind: 'select', label: text, options: ['Tidak', 'Ya, saya setuju'] }, true],
    [{ kind: 'select', label: text, options: ['Yes'] }, false],  // Dropdown hanya Yes: tidak jelas, tidak dicentang
    [{ kind: 'radio', label: text, options: ['Yes', 'Maybe', 'No'] }, false],
    [{ kind: 'radio', label: text, options: ['Yes', 'Ya'] }, false],
    [{ kind: 'radio', label: text, options: ['Option A', 'Option B'] }, false],
    [{ kind: 'radio', label: text, options: ['Yes', 'No, and also send me promotions'] }, false],
  ]
  for (const [partial, expected] of cases) {  // Untuk tiap kasus
    const q = { key: 'k', reason: 'consent', required: true, ...partial }  // Bentuk pertanyaan lengkap
    const plannerTicks = autoConsentValue(controlFor(q)) !== null  // Apakah planner mencentangnya
    assert.equal(isAutoCheckedConsentQuestion(q), expected, JSON.stringify(partial))  // Cek: isAutoCheckedConsentQuestion(q) sama dengan expected
    // Aturan keamanan: pertanyaan hanya disembunyikan bila perencana pasti mencentangnya. Sebaliknya (perencana mencentang, kartu
    // tetap tampil) hanya membuat kartu menanyakan hal yang sudah dijawab sistem, tidak menghilangkan pertanyaan.
    if (isAutoCheckedConsentQuestion(q)) assert.equal(plannerTicks, true, `disembunyikan tetapi perencana tidak mencentang: ${JSON.stringify(partial)}`)
  }
})
