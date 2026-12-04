import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkEssayGrounding, unsupportedActivities } from '../services/essay-grounding.js'
import { buildClaimFacts } from '../services/claim-guards.js'

// STATUS UAT-043: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/essay-grounding-g1.test.ts) | E2E BELUM
// STATUS UAT-060: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/essay-grounding-g1.test.ts) | E2E BELUM
/**
 * REQ-071 G1 pada pemeriksa esai: kegiatan karangan untuk pertanyaan "bagaimana kamu memakai AI" (UAT-043, Lever Insider One) dan
 * klaim bahasa, IPK, serta tahun penghargaan lewat `claimFacts` (UAT-060, UAT-025, BL-025). Fakta: baris production pengguna uji.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url))
const fx = JSON.parse(readFileSync(path.join(HERE, 'fixtures', 'g1-honesty-rows.json'), 'utf8'))
const u = fx.uat043
const facts = buildClaimFacts({ skills: fx.skills, education: fx.education, achievements: fx.achievements })

test('UAT-043: dua jawaban karangan Insider One ditolak karena kegiatan yang tidak ada di profil', () => {
  const a = checkEssayGrounding({ answer: u.fabricatedUse, factsText: u.factsText, question: u.howDoYouUseAi })
  assert.equal(a.ok, false)
  assert.ok(a.reasons.includes('activity:design tokens'), a.reasons.join(','))
  assert.ok(a.reasons.includes('activity:ui prototyping'), a.reasons.join(','))
  const b = checkEssayGrounding({ answer: u.fabricatedAssistants, factsText: u.factsText, question: u.whichAssistants })
  assert.equal(b.ok, false)
  assert.ok(b.reasons.some((r) => r.startsWith('activity:') && /ux review|copy|frontend/.test(r)), b.reasons.join(','))
})

test('UAT-043: jawaban yang hanya memakai alat dan kegiatan di profil lolos; kegiatan umum (coding, debugging) tidak dihitung', () => {
  assert.deepEqual(checkEssayGrounding({ answer: u.groundedUse, factsText: u.factsText, question: u.howDoYouUseAi }), { ok: true, reasons: [] })
  assert.equal(checkEssayGrounding({ answer: 'I use Claude for coding and debugging.', factsText: u.factsText, question: u.howDoYouUseAi }).ok, true)
  // Klausa baru sesudah daftar bukan bagian daftar kegiatan.
  assert.deepEqual(unsupportedActivities(u.groundedUse, u.howDoYouUseAi, u.factsText), [])
})

test('UAT-043: pemeriksaan kegiatan hanya untuk pertanyaan pemakaian AI atau alat', () => {
  assert.deepEqual(unsupportedActivities(u.fabricatedUse, 'Why are you interested in this role?', u.factsText), [])
  assert.deepEqual(unsupportedActivities(u.fabricatedUse, undefined, u.factsText), [])
  assert.ok(unsupportedActivities(u.fabricatedUse, 'Bagaimana Anda menggunakan AI dalam pekerjaan sehari-hari?', u.factsText).length > 0)
})

test('UAT-060 lewat pemeriksa esai: klaim fluent untuk English tingkat 3 ditolak, kalimat yang sesuai tingkat lolos', () => {
  const base = { factsText: u.factsText, question: 'Why do you want to work at Team Online?', claimFacts: facts }
  const bad = checkEssayGrounding({ ...base, answer: 'I like testing. I am fluent in English and Indonesian.' })
  assert.deepEqual(bad, { ok: false, reasons: ['language:english:fluent'] })
  assert.equal(checkEssayGrounding({ ...base, answer: 'I like testing. I am fluent in Indonesian and comfortable working in English.' }).ok, true)
  // Tanpa claimFacts pemeriksaan bahasa dilewati (perilaku lama).
  assert.equal(checkEssayGrounding({ ...base, claimFacts: undefined, answer: 'I like testing. I am fluent in English and Indonesian.' }).ok, true)
})

test('BL-025 dan UAT-025 lewat pemeriksa esai: tahun penghargaan dan IPK mengikuti profil', () => {
  const base = { factsText: `${u.factsText}\nICIC-APTIKOM\nIEEE\nGPA`, question: 'Tell us about yourself', claimFacts: facts }
  assert.deepEqual(checkEssayGrounding({ ...base, answer: 'My paper at ICIC-APTIKOM, 2025, describes an autonomous AI agent.' }).reasons, ['achievement_year:icic aptikom:2025'])
  assert.equal(checkEssayGrounding({ ...base, answer: 'My paper at ICIC-APTIKOM, 2026, describes an autonomous AI agent.' }).ok, true)
  assert.deepEqual(checkEssayGrounding({ ...base, answer: 'My GPA is 3.25.' }).reasons, ['gpa:3.25'])
  assert.equal(checkEssayGrounding({ ...base, answer: 'My GPA is 3.79.' }).ok, true)
})
