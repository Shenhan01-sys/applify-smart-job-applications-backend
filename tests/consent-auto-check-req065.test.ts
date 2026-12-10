// Teks uji berasal dari label formulir asli (SmartRecruiters, Workable, Grab, dan lainnya). Fungsi murni, tanpa mock. Padanan Laravel: unit test dengan data provider.
// Jalankan dengan npx tsx --test pada berkas tes ini.
// Tes unit untuk dataProcessingConsentVerdict (services/consent-auto-check): memutuskan apakah kotak persetujuan di formulir lamaran boleh dicentang otomatis.
// Aturan: hanya persetujuan pemrosesan data pribadi atau pemberitahuan privasi yang dicentang. Pemasaran, penyimpanan untuk lowongan lain, berbagi ke pihak ketiga, pernyataan kebenaran, syarat dan ketentuan, dan data sensitif TIDAK dicentang.
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { dataProcessingConsentVerdict, type DataConsentSkipReason } from '../services/consent-auto-check.js'  // Impor dataProcessingConsentVerdict, type DataConsentSkipReason dari ../services/consent-auto-check.js

// STATUS REQ-065: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/consent-auto-check-req065.test.ts) | E2E BELUM
//
// REQ-065 (keputusan Hans, 4 Des 2026): persetujuan pemrosesan data pribadi atau pemberitahuan privasi perusahaan perekrut atau ATS yang WAJIB
// untuk mengirim lamaran dicentang otomatis. Teks di bawah ini label asli dari produksi atau DOM asli (dicatat per kasus); sisanya contoh
// tertulis untuk batas yang dikecualikan. Syarat wajib dan jawaban pengguna diperiksa perencana, bukan di sini.

/** DOM asli SmartRecruiters oneclick-ui (extension/tests/fixtures/uat057-smartrecruiters-oneclick, Indodana dan Cermati 4 Des 2026). */
const SMARTRECRUITERS_FULL =
  'Please be informed that your application to this job offer will trigger some processing of your personal data by the recruiting company, the data controller. SmartRecruiters, the data processor, has no control over such personal data processing. For more information on these personal data processing, please refer to the recruiting company’s privacy notice.'  // Teks label asli SmartRecruiters (bagian awal)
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
  '*By submitting this application, I acknowledge and consent to Amartha’s HR Team processing and using my personal data for recruitment purposes, including conducting background checks as part of the hiring process.'  // Teks label asli Workable Amartha
/** SmartRecruiters Grab, opt-in pemasaran opsional (UAT-035). */
const GRAB_MARKETING =
  'By checking this box, you consent to the collection, use, processing and disclosure of your personal data for recruitment marketing purposes, and to receive business updates and notifications to receive communications'  // Teks label asli Grab

const verdict = (text: string) => dataProcessingConsentVerdict(text)  // Pembantu: panggil fungsi keputusan dengan teks label

// Tes: label asli persetujuan pemrosesan data dan pemberitahuan privasi dicentang otomatis
test('REQ-065: label asli persetujuan pemrosesan data dan pemberitahuan privasi dicentang otomatis', () => {
  for (const [name, text] of Object.entries({  // Untuk tiap label asli
    'SmartRecruiters (DOM penuh)': SMARTRECRUITERS_FULL,  // SmartRecruiters versi penuh
    'SmartRecruiters (300 karakter, tanpa kata privacy)': SMARTRECRUITERS_CUT,  // Versi terpotong 300 karakter tanpa kata privacy
    'SmartRecruiters Grab': GRAB_PRIVACY,  // Grab
    'Funding Societies': FUNDING_SOCIETIES,  // Funding Societies
    'Workable Amartha (pilihan radio)': AMARTHA_OPTION,  // Amartha dengan pilihan radio
  })) {
    assert.deepEqual(verdict(text), { autoCheck: true }, name)  // Cek: verdict(text) berisi sama persis dengan { autoCheck: true }
  }
  assert.ok(!/privacy/i.test(SMARTRECRUITERS_CUT))  // Cek: /privacy/i.test(SMARTRECRUITERS_CUT) bernilai salah
})

// Tes: kalimat persetujuan data atau privasi lain (Inggris dan Indonesia) dicentang otomatis
test('REQ-065: kalimat persetujuan data atau privasi lain (Inggris dan Indonesia) dicentang otomatis', () => {
  for (const text of [  // Daftar kalimat sah
    'I have read and agree to the Privacy Policy',
    'I consent to the processing of my personal data for recruitment purposes',
    'I agree to the Privacy Notice of the company',
    'Saya menyetujui kebijakan privasi dan pemrosesan data pribadi saya untuk keperluan rekrutmen',
    'Saya telah membaca pemberitahuan privasi',
    'I acknowledge that my personal data will be collected and processed by the data controller in line with GDPR',
  ]) {
    assert.deepEqual(verdict(text), { autoCheck: true }, text)  // Cek: verdict(text) berisi sama persis dengan { autoCheck: true }
  }
})

// Tes: opt-in pemasaran, buletin, komunitas talenta, dan penyimpanan untuk lowongan masa depan tidak dicentang
test('REQ-065: opt-in pemasaran, buletin, komunitas talenta, dan penyimpanan untuk lowongan masa depan tidak dicentang', () => {
  const cases: Array<[string, DataConsentSkipReason]> = [  // Pasangan teks dan alasan penolakan
    [GRAB_MARKETING, 'marketing'],  // Pemasaran Grab
    ['I agree to the Privacy Policy and to receive the newsletter', 'marketing'],
    ['I consent to the processing of my personal data for promotional purposes', 'marketing'],
    ['Saya setuju menerima promo dan kebijakan privasi', 'marketing'],
    ['I consent to my personal data being retained for 12 months for future job opportunities', 'future_use'],  // Penyimpanan untuk lowongan lain
    ['I agree to join the talent community and the processing of my personal data', 'future_use'],
    ['Saya setuju data pribadi saya disimpan untuk lowongan lain di masa depan', 'future_use'],
  ]
  for (const [text, reason] of cases) assert.deepEqual(verdict(text), { autoCheck: false, reason }, text)  // Ulangi untuk setiap data: cek: verdict(text) berisi sama persis dengan { autoCheck: false, reason }
})

// Tes: berbagi data dengan pihak ketiga, mitra, atau afiliasi tidak dicentang
test('REQ-065: berbagi data dengan pihak ketiga, mitra, atau afiliasi tidak dicentang', () => {
  for (const text of [  // Daftar kalimat berbagi data
    'I consent to the processing of my personal data and to sharing it with third parties',
    'I agree that the recruiter may share my personal data with its partners',
    'Saya setuju data pribadi saya dibagikan kepada pihak ketiga sesuai kebijakan privasi',
    'I agree to the privacy policy and consent to disclosure of my data to affiliates',
  ]) {
    assert.deepEqual(verdict(text), { autoCheck: false, reason: 'third_party' }, text)  // Cek: verdict(text) berisi sama persis dengan { autoCheck: false, reason: 'third_party' }
  }
})

// Tes: pernyataan kebenaran data tidak dicentang, juga yang digabung dengan privasi
test('REQ-065: pernyataan kebenaran data tidak dicentang, juga yang digabung dengan privasi', () => {
  for (const text of [  // Daftar kalimat kebenaran
    'I certify that the information I have provided is true and accurate and I agree to the Privacy Policy',
    'I declare that all information in this application is correct, and I accept the processing of my personal data',
    'Saya menyatakan data yang saya isi benar dan menyetujui kebijakan privasi',
  ]) {
    assert.deepEqual(verdict(text), { autoCheck: false, reason: 'truth_declaration' }, text)  // Cek: verdict(text) berisi sama persis dengan { autoCheck: false, reason: 'truth_declaration' }
  }
  assert.deepEqual(verdict('I certify the information is true'), { autoCheck: false, reason: 'truth_declaration' })  // Pernyataan kebenaran saja: alasan truth_declaration
})

// Tes: syarat dan ketentuan yang bukan privasi, termasuk kotak gabungan, tidak dicentang
test('REQ-065: syarat dan ketentuan yang bukan privasi, termasuk kotak gabungan, tidak dicentang', () => {
  assert.deepEqual(verdict('I agree to the Terms and Conditions'), { autoCheck: false, reason: 'terms' })  // Inggris: syarat dan ketentuan
  assert.deepEqual(verdict('Saya setuju dengan Syarat dan Ketentuan'), { autoCheck: false, reason: 'terms' })  // Indonesia: syarat dan ketentuan
  assert.deepEqual(verdict('I agree to the Terms of Use and the Privacy Policy'), { autoCheck: false, reason: 'terms' })  // Gabungan syarat dan privasi tetap ditolak
  assert.deepEqual(verdict('Saya menyetujui syarat dan ketentuan serta kebijakan privasi'), { autoCheck: false, reason: 'terms' })
})

// Tes: persetujuan data sensitif dan pemeriksaan latar belakang tidak dicentang
test('REQ-065: persetujuan data sensitif dan pemeriksaan latar belakang tidak dicentang', () => {
  assert.deepEqual(verdict(AMARTHA_BACKGROUND), { autoCheck: false, reason: 'sensitive' })  // Pemeriksaan latar belakang Amartha
  assert.deepEqual(verdict('I consent to the processing of my sensitive personal data, including health information'), { autoCheck: false, reason: 'sensitive' })
  assert.deepEqual(verdict('I consent to the processing of my personal data including my ethnic origin'), { autoCheck: false, reason: 'sensitive' })
})

// Tes: teks yang bukan soal data pribadi atau privasi tidak dicentang
test('REQ-065: teks yang bukan soal data pribadi atau privasi tidak dicentang', () => {
  for (const text of ['', '   ', 'I agree', 'Saya setuju', 'I am not a robot', 'I am authorized to work in this country', 'Bersedia bekerja shift', 'I accept the cookie policy']) {  // Teks kosong, terlalu umum, atau tidak terkait
    assert.deepEqual(verdict(text), { autoCheck: false, reason: 'not_data_consent' }, JSON.stringify(text))  // Cek: verdict(text) berisi sama persis dengan { autoCheck: false, reason: 'not_data_consent' }
  }
  assert.deepEqual(verdict(null), { autoCheck: false, reason: 'not_data_consent' })  // Cek: verdict(null) berisi sama persis dengan { autoCheck: false, reason: 'not_data_consent' }
  assert.deepEqual(verdict(undefined), { autoCheck: false, reason: 'not_data_consent' })  // Tanpa teks: not_data_consent
})
