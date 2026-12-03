import test from 'node:test'
import assert from 'node:assert/strict'
import { ExtensionPlanner, invalidatePlannerContextCache } from '../services/extension-planner.js'
import { makeExtensionTestDb, USER_ID } from './extension-test-db.js'

// UAT-036 (SmartRecruiters oneclick-ui, Grab "Intern [GIP] - Tech Engineering", 3 Des 2026 07:56 UTC, ekstensi 0.1.33): putaran kedua di tab
// yang sama. GPA dan Faculty sudah terpilih di halaman (putaran pertama), jadi ekstensi tidak mengintipnya lagi (hanya select kosong yang
// diintip) dan perencana menerimanya tanpa daftar pilihan tetapi `searchable`. Sebelumnya perencana memperlakukan select seperti itu sebagai
// kolom cari bebas dan menanyakan Faculty sebagai `text` dengan alasan `free_text` walau kolomnya sudah terisi, sehingga kartu meminta
// Hans mengetik Faculty. Kontrol di bawah adalah bentuk keluaran pembaca formulir ekstensi (extension/tests/smartRecruitersScreeningUat036.test.ts).
// Yang dikunci: combobox wajib yang sudah menampilkan pilihan dan tidak bertanda galat tidak ditanyakan; kolom yang benar-benar kosong tetap
// ditanyakan (dengan pilihannya bila diketahui); kolom cari tanpa daftar yang kosong tetap `free_text` (City); galat di halaman membuka lagi.

const PAGE = 'https://jobs.smartrecruiters.com/oneclick-ui/company/Grab/publication/84dad92f-b1c1-42dc-9815-b8543b337a77/screening'
const SEMESTER = 'Which semester are you currently in?'
const GPA = 'What is your latest GPA?'
const FACULTY = 'What is your Faculty?'

const combo = (controlId: string, label: string, currentValue: string, options: string[] = [], extra: Record<string, unknown> = {}) => ({
  controlId,
  kind: 'select',
  label,
  groupLabel: '',
  name: '',
  placeholder: '',
  inputType: 'text',
  required: true,
  options,
  currentValue,
  role: 'combobox',
  expanded: false,
  searchable: true,
  ...extra,
})

async function plan(rawControls: unknown[]) {
  invalidatePlannerContextCache()
  const planner = new ExtensionPlanner(async () => ({ model: 'm', text: JSON.stringify({ actions: [] }) }))
  const res = await planner.planForm({
    db: makeExtensionTestDb({
      jobs: [{ id: 'job-grab', title: 'Intern [GIP] - Tech Engineering', company: 'Grab', description: '', location: 'Jakarta' }],
      profiles: [{ id: USER_ID, full_name: 'Hans Gunawan', skills: [] }],
    }).db,
    userId: USER_ID,
    jobId: 'job-grab',
    pageUrl: PAGE,
    rawControls,
  })
  const asked = (label: string) => res.pendingQuestions.find((q: any) => q.label === label)
  return { res, asked }
}

test('UAT-036: select wajib yang sudah menampilkan pilihan (tanpa daftar pilihan, searchable) tidak ditanyakan sebagai teks bebas', async () => {
  const { res, asked } = await plan([
    combo('applify_c_3', SEMESTER, '', ['5th Semester', '6th Semester', '7th Semester']),
    combo('applify_c_4', GPA, 'Above or equal to 3.25'),
    combo('applify_c_5', FACULTY, '7. Faculty of Information Technology'),
  ])
  assert.equal(asked(FACULTY), undefined, JSON.stringify(res.pendingQuestions))
  assert.equal(asked(GPA), undefined, JSON.stringify(res.pendingQuestions))
  assert.ok(!res.pendingQuestions.some((q: any) => q.reason === 'free_text'), JSON.stringify(res.pendingQuestions))
})

test('UAT-036: select yang benar-benar kosong dan punya daftar pilihan ditanyakan sebagai select dengan pilihannya, bukan teks', async () => {
  const { asked } = await plan([
    combo('applify_c_3', SEMESTER, '', ['5th Semester', '6th Semester', '7th Semester']),
    combo('applify_c_5', FACULTY, '', ['1. Faculty of Business', '7. Faculty of Information Technology']),
  ])
  const sem = asked(SEMESTER)
  assert.ok(sem)
  assert.equal(sem.kind, 'select')
  assert.deepEqual(sem.options, ['5th Semester', '6th Semester', '7th Semester'])
  assert.equal(sem.reason, undefined)
  const fac = asked(FACULTY)
  assert.ok(fac)
  assert.equal(fac.kind, 'select')
  assert.deepEqual(fac.options, ['1. Faculty of Business', '7. Faculty of Information Technology'])
})

test('UAT-036: kolom cari kosong tanpa daftar (City) tetap ditanyakan sebagai teks bebas', async () => {
  const { asked } = await plan([combo('applify_c_9', 'City', '')])
  const q = asked('City')
  assert.ok(q)
  assert.equal(q.kind, 'text')
  assert.equal(q.reason, 'free_text')
})

test('UAT-036: select berisi pilihan tetapi bertanda galat di halaman tetap ditanyakan (pilihan itu ditolak situs)', async () => {
  const { asked } = await plan([combo('applify_c_5', FACULTY, '7. Faculty of Information Technology', [], { errorText: 'This field is required' })])
  assert.ok(asked(FACULTY))
})

test('UAT-036: dropdown biasa (bukan combobox pencarian) yang berisi nilai tidak terpengaruh aturan ini', async () => {
  const { asked } = await plan([
    {
      controlId: 'applify_c_7',
      kind: 'select',
      label: 'Preferred office',
      groupLabel: '',
      name: '',
      placeholder: '',
      inputType: 'text',
      required: true,
      options: ['Jakarta', 'Singapore'],
      currentValue: 'Jakarta',
    },
  ])
  assert.ok(asked('Preferred office'), 'perilaku lama: dropdown biasa tanpa jawaban tetap ditanyakan')
})
