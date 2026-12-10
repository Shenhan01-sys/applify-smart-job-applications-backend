// Berkas tes ini menguji: services/extension-planner.js. Isinya 5 skenario uji memakai node:test (padanan PHPUnit atau Pest di Laravel).
// Cara kerja: database Supabase dipalsukan di memori; model AI dipalsukan (stub).
// Jalankan: npx tsx --test tests/extension-planner-radio-question.test.ts
// Mock berarti objek pengganti agar tes tidak memanggil layanan sungguhan (padanan Http::fake atau Queue::fake di Laravel).
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { ExtensionPlanner, invalidatePlannerContextCache, questionKey } from '../services/extension-planner.js'  // Impor ExtensionPlanner, invalidatePlannerContextCache, questionKey dari ../services/extension-planner.js
import { makeExtensionTestDb, USER_ID } from './extension-test-db.js'  // Impor makeExtensionTestDb, USER_ID dari ./extension-test-db.js

// Radio Ya/Tidak salah pilih di Workable (UAT 30 November 2026, fundingsocieties/14F1004F9F): "Are you a friend or family of a
// current employee of the company?" dijawab "No" di kartu, tetapi halaman berakhir "Yes".
//
// Penyebab: markup Workable membungkus `<input type=radio>` di dalam `<div role=radio>`. Ekstensi lama melaporkan SATU pertanyaan
// sebagai DUA grup: pembungkus ARIA (judul benar, pilihan "<pertanyaan> No") dan input asli yang judulnya teks cadangan SVG
// "SVGs not supported by this browser.". Semua pertanyaan punya grup kedua berjudul sama, sehingga satu jawaban tersimpan
// ("SVGs not supported by this browser.Yes", jawaban persetujuan privasi) mengisi Yes ke input asli SEMUA pertanyaan.

const Q_FRIEND = 'Are you a friend or family of a current employee of the company?'  // Konstanta data uji Q_FRIEND
const Q_DIRECTOR = 'Do you current hold any directorships or running any side businesses?'  // Konstanta data uji Q_DIRECTOR
const Q_VISA = 'Will you now or in the future require sponsorship for employment visa status to work in the country?'  // Konstanta data uji Q_VISA
const SVG = 'SVGs not supported by this browser.'  // Konstanta data uji SVG
const PAGE = 'https://apply.workable.com/fundingsocieties/j/14F1004F9F/apply/'  // Konstanta data uji PAGE

const row = (label: string, answer: string) => ({  // Pembantu tes: fungsi row
  user_id: USER_ID,  // Field user_id pada data uji
  question_key: questionKey(label),  // Field question_key pada data uji
  question_label: label,  // Field question_label pada data uji
  answer,
  updated_at: '2026-11-30T15:27:27.712Z',  // Field updated_at pada data uji
})

async function plan(saved: ReturnType<typeof row>[], rawControls: Record<string, unknown>[], aiActions: unknown[] = []) {  // Pembantu tes: fungsi plan
  invalidatePlannerContextCache()
  const planner = new ExtensionPlanner(async () => ({ model: 'm', text: JSON.stringify({ actions: aiActions }) }))  // Planner dengan pemanggil model AI palsu (stub)
  return planner.planForm({
    db: makeExtensionTestDb({
      jobs: [{ id: 'job-1', title: 'Data Intern', company: 'Funding Societies', description: '', location: 'Remote' }],  // Field jobs pada data uji
      profiles: [{ id: USER_ID, full_name: 'Budi Santoso', skills: [] }],  // Field profiles pada data uji
      user_form_answers: saved,  // Field user_form_answers pada data uji
    }).db,
    userId: USER_ID,  // Field userId pada data uji
    jobId: 'job-1',  // Field jobId pada data uji
    pageUrl: PAGE,  // Field pageUrl pada data uji
    rawControls,
  })
}

const radio = (controlId: string, groupLabel: string, options: string[]) => ({ controlId, kind: 'radio', label: '', groupLabel, required: true, options })  // Pembantu tes: fungsi radio
const actionFor = (res: { actions: any[] }, controlId: string) => res.actions.find((a) => a.controlId === controlId)  // Pembantu tes: fungsi actionFor

// Skenario uji: radio: jawaban tersimpan "<pertanyaan> <pilihan>" memilih pilihan berlabel polos Yes/No
test('radio: jawaban tersimpan "<pertanyaan> <pilihan>" memilih pilihan berlabel polos Yes/No', async () => {
  const { actions } = await plan(  // Jalankan planner dengan kontrol formulir uji
    [row(Q_FRIEND, `${Q_FRIEND} No`), row(Q_DIRECTOR, `${Q_DIRECTOR} YES`), row(Q_VISA, `${Q_VISA} NO`)],  // Jawaban tersimpan untuk tiga pertanyaan radio
    [radio('a', Q_FRIEND, ['Yes', 'No']), radio('b', Q_DIRECTOR, ['YES', 'NO']), radio('c', Q_VISA, ['Yes', 'No'])]  // Tiga kontrol radio dengan pilihan Yes dan No
  )
  assert.deepEqual(  // Hasil aksi harus memilih pilihan sesuai jawaban tersimpan
    actions.map((a) => [a.controlId, a.value, a.source]),
    [
      ['a', 'No', 'saved'],
      ['b', 'YES', 'saved'],
      ['c', 'No', 'saved'],
    ]
  )
})

// Skenario uji: radio: pilihan yang memuat pertanyaan ("<pertanyaan> No", juga tanpa spasi) tetap menghasilkan salinan persis pilihan itu
test('radio: pilihan yang memuat pertanyaan ("<pertanyaan> No", juga tanpa spasi) tetap menghasilkan salinan persis pilihan itu', async () => {
  for (const [yes, no] of [  // Dua bentuk pilihan: dengan awalan pertanyaan dan tanpa spasi
    [`${Q_FRIEND} Yes`, `${Q_FRIEND} No`],
    [`${Q_FRIEND}Yes`, `${Q_FRIEND}No`],
  ]) {
    const { actions } = await plan([row(Q_FRIEND, `${Q_FRIEND} No`)], [radio('a', Q_FRIEND, [yes, no])])  // Jalankan planner dengan kontrol formulir uji
    assert.deepEqual(actions.map((a) => a.value), [no])  // Cek: actions.map((a) => a.value) berisi sama persis dengan [no]
  }
})

// Skenario uji: radio: jawaban hanya "No" atau "NO" memilih No, tidak pernah Yes
test('radio: jawaban hanya "No" atau "NO" memilih No, tidak pernah Yes', async () => {
  for (const [answer, options, want] of [  // Kasus jawaban dan daftar pilihan beserta hasil yang diharapkan
    ['No', ['Yes', 'No'], 'No'],
    ['NO', ['YES', 'NO'], 'NO'],
    ['no', [`${Q_FRIEND} Yes`, `${Q_FRIEND} No`], `${Q_FRIEND} No`],
    ['Yes', ['Yes', 'No'], 'Yes'],
    ['Tidak', ['Yes', 'No'], 'No'],
  ] as const) {
    const { actions } = await plan([row(Q_FRIEND, answer)], [radio('a', Q_FRIEND, [...options])])  // Jalankan planner dengan kontrol formulir uji
    assert.deepEqual(actions.map((a) => a.value), [want], `${answer} -> ${options}`)  // Cek: actions.map((a) => a.value) berisi sama persis dengan [want]
  }
})

// Skenario uji: radio: tanpa padanan atau ambigu, kolom dikosongkan dan menjadi pertanyaan (tidak menebak)
test('radio: tanpa padanan atau ambigu, kolom dikosongkan dan menjadi pertanyaan (tidak menebak)', async () => {
  const cases: [string, string[]][] = [
    [`${Q_FRIEND} No`, ['Maybe', 'Perhaps']], // tidak ada pilihan padanan
    [`${Q_FRIEND} No`, ['No', 'No']], // dua pilihan kembar
    [`${Q_FRIEND} No`, [`${Q_FRIEND}: no`, `${Q_FRIEND} - no`]], // kembar setelah awalan dibuang
    [`${Q_VISA} No`, ['Yes', 'No']], // awalan milik pertanyaan lain tidak dibuang
    ['Not sure', ['Yes', 'No']],
  ]
  for (const [answer, options] of cases) {  // Ulangi untuk tiap data uji
    const { actions, pendingQuestions } = await plan([row(Q_FRIEND, answer)], [radio('a', Q_FRIEND, options)])  // Jalankan planner dengan kontrol formulir uji
    assert.deepEqual(actions, [], `${answer} -> ${options}`)  // Cek: actions berisi sama persis dengan []
    assert.ok(pendingQuestions.some((q) => q.label === Q_FRIEND), `${answer} -> ${options}: harus jadi pertanyaan`)  // Cek: pendingQuestions.some((q) => q.label === Q_FRIEND) bernilai benar
  }
})

// Skenario uji: Workable (ekstensi lama): grup kedua berjudul teks cadangan SVG tidak menerima jawaban tersimpan atau tebakan AI
test('Workable (ekstensi lama): grup kedua berjudul teks cadangan SVG tidak menerima jawaban tersimpan atau tebakan AI', async () => {
  const saved = [
    row(Q_FRIEND, `${Q_FRIEND} No`),
    row(Q_VISA, `${Q_VISA} NO`),
    row(SVG, `${SVG}Yes`), // jawaban persetujuan privasi yang tersimpan dengan kunci judul teks cadangan
  ]
  const controls = [
    radio('rg_0', Q_FRIEND, [`${Q_FRIEND} Yes`, `${Q_FRIEND} No`]),
    radio('rg_1', SVG, [`${SVG}Yes`, `${SVG}No`]),
    radio('rg_2', Q_VISA, [`${Q_VISA} YES`, `${Q_VISA} NO`]),
    radio('rg_3', SVG, [`${SVG}YES`, `${SVG}NO`]),
  ]
  const { actions, pendingQuestions } = await plan(saved, controls, [  // Jalankan planner dengan kontrol formulir uji
    { controlId: 'rg_1', value: `${SVG}Yes` },  // Baris data uji
    { controlId: 'rg_3', value: `${SVG}YES` },  // Baris data uji
  ])
  assert.deepEqual(
    actions.map((a) => [a.controlId, a.value]),
    [
      ['rg_0', `${Q_FRIEND} No`],
      ['rg_2', `${Q_VISA} NO`],
    ]
  )
  assert.equal(actionFor({ actions }, 'rg_1'), undefined)  // Cek: actionFor({ actions }, 'rg_1') sama dengan undefined
  assert.equal(actionFor({ actions }, 'rg_3'), undefined)  // Cek: actionFor({ actions }, 'rg_3') sama dengan undefined
  assert.ok(pendingQuestions.some((q) => q.label === SVG), 'grup teks cadangan tetap pertanyaan, bukan diisi')  // Cek: pendingQuestions.some((q) => q.label === SVG) bernilai benar (grup teks cadangan tetap pertanyaan, bukan diisi)
})
