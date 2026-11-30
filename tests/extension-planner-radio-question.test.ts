import test from 'node:test'
import assert from 'node:assert/strict'
import { ExtensionPlanner, invalidatePlannerContextCache, questionKey } from '../services/extension-planner.js'
import { makeExtensionTestDb, USER_ID } from './extension-test-db.js'

// Radio Ya/Tidak salah pilih di Workable (UAT 30 November 2026, fundingsocieties/14F1004F9F): "Are you a friend or family of a
// current employee of the company?" dijawab "No" di kartu, tetapi halaman berakhir "Yes".
//
// Penyebab: markup Workable membungkus `<input type=radio>` di dalam `<div role=radio>`. Ekstensi lama melaporkan SATU pertanyaan
// sebagai DUA grup: pembungkus ARIA (judul benar, pilihan "<pertanyaan> No") dan input asli yang judulnya teks cadangan SVG
// "SVGs not supported by this browser.". Semua pertanyaan punya grup kedua berjudul sama, sehingga satu jawaban tersimpan
// ("SVGs not supported by this browser.Yes", jawaban persetujuan privasi) mengisi Yes ke input asli SEMUA pertanyaan.

const Q_FRIEND = 'Are you a friend or family of a current employee of the company?'
const Q_DIRECTOR = 'Do you current hold any directorships or running any side businesses?'
const Q_VISA = 'Will you now or in the future require sponsorship for employment visa status to work in the country?'
const SVG = 'SVGs not supported by this browser.'
const PAGE = 'https://apply.workable.com/fundingsocieties/j/14F1004F9F/apply/'

const row = (label: string, answer: string) => ({
  user_id: USER_ID,
  question_key: questionKey(label),
  question_label: label,
  answer,
  updated_at: '2026-11-30T15:27:27.712Z',
})

async function plan(saved: ReturnType<typeof row>[], rawControls: Record<string, unknown>[], aiActions: unknown[] = []) {
  invalidatePlannerContextCache()
  const planner = new ExtensionPlanner(async () => ({ model: 'm', text: JSON.stringify({ actions: aiActions }) }))
  return planner.planForm({
    db: makeExtensionTestDb({
      jobs: [{ id: 'job-1', title: 'Data Intern', company: 'Funding Societies', description: '', location: 'Remote' }],
      profiles: [{ id: USER_ID, full_name: 'Budi Santoso', skills: [] }],
      user_form_answers: saved,
    }).db,
    userId: USER_ID,
    jobId: 'job-1',
    pageUrl: PAGE,
    rawControls,
  })
}

const radio = (controlId: string, groupLabel: string, options: string[]) => ({ controlId, kind: 'radio', label: '', groupLabel, required: true, options })
const actionFor = (res: { actions: any[] }, controlId: string) => res.actions.find((a) => a.controlId === controlId)

test('radio: jawaban tersimpan "<pertanyaan> <pilihan>" memilih pilihan berlabel polos Yes/No', async () => {
  const { actions } = await plan(
    [row(Q_FRIEND, `${Q_FRIEND} No`), row(Q_DIRECTOR, `${Q_DIRECTOR} YES`), row(Q_VISA, `${Q_VISA} NO`)],
    [radio('a', Q_FRIEND, ['Yes', 'No']), radio('b', Q_DIRECTOR, ['YES', 'NO']), radio('c', Q_VISA, ['Yes', 'No'])]
  )
  assert.deepEqual(
    actions.map((a) => [a.controlId, a.value, a.source]),
    [
      ['a', 'No', 'saved'],
      ['b', 'YES', 'saved'],
      ['c', 'No', 'saved'],
    ]
  )
})

test('radio: pilihan yang memuat pertanyaan ("<pertanyaan> No", juga tanpa spasi) tetap menghasilkan salinan persis pilihan itu', async () => {
  for (const [yes, no] of [
    [`${Q_FRIEND} Yes`, `${Q_FRIEND} No`],
    [`${Q_FRIEND}Yes`, `${Q_FRIEND}No`],
  ]) {
    const { actions } = await plan([row(Q_FRIEND, `${Q_FRIEND} No`)], [radio('a', Q_FRIEND, [yes, no])])
    assert.deepEqual(actions.map((a) => a.value), [no])
  }
})

test('radio: jawaban hanya "No" atau "NO" memilih No, tidak pernah Yes', async () => {
  for (const [answer, options, want] of [
    ['No', ['Yes', 'No'], 'No'],
    ['NO', ['YES', 'NO'], 'NO'],
    ['no', [`${Q_FRIEND} Yes`, `${Q_FRIEND} No`], `${Q_FRIEND} No`],
    ['Yes', ['Yes', 'No'], 'Yes'],
    ['Tidak', ['Yes', 'No'], 'No'],
  ] as const) {
    const { actions } = await plan([row(Q_FRIEND, answer)], [radio('a', Q_FRIEND, [...options])])
    assert.deepEqual(actions.map((a) => a.value), [want], `${answer} -> ${options}`)
  }
})

test('radio: tanpa padanan atau ambigu, kolom dikosongkan dan menjadi pertanyaan (tidak menebak)', async () => {
  const cases: [string, string[]][] = [
    [`${Q_FRIEND} No`, ['Maybe', 'Perhaps']], // tidak ada pilihan padanan
    [`${Q_FRIEND} No`, ['No', 'No']], // dua pilihan kembar
    [`${Q_FRIEND} No`, [`${Q_FRIEND}: no`, `${Q_FRIEND} - no`]], // kembar setelah awalan dibuang
    [`${Q_VISA} No`, ['Yes', 'No']], // awalan milik pertanyaan lain tidak dibuang
    ['Not sure', ['Yes', 'No']],
  ]
  for (const [answer, options] of cases) {
    const { actions, pendingQuestions } = await plan([row(Q_FRIEND, answer)], [radio('a', Q_FRIEND, options)])
    assert.deepEqual(actions, [], `${answer} -> ${options}`)
    assert.ok(pendingQuestions.some((q) => q.label === Q_FRIEND), `${answer} -> ${options}: harus jadi pertanyaan`)
  }
})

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
  const { actions, pendingQuestions } = await plan(saved, controls, [
    { controlId: 'rg_1', value: `${SVG}Yes` },
    { controlId: 'rg_3', value: `${SVG}YES` },
  ])
  assert.deepEqual(
    actions.map((a) => [a.controlId, a.value]),
    [
      ['rg_0', `${Q_FRIEND} No`],
      ['rg_2', `${Q_VISA} NO`],
    ]
  )
  assert.equal(actionFor({ actions }, 'rg_1'), undefined)
  assert.equal(actionFor({ actions }, 'rg_3'), undefined)
  assert.ok(pendingQuestions.some((q) => q.label === SVG), 'grup teks cadangan tetap pertanyaan, bukan diisi')
})
