// Tes unit dan integrasi untuk jawaban IPK (GPA) di ExtensionPlanner (services/extension-planner.ts: formatGpaText, gpaQuestionOutcome): IPK diisi dari profil sesuai skala kolom, dan ditanyakan bila tidak pasti.
// Aturan: kolom angka menerima nilai saja (3.79), kolom teks 3.79/4.00, skala berbeda atau IPK gelar berjalan bertanda final ditanyakan ke pengguna, dan model AI tidak boleh mengarang IPK. Model dipalsukan. Jalankan dengan npx tsx --test pada berkas tes ini.
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { formatGpaText, gpaQuestionOutcome, type GpaFacts } from '../services/degree-facts.js'  // Impor formatGpaText, gpaQuestionOutcome, type GpaFacts dari ../services/degree-facts.js
import { runPlanner } from './helpers/plannerHarness.ts'  // Impor runPlanner dari ./helpers/plannerHarness.ts

/**
 * IPK/GPA: kolom angka hanya menerima nilainya (3.79), kolom teks "3.79/4.00". Skala kolom yang berbeda tidak
 * dikonversi diam-diam (ditanyakan). IPK gelar yang masih berjalan bukan nilai akhir.
 */

const DONE: GpaFacts = { value: '3.79', scale: 4, ongoing: false }  // IPK selesai 3.79 skala 4
const ONGOING: GpaFacts = { ...DONE, ongoing: true }  // IPK gelar berjalan

const ask = (over: Partial<Parameters<typeof gpaQuestionOutcome>[0]> & { gpa: GpaFacts | null }) =>  // Pembantu: hasil keputusan untuk kolom IPK tertentu
  gpaQuestionOutcome({ kind: 'text', inputType: 'text', label: 'GPA', context: 'GPA', ...over })

// Tes: formatGpaText memberi dua desimal untuk skala kecil dan apa adanya untuk skala besar
test('formatGpaText: skala kecil dua desimal, skala besar apa adanya', () => {
  assert.equal(formatGpaText({ value: '3.79', scale: 4 }), '3.79/4.00')  // Cek: formatGpaText({ value: '3.79', scale: 4 }) sama dengan '3.79/4.00'
  assert.equal(formatGpaText({ value: '3.5', scale: 5 }), '3.5/5.00')  // Cek: formatGpaText({ value: '3.5', scale: 5 }) sama dengan '3.5/5.00'
  assert.equal(formatGpaText({ value: '85', scale: 100 }), '85/100')  // Cek: formatGpaText({ value: '85', scale: 100 }) sama dengan '85/100'
})

// Tes: kolom angka hanya menerima nilainya; kolom teks memakai bentuk 3.79/4.00
test('kolom angka hanya menerima nilainya; kolom teks "3.79/4.00"', () => {
  assert.deepEqual(ask({ gpa: DONE, inputType: 'number' }), { answer: '3.79' })  // Cek: ask({ gpa: DONE, inputType: 'number' }) berisi sama persis dengan { answer: '3.79' }
  assert.deepEqual(ask({ gpa: DONE, inputType: 'text', inputMode: 'decimal' }), { answer: '3.79' })
  assert.deepEqual(ask({ gpa: DONE }), { answer: '3.79/4.00' })  // Cek: ask({ gpa: DONE }) berisi sama persis dengan { answer: '3.79/4.00' }
  assert.deepEqual(ask({ gpa: DONE, kind: 'textarea' }), { answer: '3.79/4.00' })  // Cek: ask({ gpa: DONE, kind: 'textarea' }) berisi sama persis dengan { answer: '3.79/4.00' }
})

// Tes: skala kolom sama atau tidak disebut dijawab; skala berbeda ditanyakan, tidak dikonversi
test('skala kolom sama atau tidak disebut: dijawab; skala berbeda: ditanyakan, tidak dikonversi', () => {
  assert.deepEqual(ask({ gpa: DONE, inputType: 'number', label: 'GPA (out of 4)', context: 'GPA (out of 4)' }), { answer: '3.79' })
  assert.deepEqual(ask({ gpa: DONE, inputType: 'number', label: 'IPK', context: 'IPK skala 4.00' }), { answer: '3.79' })
  assert.deepEqual(ask({ gpa: DONE, inputType: 'number', label: 'GPA', context: 'GPA 4.0 scale' }), { answer: '3.79' })
  assert.deepEqual(ask({ gpa: DONE, inputType: 'number', label: 'GPA', context: 'GPA 0-4' }), { answer: '3.79' })
  assert.deepEqual(ask({ gpa: DONE, inputType: 'number', label: 'GPA (out of 100)', context: 'GPA (out of 100)' }), { ask: true })
  assert.deepEqual(ask({ gpa: DONE, label: 'GPA /5', context: 'GPA /5' }), { ask: true })
  assert.deepEqual(ask({ gpa: DONE, label: 'IPK', context: 'IPK skala 5' }), { ask: true })
  assert.deepEqual(ask({ gpa: DONE, inputType: 'number', label: 'GPA', context: 'GPA 100' }), { answer: '3.79' }, '"100" tanpa kata skala bukan penyebutan skala')  // Cek: "100" tanpa kata skala bukan penyebutan skala
  assert.deepEqual(ask({ gpa: { value: '85', scale: 100, ongoing: false }, inputType: 'number', context: 'GPA (out of 100)' }), { answer: '85' })
})

// Tes: IPK gelar berjalan; kolom final ditanyakan, kolom current atau sementara dijawab
test('IPK gelar berjalan: "final" ditanyakan; "current", "sementara", "expected", atau netral dijawab', () => {
  assert.deepEqual(ask({ gpa: ONGOING, label: 'Final GPA', context: 'Final GPA' }), { ask: true })
  assert.deepEqual(ask({ gpa: ONGOING, label: 'IPK akhir', context: 'IPK akhir' }), { ask: true })
  assert.deepEqual(ask({ gpa: ONGOING, label: 'GPA at graduation', context: 'GPA at graduation' }), { ask: true })
  assert.deepEqual(ask({ gpa: ONGOING, label: 'Current GPA', context: 'Current GPA' }), { answer: '3.79/4.00' })
  assert.deepEqual(ask({ gpa: ONGOING, label: 'IPK sementara', context: 'IPK sementara' }), { answer: '3.79/4.00' })
  assert.deepEqual(ask({ gpa: ONGOING, label: 'GPA', context: 'GPA' }), { answer: '3.79/4.00' })
  assert.deepEqual(
    ask({ gpa: ONGOING, kind: 'textarea', label: "What was your bachelor's university degree result, or expected result if you have not yet graduated?" }),
    { answer: '3.79/4.00' }  // Baris data uji
  )
  assert.deepEqual(ask({ gpa: ONGOING, label: 'Final GPA or expected GPA', context: 'Final GPA or expected GPA' }), { answer: '3.79/4.00' })
  // Gelar selesai: "final" boleh.
  assert.deepEqual(ask({ gpa: DONE, label: 'Final GPA', context: 'Final GPA' }), { answer: '3.79/4.00' })
})

// Tes: tanpa IPK di profil ditanyakan; IPK SMA dan kolom non-teks bukan urusan ini
test('tanpa IPK di profil ditanyakan; IPK SMA dan kolom non-teks bukan urusan ini', () => {
  assert.deepEqual(ask({ gpa: null }), { ask: true })  // Cek: ask({ gpa: null }) berisi sama persis dengan { ask: true }
  assert.equal(ask({ gpa: DONE, label: 'High school GPA', context: 'High school GPA' }), null)  // Cek: ask({ gpa: DONE, label: 'High school GPA', context: 'High school GPA' }) sama dengan null
  assert.equal(ask({ gpa: DONE, label: 'Favorite color', context: 'Favorite color' }), null)  // Cek: ask({ gpa: DONE, label: 'Favorite color', context: 'Favorite color' }) sama dengan null
  assert.equal(ask({ gpa: DONE, kind: 'select' }), null)  // Cek: ask({ gpa: DONE, kind: 'select' }) sama dengan null
})

// ---- lewat planner ------------------------------------------------------------------------------------------------

const EDU = (over: Record<string, unknown> = {}) => ({  // Pembuat baris pendidikan uji
  institution: 'Universitas A',  // Field institution pada data uji
  degree: 'S1 Sistem Informasi',  // Field degree pada data uji
  start_year: 2023,  // Field start_year pada data uji
  end_year: 2027,
  is_current: true,
  gpa: 3.79,
  max_gpa: 4,
  ...over,
})

// Tes: planner mengisi kolom angka 3.79, kolom teks 3.79/4.00, kolom skala 100, dan Final GPA
test('planner: kolom angka dapat 3.79, kolom teks 3.79/4.00, kolom skala 100 dan "Final GPA" menjadi pertanyaan', async () => {
  const { byId, asked } = await runPlanner({  // Jalankan planner
    education: [EDU()],
    controls: [
      { controlId: 'num', kind: 'text', inputType: 'number', label: 'GPA', required: true },  // Kontrol uji num: jenis text, label GPA
      { controlId: 'txt', kind: 'text', label: 'IPK', required: true },  // Kontrol uji txt: jenis text, label IPK
      { controlId: 'area', kind: 'textarea', label: "What was your bachelor's university degree result, or expected result if you have not yet graduated?", required: true },  // Kontrol uji area: jenis textarea, label What was your bachelor
      { controlId: 'h100', kind: 'text', inputType: 'number', label: 'GPA (out of 100)', required: true },  // Kontrol uji h100: jenis text, label GPA (out of 100)
      { controlId: 'fin', kind: 'text', label: 'Final GPA', required: true },  // Kontrol uji fin: jenis text, label Final GPA
    ],
    // Model yang mencoba menjawab kolom yang sengaja ditahan tidak didengar.
    ai: { actions: [{ controlId: 'h100', value: '{{gpa}}' }, { controlId: 'fin', value: '{{gpa}}' }] },
  })
  assert.equal(byId.num.value, '3.79')  // Cek: byId.num.value sama dengan '3.79'
  assert.equal(byId.txt.value, '3.79/4.00')  // Cek: byId.txt.value sama dengan '3.79/4.00'
  assert.equal(byId.area.value, '3.79/4.00')  // Cek: byId.area.value sama dengan '3.79/4.00'
  assert.equal(byId.h100, undefined)  // Cek: byId.h100 sama dengan undefined
  assert.equal(byId.fin, undefined)  // Cek: byId.fin sama dengan undefined
  assert.ok(asked.includes('GPA (out of 100)') && asked.includes('Final GPA'), JSON.stringify(asked))  // Cek: asked.includes('GPA (out of 100)') && asked.includes('Final GPA') bernilai benar
})

// Tes: tanpa IPK tersimpan, kolom IPK menjadi pertanyaan dan model tidak boleh mengisinya
test('planner: tanpa IPK tersimpan, kolom IPK menjadi pertanyaan dan model tidak boleh mengarang', async () => {
  const { byId, asked } = await runPlanner({  // Jalankan planner
    education: [EDU({ gpa: null })],
    controls: [{ controlId: 'g', kind: 'text', label: 'GPA', required: true }],
    ai: { actions: [{ controlId: 'g', value: '3.9/4.00' }] },
  })
  assert.equal(byId.g, undefined)  // Cek: byId.g sama dengan undefined
  assert.deepEqual(asked, ['GPA'])  // Cek: asked berisi sama persis dengan ['GPA']
})

// Tes: skala tersimpan 5 dan kolom menyebut /5 dijawab; /4 ditanyakan
test('planner: skala tersimpan 5 dan kolom menyebut /5 dijawab; /4 ditanyakan', async () => {
  const { byId, asked } = await runPlanner({  // Jalankan planner
    education: [EDU({ gpa: 4.5, max_gpa: 5, is_current: false })],
    controls: [
      { controlId: 'ok', kind: 'text', inputType: 'number', label: 'GPA (out of 5)', required: true },  // Kontrol uji ok: jenis text, label GPA (out of 5)
      { controlId: 'no', kind: 'text', inputType: 'number', label: 'GPA (out of 4)', required: true },  // Kontrol uji no: jenis text, label GPA (out of 4)
    ],
  })
  assert.equal(byId.ok.value, '4.5')  // Cek: byId.ok.value sama dengan '4.5'
  assert.equal(byId.no, undefined)  // Cek: byId.no sama dengan undefined
  assert.deepEqual(asked, ['GPA (out of 4)'])  // Cek: asked berisi sama persis dengan ['GPA (out of 4)']
})

// ---- UAT-018: IPK dua kolom (nilai / skala), data asli Dealls BCA Digital 3 Des 2026 ----------------------------------

const QUESTION = 'What is your latest GPA/IPK?'  // Konstanta data uji QUESTION
const VALUE_CTL = {  // Kolom nilai IPK
  controlId: 'gv',
  kind: 'text',
  inputType: 'text',
  label: QUESTION,
  placeholder: '3.90',
  elementId: 'preScreeningQuestions_1_answer_value',
  required: true,
}
const SCALE_CTL = {  // Kolom skala IPK
  controlId: 'gm',
  kind: 'text',
  inputType: 'text',
  label: QUESTION,
  placeholder: '4.00',
  elementId: 'preScreeningQuestions_1_answer_max',
  required: true,
}
const ESSAY_CTL = { controlId: 'essay', kind: 'textarea', label: 'Why do you want to join us?', required: true }  // Kolom esai
const modelSawControl = (requests: unknown[], id: string) => requests.some((r) => JSON.stringify(r).includes(`"controlId":"${id}"`) || JSON.stringify(r).includes(`\\"controlId\\":\\"${id}\\"`))  // Pembantu: apakah model melihat kontrol tertentu

// Tes: IPK dua kolom (nilai 3.79 dan skala 4.00) diisi dari fakta, bukan dari model
test('UAT-018 planner: IPK dua kolom Dealls: nilai "3.79", skala "4.00", fakta, tidak dikirim ke model', async () => {
  const { byId, asked, requests } = await runPlanner({  // Jalankan planner
    education: [EDU()],
    controls: [VALUE_CTL, SCALE_CTL, ESSAY_CTL],
    // Model yang mencoba mengisi kedua kolom IPK tidak didengar.
    ai: { actions: [{ controlId: 'gv', value: '3.79/4.00' }, { controlId: 'gm', value: '3.79/4.00' }, { controlId: 'essay', value: 'Saya tertarik pada peran ini.' }] },
  })
  assert.equal(byId.gv.value, '3.79')  // Cek: byId.gv.value sama dengan '3.79'
  assert.equal(byId.gm.value, '4.00')  // Cek: byId.gm.value sama dengan '4.00'
  assert.equal(byId.gv.source, 'fact')  // Cek: byId.gv.source sama dengan 'fact'
  assert.equal(byId.gm.source, 'fact')  // Cek: byId.gm.source sama dengan 'fact'
  assert.deepEqual(asked, [])  // Cek: asked berisi sama persis dengan []
  assert.ok(requests.length > 0 && modelSawControl(requests, 'essay'), 'model tetap dipanggil untuk esai (uji ini bermakna)')  // Cek: requests.length > 0 && modelSawControl(requests, 'essay') bernilai benar (model tetap dipanggil untuk esai (uji ini bermakna))
  assert.ok(!modelSawControl(requests, 'gv') && !modelSawControl(requests, 'gm'), 'kolom IPK tidak boleh dikirim ke model')  // Cek: modelSawControl(requests, 'gv') && !modelSawControl(requests, 'gm') bernilai salah (kolom IPK tidak boleh dikirim ke model)
})

// Tes: jawaban tersimpan 3.79 dari kartu tidak masuk ke kolom skala
test('UAT-018 planner: jawaban tersimpan "3.79" dari kartu tidak masuk ke kolom skala; kedua kolom dari tabel education', async () => {
  // Kartu BCA (3 Des 2026) meminta "What is your latest GPA/IPK?" lalu menyimpan jawaban per label. Dua kolom berlabel sama.
  const { byId } = await runPlanner({
    education: [EDU()],
    controls: [VALUE_CTL, SCALE_CTL],
    answers: [{ question_key: 'what is your latest gpa ipk', question_label: QUESTION, answer: '3.79' }],
  })
  assert.equal(byId.gv.value, '3.79')  // Cek: byId.gv.value sama dengan '3.79'
  assert.equal(byId.gm.value, '4.00')  // Cek: byId.gm.value sama dengan '4.00'
})

// Tes: urutan terbalik, penanda skala dari name, dan skala tersimpan 5
test('UAT-018 planner: urutan terbalik, penanda skala dari name, dan skala tersimpan 5 menjadi "5.00"', async () => {
  const { byId } = await runPlanner({  // Jalankan planner
    education: [EDU({ gpa: 4.5, max_gpa: 5, is_current: false })],
    controls: [
      { controlId: 'gm', kind: 'text', inputType: 'text', label: QUESTION, name: 'gpa_scale', placeholder: '', required: true },  // Kontrol uji gm: jenis text
      { controlId: 'gv', kind: 'text', inputType: 'text', label: QUESTION, name: 'gpa_value', placeholder: '', required: true },  // Kontrol uji gv: jenis text
    ],
  })
  assert.equal(byId.gv.value, '4.5')  // Cek: byId.gv.value sama dengan '4.5'
  assert.equal(byId.gm.value, '5.00')  // Cek: byId.gm.value sama dengan '5.00'
})

// Tes: tanpa id atau name, placeholder skala umum (4.00) dengan kolom saudara
test('UAT-018 planner: tanpa id/name, placeholder skala umum (4.00) dengan kolom saudara bernilai IPK menandai kolom skala', async () => {
  const { byId } = await runPlanner({  // Jalankan planner
    education: [EDU()],
    controls: [
      { controlId: 'gv', kind: 'text', inputType: 'text', label: QUESTION, placeholder: '3.90', required: true },  // Kontrol uji gv: jenis text
      { controlId: 'gm', kind: 'text', inputType: 'text', label: QUESTION, placeholder: '4.00', required: true },  // Kontrol uji gm: jenis text
    ],
  })
  assert.equal(byId.gv.value, '3.79')  // Cek: byId.gv.value sama dengan '3.79'
  assert.equal(byId.gm.value, '4.00')  // Cek: byId.gm.value sama dengan '4.00'
})

// Tes: dua kolom IPK tanpa tanda skala tidak dipecah (perilaku lama)
test('UAT-018 planner: dua kolom IPK tanpa tanda skala tidak dipecah (perilaku lama); kolom tunggal tetap "3.79/4.00"', async () => {
  const two = await runPlanner({  // Jalankan planner
    education: [EDU()],
    controls: [
      { controlId: 'a', kind: 'text', inputType: 'text', label: QUESTION, placeholder: '3.90', required: true },  // Kontrol uji a: jenis text
      { controlId: 'b', kind: 'text', inputType: 'text', label: QUESTION, placeholder: '3.50', required: true },  // Kontrol uji b: jenis text
    ],
  })
  assert.equal(two.byId.a.value, '3.79/4.00')  // Cek: two.byId.a.value sama dengan '3.79/4.00'
  assert.equal(two.byId.b.value, '3.79/4.00')  // Cek: two.byId.b.value sama dengan '3.79/4.00'
  // Kolom tunggal berplaceholder "4.00" bukan kolom skala: tidak ada saudara dengan label sama.
  const single = await runPlanner({
    education: [EDU()],
    controls: [{ controlId: 's', kind: 'text', inputType: 'text', label: QUESTION, placeholder: '4.00', required: true }],
  })
  assert.equal(single.byId.s.value, '3.79/4.00')  // Cek: single.byId.s.value sama dengan '3.79/4.00'
})

// Tes: IPK berjalan dengan label Final GPA tetap ditanyakan untuk kedua kolom
test('UAT-018 planner: IPK berjalan dengan label "Final GPA" tetap ditanyakan untuk kedua kolom, model tidak mengisi', async () => {
  const { byId, asked } = await runPlanner({  // Jalankan planner
    education: [EDU()],
    controls: [
      { ...VALUE_CTL, label: 'Final GPA' },  // Baris data uji
      { ...SCALE_CTL, label: 'Final GPA' },  // Baris data uji
    ],
    ai: { actions: [{ controlId: 'gv', value: '3.79' }, { controlId: 'gm', value: '4.00' }] },
  })
  assert.equal(byId.gv, undefined)  // Cek: byId.gv sama dengan undefined
  assert.equal(byId.gm, undefined)  // Cek: byId.gm sama dengan undefined
  assert.ok(asked.includes('Final GPA'), JSON.stringify(asked))  // Cek: asked.includes('Final GPA') bernilai benar
})
