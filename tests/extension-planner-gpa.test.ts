import test from 'node:test'
import assert from 'node:assert/strict'
import { formatGpaText, gpaQuestionOutcome, type GpaFacts } from '../services/degree-facts.js'
import { runPlanner } from './helpers/plannerHarness.ts'

/**
 * IPK/GPA: kolom angka hanya menerima nilainya (3.79), kolom teks "3.79/4.00". Skala kolom yang berbeda tidak
 * dikonversi diam-diam (ditanyakan). IPK gelar yang masih berjalan bukan nilai akhir.
 */

const DONE: GpaFacts = { value: '3.79', scale: 4, ongoing: false }
const ONGOING: GpaFacts = { ...DONE, ongoing: true }

const ask = (over: Partial<Parameters<typeof gpaQuestionOutcome>[0]> & { gpa: GpaFacts | null }) =>
  gpaQuestionOutcome({ kind: 'text', inputType: 'text', label: 'GPA', context: 'GPA', ...over })

test('formatGpaText: skala kecil dua desimal, skala besar apa adanya', () => {
  assert.equal(formatGpaText({ value: '3.79', scale: 4 }), '3.79/4.00')
  assert.equal(formatGpaText({ value: '3.5', scale: 5 }), '3.5/5.00')
  assert.equal(formatGpaText({ value: '85', scale: 100 }), '85/100')
})

test('kolom angka hanya menerima nilainya; kolom teks "3.79/4.00"', () => {
  assert.deepEqual(ask({ gpa: DONE, inputType: 'number' }), { answer: '3.79' })
  assert.deepEqual(ask({ gpa: DONE, inputType: 'text', inputMode: 'decimal' }), { answer: '3.79' })
  assert.deepEqual(ask({ gpa: DONE }), { answer: '3.79/4.00' })
  assert.deepEqual(ask({ gpa: DONE, kind: 'textarea' }), { answer: '3.79/4.00' })
})

test('skala kolom sama atau tidak disebut: dijawab; skala berbeda: ditanyakan, tidak dikonversi', () => {
  assert.deepEqual(ask({ gpa: DONE, inputType: 'number', label: 'GPA (out of 4)', context: 'GPA (out of 4)' }), { answer: '3.79' })
  assert.deepEqual(ask({ gpa: DONE, inputType: 'number', label: 'IPK', context: 'IPK skala 4.00' }), { answer: '3.79' })
  assert.deepEqual(ask({ gpa: DONE, inputType: 'number', label: 'GPA', context: 'GPA 4.0 scale' }), { answer: '3.79' })
  assert.deepEqual(ask({ gpa: DONE, inputType: 'number', label: 'GPA', context: 'GPA 0-4' }), { answer: '3.79' })
  assert.deepEqual(ask({ gpa: DONE, inputType: 'number', label: 'GPA (out of 100)', context: 'GPA (out of 100)' }), { ask: true })
  assert.deepEqual(ask({ gpa: DONE, label: 'GPA /5', context: 'GPA /5' }), { ask: true })
  assert.deepEqual(ask({ gpa: DONE, label: 'IPK', context: 'IPK skala 5' }), { ask: true })
  assert.deepEqual(ask({ gpa: DONE, inputType: 'number', label: 'GPA', context: 'GPA 100' }), { answer: '3.79' }, '"100" tanpa kata skala bukan penyebutan skala')
  assert.deepEqual(ask({ gpa: { value: '85', scale: 100, ongoing: false }, inputType: 'number', context: 'GPA (out of 100)' }), { answer: '85' })
})

test('IPK gelar berjalan: "final" ditanyakan; "current", "sementara", "expected", atau netral dijawab', () => {
  assert.deepEqual(ask({ gpa: ONGOING, label: 'Final GPA', context: 'Final GPA' }), { ask: true })
  assert.deepEqual(ask({ gpa: ONGOING, label: 'IPK akhir', context: 'IPK akhir' }), { ask: true })
  assert.deepEqual(ask({ gpa: ONGOING, label: 'GPA at graduation', context: 'GPA at graduation' }), { ask: true })
  assert.deepEqual(ask({ gpa: ONGOING, label: 'Current GPA', context: 'Current GPA' }), { answer: '3.79/4.00' })
  assert.deepEqual(ask({ gpa: ONGOING, label: 'IPK sementara', context: 'IPK sementara' }), { answer: '3.79/4.00' })
  assert.deepEqual(ask({ gpa: ONGOING, label: 'GPA', context: 'GPA' }), { answer: '3.79/4.00' })
  assert.deepEqual(
    ask({ gpa: ONGOING, kind: 'textarea', label: "What was your bachelor's university degree result, or expected result if you have not yet graduated?" }),
    { answer: '3.79/4.00' }
  )
  assert.deepEqual(ask({ gpa: ONGOING, label: 'Final GPA or expected GPA', context: 'Final GPA or expected GPA' }), { answer: '3.79/4.00' })
  // Gelar selesai: "final" boleh.
  assert.deepEqual(ask({ gpa: DONE, label: 'Final GPA', context: 'Final GPA' }), { answer: '3.79/4.00' })
})

test('tanpa IPK di profil ditanyakan; IPK SMA dan kolom non-teks bukan urusan ini', () => {
  assert.deepEqual(ask({ gpa: null }), { ask: true })
  assert.equal(ask({ gpa: DONE, label: 'High school GPA', context: 'High school GPA' }), null)
  assert.equal(ask({ gpa: DONE, label: 'Favorite color', context: 'Favorite color' }), null)
  assert.equal(ask({ gpa: DONE, kind: 'select' }), null)
})

// ---- lewat planner ------------------------------------------------------------------------------------------------

const EDU = (over: Record<string, unknown> = {}) => ({
  institution: 'Universitas A',
  degree: 'S1 Sistem Informasi',
  start_year: 2023,
  end_year: 2027,
  is_current: true,
  gpa: 3.79,
  max_gpa: 4,
  ...over,
})

test('planner: kolom angka dapat 3.79, kolom teks 3.79/4.00, kolom skala 100 dan "Final GPA" menjadi pertanyaan', async () => {
  const { byId, asked } = await runPlanner({
    education: [EDU()],
    controls: [
      { controlId: 'num', kind: 'text', inputType: 'number', label: 'GPA', required: true },
      { controlId: 'txt', kind: 'text', label: 'IPK', required: true },
      { controlId: 'area', kind: 'textarea', label: "What was your bachelor's university degree result, or expected result if you have not yet graduated?", required: true },
      { controlId: 'h100', kind: 'text', inputType: 'number', label: 'GPA (out of 100)', required: true },
      { controlId: 'fin', kind: 'text', label: 'Final GPA', required: true },
    ],
    // Model yang mencoba menjawab kolom yang sengaja ditahan tidak didengar.
    ai: { actions: [{ controlId: 'h100', value: '{{gpa}}' }, { controlId: 'fin', value: '{{gpa}}' }] },
  })
  assert.equal(byId.num.value, '3.79')
  assert.equal(byId.txt.value, '3.79/4.00')
  assert.equal(byId.area.value, '3.79/4.00')
  assert.equal(byId.h100, undefined)
  assert.equal(byId.fin, undefined)
  assert.ok(asked.includes('GPA (out of 100)') && asked.includes('Final GPA'), JSON.stringify(asked))
})

test('planner: tanpa IPK tersimpan, kolom IPK menjadi pertanyaan dan model tidak boleh mengarang', async () => {
  const { byId, asked } = await runPlanner({
    education: [EDU({ gpa: null })],
    controls: [{ controlId: 'g', kind: 'text', label: 'GPA', required: true }],
    ai: { actions: [{ controlId: 'g', value: '3.9/4.00' }] },
  })
  assert.equal(byId.g, undefined)
  assert.deepEqual(asked, ['GPA'])
})

test('planner: skala tersimpan 5 dan kolom menyebut /5 dijawab; /4 ditanyakan', async () => {
  const { byId, asked } = await runPlanner({
    education: [EDU({ gpa: 4.5, max_gpa: 5, is_current: false })],
    controls: [
      { controlId: 'ok', kind: 'text', inputType: 'number', label: 'GPA (out of 5)', required: true },
      { controlId: 'no', kind: 'text', inputType: 'number', label: 'GPA (out of 4)', required: true },
    ],
  })
  assert.equal(byId.ok.value, '4.5')
  assert.equal(byId.no, undefined)
  assert.deepEqual(asked, ['GPA (out of 4)'])
})

// ---- UAT-018: IPK dua kolom (nilai / skala), data asli Dealls BCA Digital 3 Des 2026 ----------------------------------

const QUESTION = 'What is your latest GPA/IPK?'
const VALUE_CTL = {
  controlId: 'gv',
  kind: 'text',
  inputType: 'text',
  label: QUESTION,
  placeholder: '3.90',
  elementId: 'preScreeningQuestions_1_answer_value',
  required: true,
}
const SCALE_CTL = {
  controlId: 'gm',
  kind: 'text',
  inputType: 'text',
  label: QUESTION,
  placeholder: '4.00',
  elementId: 'preScreeningQuestions_1_answer_max',
  required: true,
}
const ESSAY_CTL = { controlId: 'essay', kind: 'textarea', label: 'Why do you want to join us?', required: true }
const modelSawControl = (requests: unknown[], id: string) => requests.some((r) => JSON.stringify(r).includes(`"controlId":"${id}"`) || JSON.stringify(r).includes(`\\"controlId\\":\\"${id}\\"`))

test('UAT-018 planner: IPK dua kolom Dealls: nilai "3.79", skala "4.00", fakta, tidak dikirim ke model', async () => {
  const { byId, asked, requests } = await runPlanner({
    education: [EDU()],
    controls: [VALUE_CTL, SCALE_CTL, ESSAY_CTL],
    // Model yang mencoba mengisi kedua kolom IPK tidak didengar.
    ai: { actions: [{ controlId: 'gv', value: '3.79/4.00' }, { controlId: 'gm', value: '3.79/4.00' }, { controlId: 'essay', value: 'Saya tertarik pada peran ini.' }] },
  })
  assert.equal(byId.gv.value, '3.79')
  assert.equal(byId.gm.value, '4.00')
  assert.equal(byId.gv.source, 'fact')
  assert.equal(byId.gm.source, 'fact')
  assert.deepEqual(asked, [])
  assert.ok(requests.length > 0 && modelSawControl(requests, 'essay'), 'model tetap dipanggil untuk esai (uji ini bermakna)')
  assert.ok(!modelSawControl(requests, 'gv') && !modelSawControl(requests, 'gm'), 'kolom IPK tidak boleh dikirim ke model')
})

test('UAT-018 planner: jawaban tersimpan "3.79" dari kartu tidak masuk ke kolom skala; kedua kolom dari tabel education', async () => {
  // Kartu BCA (3 Des 2026) meminta "What is your latest GPA/IPK?" lalu menyimpan jawaban per label. Dua kolom berlabel sama.
  const { byId } = await runPlanner({
    education: [EDU()],
    controls: [VALUE_CTL, SCALE_CTL],
    answers: [{ question_key: 'what is your latest gpa ipk', question_label: QUESTION, answer: '3.79' }],
  })
  assert.equal(byId.gv.value, '3.79')
  assert.equal(byId.gm.value, '4.00')
})

test('UAT-018 planner: urutan terbalik, penanda skala dari name, dan skala tersimpan 5 menjadi "5.00"', async () => {
  const { byId } = await runPlanner({
    education: [EDU({ gpa: 4.5, max_gpa: 5, is_current: false })],
    controls: [
      { controlId: 'gm', kind: 'text', inputType: 'text', label: QUESTION, name: 'gpa_scale', placeholder: '', required: true },
      { controlId: 'gv', kind: 'text', inputType: 'text', label: QUESTION, name: 'gpa_value', placeholder: '', required: true },
    ],
  })
  assert.equal(byId.gv.value, '4.5')
  assert.equal(byId.gm.value, '5.00')
})

test('UAT-018 planner: tanpa id/name, placeholder skala umum (4.00) dengan kolom saudara bernilai IPK menandai kolom skala', async () => {
  const { byId } = await runPlanner({
    education: [EDU()],
    controls: [
      { controlId: 'gv', kind: 'text', inputType: 'text', label: QUESTION, placeholder: '3.90', required: true },
      { controlId: 'gm', kind: 'text', inputType: 'text', label: QUESTION, placeholder: '4.00', required: true },
    ],
  })
  assert.equal(byId.gv.value, '3.79')
  assert.equal(byId.gm.value, '4.00')
})

test('UAT-018 planner: dua kolom IPK tanpa tanda skala tidak dipecah (perilaku lama); kolom tunggal tetap "3.79/4.00"', async () => {
  const two = await runPlanner({
    education: [EDU()],
    controls: [
      { controlId: 'a', kind: 'text', inputType: 'text', label: QUESTION, placeholder: '3.90', required: true },
      { controlId: 'b', kind: 'text', inputType: 'text', label: QUESTION, placeholder: '3.50', required: true },
    ],
  })
  assert.equal(two.byId.a.value, '3.79/4.00')
  assert.equal(two.byId.b.value, '3.79/4.00')
  // Kolom tunggal berplaceholder "4.00" bukan kolom skala: tidak ada saudara dengan label sama.
  const single = await runPlanner({
    education: [EDU()],
    controls: [{ controlId: 's', kind: 'text', inputType: 'text', label: QUESTION, placeholder: '4.00', required: true }],
  })
  assert.equal(single.byId.s.value, '3.79/4.00')
})

test('UAT-018 planner: IPK berjalan dengan label "Final GPA" tetap ditanyakan untuk kedua kolom, model tidak mengisi', async () => {
  const { byId, asked } = await runPlanner({
    education: [EDU()],
    controls: [
      { ...VALUE_CTL, label: 'Final GPA' },
      { ...SCALE_CTL, label: 'Final GPA' },
    ],
    ai: { actions: [{ controlId: 'gv', value: '3.79' }, { controlId: 'gm', value: '4.00' }] },
  })
  assert.equal(byId.gv, undefined)
  assert.equal(byId.gm, undefined)
  assert.ok(asked.includes('Final GPA'), JSON.stringify(asked))
})
