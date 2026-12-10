// Berkas tes ini menguji: services/extension-planner.js. Isinya 5 skenario uji memakai node:test (padanan PHPUnit atau Pest di Laravel).
// Cara kerja: database Supabase dipalsukan di memori; model AI dipalsukan (stub).
// Jalankan dengan npx tsx --test pada berkas tes ini.
// Mock berarti objek pengganti agar tes tidak memanggil layanan sungguhan (padanan Http::fake atau Queue::fake di Laravel).
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { ExtensionPlanner, invalidatePlannerContextCache } from '../services/extension-planner.js'  // Impor ExtensionPlanner, invalidatePlannerContextCache dari ../services/extension-planner.js
import { makeExtensionTestDb, USER_ID } from './extension-test-db.js'  // Impor makeExtensionTestDb, USER_ID dari ./extension-test-db.js

// UAT-036 (SmartRecruiters oneclick-ui, Grab "Intern [GIP] - Tech Engineering", 3 Des 2026 07:56 UTC, ekstensi 0.1.33): putaran kedua di tab
// yang sama. GPA dan Faculty sudah terpilih di halaman (putaran pertama), jadi ekstensi tidak mengintipnya lagi (hanya select kosong yang
// diintip) dan perencana menerimanya tanpa daftar pilihan tetapi `searchable`. Sebelumnya perencana memperlakukan select seperti itu sebagai
// kolom cari bebas dan menanyakan Faculty sebagai `text` dengan alasan `free_text` walau kolomnya sudah terisi, sehingga kartu meminta
// Hans mengetik Faculty. Kontrol di bawah adalah bentuk keluaran pembaca formulir ekstensi (extension/tests/smartRecruitersScreeningUat036.test.ts).
// Yang dikunci: combobox wajib yang sudah menampilkan pilihan dan tidak bertanda galat tidak ditanyakan; kolom yang benar-benar kosong tetap
// ditanyakan (dengan pilihannya bila diketahui); kolom cari tanpa daftar yang kosong tetap `free_text` (City); galat di halaman membuka lagi.

const PAGE = 'https://jobs.smartrecruiters.com/oneclick-ui/company/Grab/publication/84dad92f-b1c1-42dc-9815-b8543b337a77/screening'  // Konstanta data uji PAGE
const SEMESTER = 'Which semester are you currently in?'  // Konstanta data uji SEMESTER
const GPA = 'What is your latest GPA?'  // Konstanta data uji GPA
const FACULTY = 'What is your Faculty?'  // Konstanta data uji FACULTY

const combo = (controlId: string, label: string, currentValue: string, options: string[] = [], extra: Record<string, unknown> = {}) => ({  // Pembantu tes: fungsi combo
  controlId,
  kind: 'select',  // Field kind pada data uji
  label,
  groupLabel: '',  // Field groupLabel pada data uji
  name: '',  // Field name pada data uji
  placeholder: '',  // Field placeholder pada data uji
  inputType: 'text',  // Field inputType pada data uji
  required: true,  // Field required pada data uji
  options,
  currentValue,
  role: 'combobox',  // Field role pada data uji
  expanded: false,  // Field expanded pada data uji
  searchable: true,  // Field searchable pada data uji
  ...extra,
})

async function plan(rawControls: unknown[]) {  // Pembantu tes: fungsi plan
  invalidatePlannerContextCache()
  const planner = new ExtensionPlanner(async () => ({ model: 'm', text: JSON.stringify({ actions: [] }) }))  // Planner dengan pemanggil model AI palsu (stub)
  const res = await planner.planForm({  // Minta rencana pengisian formulir
    db: makeExtensionTestDb({
      jobs: [{ id: 'job-grab', title: 'Intern [GIP] - Tech Engineering', company: 'Grab', description: '', location: 'Jakarta' }],  // Field jobs pada data uji
      profiles: [{ id: USER_ID, full_name: 'Hans Gunawan', skills: [] }],  // Field profiles pada data uji
    }).db,
    userId: USER_ID,
    jobId: 'job-grab',
    pageUrl: PAGE,
    rawControls,
  })
  const asked = (label: string) => res.pendingQuestions.find((q: any) => q.label === label)  // Pembantu tes: fungsi asked
  return { res, asked }
}

// Skenario uji: select wajib yang sudah menampilkan pilihan (tanpa daftar pilihan, searchable) tidak ditanyakan sebagai teks bebas
test('UAT-036: select wajib yang sudah menampilkan pilihan (tanpa daftar pilihan, searchable) tidak ditanyakan sebagai teks bebas', async () => {
  const { res, asked } = await plan([  // Jalankan planner dengan kontrol formulir uji
    combo('applify_c_3', SEMESTER, '', ['5th Semester', '6th Semester', '7th Semester']),
    combo('applify_c_4', GPA, 'Above or equal to 3.25'),
    combo('applify_c_5', FACULTY, '7. Faculty of Information Technology'),
  ])
  assert.equal(asked(FACULTY), undefined, JSON.stringify(res.pendingQuestions))  // Cek: asked(FACULTY) sama dengan undefined
  assert.equal(asked(GPA), undefined, JSON.stringify(res.pendingQuestions))  // Cek: asked(GPA) sama dengan undefined
  assert.ok(!res.pendingQuestions.some((q: any) => q.reason === 'free_text'), JSON.stringify(res.pendingQuestions))  // Cek: res.pendingQuestions.some((q: any) => q.reason === 'free_text') bernilai salah
})

// Skenario uji: select yang benar-benar kosong dan punya daftar pilihan ditanyakan sebagai select dengan pilihannya, bukan teks
test('UAT-036: select yang benar-benar kosong dan punya daftar pilihan ditanyakan sebagai select dengan pilihannya, bukan teks', async () => {
  const { asked } = await plan([  // Jalankan planner dengan kontrol formulir uji
    combo('applify_c_3', SEMESTER, '', ['5th Semester', '6th Semester', '7th Semester']),
    combo('applify_c_5', FACULTY, '', ['1. Faculty of Business', '7. Faculty of Information Technology']),
  ])
  const sem = asked(SEMESTER)  // Panggil asked
  assert.ok(sem)  // Cek: sem bernilai benar
  assert.equal(sem.kind, 'select')  // Cek: sem.kind sama dengan 'select'
  assert.deepEqual(sem.options, ['5th Semester', '6th Semester', '7th Semester'])  // Cek: sem.options berisi sama persis dengan ['5th Semester', '6th Semester', '7th Semester']
  assert.equal(sem.reason, undefined)  // Cek: sem.reason sama dengan undefined
  const fac = asked(FACULTY)  // Panggil asked
  assert.ok(fac)  // Cek: fac bernilai benar
  assert.equal(fac.kind, 'select')  // Cek: fac.kind sama dengan 'select'
  assert.deepEqual(fac.options, ['1. Faculty of Business', '7. Faculty of Information Technology'])
})

// Skenario uji: kolom cari kosong tanpa daftar (City) tetap ditanyakan sebagai teks bebas
test('UAT-036: kolom cari kosong tanpa daftar (City) tetap ditanyakan sebagai teks bebas', async () => {
  const { asked } = await plan([combo('applify_c_9', 'City', '')])  // Jalankan planner dengan kontrol formulir uji
  const q = asked('City')  // Panggil asked
  assert.ok(q)  // Cek: q bernilai benar
  assert.equal(q.kind, 'text')  // Cek: q.kind sama dengan 'text'
  assert.equal(q.reason, 'free_text')  // Cek: q.reason sama dengan 'free_text'
})

// Skenario uji: select berisi pilihan tetapi bertanda galat di halaman tetap ditanyakan (pilihan itu ditolak situs)
test('UAT-036: select berisi pilihan tetapi bertanda galat di halaman tetap ditanyakan (pilihan itu ditolak situs)', async () => {
  const { asked } = await plan([combo('applify_c_5', FACULTY, '7. Faculty of Information Technology', [], { errorText: 'This field is required' })])  // Jalankan planner dengan kontrol formulir uji
  assert.ok(asked(FACULTY))  // Cek: asked(FACULTY) bernilai benar
})

// Skenario uji: dropdown biasa (bukan combobox pencarian) yang berisi nilai tidak terpengaruh aturan ini
test('UAT-036: dropdown biasa (bukan combobox pencarian) yang berisi nilai tidak terpengaruh aturan ini', async () => {
  const { asked } = await plan([  // Jalankan planner dengan kontrol formulir uji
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
  assert.ok(asked('Preferred office'), 'perilaku lama: dropdown biasa tanpa jawaban tetap ditanyakan')  // Cek: asked('Preferred office') bernilai benar (perilaku lama: dropdown biasa tanpa jawaban tetap ditanyakan)
})
