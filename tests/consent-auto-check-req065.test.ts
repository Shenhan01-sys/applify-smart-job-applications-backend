import test from 'node:test'
import assert from 'node:assert/strict'
import { dataProcessingConsentVerdict, type DataConsentSkipReason } from '../services/consent-auto-check.js'

// STATUS REQ-065: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/consent-auto-check-req065.test.ts) | E2E BELUM
//
// REQ-065 (keputusan Hans, 4 Des 2026): persetujuan pemrosesan data pribadi atau pemberitahuan privasi perusahaan perekrut atau ATS yang WAJIB
// untuk mengirim lamaran dicentang otomatis. Teks di bawah ini label asli dari produksi atau DOM asli (dicatat per kasus); sisanya contoh
// tertulis untuk batas yang dikecualikan. Syarat wajib dan jawaban pengguna diperiksa perencana, bukan di sini.

/** DOM asli SmartRecruiters oneclick-ui (extension/tests/fixtures/uat057-smartrecruiters-oneclick, Indodana dan Cermati 4 Des 2026). */
const SMARTRECRUITERS_FULL =
  'Please be informed that your application to this job offer will trigger some processing of your personal data by the recruiting company, the data controller. SmartRecruiters, the data processor, has no control over such personal data processing. For more information on these personal data processing, please refer to the recruiting company’s privacy notice.'
/** Label yang dibaca ekstensi (batas 300 karakter): log produksi b7b9a46d, Cermati, tanpa kata "privacy". */
const SMARTRECRUITERS_CUT = SMARTRECRUITERS_FULL.slice(0, 300)
/** SmartRecruiters Grab (UAT-035, 3 Des 2026). */
const GRAB_PRIVACY = 'You declare that you have read and agree to the job applications privacy notice of Grab.'
/** Funding Societies (baris tersimpan 30 Nov 2026, dipotong 140 karakter). */
const FUNDING_SOCIETIES = 'I confirm that I have read and acknowledged Recruitment Privacy Notice (https://fundingsocieties.com/privacy-notice/recruitment). I agree with the com'
/** Workable Amartha (UAT P01, 30 Nov 2026): satu pilihan radio, dipotong ekstensi pada 120 karakter. */
const AMARTHA_OPTION = 'By submitting this application, I acknowledge and consent to Amartha’s HR Team processing and using my personal data for'
/** Workable Amartha pertanyaan kedua (300 karakter): paragraf yang sama menyebut pemeriksaan latar belakang. */
const AMARTHA_BACKGROUND =
  '*By submitting this application, I acknowledge and consent to Amartha’s HR Team processing and using my personal data for recruitment purposes, including conducting background checks as part of the hiring process.'
/** SmartRecruiters Grab, opt-in pemasaran opsional (UAT-035). */
const GRAB_MARKETING =
  'By checking this box, you consent to the collection, use, processing and disclosure of your personal data for recruitment marketing purposes, and to receive business updates and notifications to receive communications'

const verdict = (text: string) => dataProcessingConsentVerdict(text)

test('REQ-065: label asli persetujuan pemrosesan data dan pemberitahuan privasi dicentang otomatis', () => {
  for (const [name, text] of Object.entries({
    'SmartRecruiters (DOM penuh)': SMARTRECRUITERS_FULL,
    'SmartRecruiters (300 karakter, tanpa kata privacy)': SMARTRECRUITERS_CUT,
    'SmartRecruiters Grab': GRAB_PRIVACY,
    'Funding Societies': FUNDING_SOCIETIES,
    'Workable Amartha (pilihan radio)': AMARTHA_OPTION,
  })) {
    assert.deepEqual(verdict(text), { autoCheck: true }, name)
  }
  assert.ok(!/privacy/i.test(SMARTRECRUITERS_CUT))
})

test('REQ-065: kalimat persetujuan data atau privasi lain (Inggris dan Indonesia) dicentang otomatis', () => {
  for (const text of [
    'I have read and agree to the Privacy Policy',
    'I consent to the processing of my personal data for recruitment purposes',
    'I agree to the Privacy Notice of the company',
    'Saya menyetujui kebijakan privasi dan pemrosesan data pribadi saya untuk keperluan rekrutmen',
    'Saya telah membaca pemberitahuan privasi',
    'I acknowledge that my personal data will be collected and processed by the data controller in line with GDPR',
  ]) {
    assert.deepEqual(verdict(text), { autoCheck: true }, text)
  }
})

test('REQ-065: opt-in pemasaran, buletin, komunitas talenta, dan penyimpanan untuk lowongan masa depan tidak dicentang', () => {
  const cases: Array<[string, DataConsentSkipReason]> = [
    [GRAB_MARKETING, 'marketing'],
    ['I agree to the Privacy Policy and to receive the newsletter', 'marketing'],
    ['I consent to the processing of my personal data for promotional purposes', 'marketing'],
    ['Saya setuju menerima promo dan kebijakan privasi', 'marketing'],
    ['I consent to my personal data being retained for 12 months for future job opportunities', 'future_use'],
    ['I agree to join the talent community and the processing of my personal data', 'future_use'],
    ['Saya setuju data pribadi saya disimpan untuk lowongan lain di masa depan', 'future_use'],
  ]
  for (const [text, reason] of cases) assert.deepEqual(verdict(text), { autoCheck: false, reason }, text)
})

test('REQ-065: berbagi data dengan pihak ketiga, mitra, atau afiliasi tidak dicentang', () => {
  for (const text of [
    'I consent to the processing of my personal data and to sharing it with third parties',
    'I agree that the recruiter may share my personal data with its partners',
    'Saya setuju data pribadi saya dibagikan kepada pihak ketiga sesuai kebijakan privasi',
    'I agree to the privacy policy and consent to disclosure of my data to affiliates',
  ]) {
    assert.deepEqual(verdict(text), { autoCheck: false, reason: 'third_party' }, text)
  }
})

test('REQ-065: pernyataan kebenaran data tidak dicentang, juga yang digabung dengan privasi', () => {
  for (const text of [
    'I certify that the information I have provided is true and accurate and I agree to the Privacy Policy',
    'I declare that all information in this application is correct, and I accept the processing of my personal data',
    'Saya menyatakan data yang saya isi benar dan menyetujui kebijakan privasi',
  ]) {
    assert.deepEqual(verdict(text), { autoCheck: false, reason: 'truth_declaration' }, text)
  }
  assert.deepEqual(verdict('I certify the information is true'), { autoCheck: false, reason: 'truth_declaration' })
})

test('REQ-065: syarat dan ketentuan yang bukan privasi, termasuk kotak gabungan, tidak dicentang', () => {
  assert.deepEqual(verdict('I agree to the Terms and Conditions'), { autoCheck: false, reason: 'terms' })
  assert.deepEqual(verdict('Saya setuju dengan Syarat dan Ketentuan'), { autoCheck: false, reason: 'terms' })
  assert.deepEqual(verdict('I agree to the Terms of Use and the Privacy Policy'), { autoCheck: false, reason: 'terms' })
  assert.deepEqual(verdict('Saya menyetujui syarat dan ketentuan serta kebijakan privasi'), { autoCheck: false, reason: 'terms' })
})

test('REQ-065: persetujuan data sensitif dan pemeriksaan latar belakang tidak dicentang', () => {
  assert.deepEqual(verdict(AMARTHA_BACKGROUND), { autoCheck: false, reason: 'sensitive' })
  assert.deepEqual(verdict('I consent to the processing of my sensitive personal data, including health information'), { autoCheck: false, reason: 'sensitive' })
  assert.deepEqual(verdict('I consent to the processing of my personal data including my ethnic origin'), { autoCheck: false, reason: 'sensitive' })
})

test('REQ-065: teks yang bukan soal data pribadi atau privasi tidak dicentang', () => {
  for (const text of ['', '   ', 'I agree', 'Saya setuju', 'I am not a robot', 'I am authorized to work in this country', 'Bersedia bekerja shift', 'I accept the cookie policy']) {
    assert.deepEqual(verdict(text), { autoCheck: false, reason: 'not_data_consent' }, JSON.stringify(text))
  }
  assert.deepEqual(verdict(null), { autoCheck: false, reason: 'not_data_consent' })
  assert.deepEqual(verdict(undefined), { autoCheck: false, reason: 'not_data_consent' })
})
