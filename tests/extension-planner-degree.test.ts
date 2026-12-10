// Tes unit dan integrasi untuk pertanyaan gelar pendidikan di ExtensionPlanner (services/extension-planner.ts: parseYearConstraint, degreeLevel, degreeOptionFor, highestCompletedEducation): jawaban Yes atau No dihitung dari baris pendidikan, bukan ditebak model.
// Aturan: gelar yang masih berjalan tidak dihitung selesai, tahun lulus tidak ditebak (ditanyakan bila tidak ada), D4 setara sarjana terapan, dan pilihan dropdown memakai gelar selesai tertinggi. Padanan Laravel: unit test aturan bisnis. Jalankan dengan npx tsx --test pada berkas tes ini.
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import {  // Impor fungsi pendidikan dari planner
  degreeLevel,  // Impor degreeLevel
  degreeOptionFor,  // Impor degreeOptionFor
  degreeQuestionOutcome,  // Impor degreeQuestionOutcome
  highestCompletedEducation,  // Impor highestCompletedEducation
  parseYearConstraint,  // Impor parseYearConstraint
} from '../services/degree-facts.js'  // Sumber impor: ../services/degree-facts.js
import { runPlanner } from './helpers/plannerHarness.ts'  // Impor runPlanner dari ./helpers/plannerHarness.ts

/**
 * Pertanyaan pendidikan: arah (sebelum, sesudah, pada, paling lambat) dan tahun dibaca dari label; gelar yang masih
 * berjalan tidak dianggap selesai; D4 setara sarjana (terapan), bukan associate; tahun lulus tidak ditebak.
 */

const SCHOOL = { institution: 'SMA Negeri 1', degree: 'SMA', start_year: 2019, end_year: 2022, is_current: false }  // Baris SMA selesai
const D4_ONGOING = { institution: 'Politeknik Negeri X', degree: 'D4 Teknik Informatika', start_year: 2023, end_year: 2027, is_current: true }  // D4 yang masih berjalan sampai 2027
const D4_NO_END = { ...D4_ONGOING, end_year: null }  // D4 tanpa tahun lulus
const S1_DONE = { institution: 'Universitas A', degree: 'S1 Sistem Informasi', start_year: 2018, end_year: 2022, is_current: false }  // S1 selesai

const outcome = (label: string, rows: any[], options: string[] = ['Yes', 'No'], kind = 'select') => degreeQuestionOutcome({ kind, label, options, rows })  // Pembantu: hasil keputusan untuk label dan baris pendidikan tertentu

// Tes: parseYearConstraint membaca arah dan tahun dari label
test('parseYearConstraint: arah dan tahun dari label', () => {
  assert.deepEqual(parseYearConstraint('completed before 2027?'), { direction: 'before', years: [2027] })
  assert.deepEqual(parseYearConstraint('expected to graduate after 2026'), { direction: 'after', years: [2026] })
  assert.deepEqual(parseYearConstraint('completed in 2027'), { direction: 'in', years: [2027] })
  assert.deepEqual(parseYearConstraint('completed by 2028'), { direction: 'by', years: [2028] })
  assert.deepEqual(parseYearConstraint('completed no later than 2028'), { direction: 'by', years: [2028] })
  assert.deepEqual(parseYearConstraint('completed in 2026 or 2027'), { direction: 'in', years: [2026, 2027] })
  assert.deepEqual(parseYearConstraint('selesai pada tahun 2025'), { direction: 'in', years: [2025] })
  assert.deepEqual(parseYearConstraint('lulus sebelum 2024'), { direction: 'before', years: [2024] })
  assert.equal(parseYearConstraint('completed between 2020 and 2024'), 'ambiguous')  // Cek: parseYearConstraint('completed between 2020 and 2024') sama dengan 'ambiguous'
  assert.equal(parseYearConstraint('completed after 2020 but before 2024'), 'ambiguous')  // Cek: parseYearConstraint('completed after 2020 but before 2024') sama dengan 'ambiguous'
  assert.equal(parseYearConstraint('have you completed your degree?'), null)  // Cek: parseYearConstraint('have you completed your degree?') sama dengan null
})

// Tes: D4 berjalan sampai 2027; completed before 2027 dijawab No, expected to graduate after dijawab Yes
test('D4 berjalan sampai 2027: "completed before 2027" = No, "expected to graduate after 2026" = Yes, "completed in 2027" = No', () => {
  const rows = [D4_ONGOING, SCHOOL]  // Baris pendidikan
  assert.deepEqual(outcome('Has your first degree been completed before 2027?', rows), { answer: 'No' })
  assert.deepEqual(outcome('Is your first degree expected to graduate after 2026?', rows), { answer: 'Yes' })
  assert.deepEqual(outcome('Did you complete your first degree in 2027?', rows), { answer: 'No' })
})

// Tes: D4 berjalan; completed by 2028 tidak pasti sehingga ditanyakan
test('D4 berjalan: "completed by 2028" tidak pasti = ditanyakan; bila formulir menulis "expected" dijawab dari perkiraan lulus', () => {
  const rows = [D4_ONGOING]  // Baris pendidikan
  assert.deepEqual(outcome('Did you complete your first degree by 2028?', rows), { ask: true })
  assert.deepEqual(outcome('Is your first degree expected to be completed by 2028?', rows), { answer: 'Yes' })
  assert.deepEqual(outcome('Is your first degree expected to be completed by 2026?', rows), { answer: 'No' })
  assert.deepEqual(outcome('Please confirm that your first university degree (bachelor or undergrad) completed, or is expected to complete, in 2026 or 2027.', rows), {
    answer: 'Yes',
  })
  assert.deepEqual(outcome('Please confirm that your first university degree (bachelor or undergrad) completed, or is expected to complete, in 2024 or 2025.', rows), {
    answer: 'No',
  })
})

// Tes: gelar berjalan tanpa end_year tidak ditebak (bukan tahun mulai ditambah 4); ditanyakan
test('gelar berjalan tanpa end_year tidak ditebak (bukan tahun mulai + 4): ditanyakan', () => {
  assert.deepEqual(outcome('Did you complete your first degree in 2027?', [D4_NO_END]), { ask: true })
  assert.deepEqual(
    outcome('Please confirm that your first university degree (bachelor or undergrad) completed, or is expected to complete, in 2026 or 2027.', [
      { ...D4_NO_END, degree: 'B.Sc.', start_year: 2023 },
    ]),
    { ask: true }
  )
  // Tanpa tahun di label: gelar berjalan belum selesai, tidak perlu menebak tahun.
  assert.deepEqual(outcome('Have you completed your first degree?', [D4_NO_END]), { answer: 'No' })
})

// Tes: gelar selesai dibandingkan dengan end_year menurut arah; tanpa end_year ditanyakan
test('gelar selesai dibandingkan dengan end_year menurut arah; tanpa end_year ditanyakan', () => {
  const rows = [S1_DONE]  // Baris pendidikan
  assert.deepEqual(outcome('Did you complete your first degree before 2023?', rows), { answer: 'Yes' })
  assert.deepEqual(outcome('Did you complete your first degree before 2022?', rows), { answer: 'No' })
  assert.deepEqual(outcome('Did you complete your first degree after 2021?', rows), { answer: 'Yes' })
  assert.deepEqual(outcome('Did you complete your first degree after 2022?', rows), { answer: 'No' })
  assert.deepEqual(outcome('Did you complete your first degree in 2022?', rows), { answer: 'Yes' })
  assert.deepEqual(outcome('Did you complete your first degree by 2022?', rows), { answer: 'Yes' })
  assert.deepEqual(outcome('Did you complete your first degree by 2021?', rows), { answer: 'No' })
  assert.deepEqual(outcome('Have you completed your first degree?', rows), { answer: 'Yes' })
  assert.deepEqual(outcome('Did you complete your first degree in 2022?', [{ ...S1_DONE, end_year: null }]), { ask: true })
  assert.deepEqual(outcome('Did you complete your first degree between 2020 and 2024?', rows), { ask: true })
})

// Tes: first degree memakai baris kuliah yang mulai paling awal, bukan yang terbaru
test('"first degree" memakai baris kuliah yang mulai paling awal, bukan yang terbaru; "bachelor" memakai baris sarjana', () => {
  const master = { institution: 'Universitas B', degree: 'M.Sc.', start_year: 2023, end_year: 2026, is_current: true }  // Baris gelar master yang lebih baru
  assert.deepEqual(outcome('Did you complete your first degree before 2023?', [master, S1_DONE]), { answer: 'Yes' })
  assert.deepEqual(outcome('Did you complete your bachelor degree before 2023?', [master, S1_DONE]), { answer: 'Yes' })
  // Hanya gelar magister: tidak ada baris sarjana, jadi pertanyaan "bachelor" tidak ditebak.
  assert.deepEqual(outcome('Did you complete your bachelor degree before 2023?', [master]), { ask: true })
  assert.deepEqual(outcome('Did you complete your first degree before 2023?', []), { ask: true })
})

// Tes: bukan pertanyaan gelar-selesai atau pilihan bukan Yes atau No tidak disentuh
test('bukan pertanyaan gelar-selesai atau pilihan bukan Yes/No: tidak disentuh', () => {
  assert.equal(outcome('What is your favorite color?', [D4_ONGOING]), null)  // Cek: outcome('What is your favorite color?', [D4_ONGOING]) sama dengan null
  assert.equal(outcome('Expected graduation year of your bachelor degree completed', [D4_ONGOING], ['2025', '2026', '2027']), null)
  assert.equal(outcome('Did you complete your first degree in 2027?', [D4_ONGOING], ['Yes', 'No'], 'checkbox'), null)
})

// Tes: degreeLevel mengenali D4 sebagai sarjana terapan, D3 diploma, dan jenjang lain
test('degreeLevel: D4 setara sarjana terapan, D3 diploma, jenjang lain dikenali, teks asing null', () => {
  assert.equal(degreeLevel('D4 Teknik Informatika'), 'applied_bachelor')  // Cek: degreeLevel('D4 Teknik Informatika') sama dengan 'applied_bachelor'
  assert.equal(degreeLevel('Sarjana Terapan'), 'applied_bachelor')  // Cek: degreeLevel('Sarjana Terapan') sama dengan 'applied_bachelor'
  assert.equal(degreeLevel('Diploma IV'), 'applied_bachelor')  // Cek: degreeLevel('Diploma IV') sama dengan 'applied_bachelor'
  assert.equal(degreeLevel('D3'), 'associate')  // Cek: degreeLevel('D3') sama dengan 'associate'
  assert.equal(degreeLevel('B.Sc.'), 'bachelor')  // Cek: degreeLevel('B.Sc.') sama dengan 'bachelor'
  assert.equal(degreeLevel('S1 Sistem Informasi'), 'bachelor')  // Cek: degreeLevel('S1 Sistem Informasi') sama dengan 'bachelor'
  assert.equal(degreeLevel('M.Sc.'), 'master')  // Cek: degreeLevel('M.Sc.') sama dengan 'master'
  assert.equal(degreeLevel('S3'), 'doctor')  // Cek: degreeLevel('S3') sama dengan 'doctor'
  assert.equal(degreeLevel('High School Diploma'), 'high_school')  // Cek: degreeLevel('High School Diploma') sama dengan 'high_school'
  assert.equal(degreeLevel('Kursus bahasa'), null)  // Cek: degreeLevel('Kursus bahasa') sama dengan null
  assert.equal(degreeLevel(null), null)  // Cek: degreeLevel(null) sama dengan null
})

// Tes: degreeOptionFor memilih Bachelor untuk D4 (terapan bila ada) dan Associate untuk D3
test('degreeOptionFor: D4 menjadi Bachelor\'s (terapan bila ada), D3 menjadi Associate, tidak pernah D4 -> Associate', () => {
  const basic = ["Associate's Degree", "Bachelor's Degree", "Master's Degree", 'High School']  // Pilihan dasar
  assert.equal(degreeOptionFor('D4 Teknik Informatika', basic), "Bachelor's Degree")  // Cek: degreeOptionFor('D4 Teknik Informatika', basic) sama dengan "Bachelor's Degree"
  assert.equal(degreeOptionFor('D4', basic), "Bachelor's Degree")  // Cek: degreeOptionFor('D4', basic) sama dengan "Bachelor's Degree"
  assert.equal(degreeOptionFor('D3', basic), "Associate's Degree")  // Cek: degreeOptionFor('D3', basic) sama dengan "Associate's Degree"
  assert.equal(degreeOptionFor('Diploma 3 Akuntansi', basic), "Associate's Degree")  // Cek: degreeOptionFor('Diploma 3 Akuntansi', basic) sama dengan "Associate's Degree"
  assert.equal(degreeOptionFor('B.Sc.', basic), "Bachelor's Degree")  // Cek: degreeOptionFor('B.Sc.', basic) sama dengan "Bachelor's Degree"
  assert.equal(degreeOptionFor('SMA', basic), 'High School')  // Cek: degreeOptionFor('SMA', basic) sama dengan 'High School'
  const withApplied = ["Associate's Degree", "Bachelor's Degree", "Bachelor's Degree (Applied)"]  // Pilihan dengan Bachelor terapan
  assert.equal(degreeOptionFor('D4 Teknik Informatika', withApplied), "Bachelor's Degree (Applied)")
  assert.equal(degreeOptionFor('B.Sc.', withApplied), "Bachelor's Degree")  // Cek: degreeOptionFor('B.Sc.', withApplied) sama dengan "Bachelor's Degree"
  // Hanya Associate dan Master tersedia: D4 tidak dipaksa masuk Associate.
  assert.equal(degreeOptionFor('D4', ["Associate's Degree", "Master's Degree"]), null)
  assert.equal(degreeOptionFor('Kursus bahasa', basic), null)  // Cek: degreeOptionFor('Kursus bahasa', basic) sama dengan null
  assert.equal(degreeOptionFor('S1', []), null)  // Cek: degreeOptionFor('S1', []) sama dengan null
})

// Tes: highestCompletedEducation tidak menghitung gelar berjalan
test('highestCompletedEducation: gelar berjalan tidak dihitung; jenjang tertinggi yang selesai menang', () => {
  assert.equal(highestCompletedEducation([D4_ONGOING, SCHOOL])?.institution, 'SMA Negeri 1')  // Cek: highestCompletedEducation([D4_ONGOING, SCHOOL])?.institution sama dengan 'SMA Negeri 1'
  assert.equal(highestCompletedEducation([D4_ONGOING, S1_DONE, SCHOOL])?.institution, 'Universitas A')
  assert.equal(highestCompletedEducation([D4_ONGOING]), null)  // Cek: highestCompletedEducation([D4_ONGOING]) sama dengan null
  assert.equal(highestCompletedEducation(null), null)  // Cek: highestCompletedEducation(null) sama dengan null
})

// Tes: pilihan highest education completed diambil dari gelar selesai terakhir, bukan D4 yang berjalan
test('"highest education completed": pilihan dari gelar selesai terakhir, bukan D4 yang berjalan; tanpa data ditanyakan', () => {
  const options = ['High School', "Associate's Degree", "Bachelor's Degree", "Master's Degree"]  // Daftar pilihan
  assert.deepEqual(outcome('What is the highest level of education you have completed?', [D4_ONGOING, SCHOOL], options), { answer: 'High School' })
  assert.deepEqual(outcome('Highest degree obtained', [D4_ONGOING, S1_DONE, SCHOOL], options), { answer: "Bachelor's Degree" })
  assert.deepEqual(outcome('Pendidikan terakhir', [D4_ONGOING, SCHOOL], options), { answer: 'High School' })
  assert.deepEqual(outcome('What is the highest level of education you have completed?', [D4_ONGOING], options), { ask: true })
  assert.deepEqual(outcome('What is the highest level of education you have completed?', [SCHOOL], ['Some college', 'PhD']), { ask: true })
  assert.deepEqual(outcome('Highest education completed', [S1_DONE], [], 'text'), { answer: 'S1 Sistem Informasi' })
})

// ---- lewat planner ------------------------------------------------------------------------------------------------

const GRAD_LABEL = 'Please confirm that your first university degree (bachelor or undergrad) completed, or is expected to complete, in 2026 or 2027.*'  // Konstanta data uji GRAD_LABEL

// Tes: planner dengan end_year 2027 pada gelar berjalan menjawab Yes; tanpa end_year menjadi pertanyaan
test('planner: end_year 2027 gelar berjalan menjawab Yes; tanpa end_year menjadi pertanyaan dan tidak dilempar ke model', async () => {
  const control = { controlId: 'grad', kind: 'select', label: GRAD_LABEL, options: ['Yes', 'No'], required: true }  // Kontrol select dengan pilihan Yes dan No
  const withYear = await runPlanner({ education: [{ ...D4_ONGOING, degree: 'B.Sc.' }], controls: [control], ai: { actions: [{ controlId: 'grad', value: 'Yes' }] } })  // Jalankan planner
  assert.equal(withYear.byId.grad.value, 'Yes')  // Cek: withYear.byId.grad.value sama dengan 'Yes'
  assert.equal(withYear.byId.grad.source, 'fact')  // Cek: withYear.byId.grad.source sama dengan 'fact'

  // Model yang menjawab "Yes" untuk gelar tanpa tahun lulus tidak didengar: kolom dilepas dari model.
  const noYear = await runPlanner({ education: [{ ...D4_NO_END, degree: 'B.Sc.' }], controls: [control], ai: { actions: [{ controlId: 'grad', value: 'Yes' }] } })
  assert.equal(noYear.byId.grad, undefined)  // Cek: noYear.byId.grad sama dengan undefined
  assert.ok(noYear.asked.some((q) => /first university degree/i.test(q)), JSON.stringify(noYear.asked))  // Cek: noYear.asked.some((q) => /first university degree/i.test(q)) bernilai benar
  assert.ok(!noYear.requests.some((r) => r.user.includes('"controlId":"grad"')), 'kolom tidak ikut dikirim ke model')  // Cek: noYear.requests.some((r) => r.user.includes('"controlId":"grad"')) bernilai salah (kolom tidak ikut dikirim ke model)
})

// UAT-017 (3 Des 2026). Data asli: Dealls, Dexa Group Software QA Engineer (persetujuan adb7f980). Kolom isian teks
// (`kind: "text"`, tanpa pilihan) berlabel "Have you completed your Bachelor Degree?"; baris pendidikan Hans di production:
// UKDW, B.Sc., Information Systems, start_year 2023, end_year null, is_current true. Dulu kolom teks tidak ditangani di sini,
// jatuh ke model, dan terkirim "Yes".
const DEXA_LABEL = 'Have you completed your Bachelor Degree?'
const HANS_UKDW = { institution: 'Universitas Kristen Duta Wacana (UKDW)', degree: 'B.Sc.', field_of_study: 'Information Systems', start_year: 2023, end_year: null, is_current: true }  // Baris pendidikan pelamar uji

// Tes: kolom teks Have you completed your Bachelor Degree dengan S1 berjalan dijawab No
test('UAT-017: kolom teks "Have you completed your Bachelor Degree?" dengan S1 berjalan = No, bukan diserahkan ke model', () => {
  assert.deepEqual(outcome(DEXA_LABEL, [HANS_UKDW], [], 'text'), { answer: 'No' })  // Cek: outcome(DEXA_LABEL, [HANS_UKDW], [], 'text') berisi sama persis dengan { answer: 'No' }
  assert.deepEqual(outcome('Apakah kamu sudah lulus S1?', [HANS_UKDW], [], 'text'), { answer: 'No' })
  assert.deepEqual(outcome(DEXA_LABEL, [S1_DONE], [], 'text'), { answer: 'Yes' })  // Cek: outcome(DEXA_LABEL, [S1_DONE], [], 'text') berisi sama persis dengan { answer: 'Yes' }
  assert.deepEqual(outcome(DEXA_LABEL, [], [], 'text'), { ask: true })  // Cek: outcome(DEXA_LABEL, [], [], 'text') berisi sama persis dengan { ask: true }
  // Kolom teks yang bukan pertanyaan ya/tidak ("kapan lulus?", label IPK) tidak dijawab Yes/No; jalur lain yang menangani.
  assert.equal(outcome('When did you complete your bachelor degree?', [HANS_UKDW], [], 'text'), null)
  assert.equal(outcome("What was your bachelor's university degree result, or expected result if you have not yet graduated?", [HANS_UKDW], [], 'text'), null)
})

// Tes: planner tidak memakai Yes dari model untuk kolom teks itu; terisi No dari aturan
test('UAT-017: planner tidak memakai "Yes" dari model untuk kolom teks Dexa; terisi No dari tabel education', async () => {
  const control = { controlId: 'bach', kind: 'text', label: DEXA_LABEL, options: [], required: true }  // Kontrol teks
  const { byId, requests } = await runPlanner({ education: [HANS_UKDW], controls: [control], ai: { actions: [{ controlId: 'bach', value: 'Yes' }] } })  // Jalankan planner
  assert.equal(byId.bach.value, 'No')  // Cek: byId.bach.value sama dengan 'No'
  assert.equal(byId.bach.source, 'fact')  // Cek: byId.bach.source sama dengan 'fact'
  assert.ok(!requests.some((r) => r.user.includes('"controlId":"bach"')), 'kolom tidak ikut dikirim ke model')  // Cek: requests.some((r) => r.user.includes('"controlId":"bach"')) bernilai salah (kolom tidak ikut dikirim ke model)
})

// Tes: pilihan Degree untuk D4 adalah Bachelor dan highest completed memakai gelar selesai
test('planner: pilihan "Degree" untuk D4 adalah Bachelor\'s, "highest completed" memakai SMA selama D4 berjalan', async () => {
  const { byId } = await runPlanner({  // Jalankan planner
    education: [D4_ONGOING, SCHOOL],
    controls: [
      { controlId: 'deg', kind: 'select', label: 'Degree', options: ["Associate's Degree", "Bachelor's Degree", "Master's Degree"], required: false },
      { controlId: 'high', kind: 'select', label: 'Highest level of education completed', options: ['High School', "Bachelor's Degree"], required: true },
    ],
  })
  assert.equal(byId.deg.value, "Bachelor's Degree")  // Cek: byId.deg.value sama dengan "Bachelor's Degree"
  assert.equal(byId.high.value, 'High School')  // Cek: byId.high.value sama dengan 'High School'
})
