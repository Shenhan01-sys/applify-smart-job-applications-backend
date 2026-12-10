// Berkas tes ini menguji: services/extension-planner.js. Isinya 5 skenario uji memakai node:test (padanan PHPUnit atau Pest di Laravel).
// Cara kerja: database Supabase dipalsukan di memori; model AI dipalsukan (stub).
// Jalankan dengan npx tsx --test pada berkas tes ini.
// Mock berarti objek pengganti agar tes tidak memanggil layanan sungguhan (padanan Http::fake atau Queue::fake di Laravel).
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { ExtensionPlanner, invalidatePlannerContextCache, questionKey } from '../services/extension-planner.js'  // Impor ExtensionPlanner, invalidatePlannerContextCache, questionKey dari ../services/extension-planner.js
import { makeExtensionTestDb, USER_ID } from './extension-test-db.js'  // Impor makeExtensionTestDb, USER_ID dari ./extension-test-db.js

// UAT-035 (SmartRecruiters oneclick-ui, Grab "Intern [GIP] - Tech Engineering", langkah "Preliminary questions", 3 Des 2026): ekstensi 0.1.32
// membaca radio ketersediaan sebagai "What is your Faculty?" berpilihan ["1","0"] (tidak wajib) dan kotak persetujuan privasi sebagai
// "AI usage disclosure", sehingga perencana tidak menanyakan keduanya. Daftar kontrol di bawah adalah keluaran pembaca formulir ekstensi
// (extension/tests/smartRecruitersScreeningUat035.test.ts) pada DOM asli halaman itu: judul dan pilihan yang benar. Yang dikunci di
// sini: pertanyaan ketersediaan magang adalah fakta pribadi (hanya pengguna yang menjawab, model tidak boleh menebak "Yes"),
// persetujuan privasi wajib dicentang otomatis oleh aturan REQ-065 (bukan oleh model), dan opt-in pemasaran opsional tidak pernah dicentang.

const PAGE = 'https://jobs.smartrecruiters.com/oneclick-ui/company/Grab/publication/84dad92f-b1c1-42dc-9815-b8543b337a77/screening'  // Konstanta data uji PAGE
const AVAILABILITY = 'I am available to participate in Grab Internship Program during the specified timeline.'  // Konstanta data uji AVAILABILITY
const PRIVACY = 'You declare that you have read and agree to the job applications privacy notice of Grab.'  // Konstanta data uji PRIVACY
const MARKETING =
  'By checking this box, you consent to the collection, use, processing and disclosure of your personal data for recruitment marketing purposes, and to receive business updates and notifications to receive communications per your stated preferences. Your personal data will be processed in accordance wi'

const combo = (controlId: string, label: string) => ({  // Pembantu tes: fungsi combo
  controlId,
  kind: 'select',  // Field kind pada data uji
  label,
  groupLabel: '',  // Field groupLabel pada data uji
  name: '',  // Field name pada data uji
  placeholder: '',  // Field placeholder pada data uji
  inputType: 'text',  // Field inputType pada data uji
  required: true,  // Field required pada data uji
  options: [] as string[],  // Field options pada data uji
  currentValue: '',  // Field currentValue pada data uji
  role: 'combobox',  // Field role pada data uji
  expanded: false,  // Field expanded pada data uji
  searchable: true,  // Field searchable pada data uji
})

const CONTROLS = () => [  // Pembantu tes: fungsi CONTROLS
  { controlId: 'applify_c_0', kind: 'checkbox', label: MARKETING, groupLabel: '', name: '', placeholder: '', inputType: 'checkbox', required: false, options: [], currentValue: '', checked: false },  // Kontrol uji applify_c_0: jenis checkbox
  combo('applify_c_1', 'What is your citizenship status for the country you are applying to?'),
  {
    controlId: 'rg_2',  // Field controlId pada data uji
    kind: 'radio',  // Field kind pada data uji
    label: AVAILABILITY,  // Field label pada data uji
    groupLabel: AVAILABILITY,  // Field groupLabel pada data uji
    name: '',  // Field name pada data uji
    placeholder: '',  // Field placeholder pada data uji
    inputType: 'radio',  // Field inputType pada data uji
    required: true,  // Field required pada data uji
    options: ['Yes', 'No'],  // Field options pada data uji
    currentValue: '',  // Field currentValue pada data uji
    role: 'radiogroup',  // Field role pada data uji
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

async function plan(opts: { ai?: unknown; saved?: Array<{ label: string; answer: string }> } = {}) {  // Pembantu tes: fungsi plan
  invalidatePlannerContextCache()
  const planner = new ExtensionPlanner(async () => ({ model: 'm', text: JSON.stringify(opts.ai ?? { actions: [] }) }))  // Planner dengan pemanggil model AI palsu (stub)
  const res = await planner.planForm({  // Minta rencana pengisian formulir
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
  const actionFor = (id: string) => res.actions.find((a: any) => a.controlId === id)  // Pembantu tes: fungsi actionFor
  const asked = (label: string) => res.pendingQuestions.find((q: any) => q.label === label)  // Pembantu tes: fungsi asked
  return { res, actionFor, asked }
}

// Model yang menebak: menjawab Yes untuk radio, mencentang kedua kotak, dan mengisi pertanyaan lain dengan karangan.
const GUESSING_MODEL = {
  actions: [
    { controlId: 'rg_2', kind: 'radio', value: 'Yes' },  // Kontrol uji rg_2: jenis radio
    { controlId: 'applify_c_0', kind: 'checkbox', value: true },  // Kontrol uji applify_c_0: jenis checkbox
    { controlId: 'applify_c_6', kind: 'checkbox', value: true },  // Kontrol uji applify_c_6: jenis checkbox
  ],
}

// Skenario uji: radio ketersediaan magang ditanyakan ke pengguna (wajib, Yes/No) dan tebakan model "Yes" tidak dipakai
test('UAT-035: radio ketersediaan magang ditanyakan ke pengguna (wajib, Yes/No) dan tebakan model "Yes" tidak dipakai', async () => {
  const { res, actionFor, asked } = await plan({ ai: GUESSING_MODEL })  // Jalankan planner dengan kontrol formulir uji
  assert.equal(actionFor('rg_2'), undefined, JSON.stringify(res.actions))  // Cek: actionFor('rg_2') sama dengan undefined
  const q = asked(AVAILABILITY)  // Panggil asked
  assert.ok(q, JSON.stringify(res.pendingQuestions.map((p: any) => p.label)))  // Cek: q bernilai benar
  assert.equal(q.required, true)  // Cek: q.required sama dengan true
  assert.equal(q.kind, 'radio')  // Cek: q.kind sama dengan 'radio'
  assert.deepEqual(q.options, ['Yes', 'No'])  // Cek: q.options berisi sama persis dengan ['Yes', 'No']
})

// REQ-065 (4 Des 2026): persetujuan privasi WAJIB dicentang otomatis oleh aturan perencana (aksi bertanda autoConsent, source fact), bukan
// oleh tebakan model; sebelumnya kotak ini ditanyakan dengan alasan consent (UAT-035). Tes REQ-065 ada di extension-planner-auto-consent-req065.test.ts.
test('UAT-035: kotak persetujuan privasi wajib dicentang otomatis (REQ-065), bukan ditanyakan, dan judulnya kalimatnya sendiri', async () => {
  const { res, actionFor, asked } = await plan({ ai: { actions: [] } })  // Jalankan planner dengan kontrol formulir uji
  const a = actionFor('applify_c_6')  // Panggil actionFor
  assert.ok(a, JSON.stringify(res.actions))  // Cek: a bernilai benar
  assert.equal(a.value, true)  // Cek: a.value sama dengan true
  assert.equal(a.source, 'fact')  // Cek: a.source sama dengan 'fact'
  assert.equal(a.autoConsent, 'data_processing')  // Cek: a.autoConsent sama dengan 'data_processing'
  assert.equal(asked(PRIVACY), undefined, JSON.stringify(res.pendingQuestions.map((p: any) => p.label)))  // Cek: asked(PRIVACY) sama dengan undefined
  assert.deepEqual(res.autoConsents?.map((x: any) => [x.controlId, x.label]), [['applify_c_6', PRIVACY]])
  assert.ok(!res.pendingQuestions.some((p: any) => /ai usage disclosure/i.test(String(p.label))))
})

// Skenario uji: opt-in pemasaran opsional tidak pernah dicentang dan tidak ditanyakan walau model mencentangnya
test('UAT-035: opt-in pemasaran opsional tidak pernah dicentang dan tidak ditanyakan walau model mencentangnya', async () => {
  const { res, actionFor } = await plan({ ai: GUESSING_MODEL })  // Jalankan planner dengan kontrol formulir uji
  assert.equal(actionFor('applify_c_0'), undefined, JSON.stringify(res.actions))  // Cek: actionFor('applify_c_0') sama dengan undefined
  assert.ok(!res.pendingQuestions.some((p: any) => String(p.label).startsWith('By checking this box')), JSON.stringify(res.pendingQuestions.map((p: any) => p.label)))
})

// Skenario uji: kewarganegaraan tetap pertanyaan untuk pengguna (fakta pribadi) walau model menjawab; semester tanpa jawaban ikut ditanyakan
test('UAT-035: kewarganegaraan tetap pertanyaan untuk pengguna (fakta pribadi) walau model menjawab; semester tanpa jawaban ikut ditanyakan', async () => {
  const { res, actionFor, asked } = await plan({ ai: { actions: [{ controlId: 'applify_c_1', kind: 'select', value: 'Citizen' }] } })  // Jalankan planner dengan kontrol formulir uji
  assert.equal(actionFor('applify_c_1'), undefined, JSON.stringify(res.actions))  // Cek: actionFor('applify_c_1') sama dengan undefined
  assert.ok(asked('What is your citizenship status for the country you are applying to?'))
  assert.ok(asked('Which semester are you currently in?'))  // Cek: asked('Which semester are you currently in?') bernilai benar
})

// Skenario uji: jawaban tersimpan pengguna untuk ketersediaan dipakai untuk memilih Yes
test('UAT-035: jawaban tersimpan pengguna untuk ketersediaan dipakai untuk memilih Yes', async () => {
  const { res, actionFor, asked } = await plan({ saved: [{ label: AVAILABILITY, answer: 'Yes' }] })  // Jalankan planner dengan kontrol formulir uji
  const a = actionFor('rg_2')  // Panggil actionFor
  assert.ok(a, JSON.stringify({ actions: res.actions, asked: res.pendingQuestions.map((p: any) => p.label) }))  // Cek: a bernilai benar
  assert.equal(a.kind, 'radio')  // Cek: a.kind sama dengan 'radio'
  assert.equal(a.value, 'Yes')  // Cek: a.value sama dengan 'Yes'
  assert.equal(a.source, 'saved')  // Cek: a.source sama dengan 'saved'
  assert.equal(asked(AVAILABILITY), undefined)  // Cek: asked(AVAILABILITY) sama dengan undefined
})
