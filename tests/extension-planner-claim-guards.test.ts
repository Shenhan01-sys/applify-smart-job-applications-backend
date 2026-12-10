// Tes integrasi untuk ExtensionPlanner dengan penjaga klaim (services/claim-guards.ts, services/essay-grounding): jawaban esai model yang melebih-lebihkan bahasa, kegiatan, tahun penghargaan, atau IPK ditulis ulang atau ditolak.
// Data profil dari fixture JSON (tidak diubah). Model AI dipalsukan lewat runPlanner yang membalas teks tetap dan mencatat prompt. Padanan Laravel: feature test dengan Http::fake. Jalankan dengan npx tsx --test pada berkas tes ini.
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { readFileSync } from 'node:fs'  // Impor readFileSync dari node:fs
import path from 'node:path'  // Impor path dari node:path
import { fileURLToPath } from 'node:url'  // Impor fileURLToPath dari node:url
import { runPlanner } from './helpers/plannerHarness.ts'  // Impor runPlanner dari ./helpers/plannerHarness.ts

// STATUS UAT-060: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/extension-planner-claim-guards.test.ts) | E2E BELUM
// STATUS UAT-043: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/extension-planner-claim-guards.test.ts) | E2E BELUM
// STATUS BL-025: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/extension-planner-claim-guards.test.ts) | E2E BELUM
/**
 * REQ-071 G1 di perencana ekstensi: jawaban esai buatan model tidak boleh memuat klaim yang tidak didukung data. Profil: baris production
 * pengguna uji (tests/fixtures/g1-honesty-rows.json).
 */
const HERE = path.dirname(fileURLToPath(import.meta.url))
const fx = JSON.parse(readFileSync(path.join(HERE, 'fixtures', 'g1-honesty-rows.json'), 'utf8'))  // Baca fixture profil jujur

const WHY = { controlId: 'c-why', kind: 'textarea', label: 'Why do you want to work at Team Online?', required: true }  // Kontrol esai mengapa ingin bekerja di perusahaan
const USE_AI = { controlId: 'c-ai', kind: 'textarea', label: fx.uat043.howDoYouUseAi, required: true }  // Kontrol esai pemakaian AI
const profile = { skillRows: fx.skills, education: fx.education, achievements: fx.achievements }  // Profil: skill, pendidikan, penghargaan
const model = (id: string, value: string) => ({ actions: [{ controlId: id, value }] })  // Pembuat balasan model satu aksi

// Tes: fluent in English and Indonesian untuk English tingkat 3 ditulis ulang sesuai tingkat
test('UAT-060: "fluent in English and Indonesian" untuk English tingkat 3 ditulis ulang sesuai tingkat sebelum masuk formulir', async () => {
  const { byId, res } = await runPlanner({ ...profile, controls: [WHY], ai: model('c-why', 'I like testing. I am fluent in English and Indonesian.') })  // Jalankan planner
  assert.equal(byId['c-why']?.source, 'ai')  // Cek: byId['c-why']?.source sama dengan 'ai'
  assert.equal(byId['c-why']?.value, 'I like testing. I am fluent in Indonesian and comfortable working in English.')
  assert.equal(res.pendingQuestions.length, 0)  // Cek: res.pendingQuestions.length sama dengan 0
})

// Tes: tanpa data bahasa di profil, klaim fluent ditolak dan kolomnya menjadi pertanyaan
test('UAT-060: tanpa data bahasa di profil, klaim fluent ditolak dan kolomnya menjadi pertanyaan', async () => {
  const { byId, asked } = await runPlanner({ skills: ['TypeScript'], controls: [WHY], ai: model('c-why', 'I like testing. I am fluent in English and Indonesian.') })  // Jalankan planner
  assert.equal(byId['c-why'], undefined)  // Cek: byId['c-why'] sama dengan undefined
  assert.deepEqual(asked, [WHY.label])  // Cek: asked berisi sama persis dengan [WHY.label]
})

// Tes: kalimat yang sesuai tingkat tidak ditandai
test('UAT-060: kalimat yang sesuai tingkat (jawaban Kredivo "comfortable working in English and Bahasa Indonesia") tidak diubah', async () => {
  const text = 'I like testing. I am comfortable working in English and Bahasa Indonesia.'  // Jawaban sah
  const { byId } = await runPlanner({ ...profile, controls: [WHY], ai: model('c-why', text) })  // Jalankan planner
  assert.equal(byId['c-why']?.value, text)  // Cek: byId['c-why']?.value sama dengan text
})

// Tes: jawaban karangan untuk pertanyaan pemakaian AI ditolak; jawaban sesuai profil diterima
test('UAT-043: jawaban karangan "design tokens, UX review" untuk pertanyaan pemakaian AI ditolak; jawaban berdasar profil lolos', async () => {
  const bad = await runPlanner({ ...profile, controls: [USE_AI], ai: model('c-ai', fx.uat043.fabricatedUse) })  // Jawaban karangan
  assert.equal(bad.byId['c-ai'], undefined)  // Cek: bad.byId['c-ai'] sama dengan undefined
  assert.deepEqual(bad.asked, [fx.uat043.howDoYouUseAi])
  const good = await runPlanner({ ...profile, controls: [USE_AI], ai: model('c-ai', fx.uat043.groundedUse) })  // Jawaban sesuai profil
  assert.equal(good.byId['c-ai']?.value, fx.uat043.groundedUse)
})

// Tes: model menulis tahun penghargaan salah ditolak; prompt memuat tahun yang benar
test('BL-025: model menulis "ICIC-APTIKOM, 2025" ditolak; prompt memuat tahun yang benar (2026) dan tidak memuat tanggal isian', async () => {
  const wrong = await runPlanner({ ...profile, controls: [WHY], ai: model('c-why', 'My paper at ICIC-APTIKOM, 2025, describes an autonomous AI agent.') })  // Jawaban dengan tahun salah
  assert.equal(wrong.byId['c-why'], undefined)  // Cek: wrong.byId['c-why'] sama dengan undefined
  const right = await runPlanner({ ...profile, controls: [WHY], ai: model('c-why', 'My paper at ICIC-APTIKOM, 2026, describes an autonomous AI agent.') })  // Jawaban dengan tahun benar
  assert.equal(right.byId['c-why']?.source, 'ai')  // Cek: right.byId['c-why']?.source sama dengan 'ai'
  const prompt = right.requests[0].user  // Prompt pertama
  assert.match(prompt, /Applicant-Centered Autonomous AI Agent for Job Vacancy Application \(Publikasi, ICIC-APTIKOM, 2026\)/)
  assert.doesNotMatch(prompt, /ICIC-APTIKOM, 2025/)  // Cek: prompt tidak cocok dengan pola /ICIC-APTIKOM, 2025/
})

// Tes: IPK syarat lowongan ditulis sebagai milik kandidat ditolak; IPK profil diterima
test('UAT-025: IPK 3.25 (syarat lowongan Grab) ditulis sebagai milik kandidat ditolak; IPK profil 3.79 lolos', async () => {
  const bad = await runPlanner({ ...profile, controls: [WHY], ai: model('c-why', 'I am a final-year student with a GPA of 3.25.') })  // Jawaban salah
  assert.equal(bad.byId['c-why'], undefined)  // Cek: bad.byId['c-why'] sama dengan undefined
  const good = await runPlanner({ ...profile, controls: [WHY], ai: model('c-why', 'I am a final-year student with a GPA of 3.79.') })  // Jawaban benar
  assert.equal(good.byId['c-why']?.source, 'ai')  // Cek: good.byId['c-why']?.source sama dengan 'ai'
})

// Tes: prompt perencana memuat tingkat bahasa, aturan klaim bahasa, dan aturan kegiatan pemakaian
test('prompt perencana memuat tingkat bahasa, aturan klaim bahasa, dan aturan kegiatan pemakaian AI', async () => {
  const { requests } = await runPlanner({ ...profile, controls: [WHY], ai: model('c-why', 'I like testing.') })  // Jalankan planner
  const { system, user } = requests[0]  // Prompt sistem dan pengguna
  assert.match(user, /Languages and proficiency \(scale 1-5/)  // Cek: user cocok dengan pola /Languages and proficiency \(scale 1-5/
  assert.match(user, /- English: 3 \(working proficiency \(intermediate\)\)/)  // Cek: user cocok dengan pola /- English: 3 \(working proficiency \(intermediate\)\)/
  assert.match(user, /- Indonesian: 5 \(native or fluent\)/)  // Cek: user cocok dengan pola /- Indonesian: 5 \(native or fluent\)/
  assert.match(system, /"fluent", "native" or "bilingual" only for level 4-5/)  // Cek: system cocok dengan pola /"fluent", "native" or "bilingual" only for level 4-5/
  assert.match(system, /use the year shown for it in the achievements list/)  // Cek: system cocok dengan pola /use the year shown for it in the achievements list/
  assert.match(system, /design tokens, UX review/)  // Cek: system cocok dengan pola /design tokens, UX review/
})
