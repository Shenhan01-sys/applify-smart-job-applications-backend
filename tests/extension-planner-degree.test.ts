import test from 'node:test'
import assert from 'node:assert/strict'
import { degreeLevel, degreeOptionFor, degreeQuestionOutcome, highestCompletedEducation } from '../services/degree-facts.js'
import { runPlanner } from './helpers/plannerHarness.ts'

/**
 * Pertanyaan pendidikan: gelar yang masih berjalan tidak dianggap selesai; D4 setara sarjana (terapan), bukan associate.
 */

const SCHOOL = { institution: 'SMA Negeri 1', degree: 'SMA', start_year: 2019, end_year: 2022, is_current: false }
const D4_ONGOING = { institution: 'Politeknik Negeri X', degree: 'D4 Teknik Informatika', start_year: 2023, end_year: 2027, is_current: true }
const S1_DONE = { institution: 'Universitas A', degree: 'S1 Sistem Informasi', start_year: 2018, end_year: 2022, is_current: false }

const outcome = (label: string, rows: any[], options: string[] = ['Yes', 'No'], kind = 'select') => degreeQuestionOutcome({ kind, label, options, rows })

test('degreeLevel: D4 setara sarjana terapan, D3 diploma, jenjang lain dikenali, teks asing null', () => {
  assert.equal(degreeLevel('D4 Teknik Informatika'), 'applied_bachelor')
  assert.equal(degreeLevel('Sarjana Terapan'), 'applied_bachelor')
  assert.equal(degreeLevel('Diploma IV'), 'applied_bachelor')
  assert.equal(degreeLevel('D3'), 'associate')
  assert.equal(degreeLevel('B.Sc.'), 'bachelor')
  assert.equal(degreeLevel('S1 Sistem Informasi'), 'bachelor')
  assert.equal(degreeLevel('M.Sc.'), 'master')
  assert.equal(degreeLevel('S3'), 'doctor')
  assert.equal(degreeLevel('High School Diploma'), 'high_school')
  assert.equal(degreeLevel('Kursus bahasa'), null)
  assert.equal(degreeLevel(null), null)
})

test('degreeOptionFor: D4 menjadi Bachelor\'s (terapan bila ada), D3 menjadi Associate, tidak pernah D4 -> Associate', () => {
  const basic = ["Associate's Degree", "Bachelor's Degree", "Master's Degree", 'High School']
  assert.equal(degreeOptionFor('D4 Teknik Informatika', basic), "Bachelor's Degree")
  assert.equal(degreeOptionFor('D4', basic), "Bachelor's Degree")
  assert.equal(degreeOptionFor('D3', basic), "Associate's Degree")
  assert.equal(degreeOptionFor('Diploma 3 Akuntansi', basic), "Associate's Degree")
  assert.equal(degreeOptionFor('B.Sc.', basic), "Bachelor's Degree")
  assert.equal(degreeOptionFor('SMA', basic), 'High School')
  const withApplied = ["Associate's Degree", "Bachelor's Degree", "Bachelor's Degree (Applied)"]
  assert.equal(degreeOptionFor('D4 Teknik Informatika', withApplied), "Bachelor's Degree (Applied)")
  assert.equal(degreeOptionFor('B.Sc.', withApplied), "Bachelor's Degree")
  // Hanya Associate dan Master tersedia: D4 tidak dipaksa masuk Associate.
  assert.equal(degreeOptionFor('D4', ["Associate's Degree", "Master's Degree"]), null)
  assert.equal(degreeOptionFor('Kursus bahasa', basic), null)
  assert.equal(degreeOptionFor('S1', []), null)
})

test('highestCompletedEducation: gelar berjalan tidak dihitung; jenjang tertinggi yang selesai menang', () => {
  assert.equal(highestCompletedEducation([D4_ONGOING, SCHOOL])?.institution, 'SMA Negeri 1')
  assert.equal(highestCompletedEducation([D4_ONGOING, S1_DONE, SCHOOL])?.institution, 'Universitas A')
  assert.equal(highestCompletedEducation([D4_ONGOING]), null)
  assert.equal(highestCompletedEducation(null), null)
})

test('"highest education completed": pilihan dari gelar selesai terakhir, bukan D4 yang berjalan; tanpa data ditanyakan', () => {
  const options = ['High School', "Associate's Degree", "Bachelor's Degree", "Master's Degree"]
  assert.deepEqual(outcome('What is the highest level of education you have completed?', [D4_ONGOING, SCHOOL], options), { answer: 'High School' })
  assert.deepEqual(outcome('Highest degree obtained', [D4_ONGOING, S1_DONE, SCHOOL], options), { answer: "Bachelor's Degree" })
  assert.deepEqual(outcome('Pendidikan terakhir', [D4_ONGOING, SCHOOL], options), { answer: 'High School' })
  assert.deepEqual(outcome('What is the highest level of education you have completed?', [D4_ONGOING], options), { ask: true })
  assert.deepEqual(outcome('What is the highest level of education you have completed?', [SCHOOL], ['Some college', 'PhD']), { ask: true })
  assert.deepEqual(outcome('Highest education completed', [S1_DONE], [], 'text'), { answer: 'S1 Sistem Informasi' })
})

// ---- lewat planner ------------------------------------------------------------------------------------------------

const GRAD_LABEL = 'Please confirm that your first university degree (bachelor or undergrad) completed, or is expected to complete, in 2026 or 2027.*'

test('planner: pilihan "Degree" untuk D4 adalah Bachelor\'s, "highest completed" memakai SMA selama D4 berjalan', async () => {
  const { byId } = await runPlanner({
    education: [D4_ONGOING, SCHOOL],
    controls: [
      { controlId: 'deg', kind: 'select', label: 'Degree', options: ["Associate's Degree", "Bachelor's Degree", "Master's Degree"], required: false },
      { controlId: 'high', kind: 'select', label: 'Highest level of education completed', options: ['High School', "Bachelor's Degree"], required: true },
    ],
  })
  assert.equal(byId.deg.value, "Bachelor's Degree")
  assert.equal(byId.high.value, 'High School')
})
