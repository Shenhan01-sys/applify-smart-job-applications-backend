import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runPlanner } from './helpers/plannerHarness.ts'

// STATUS UAT-060: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/extension-planner-claim-guards.test.ts) | E2E BELUM
// STATUS UAT-043: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/extension-planner-claim-guards.test.ts) | E2E BELUM
// STATUS BL-025: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/extension-planner-claim-guards.test.ts) | E2E BELUM
/**
 * REQ-071 G1 di perencana ekstensi: jawaban esai buatan model tidak boleh memuat klaim yang tidak didukung data. Profil: baris production
 * pengguna uji (tests/fixtures/g1-honesty-rows.json).
 */
const HERE = path.dirname(fileURLToPath(import.meta.url))
const fx = JSON.parse(readFileSync(path.join(HERE, 'fixtures', 'g1-honesty-rows.json'), 'utf8'))

const WHY = { controlId: 'c-why', kind: 'textarea', label: 'Why do you want to work at Team Online?', required: true }
const USE_AI = { controlId: 'c-ai', kind: 'textarea', label: fx.uat043.howDoYouUseAi, required: true }
const profile = { skillRows: fx.skills, education: fx.education, achievements: fx.achievements }
const model = (id: string, value: string) => ({ actions: [{ controlId: id, value }] })

test('UAT-060: "fluent in English and Indonesian" untuk English tingkat 3 ditulis ulang sesuai tingkat sebelum masuk formulir', async () => {
  const { byId, res } = await runPlanner({ ...profile, controls: [WHY], ai: model('c-why', 'I like testing. I am fluent in English and Indonesian.') })
  assert.equal(byId['c-why']?.source, 'ai')
  assert.equal(byId['c-why']?.value, 'I like testing. I am fluent in Indonesian and comfortable working in English.')
  assert.equal(res.pendingQuestions.length, 0)
})

test('UAT-060: tanpa data bahasa di profil, klaim fluent ditolak dan kolomnya menjadi pertanyaan', async () => {
  const { byId, asked } = await runPlanner({ skills: ['TypeScript'], controls: [WHY], ai: model('c-why', 'I like testing. I am fluent in English and Indonesian.') })
  assert.equal(byId['c-why'], undefined)
  assert.deepEqual(asked, [WHY.label])
})

test('UAT-060: kalimat yang sesuai tingkat (jawaban Kredivo "comfortable working in English and Bahasa Indonesia") tidak diubah', async () => {
  const text = 'I like testing. I am comfortable working in English and Bahasa Indonesia.'
  const { byId } = await runPlanner({ ...profile, controls: [WHY], ai: model('c-why', text) })
  assert.equal(byId['c-why']?.value, text)
})

test('UAT-043: jawaban karangan "design tokens, UX review" untuk pertanyaan pemakaian AI ditolak; jawaban berdasar profil lolos', async () => {
  const bad = await runPlanner({ ...profile, controls: [USE_AI], ai: model('c-ai', fx.uat043.fabricatedUse) })
  assert.equal(bad.byId['c-ai'], undefined)
  assert.deepEqual(bad.asked, [fx.uat043.howDoYouUseAi])
  const good = await runPlanner({ ...profile, controls: [USE_AI], ai: model('c-ai', fx.uat043.groundedUse) })
  assert.equal(good.byId['c-ai']?.value, fx.uat043.groundedUse)
})

test('BL-025: model menulis "ICIC-APTIKOM, 2025" ditolak; prompt memuat tahun yang benar (2026) dan tidak memuat tanggal isian', async () => {
  const wrong = await runPlanner({ ...profile, controls: [WHY], ai: model('c-why', 'My paper at ICIC-APTIKOM, 2025, describes an autonomous AI agent.') })
  assert.equal(wrong.byId['c-why'], undefined)
  const right = await runPlanner({ ...profile, controls: [WHY], ai: model('c-why', 'My paper at ICIC-APTIKOM, 2026, describes an autonomous AI agent.') })
  assert.equal(right.byId['c-why']?.source, 'ai')
  const prompt = right.requests[0].user
  assert.match(prompt, /Applicant-Centered Autonomous AI Agent for Job Vacancy Application \(Publikasi, ICIC-APTIKOM, 2026\)/)
  assert.doesNotMatch(prompt, /ICIC-APTIKOM, 2025/)
})

test('UAT-025: IPK 3.25 (syarat lowongan Grab) ditulis sebagai milik kandidat ditolak; IPK profil 3.79 lolos', async () => {
  const bad = await runPlanner({ ...profile, controls: [WHY], ai: model('c-why', 'I am a final-year student with a GPA of 3.25.') })
  assert.equal(bad.byId['c-why'], undefined)
  const good = await runPlanner({ ...profile, controls: [WHY], ai: model('c-why', 'I am a final-year student with a GPA of 3.79.') })
  assert.equal(good.byId['c-why']?.source, 'ai')
})

test('prompt perencana memuat tingkat bahasa, aturan klaim bahasa, dan aturan kegiatan pemakaian AI', async () => {
  const { requests } = await runPlanner({ ...profile, controls: [WHY], ai: model('c-why', 'I like testing.') })
  const { system, user } = requests[0]
  assert.match(user, /Languages and proficiency \(scale 1-5/)
  assert.match(user, /- English: 3 \(working proficiency \(intermediate\)\)/)
  assert.match(user, /- Indonesian: 5 \(native or fluent\)/)
  assert.match(system, /"fluent", "native" or "bilingual" only for level 4-5/)
  assert.match(system, /use the year shown for it in the achievements list/)
  assert.match(system, /design tokens, UX review/)
})
