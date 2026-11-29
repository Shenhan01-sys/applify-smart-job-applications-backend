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
