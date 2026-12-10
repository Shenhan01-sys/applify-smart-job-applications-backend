// Berkas tes ini menguji: services/extension-planner.ts (menurut nama berkas) (dengan pembantu tes helpers/plannerHarness.ts). Isinya 2 skenario uji memakai node:test (padanan PHPUnit atau Pest di Laravel).
// Cara kerja: planner dijalankan lewat pembantu runPlanner dengan balasan model AI yang ditentukan tes.
// Jalankan: npx tsx --test tests/extension-planner-self-rating.test.ts
// Mock berarti objek pengganti agar tes tidak memanggil layanan sungguhan (padanan Http::fake atau Queue::fake di Laravel).
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { runPlanner } from './helpers/plannerHarness.ts'  // Impor runPlanner dari ./helpers/plannerHarness.ts

// UAT-021 (3 Des 2026). Label dan pilihan asli Dealls, PT Metrodata Electronics QA Internship (modal Lamar Cepat langkah 2,
// dibaca tanpa kirim). Dulu keempat kemahiran dijawab model "Mahir / Fasih"; jawaban Hans: SQL Menengah, Testing & QA
// Dasar, English Profesional, Indonesia Mahir / Fasih.
const LEVEL = ['Tidak menguasai', 'Dasar', 'Menengah', 'Mahir / Fasih']
const LANG = ['Tidak menguasai', 'Menengah', 'Profesional', 'Mahir / Fasih']  // Data uji LANG
const CONTROLS = [  // Data uji CONTROLS
  { controlId: 'sql', kind: 'radio', label: 'Seberapa mahir keahlian Anda dalam SQL?', options: LEVEL, required: true },  // Kontrol uji sql: jenis radio, label Seberapa mahir keahlian Anda dalam SQL?
  { controlId: 'qa', kind: 'radio', label: 'Seberapa mahir keahlian Anda dalam Testing & Quality Assurance?', options: LEVEL, required: true },  // Kontrol uji qa: jenis radio, label Seberapa mahir keahlian Anda dalam Testing & Quali
  { controlId: 'en', kind: 'radio', label: 'Seberapa mahir Anda dalam Bahasa English?', options: LANG, required: true },  // Kontrol uji en: jenis radio, label Seberapa mahir Anda dalam Bahasa English?
  { controlId: 'id', kind: 'radio', label: 'Seberapa mahir Anda dalam Bahasa Indonesia?', options: LANG, required: true },  // Kontrol uji id: jenis radio, label Seberapa mahir Anda dalam Bahasa Indonesia?
  { controlId: 'why', kind: 'textarea', label: 'Why are you interested in this role?', required: true },  // Kontrol uji why: jenis textarea, label Why are you interested in this role?
]
const MODEL_GUESS = {  // Data uji MODEL_GUESS
  actions: [
    { controlId: 'sql', value: 'Mahir / Fasih' },
    { controlId: 'qa', value: 'Mahir / Fasih' },
    { controlId: 'en', value: 'Mahir / Fasih' },
    { controlId: 'id', value: 'Mahir / Fasih' },
    { controlId: 'why', value: 'Saya ingin belajar QA.' },
  ],
}

// Skenario uji: planner: kemahiran diri Metrodata tidak dijawab model; menjadi pertanyaan untuk pengguna
test('UAT-021 planner: kemahiran diri Metrodata tidak dijawab model; menjadi pertanyaan untuk pengguna', async () => {
  // Kolom fakta pribadi tetap terlihat oleh model (hanya untuk memilih token jawaban tersimpan); jawaban bebasnya ditolak.
  const { byId, asked } = await runPlanner({ skills: ['SQL', 'Playwright', 'English', 'Indonesian'], controls: CONTROLS, ai: MODEL_GUESS } as any)
  for (const id of ['sql', 'qa', 'en', 'id']) assert.equal(byId[id], undefined, `${id} tidak boleh diisi tebakan`)  // Ulangi untuk setiap data: cek: byId[id] sama dengan undefined
  for (const label of ['SQL', 'Testing & Quality Assurance', 'Bahasa English', 'Bahasa Indonesia']) {  // Ulangi untuk tiap data uji
    assert.ok(asked.some((q) => q.includes(label)), `ditanyakan: ${label} | ${JSON.stringify(asked)}`)  // Cek: asked.some((q) => q.includes(label)) bernilai benar
  }
  // Pertanyaan biasa tetap dijawab model (uji ini bermakna).
  assert.equal(byId.why?.source, 'ai')
})

// Skenario uji: planner: jawaban pengguna yang tersimpan untuk pertanyaan yang sama dipakai
test('UAT-021 planner: jawaban pengguna yang tersimpan untuk pertanyaan yang sama dipakai', async () => {
  const { byId } = await runPlanner({  // Jalankan planner dengan kontrol formulir uji
    controls: CONTROLS.slice(0, 4),
    answers: [
      { question_key: 'seberapa mahir keahlian anda dalam sql', question_label: 'Seberapa mahir keahlian Anda dalam SQL?', answer: 'Menengah' },
      { question_key: 'seberapa mahir keahlian anda dalam testing quality assurance', question_label: 'Seberapa mahir keahlian Anda dalam Testing & Quality Assurance?', answer: 'Dasar' },
      { question_key: 'seberapa mahir anda dalam bahasa english', question_label: 'Seberapa mahir Anda dalam Bahasa English?', answer: 'Profesional' },
      { question_key: 'seberapa mahir anda dalam bahasa indonesia', question_label: 'Seberapa mahir Anda dalam Bahasa Indonesia?', answer: 'Mahir / Fasih' },
    ],
    ai: MODEL_GUESS,
  } as any)
  assert.equal(byId.sql?.value, 'Menengah')  // Cek: byId.sql?.value sama dengan 'Menengah'
  assert.equal(byId.qa?.value, 'Dasar')  // Cek: byId.qa?.value sama dengan 'Dasar'
  assert.equal(byId.en?.value, 'Profesional')  // Cek: byId.en?.value sama dengan 'Profesional'
  assert.equal(byId.id?.value, 'Mahir / Fasih')  // Cek: byId.id?.value sama dengan 'Mahir / Fasih'
})
