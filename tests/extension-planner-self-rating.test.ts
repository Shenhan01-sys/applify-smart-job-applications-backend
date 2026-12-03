import test from 'node:test'
import assert from 'node:assert/strict'
import { runPlanner } from './helpers/plannerHarness.ts'

// UAT-021 (3 Des 2026). Label dan pilihan asli Dealls, PT Metrodata Electronics QA Internship (modal Lamar Cepat langkah 2,
// dibaca tanpa kirim). Dulu keempat kemahiran dijawab model "Mahir / Fasih"; jawaban Hans: SQL Menengah, Testing & QA
// Dasar, English Profesional, Indonesia Mahir / Fasih.
const LEVEL = ['Tidak menguasai', 'Dasar', 'Menengah', 'Mahir / Fasih']
const LANG = ['Tidak menguasai', 'Menengah', 'Profesional', 'Mahir / Fasih']
const CONTROLS = [
  { controlId: 'sql', kind: 'radio', label: 'Seberapa mahir keahlian Anda dalam SQL?', options: LEVEL, required: true },
  { controlId: 'qa', kind: 'radio', label: 'Seberapa mahir keahlian Anda dalam Testing & Quality Assurance?', options: LEVEL, required: true },
  { controlId: 'en', kind: 'radio', label: 'Seberapa mahir Anda dalam Bahasa English?', options: LANG, required: true },
  { controlId: 'id', kind: 'radio', label: 'Seberapa mahir Anda dalam Bahasa Indonesia?', options: LANG, required: true },
  { controlId: 'why', kind: 'textarea', label: 'Why are you interested in this role?', required: true },
]
const MODEL_GUESS = {
  actions: [
    { controlId: 'sql', value: 'Mahir / Fasih' },
    { controlId: 'qa', value: 'Mahir / Fasih' },
    { controlId: 'en', value: 'Mahir / Fasih' },
    { controlId: 'id', value: 'Mahir / Fasih' },
    { controlId: 'why', value: 'Saya ingin belajar QA.' },
  ],
}

test('UAT-021 planner: kemahiran diri Metrodata tidak dijawab model; menjadi pertanyaan untuk pengguna', async () => {
  // Kolom fakta pribadi tetap terlihat oleh model (hanya untuk memilih token jawaban tersimpan); jawaban bebasnya ditolak.
  const { byId, asked } = await runPlanner({ skills: ['SQL', 'Playwright', 'English', 'Indonesian'], controls: CONTROLS, ai: MODEL_GUESS } as any)
  for (const id of ['sql', 'qa', 'en', 'id']) assert.equal(byId[id], undefined, `${id} tidak boleh diisi tebakan`)
  for (const label of ['SQL', 'Testing & Quality Assurance', 'Bahasa English', 'Bahasa Indonesia']) {
    assert.ok(asked.some((q) => q.includes(label)), `ditanyakan: ${label} | ${JSON.stringify(asked)}`)
  }
  // Pertanyaan biasa tetap dijawab model (uji ini bermakna).
  assert.equal(byId.why?.source, 'ai')
})

test('UAT-021 planner: jawaban pengguna yang tersimpan untuk pertanyaan yang sama dipakai', async () => {
  const { byId } = await runPlanner({
    controls: CONTROLS.slice(0, 4),
    answers: [
      { question_key: 'seberapa mahir keahlian anda dalam sql', question_label: 'Seberapa mahir keahlian Anda dalam SQL?', answer: 'Menengah' },
      { question_key: 'seberapa mahir keahlian anda dalam testing quality assurance', question_label: 'Seberapa mahir keahlian Anda dalam Testing & Quality Assurance?', answer: 'Dasar' },
      { question_key: 'seberapa mahir anda dalam bahasa english', question_label: 'Seberapa mahir Anda dalam Bahasa English?', answer: 'Profesional' },
      { question_key: 'seberapa mahir anda dalam bahasa indonesia', question_label: 'Seberapa mahir Anda dalam Bahasa Indonesia?', answer: 'Mahir / Fasih' },
    ],
    ai: MODEL_GUESS,
  } as any)
  assert.equal(byId.sql?.value, 'Menengah')
  assert.equal(byId.qa?.value, 'Dasar')
  assert.equal(byId.en?.value, 'Profesional')
  assert.equal(byId.id?.value, 'Mahir / Fasih')
})
