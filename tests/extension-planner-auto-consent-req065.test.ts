// Tes unit untuk ExtensionPlanner dan autoConsentValue (services/extension-planner.ts, services/consent-auto-check): kotak persetujuan pemrosesan data dicentang otomatis oleh aturan, bukan oleh model AI, dan dicatat.
// Aturan: hanya persetujuan data atau privasi yang wajib dan belum dicentang yang dicentang; pemasaran, kebenaran data, syarat dan ketentuan, dan berbagi pihak ketiga tidak. Jawaban "No" dari pengguna menang. Model AI dipalsukan dengan penghitung panggilan. Jalankan dengan npx tsx --test pada berkas tes ini.
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { ExtensionPlanner, autoConsentValue, consentAnswerKey, invalidatePlannerContextCache, questionKey, sanitizeExtensionControls } from '../services/extension-planner.js'  // Impor ExtensionPlanner, autoConsentValue, consentAnswerKey, inv... dari ../services/extension-planner.js
import { makeExtensionTestDb, USER_ID } from './extension-test-db.js'  // Impor makeExtensionTestDb, USER_ID dari ./extension-test-db.js

// STATUS REQ-065: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/extension-planner-auto-consent-req065.test.ts) | E2E BELUM
//
// REQ-065 (keputusan Hans, 4 Des 2026): kotak persetujuan pemrosesan data pribadi atau pemberitahuan privasi perekrut yang WAJIB dicentang
// otomatis oleh perencana, karena kotak ini menahan otomasi. Setiap centang otomatis dicatat: aksi bertanda `autoConsent` dan hasil rencana
// memuat `autoConsents` (kartu Persetujuan menampilkannya). Tidak dicentang otomatis: opt-in pemasaran, komunitas talenta, berbagi dengan
// pihak ketiga, pernyataan kebenaran data, syarat dan ketentuan non-privasi, kotak opsional, dan kotak yang pengguna jawab sendiri.
// Label SmartRecruiters di sini asli: log produksi b7b9a46d (Cermati, 3 Des 2026 17:30 UTC; dipotong 300 karakter oleh ekstensi) dan DOM
// asli SmartRecruiters (extension/tests/fixtures/uat057-smartrecruiters-oneclick); Grab dari UAT-035.

const PAGE = 'https://jobs.smartrecruiters.com/oneclick-ui/company/Cermaticom/publication/ac7b8a8e-ab0f-4fc9-8299-3d31c0234e3e'  // Konstanta data uji PAGE
const APPROVAL = 'fe7a8dd2-a88a-4f48-aa7d-f4fb1af2ef34'  // Konstanta data uji APPROVAL
const APPROVAL_CREATED = '2026-12-03T17:20:00Z'  // Konstanta data uji APPROVAL_CREATED
const FUTURE = '2026-12-05T10:00:00Z'  // Konstanta data uji FUTURE

const SR_FULL =  // Label SmartRecruiters penuh dari DOM asli
  'Please be informed that your application to this job offer will trigger some processing of your personal data by the recruiting company, the data controller. SmartRecruiters, the data processor, has no control over such personal data processing. For more information on these personal data processing, please refer to the recruiting company’s privacy notice.'
/** Persis label produksi: dipotong 300 karakter, berakhir "...personal data processing". */
const SR_LABEL = SR_FULL.slice(0, 300)
const GRAB_PRIVACY = 'You declare that you have read and agree to the job applications privacy notice of Grab.'  // Konstanta data uji GRAB_PRIVACY
const GRAB_MARKETING =  // Label opt-in pemasaran Grab
  'By checking this box, you consent to the collection, use, processing and disclosure of your personal data for recruitment marketing purposes, and to receive business updates and notifications to receive communications'

const checkbox = (controlId: string, label: string, over: Record<string, unknown> = {}) => ({  // Pembuat kontrol kotak centang uji
  controlId,
  kind: 'checkbox',  // Field kind pada data uji
  label,
  groupLabel: '',
  name: '',
  placeholder: '',
  inputType: 'checkbox',
  required: true,
  options: [],
  currentValue: '',
  checked: false,
  ...over,
})

interface PlanOpts {  // Opsi untuk pembantu plan
  answers?: Array<Record<string, unknown>>
  ai?: Array<{ controlId: string; value: unknown }>
  approved?: boolean
  retryHints?: unknown
}

// Pembantu: jalankan planner dan kembalikan aksi, pertanyaan, dan jumlah panggilan AI
async function plan(rawControls: unknown[], opts: PlanOpts = {}) {
  invalidatePlannerContextCache()
  let aiCalls = 0  // Penghitung panggilan AI
  const planner = new ExtensionPlanner(async () => {  // Planner dengan model palsu yang menambah penghitung
    aiCalls += 1
    return { model: 'm', text: JSON.stringify({ actions: opts.ai ?? [] }) }
  })
  const store = makeExtensionTestDb({  // Siapkan database palsu di memori
    jobs: [{ id: 'job-cermati', title: 'Software Engineer In Test', company: 'Cermati.com', description: '', location: 'Jakarta' }],
    profiles: [{ id: USER_ID, full_name: 'Hans Gunawan', skills: [], location: 'Yogyakarta, Indonesia' }],
    user_automation_settings: [{ user_id: USER_ID, email: 'hans@example.id', country: 'Indonesia', current_city: 'Yogyakarta' }],
    user_form_answers: (opts.answers ?? []).map((a) => ({ user_id: USER_ID, ...a })),
  })
  const res = await planner.planForm({  // Minta rencana pengisian
    db: store.db,
    userId: USER_ID,
    jobId: 'job-cermati',
    pageUrl: PAGE,
    ...(opts.approved === false ? {} : { approvalId: APPROVAL, approvalCreatedAt: APPROVAL_CREATED }),
    rawControls,
    retryHints: opts.retryHints,
  })
  const byId = Object.fromEntries(res.actions.map((a: any) => [a.controlId, a]))  // Peta controlId ke aksi
  const asked = (label: string) => res.pendingQuestions.find((q: any) => q.label === label)  // Pembantu: cari pertanyaan menurut label
  return { res, byId, asked, aiCalls: () => aiCalls }
}

const consentRow = (label: string, answer: string) => ({  // Pembuat baris jawaban persetujuan tersimpan
  question_key: consentAnswerKey(APPROVAL, questionKey(label)),
  question_label: label,
  answer,
  updated_at: '2026-12-03T17:25:00Z',
})

// Tes: kotak SmartRecruiters asli (label 300 karakter, wajib) dicentang otomatis dan dicatat
test('REQ-065: kotak SmartRecruiters asli (label 300 karakter, wajib) dicentang otomatis dan dicatat', async () => {
  const { res, byId, asked, aiCalls } = await plan([checkbox('applify_c_16', SR_LABEL)])  // Jalankan
  const a = byId.applify_c_16  // Aksi untuk kotak itu
  assert.ok(a, JSON.stringify(res))  // Cek: a bernilai benar
  assert.deepEqual(a, { controlId: 'applify_c_16', kind: 'checkbox', value: true, source: 'fact', autoConsent: 'data_processing' })
  assert.equal(asked(SR_LABEL), undefined, JSON.stringify(res.pendingQuestions))  // Cek: asked(SR_LABEL) sama dengan undefined
  assert.equal(res.pendingQuestions.length, 0)  // Cek: res.pendingQuestions.length sama dengan 0
  assert.deepEqual(res.autoConsents, [{ controlId: 'applify_c_16', label: SR_LABEL, kind: 'data_processing' }])
  assert.equal(aiCalls(), 0, 'kotak sudah ditangani aturan, tidak ada yang tersisa untuk model')  // Cek: aiCalls() sama dengan 0 (kotak sudah ditangani aturan, tidak ada yang tersisa untuk model)
})

// Tes: label SmartRecruiters penuh dari DOM asli dicentang otomatis
test('REQ-065: label SmartRecruiters penuh dari DOM asli (ada kata privacy notice) dicentang otomatis', async () => {
  const { byId } = await plan([checkbox('c1', SR_FULL.slice(0, 300) + ' ' + SR_FULL.slice(300))])  // Jalankan
  assert.equal(byId.c1?.autoConsent, 'data_processing')  // Cek: byId.c1?.autoConsent sama dengan 'data_processing'
  assert.equal(byId.c1?.value, true)  // Cek: byId.c1?.value sama dengan true
})

// Tes: persetujuan privasi Grab dicentang otomatis; opt-in pemasaran Grab tidak
test('REQ-065: persetujuan privasi Grab asli dicentang otomatis; opt-in pemasaran Grab (opsional) tidak disentuh dan tidak ditanyakan', async () => {
  const { res, byId } = await plan([checkbox('applify_c_6', GRAB_PRIVACY), checkbox('applify_c_0', GRAB_MARKETING, { required: false })])  // Jalankan
  assert.equal(byId.applify_c_6?.value, true)  // Cek: byId.applify_c_6?.value sama dengan true
  assert.equal(byId.applify_c_0, undefined)  // Cek: byId.applify_c_0 sama dengan undefined
  assert.deepEqual(res.pendingQuestions, [])  // Cek: res.pendingQuestions berisi sama persis dengan []
  assert.deepEqual(res.autoConsents?.map((x: any) => x.controlId), ['applify_c_6'])  // Cek: res.autoConsents?.map((x: any) => x.controlId) berisi sama persis dengan ['applify_c_6']
})

// Tes: kotak persetujuan data yang tidak wajib tidak dicentang dan tidak ditanyakan
test('REQ-065: kotak persetujuan data yang tidak wajib tidak dicentang dan tidak ditanyakan', async () => {
  const { res, byId } = await plan([checkbox('k1', GRAB_PRIVACY, { required: false })])  // Jalankan
  assert.equal(byId.k1, undefined)  // Cek: byId.k1 sama dengan undefined
  assert.deepEqual(res.pendingQuestions, [])  // Cek: res.pendingQuestions berisi sama persis dengan []
  assert.equal(res.autoConsents, undefined)  // Cek: res.autoConsents sama dengan undefined
})

// Tes: kotak yang sudah dicentang di halaman tidak diberi aksi dan tidak dicatat
test('REQ-065: kotak yang sudah dicentang di halaman tidak diberi aksi dan tidak dicatat', async () => {
  const { res, byId } = await plan([checkbox('k1', GRAB_PRIVACY, { checked: true, currentValue: 'true' })])  // Jalankan
  assert.equal(byId.k1, undefined)  // Cek: byId.k1 sama dengan undefined
  assert.deepEqual(res.pendingQuestions, [])  // Cek: res.pendingQuestions berisi sama persis dengan []
  assert.equal(res.autoConsents, undefined)  // Cek: res.autoConsents sama dengan undefined
})

// Tes: opt-in pemasaran wajib tidak dicentang walau model mencentangnya; ditanyakan dengan alasan
test('REQ-065: opt-in pemasaran wajib tidak dicentang walau model mencentangnya; ditanyakan dengan alasan marketing_optin', async () => {
  const { res, byId, asked } = await plan([checkbox('m1', GRAB_MARKETING)], { ai: [{ controlId: 'm1', value: true }] })  // Jalankan dengan balasan model
  assert.equal(byId.m1, undefined, JSON.stringify(res.actions))  // Cek: byId.m1 sama dengan undefined
  assert.equal(asked(GRAB_MARKETING)?.reason, 'marketing_optin')  // Cek: asked(GRAB_MARKETING)?.reason sama dengan 'marketing_optin'
  assert.equal(res.autoConsents, undefined)  // Cek: res.autoConsents sama dengan undefined
})

// Tes: pernyataan kebenaran data wajib tidak dicentang otomatis; tetap pertanyaan
test('REQ-065: pernyataan kebenaran data wajib tidak dicentang otomatis; tetap pertanyaan untuk pengguna', async () => {
  // "I certify ..." polos bukan kotak persetujuan menurut planner (tanpa kata privasi atau syarat): tetap ditanyakan tanpa alasan, tidak dicatat.
  const plain = 'I certify that the information I have provided is true and accurate.'
  const p = await plan([checkbox('t1', plain)])  // Jalankan
  assert.equal(p.byId.t1, undefined, plain)  // Cek: p.byId.t1 sama dengan undefined
  assert.ok(p.asked(plain), plain)  // Cek: p.asked(plain) bernilai benar
  assert.equal(p.res.autoConsents, undefined)  // Cek: p.res.autoConsents sama dengan undefined
  // Digabung dengan privasi: kotak persetujuan, tetap ditanyakan dengan alasan consent.
  for (const label of ['I certify the information is true and I agree to the Privacy Policy', 'Saya menyatakan data yang saya isi benar dan menyetujui kebijakan privasi']) {
    const { res, byId, asked } = await plan([checkbox('t1', label)], { ai: [{ controlId: 't1', value: true }] })  // Jalankan dengan balasan model
    assert.equal(byId.t1, undefined, label)  // Cek: byId.t1 sama dengan undefined
    assert.equal(asked(label)?.reason, 'consent', label)  // Cek: asked(label)?.reason sama dengan 'consent'
    assert.equal(res.autoConsents, undefined, label)  // Cek: res.autoConsents sama dengan undefined
  }
})

// Tes: syarat dan ketentuan non-privasi, kotak gabungan, dan berbagi dengan pihak ketiga tidak dicentang
test('REQ-065: syarat dan ketentuan non-privasi, kotak gabungan terms + privacy, berbagi dengan pihak ketiga, dan komunitas talenta tidak dicentang', async () => {
  for (const label of [  // Untuk tiap label
    'I agree to the Terms and Conditions',
    'Saya setuju dengan Syarat dan Ketentuan',
    'I agree to the Terms of Use and the Privacy Policy',
    'I consent to the processing of my personal data and to sharing it with third parties',
    'I agree to join the talent community and to the processing of my personal data',
    'I consent to the processing of my sensitive personal data, including health information',
  ]) {
    const { res, byId, asked } = await plan([checkbox('x1', label)])  // Jalankan
    assert.equal(byId.x1, undefined, label)  // Cek: byId.x1 sama dengan undefined
    assert.equal(asked(label)?.reason, 'consent', label)  // Cek: asked(label)?.reason sama dengan 'consent'
    assert.equal(res.autoConsents, undefined, label)  // Cek: res.autoConsents sama dengan undefined
  }
})

// Tes: jawaban pengguna untuk persetujuan ini menang; Yes memakai sumber saved
test('REQ-065: jawaban pengguna untuk persetujuan ini menang: "Yes" memakai sumber saved tanpa penanda otomatis', async () => {
  const { res, byId } = await plan([checkbox('k1', SR_LABEL)], { answers: [consentRow(SR_LABEL, 'Yes')] })  // Jalankan
  assert.deepEqual(byId.k1, { controlId: 'k1', kind: 'checkbox', value: true, source: 'saved' })
  assert.equal(res.autoConsents, undefined)  // Cek: res.autoConsents sama dengan undefined
})

// Tes: pengguna yang menjawab No tidak dicentang otomatis; kotak tetap ditanyakan
test('REQ-065: pengguna yang menjawab "No" tidak dicentang otomatis; kotak tetap ditanyakan', async () => {
  const { res, byId, asked } = await plan([checkbox('k1', SR_LABEL)], { answers: [consentRow(SR_LABEL, 'No')] })  // Jalankan
  assert.equal(byId.k1, undefined, JSON.stringify(res.actions))  // Cek: byId.k1 sama dengan undefined
  assert.equal(asked(SR_LABEL)?.reason, 'consent')  // Cek: asked(SR_LABEL)?.reason sama dengan 'consent'
  assert.equal(res.autoConsents, undefined)  // Cek: res.autoConsents sama dengan undefined
})

// Tes: tanpa persetujuan terikat (approvalId kosong) kotak data tetap dicentang otomatis
test('REQ-065: tanpa persetujuan terikat (approvalId kosong) kotak data tetap dicentang otomatis; bank jawaban umum tidak memengaruhinya', async () => {
  const { byId } = await plan([checkbox('k1', SR_LABEL)], { approved: false, answers: [{ question_key: questionKey(SR_LABEL), question_label: SR_LABEL, answer: 'No' }] })  // Jalankan
  assert.equal(byId.k1?.autoConsent, 'data_processing')  // Cek: byId.k1?.autoConsent sama dengan 'data_processing'
})

// Tes: radio satu pilihan dan pilihan ya atau tidak berlabel persetujuan data dipilih otomatis
test('REQ-065: radio satu pilihan dan pilihan ya/tidak berlabel persetujuan data dipilih otomatis; yang berlabel lain tidak', async () => {
  const single = 'I acknowledge and consent to the Company processing my personal data for recruitment purposes'  // Label radio satu pilihan
  const yesNo = 'I consent to the processing of my personal data in accordance with the Privacy Notice'  // Label radio ya atau tidak
  const background = 'I acknowledge and consent to the Company processing my personal data, including conducting background checks'  // Label radio pemeriksaan latar belakang
  const radio = (controlId: string, label: string, options: string[]) => ({  // Pembuat kontrol radio
    controlId,
    kind: 'radio',
    label,
    groupLabel: label,
    name: '',
    placeholder: '',
    inputType: 'radio',
    required: true,
    options,
    currentValue: '',
  })
  const { res, byId, asked } = await plan([radio('rg_1', single, ['I agree']), radio('rg_2', yesNo, ['YES', 'NO']), radio('rg_3', background, ['YES', 'NO'])])  // Jalankan
  assert.deepEqual(byId.rg_1, { controlId: 'rg_1', kind: 'radio', value: 'I agree', source: 'fact', autoConsent: 'data_processing' })
  assert.deepEqual(byId.rg_2, { controlId: 'rg_2', kind: 'radio', value: 'YES', source: 'fact', autoConsent: 'data_processing' })
  assert.equal(byId.rg_3, undefined, JSON.stringify(res.actions))  // Cek: byId.rg_3 sama dengan undefined
  assert.equal(asked(background)?.reason, 'consent')  // Cek: asked(background)?.reason sama dengan 'consent'
  assert.deepEqual(res.autoConsents?.map((x: any) => x.controlId), ['rg_1', 'rg_2'])  // Cek: res.autoConsents?.map((x: any) => x.controlId) berisi sama persis dengan ['rg_1', 'rg_2']
})

// Tes: dua kotak data wajib dicatat dua kali; kolom lain tidak ikut tercatat
test('REQ-065: dua kotak data wajib dicatat dua kali; kolom lain tidak ikut tercatat', async () => {
  const { res } = await plan([  // Jalankan
    checkbox('a', SR_LABEL),
    checkbox('b', GRAB_PRIVACY),
    { controlId: 'n', kind: 'text', label: 'Phone number', groupLabel: '', name: '', placeholder: '', inputType: 'text', required: true, options: [], currentValue: '' },  // Kontrol uji n: jenis text, label Phone number
  ])
  assert.deepEqual(res.autoConsents?.map((x: any) => x.controlId), ['a', 'b'])  // Cek: res.autoConsents?.map((x: any) => x.controlId) berisi sama persis dengan ['a', 'b']
  assert.deepEqual(res.actions.filter((x: any) => x.autoConsent).map((x: any) => x.controlId), ['a', 'b'])
})

// Tes: putaran kedua (retryHints) tidak mencentang persetujuan otomatis
test('REQ-065: putaran kedua (retryHints) tidak mencentang persetujuan otomatis', async () => {
  const { res, byId } = await plan([checkbox('k1', SR_LABEL)], { retryHints: [{ controlId: 'k1', reasons: ['value_mismatch'] }] })  // Jalankan
  assert.equal(byId.k1, undefined, JSON.stringify(res.actions))  // Cek: byId.k1 sama dengan undefined
  assert.equal(res.autoConsents, undefined)  // Cek: res.autoConsents sama dengan undefined
})

// Tes: autoConsentValue langsung untuk kotak, radio satu pilihan, dropdown ya atau tidak, dan opsional
test('REQ-065: autoConsentValue langsung (kotak, radio satu pilihan, dropdown ya/tidak, opsional, sudah dicentang, kolom biasa)', () => {
  const c = (over: Record<string, unknown>) => sanitizeExtensionControls([checkbox('c1', SR_LABEL, over)])[0]  // Pembuat kontrol uji
  assert.equal(autoConsentValue(c({})), true)  // Cek: autoConsentValue(c({})) sama dengan true
  assert.equal(autoConsentValue(c({ required: false })), null)  // Cek: autoConsentValue(c({ required: false })) sama dengan null
  assert.equal(autoConsentValue(c({ checked: true, currentValue: 'true' })), null)  // Cek: autoConsentValue(c({ checked: true, currentValue: 'true' })) sama dengan null
  assert.equal(autoConsentValue(c({ label: 'I agree' })), null, 'label umum tanpa teks privasi')  // Cek: autoConsentValue(c({ label: 'I agree' })) sama dengan null (label umum tanpa teks privasi)
  assert.equal(autoConsentValue(c({ label: GRAB_MARKETING })), null)  // Cek: autoConsentValue(c({ label: GRAB_MARKETING })) sama dengan null
  assert.equal(autoConsentValue(c({ label: 'Phone number', kind: 'text', inputType: 'text' })), null)
  assert.equal(autoConsentValue(c({ kind: 'select', inputType: 'select', options: ['Yes', 'No'], label: 'I consent to the processing of my personal data' })), 'Yes')
  assert.equal(autoConsentValue(c({ kind: 'select', inputType: 'select', options: ['Yes', 'No'], label: 'I consent to the processing of my personal data', currentValue: 'No' })), null)
})
