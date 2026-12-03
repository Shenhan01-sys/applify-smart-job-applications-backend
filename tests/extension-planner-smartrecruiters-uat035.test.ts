import test from 'node:test'
import assert from 'node:assert/strict'
import { ExtensionPlanner, invalidatePlannerContextCache, questionKey } from '../services/extension-planner.js'
import { makeExtensionTestDb, USER_ID } from './extension-test-db.js'

// UAT-035 (SmartRecruiters oneclick-ui, Grab "Intern [GIP] - Tech Engineering", langkah "Preliminary questions", 3 Des 2026): ekstensi 0.1.32
// membaca radio ketersediaan sebagai "What is your Faculty?" berpilihan ["1","0"] (tidak wajib) dan kotak persetujuan privasi sebagai
// "AI usage disclosure", sehingga perencana tidak menanyakan keduanya. Daftar kontrol di bawah adalah keluaran pembaca formulir ekstensi
// (extension/tests/smartRecruitersScreeningUat035.test.ts) pada DOM asli halaman itu: judul dan pilihan yang benar. Yang dikunci di
// sini: pertanyaan ketersediaan magang adalah fakta pribadi (hanya pengguna yang menjawab, model tidak boleh menebak "Yes"),
// persetujuan privasi wajib dicentang otomatis oleh aturan REQ-065 (bukan oleh model), dan opt-in pemasaran opsional tidak pernah dicentang.

const PAGE = 'https://jobs.smartrecruiters.com/oneclick-ui/company/Grab/publication/84dad92f-b1c1-42dc-9815-b8543b337a77/screening'
const AVAILABILITY = 'I am available to participate in Grab Internship Program during the specified timeline.'
const PRIVACY = 'You declare that you have read and agree to the job applications privacy notice of Grab.'
const MARKETING =
  'By checking this box, you consent to the collection, use, processing and disclosure of your personal data for recruitment marketing purposes, and to receive business updates and notifications to receive communications per your stated preferences. Your personal data will be processed in accordance wi'

const combo = (controlId: string, label: string) => ({
  controlId,
  kind: 'select',
  label,
  groupLabel: '',
  name: '',
  placeholder: '',
  inputType: 'text',
  required: true,
  options: [] as string[],
  currentValue: '',
  role: 'combobox',
  expanded: false,
  searchable: true,
})

const CONTROLS = () => [
  { controlId: 'applify_c_0', kind: 'checkbox', label: MARKETING, groupLabel: '', name: '', placeholder: '', inputType: 'checkbox', required: false, options: [], currentValue: '', checked: false },
  combo('applify_c_1', 'What is your citizenship status for the country you are applying to?'),
  {
    controlId: 'rg_2',
    kind: 'radio',
    label: AVAILABILITY,
    groupLabel: AVAILABILITY,
    name: '',
    placeholder: '',
    inputType: 'radio',
    required: true,
    options: ['Yes', 'No'],
    currentValue: '',
    role: 'radiogroup',
  },
  combo('applify_c_3', 'Which semester are you currently in?'),
  combo('applify_c_4', 'What is your latest GPA?'),
  combo('applify_c_5', 'What is your Faculty?'),
  {
    controlId: 'applify_c_6',
    kind: 'checkbox',
    label: PRIVACY,
    groupLabel: '',
    name: '',
    placeholder: '',
    inputType: 'checkbox',
    required: true,
    options: [],
    currentValue: '',
    checked: false,
    helperText: 'You declare that you have read and understand the privacy notice of Grab and agree to receive messages for job applications.',
  },
]

async function plan(opts: { ai?: unknown; saved?: Array<{ label: string; answer: string }> } = {}) {
  invalidatePlannerContextCache()
  const planner = new ExtensionPlanner(async () => ({ model: 'm', text: JSON.stringify(opts.ai ?? { actions: [] }) }))
  const res = await planner.planForm({
    db: makeExtensionTestDb({
      jobs: [{ id: 'job-grab', title: 'Intern [GIP] - Tech Engineering', company: 'Grab', description: '', location: 'Jakarta' }],
      profiles: [{ id: USER_ID, full_name: 'Hans Gunawan', skills: [] }],
      user_form_answers: (opts.saved ?? []).map((s) => ({
        user_id: USER_ID,
        question_key: questionKey(s.label),
        question_label: s.label,
        answer: s.answer,
        updated_at: '2026-12-03T07:00:00.000Z',
      })),
    }).db,
    userId: USER_ID,
    jobId: 'job-grab',
    pageUrl: PAGE,
    rawControls: CONTROLS(),
  })
  const actionFor = (id: string) => res.actions.find((a: any) => a.controlId === id)
  const asked = (label: string) => res.pendingQuestions.find((q: any) => q.label === label)
  return { res, actionFor, asked }
}

// Model yang menebak: menjawab Yes untuk radio, mencentang kedua kotak, dan mengisi pertanyaan lain dengan karangan.
const GUESSING_MODEL = {
  actions: [
    { controlId: 'rg_2', kind: 'radio', value: 'Yes' },
    { controlId: 'applify_c_0', kind: 'checkbox', value: true },
    { controlId: 'applify_c_6', kind: 'checkbox', value: true },
  ],
}

test('UAT-035: radio ketersediaan magang ditanyakan ke pengguna (wajib, Yes/No) dan tebakan model "Yes" tidak dipakai', async () => {
  const { res, actionFor, asked } = await plan({ ai: GUESSING_MODEL })
  assert.equal(actionFor('rg_2'), undefined, JSON.stringify(res.actions))
  const q = asked(AVAILABILITY)
  assert.ok(q, JSON.stringify(res.pendingQuestions.map((p: any) => p.label)))
  assert.equal(q.required, true)
  assert.equal(q.kind, 'radio')
  assert.deepEqual(q.options, ['Yes', 'No'])
})

// REQ-065 (4 Des 2026): persetujuan privasi WAJIB dicentang otomatis oleh aturan perencana (aksi bertanda autoConsent, source fact), bukan
// oleh tebakan model; sebelumnya kotak ini ditanyakan dengan alasan consent (UAT-035). Tes REQ-065 ada di extension-planner-auto-consent-req065.test.ts.
test('UAT-035: kotak persetujuan privasi wajib dicentang otomatis (REQ-065), bukan ditanyakan, dan judulnya kalimatnya sendiri', async () => {
  const { res, actionFor, asked } = await plan({ ai: { actions: [] } })
  const a = actionFor('applify_c_6')
  assert.ok(a, JSON.stringify(res.actions))
  assert.equal(a.value, true)
  assert.equal(a.source, 'fact')
  assert.equal(a.autoConsent, 'data_processing')
  assert.equal(asked(PRIVACY), undefined, JSON.stringify(res.pendingQuestions.map((p: any) => p.label)))
  assert.deepEqual(res.autoConsents?.map((x: any) => [x.controlId, x.label]), [['applify_c_6', PRIVACY]])
  assert.ok(!res.pendingQuestions.some((p: any) => /ai usage disclosure/i.test(String(p.label))))
})

test('UAT-035: opt-in pemasaran opsional tidak pernah dicentang dan tidak ditanyakan walau model mencentangnya', async () => {
  const { res, actionFor } = await plan({ ai: GUESSING_MODEL })
  assert.equal(actionFor('applify_c_0'), undefined, JSON.stringify(res.actions))
  assert.ok(!res.pendingQuestions.some((p: any) => String(p.label).startsWith('By checking this box')), JSON.stringify(res.pendingQuestions.map((p: any) => p.label)))
})

test('UAT-035: kewarganegaraan tetap pertanyaan untuk pengguna (fakta pribadi) walau model menjawab; semester tanpa jawaban ikut ditanyakan', async () => {
  const { res, actionFor, asked } = await plan({ ai: { actions: [{ controlId: 'applify_c_1', kind: 'select', value: 'Citizen' }] } })
  assert.equal(actionFor('applify_c_1'), undefined, JSON.stringify(res.actions))
  assert.ok(asked('What is your citizenship status for the country you are applying to?'))
  assert.ok(asked('Which semester are you currently in?'))
})

test('UAT-035: jawaban tersimpan pengguna untuk ketersediaan dipakai untuk memilih Yes', async () => {
  const { res, actionFor, asked } = await plan({ saved: [{ label: AVAILABILITY, answer: 'Yes' }] })
  const a = actionFor('rg_2')
  assert.ok(a, JSON.stringify({ actions: res.actions, asked: res.pendingQuestions.map((p: any) => p.label) }))
  assert.equal(a.kind, 'radio')
  assert.equal(a.value, 'Yes')
  assert.equal(a.source, 'saved')
  assert.equal(asked(AVAILABILITY), undefined)
})
