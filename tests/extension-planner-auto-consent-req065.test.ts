import test from 'node:test'
import assert from 'node:assert/strict'
import { ExtensionPlanner, autoConsentValue, consentAnswerKey, invalidatePlannerContextCache, questionKey, sanitizeExtensionControls } from '../services/extension-planner.js'
import { makeExtensionTestDb, USER_ID } from './extension-test-db.js'

// STATUS REQ-065: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/extension-planner-auto-consent-req065.test.ts) | E2E BELUM
//
// REQ-065 (keputusan Hans, 4 Des 2026): kotak persetujuan pemrosesan data pribadi atau pemberitahuan privasi perekrut yang WAJIB dicentang
// otomatis oleh perencana, karena kotak ini menahan otomasi. Setiap centang otomatis dicatat: aksi bertanda `autoConsent` dan hasil rencana
// memuat `autoConsents` (kartu Persetujuan menampilkannya). Tidak dicentang otomatis: opt-in pemasaran, komunitas talenta, berbagi dengan
// pihak ketiga, pernyataan kebenaran data, syarat dan ketentuan non-privasi, kotak opsional, dan kotak yang pengguna jawab sendiri.
// Label SmartRecruiters di sini asli: log produksi b7b9a46d (Cermati, 3 Des 2026 17:30 UTC; dipotong 300 karakter oleh ekstensi) dan DOM
// asli SmartRecruiters (extension/tests/fixtures/uat057-smartrecruiters-oneclick); Grab dari UAT-035.

const PAGE = 'https://jobs.smartrecruiters.com/oneclick-ui/company/Cermaticom/publication/ac7b8a8e-ab0f-4fc9-8299-3d31c0234e3e'
const APPROVAL = 'fe7a8dd2-a88a-4f48-aa7d-f4fb1af2ef34'
const APPROVAL_CREATED = '2026-12-03T17:20:00Z'
const FUTURE = '2026-12-05T10:00:00Z'

const SR_FULL =
  'Please be informed that your application to this job offer will trigger some processing of your personal data by the recruiting company, the data controller. SmartRecruiters, the data processor, has no control over such personal data processing. For more information on these personal data processing, please refer to the recruiting company’s privacy notice.'
/** Persis label produksi: dipotong 300 karakter, berakhir "...personal data processing". */
const SR_LABEL = SR_FULL.slice(0, 300)
const GRAB_PRIVACY = 'You declare that you have read and agree to the job applications privacy notice of Grab.'
const GRAB_MARKETING =
  'By checking this box, you consent to the collection, use, processing and disclosure of your personal data for recruitment marketing purposes, and to receive business updates and notifications to receive communications'

const checkbox = (controlId: string, label: string, over: Record<string, unknown> = {}) => ({
  controlId,
  kind: 'checkbox',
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

interface PlanOpts {
  answers?: Array<Record<string, unknown>>
  ai?: Array<{ controlId: string; value: unknown }>
  approved?: boolean
  retryHints?: unknown
}

async function plan(rawControls: unknown[], opts: PlanOpts = {}) {
  invalidatePlannerContextCache()
  let aiCalls = 0
  const planner = new ExtensionPlanner(async () => {
    aiCalls += 1
    return { model: 'm', text: JSON.stringify({ actions: opts.ai ?? [] }) }
  })
  const store = makeExtensionTestDb({
    jobs: [{ id: 'job-cermati', title: 'Software Engineer In Test', company: 'Cermati.com', description: '', location: 'Jakarta' }],
    profiles: [{ id: USER_ID, full_name: 'Hans Gunawan', skills: [], location: 'Yogyakarta, Indonesia' }],
    user_automation_settings: [{ user_id: USER_ID, email: 'hans@example.id', country: 'Indonesia', current_city: 'Yogyakarta' }],
    user_form_answers: (opts.answers ?? []).map((a) => ({ user_id: USER_ID, ...a })),
  })
  const res = await planner.planForm({
    db: store.db,
    userId: USER_ID,
    jobId: 'job-cermati',
    pageUrl: PAGE,
    ...(opts.approved === false ? {} : { approvalId: APPROVAL, approvalCreatedAt: APPROVAL_CREATED }),
    rawControls,
    retryHints: opts.retryHints,
  })
  const byId = Object.fromEntries(res.actions.map((a: any) => [a.controlId, a]))
  const asked = (label: string) => res.pendingQuestions.find((q: any) => q.label === label)
  return { res, byId, asked, aiCalls: () => aiCalls }
}

const consentRow = (label: string, answer: string) => ({
  question_key: consentAnswerKey(APPROVAL, questionKey(label)),
  question_label: label,
  answer,
  updated_at: '2026-12-03T17:25:00Z',
})

test('REQ-065: kotak SmartRecruiters asli (label 300 karakter, wajib) dicentang otomatis dan dicatat', async () => {
  const { res, byId, asked, aiCalls } = await plan([checkbox('applify_c_16', SR_LABEL)])
  const a = byId.applify_c_16
  assert.ok(a, JSON.stringify(res))
  assert.deepEqual(a, { controlId: 'applify_c_16', kind: 'checkbox', value: true, source: 'fact', autoConsent: 'data_processing' })
  assert.equal(asked(SR_LABEL), undefined, JSON.stringify(res.pendingQuestions))
  assert.equal(res.pendingQuestions.length, 0)
  assert.deepEqual(res.autoConsents, [{ controlId: 'applify_c_16', label: SR_LABEL, kind: 'data_processing' }])
  assert.equal(aiCalls(), 0, 'kotak sudah ditangani aturan, tidak ada yang tersisa untuk model')
})

test('REQ-065: label SmartRecruiters penuh dari DOM asli (ada kata privacy notice) dicentang otomatis', async () => {
  const { byId } = await plan([checkbox('c1', SR_FULL.slice(0, 300) + ' ' + SR_FULL.slice(300))])
  assert.equal(byId.c1?.autoConsent, 'data_processing')
  assert.equal(byId.c1?.value, true)
})

test('REQ-065: persetujuan privasi Grab asli dicentang otomatis; opt-in pemasaran Grab (opsional) tidak disentuh dan tidak ditanyakan', async () => {
  const { res, byId } = await plan([checkbox('applify_c_6', GRAB_PRIVACY), checkbox('applify_c_0', GRAB_MARKETING, { required: false })])
  assert.equal(byId.applify_c_6?.value, true)
  assert.equal(byId.applify_c_0, undefined)
  assert.deepEqual(res.pendingQuestions, [])
  assert.deepEqual(res.autoConsents?.map((x: any) => x.controlId), ['applify_c_6'])
})

test('REQ-065: kotak persetujuan data yang tidak wajib tidak dicentang dan tidak ditanyakan', async () => {
  const { res, byId } = await plan([checkbox('k1', GRAB_PRIVACY, { required: false })])
  assert.equal(byId.k1, undefined)
  assert.deepEqual(res.pendingQuestions, [])
  assert.equal(res.autoConsents, undefined)
})

test('REQ-065: kotak yang sudah dicentang di halaman tidak diberi aksi dan tidak dicatat', async () => {
  const { res, byId } = await plan([checkbox('k1', GRAB_PRIVACY, { checked: true, currentValue: 'true' })])
  assert.equal(byId.k1, undefined)
  assert.deepEqual(res.pendingQuestions, [])
  assert.equal(res.autoConsents, undefined)
})

test('REQ-065: opt-in pemasaran wajib tidak dicentang walau model mencentangnya; ditanyakan dengan alasan marketing_optin', async () => {
  const { res, byId, asked } = await plan([checkbox('m1', GRAB_MARKETING)], { ai: [{ controlId: 'm1', value: true }] })
  assert.equal(byId.m1, undefined, JSON.stringify(res.actions))
  assert.equal(asked(GRAB_MARKETING)?.reason, 'marketing_optin')
  assert.equal(res.autoConsents, undefined)
})

test('REQ-065: pernyataan kebenaran data wajib tidak dicentang otomatis; tetap pertanyaan untuk pengguna', async () => {
  // "I certify ..." polos bukan kotak persetujuan menurut planner (tanpa kata privasi atau syarat): tetap ditanyakan tanpa alasan, tidak dicatat.
  const plain = 'I certify that the information I have provided is true and accurate.'
  const p = await plan([checkbox('t1', plain)])
  assert.equal(p.byId.t1, undefined, plain)
  assert.ok(p.asked(plain), plain)
  assert.equal(p.res.autoConsents, undefined)
  // Digabung dengan privasi: kotak persetujuan, tetap ditanyakan dengan alasan consent.
  for (const label of ['I certify the information is true and I agree to the Privacy Policy', 'Saya menyatakan data yang saya isi benar dan menyetujui kebijakan privasi']) {
    const { res, byId, asked } = await plan([checkbox('t1', label)], { ai: [{ controlId: 't1', value: true }] })
    assert.equal(byId.t1, undefined, label)
    assert.equal(asked(label)?.reason, 'consent', label)
    assert.equal(res.autoConsents, undefined, label)
  }
})

test('REQ-065: syarat dan ketentuan non-privasi, kotak gabungan terms + privacy, berbagi dengan pihak ketiga, dan komunitas talenta tidak dicentang', async () => {
  for (const label of [
    'I agree to the Terms and Conditions',
    'Saya setuju dengan Syarat dan Ketentuan',
    'I agree to the Terms of Use and the Privacy Policy',
    'I consent to the processing of my personal data and to sharing it with third parties',
    'I agree to join the talent community and to the processing of my personal data',
    'I consent to the processing of my sensitive personal data, including health information',
  ]) {
    const { res, byId, asked } = await plan([checkbox('x1', label)])
    assert.equal(byId.x1, undefined, label)
    assert.equal(asked(label)?.reason, 'consent', label)
    assert.equal(res.autoConsents, undefined, label)
  }
})

test('REQ-065: jawaban pengguna untuk persetujuan ini menang: "Yes" memakai sumber saved tanpa penanda otomatis', async () => {
  const { res, byId } = await plan([checkbox('k1', SR_LABEL)], { answers: [consentRow(SR_LABEL, 'Yes')] })
  assert.deepEqual(byId.k1, { controlId: 'k1', kind: 'checkbox', value: true, source: 'saved' })
  assert.equal(res.autoConsents, undefined)
})

test('REQ-065: pengguna yang menjawab "No" tidak dicentang otomatis; kotak tetap ditanyakan', async () => {
  const { res, byId, asked } = await plan([checkbox('k1', SR_LABEL)], { answers: [consentRow(SR_LABEL, 'No')] })
  assert.equal(byId.k1, undefined, JSON.stringify(res.actions))
  assert.equal(asked(SR_LABEL)?.reason, 'consent')
  assert.equal(res.autoConsents, undefined)
})

test('REQ-065: tanpa persetujuan terikat (approvalId kosong) kotak data tetap dicentang otomatis; bank jawaban umum tidak memengaruhinya', async () => {
  const { byId } = await plan([checkbox('k1', SR_LABEL)], { approved: false, answers: [{ question_key: questionKey(SR_LABEL), question_label: SR_LABEL, answer: 'No' }] })
  assert.equal(byId.k1?.autoConsent, 'data_processing')
})

test('REQ-065: radio satu pilihan dan pilihan ya/tidak berlabel persetujuan data dipilih otomatis; yang berlabel lain tidak', async () => {
  const single = 'I acknowledge and consent to the Company processing my personal data for recruitment purposes'
  const yesNo = 'I consent to the processing of my personal data in accordance with the Privacy Notice'
  const background = 'I acknowledge and consent to the Company processing my personal data, including conducting background checks'
  const radio = (controlId: string, label: string, options: string[]) => ({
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
  const { res, byId, asked } = await plan([radio('rg_1', single, ['I agree']), radio('rg_2', yesNo, ['YES', 'NO']), radio('rg_3', background, ['YES', 'NO'])])
  assert.deepEqual(byId.rg_1, { controlId: 'rg_1', kind: 'radio', value: 'I agree', source: 'fact', autoConsent: 'data_processing' })
  assert.deepEqual(byId.rg_2, { controlId: 'rg_2', kind: 'radio', value: 'YES', source: 'fact', autoConsent: 'data_processing' })
  assert.equal(byId.rg_3, undefined, JSON.stringify(res.actions))
  assert.equal(asked(background)?.reason, 'consent')
  assert.deepEqual(res.autoConsents?.map((x: any) => x.controlId), ['rg_1', 'rg_2'])
})

test('REQ-065: dua kotak data wajib dicatat dua kali; kolom lain tidak ikut tercatat', async () => {
  const { res } = await plan([
    checkbox('a', SR_LABEL),
    checkbox('b', GRAB_PRIVACY),
    { controlId: 'n', kind: 'text', label: 'Phone number', groupLabel: '', name: '', placeholder: '', inputType: 'text', required: true, options: [], currentValue: '' },
  ])
  assert.deepEqual(res.autoConsents?.map((x: any) => x.controlId), ['a', 'b'])
  assert.deepEqual(res.actions.filter((x: any) => x.autoConsent).map((x: any) => x.controlId), ['a', 'b'])
})

test('REQ-065: putaran kedua (retryHints) tidak mencentang persetujuan otomatis', async () => {
  const { res, byId } = await plan([checkbox('k1', SR_LABEL)], { retryHints: [{ controlId: 'k1', reasons: ['value_mismatch'] }] })
  assert.equal(byId.k1, undefined, JSON.stringify(res.actions))
  assert.equal(res.autoConsents, undefined)
})

test('REQ-065: autoConsentValue langsung (kotak, radio satu pilihan, dropdown ya/tidak, opsional, sudah dicentang, kolom biasa)', () => {
  const c = (over: Record<string, unknown>) => sanitizeExtensionControls([checkbox('c1', SR_LABEL, over)])[0]
  assert.equal(autoConsentValue(c({})), true)
  assert.equal(autoConsentValue(c({ required: false })), null)
  assert.equal(autoConsentValue(c({ checked: true, currentValue: 'true' })), null)
  assert.equal(autoConsentValue(c({ label: 'I agree' })), null, 'label umum tanpa teks privasi')
  assert.equal(autoConsentValue(c({ label: GRAB_MARKETING })), null)
  assert.equal(autoConsentValue(c({ label: 'Phone number', kind: 'text', inputType: 'text' })), null)
  assert.equal(autoConsentValue(c({ kind: 'select', inputType: 'select', options: ['Yes', 'No'], label: 'I consent to the processing of my personal data' })), 'Yes')
  assert.equal(autoConsentValue(c({ kind: 'select', inputType: 'select', options: ['Yes', 'No'], label: 'I consent to the processing of my personal data', currentValue: 'No' })), null)
})
