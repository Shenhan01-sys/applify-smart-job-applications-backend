// Tes unit untuk services/essay-grounding (checkEssayGrounding, unsupportedActivities): memeriksa jawaban esai AI agar tidak mengarang kegiatan, bahasa, tahun penghargaan, atau IPK yang tidak ada di profil.
// Data dari fixture JSON profil (tidak diubah). Fungsi murni tanpa mock. Padanan Laravel: unit test validator kustom. Jalankan: npx tsx --test tests/essay-grounding-g1.test.ts
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { readFileSync } from 'node:fs'  // Impor readFileSync dari node:fs
import path from 'node:path'  // Impor path dari node:path
import { fileURLToPath } from 'node:url'  // Impor fileURLToPath dari node:url
import { checkEssayGrounding, unsupportedActivities } from '../services/essay-grounding.js'  // Impor checkEssayGrounding, unsupportedActivities dari ../services/essay-grounding.js
import { buildClaimFacts } from '../services/claim-guards.js'  // Impor buildClaimFacts dari ../services/claim-guards.js

// STATUS UAT-043: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/essay-grounding-g1.test.ts) | E2E BELUM
// STATUS UAT-060: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/essay-grounding-g1.test.ts) | E2E BELUM
/**
 * REQ-071 G1 pada pemeriksa esai: kegiatan karangan untuk pertanyaan "bagaimana kamu memakai AI" (UAT-043, Lever Insider One) dan
 * klaim bahasa, IPK, serta tahun penghargaan lewat `claimFacts` (UAT-060, UAT-025, BL-025). Fakta: baris production pengguna uji.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url))
const fx = JSON.parse(readFileSync(path.join(HERE, 'fixtures', 'g1-honesty-rows.json'), 'utf8'))  // Baca fixture profil
const u = fx.uat043  // Bagian fixture untuk kasus ini
const facts = buildClaimFacts({ skills: fx.skills, education: fx.education, achievements: fx.achievements })  // Fakta klaim dari profil

// Tes: dua jawaban karangan ditolak karena kegiatan yang tidak ada di profil
test('UAT-043: dua jawaban karangan Insider One ditolak karena kegiatan yang tidak ada di profil', () => {
  const a = checkEssayGrounding({ answer: u.fabricatedUse, factsText: u.factsText, question: u.howDoYouUseAi })  // Panggil checkEssayGrounding
  assert.equal(a.ok, false)  // Cek: a.ok sama dengan false
  assert.ok(a.reasons.includes('activity:design tokens'), a.reasons.join(','))  // Cek: a.reasons.includes('activity:design tokens') bernilai benar
  assert.ok(a.reasons.includes('activity:ui prototyping'), a.reasons.join(','))  // Cek: a.reasons.includes('activity:ui prototyping') bernilai benar
  const b = checkEssayGrounding({ answer: u.fabricatedAssistants, factsText: u.factsText, question: u.whichAssistants })  // Panggil checkEssayGrounding
  assert.equal(b.ok, false)  // Cek: b.ok sama dengan false
  assert.ok(b.reasons.some((r) => r.startsWith('activity:') && /ux review|copy|frontend/.test(r)), b.reasons.join(','))
})

// Tes: jawaban yang hanya memakai alat dan kegiatan di profil lolos; kegiatan umum (coding, debugging) juga lolos
test('UAT-043: jawaban yang hanya memakai alat dan kegiatan di profil lolos; kegiatan umum (coding, debugging) tidak dihitung', () => {
  assert.deepEqual(checkEssayGrounding({ answer: u.groundedUse, factsText: u.factsText, question: u.howDoYouUseAi }), { ok: true, reasons: [] })
  assert.equal(checkEssayGrounding({ answer: 'I use Claude for coding and debugging.', factsText: u.factsText, question: u.howDoYouUseAi }).ok, true)
  // Klausa baru sesudah daftar bukan bagian daftar kegiatan.
  assert.deepEqual(unsupportedActivities(u.groundedUse, u.howDoYouUseAi, u.factsText), [])
})

// Tes: pemeriksaan kegiatan hanya untuk pertanyaan pemakaian AI atau alat
test('UAT-043: pemeriksaan kegiatan hanya untuk pertanyaan pemakaian AI atau alat', () => {
  assert.deepEqual(unsupportedActivities(u.fabricatedUse, 'Why are you interested in this role?', u.factsText), [])
  assert.deepEqual(unsupportedActivities(u.fabricatedUse, undefined, u.factsText), [])
  assert.ok(unsupportedActivities(u.fabricatedUse, 'Bagaimana Anda menggunakan AI dalam pekerjaan sehari-hari?', u.factsText).length > 0)
})

// Tes: klaim fluent untuk English tingkat 3 ditolak, kalimat yang sesuai lolos
test('UAT-060 lewat pemeriksa esai: klaim fluent untuk English tingkat 3 ditolak, kalimat yang sesuai tingkat lolos', () => {
  const base = { factsText: u.factsText, question: 'Why do you want to work at Team Online?', claimFacts: facts }
  const bad = checkEssayGrounding({ ...base, answer: 'I like testing. I am fluent in English and Indonesian.' })  // Panggil checkEssayGrounding
  assert.deepEqual(bad, { ok: false, reasons: ['language:english:fluent'] })  // Cek: bad berisi sama persis dengan { ok: false, reasons: ['language:english:fluent'] }
  assert.equal(checkEssayGrounding({ ...base, answer: 'I like testing. I am fluent in Indonesian and comfortable working in English.' }).ok, true)
  // Tanpa claimFacts pemeriksaan bahasa dilewati (perilaku lama).
  assert.equal(checkEssayGrounding({ ...base, claimFacts: undefined, answer: 'I like testing. I am fluent in English and Indonesian.' }).ok, true)
})

// Tes: tahun penghargaan dan IPK mengikuti profil
test('BL-025 dan UAT-025 lewat pemeriksa esai: tahun penghargaan dan IPK mengikuti profil', () => {
  const base = { factsText: `${u.factsText}\nICIC-APTIKOM\nIEEE\nGPA`, question: 'Tell us about yourself', claimFacts: facts }
  assert.deepEqual(checkEssayGrounding({ ...base, answer: 'My paper at ICIC-APTIKOM, 2025, describes an autonomous AI agent.' }).reasons, ['achievement_year:icic aptikom:2025'])
  assert.equal(checkEssayGrounding({ ...base, answer: 'My paper at ICIC-APTIKOM, 2026, describes an autonomous AI agent.' }).ok, true)
  assert.deepEqual(checkEssayGrounding({ ...base, answer: 'My GPA is 3.25.' }).reasons, ['gpa:3.25'])
  assert.equal(checkEssayGrounding({ ...base, answer: 'My GPA is 3.79.' }).ok, true)  // Cek: checkEssayGrounding({ ...base, answer: 'My GPA is 3.79.' }).ok sama dengan true
})
