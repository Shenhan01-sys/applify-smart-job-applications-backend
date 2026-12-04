import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  achievementYearFacts,
  applyClaimGuards,
  buildClaimFacts,
  canonicalAchievementYear,
  claimGuardRules,
  dropViolatingSentences,
  educationPromptLines,
  findClaimGuardViolations,
  gpaFactsFromRows,
  languageFactsFromRows,
  languagePromptLines,
  rewriteLanguageOverclaims,
  withCanonicalAchievementYears,
} from '../services/claim-guards.js'
import { buildAchievementLines } from '../services/profile-context.js'

// STATUS UAT-060: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/claim-guards.test.ts) | E2E BELUM
// STATUS UAT-025: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/claim-guards.test.ts) | E2E BELUM
// STATUS BL-025: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/claim-guards.test.ts) | E2E BELUM
/**
 * REQ-071 G1, kejujuran isi AI. Fixture: baris production pengguna uji (tests/fixtures/g1-honesty-rows.json) dan teks yang benar-benar
 * dihasilkan model (jawaban "Mengapa tertarik" Team Online, strategi Grab, surat BJAK/Grab/amarbank).
 */
const HERE = path.dirname(fileURLToPath(import.meta.url))
const fx = JSON.parse(readFileSync(path.join(HERE, 'fixtures', 'g1-honesty-rows.json'), 'utf8'))
const teamOnline = JSON.parse(readFileSync(path.join(HERE, 'fixtures', 'uat062-team-online-answers.json'), 'utf8'))

const langs = languageFactsFromRows(fx.skills)
const facts = buildClaimFacts({ skills: fx.skills, education: fx.education, achievements: fx.achievements })
const codes = (text: string, f = facts) => findClaimGuardViolations(text, f).map((v) => v.code)

// ───────────────────────────────────────────────────────────── 1. UAT-060 kemahiran bahasa

test('bahasa dibaca dari user_skills kategori language, lengkap dengan tingkatnya', () => {
  assert.deepEqual(langs, [
    { name: 'English', key: 'english', level: 3 },
    { name: 'Mandarin', key: 'mandarin', level: 3 },
    { name: 'Indonesian', key: 'indonesian', level: 5 },
  ])
  // Nama bahasa dikenali walau kategorinya bukan language; skill teknis bukan bahasa.
  assert.deepEqual(languageFactsFromRows([{ name: 'Bahasa Inggris', category: 'technical', proficiency_level: 4 }, { name: 'Go', category: 'technical' }]), [
    { name: 'Bahasa Inggris', key: 'english', level: 4 },
  ])
  // Tanpa tingkat dianggap menengah (3).
  assert.equal(languageFactsFromRows([{ name: 'French', category: 'language', proficiency_level: null }])[0].level, 3)
})

test('UAT-060: kalimat asli "I am fluent in English and Indonesian" (English 3 dari 5) ditandai dan ditulis ulang sesuai tingkat', () => {
  const original = teamOnline.answers.at(-1).answer as string
  assert.ok(original.includes(teamOnline.overclaim))
  assert.deepEqual(codes(original), ['language:english:fluent'])
  const r = applyClaimGuards(original, facts)
  assert.equal(r.rewritten, true)
  assert.ok(r.text.includes('I am fluent in Indonesian and comfortable working in English, which helps in communicating'), r.text)
  assert.ok(!/fluent in English/i.test(r.text))
  assert.deepEqual(r.violations, [], 'sesudah ditulis ulang tidak ada pelanggaran')
  // Bagian lain jawaban tidak disentuh.
  assert.equal(r.text.replace('I am fluent in Indonesian and comfortable working in English', teamOnline.overclaim), original)
})

test('tingkat 5, 4, 3, 1-2: klaim yang boleh dan tidak boleh', () => {
  const at = (level: number): ReturnType<typeof buildClaimFacts> => ({ languages: [{ name: 'English', key: 'english', level }] })
  const fluent = 'I am fluent in English.'
  const native = 'I am a native English speaker.'
  const working = 'I have working proficiency in English.'
  const conversational = 'I am conversational in English.'
  assert.deepEqual([5, 4, 3, 2, 1].map((l) => codes(fluent, at(l))), [[], [], ['language:english:fluent'], ['language:english:fluent'], ['language:english:fluent']])
  assert.deepEqual([5, 4, 3].map((l) => codes(native, at(l))), [[], ['language:english:native'], ['language:english:native']])
  assert.deepEqual([5, 4, 3, 2, 1].map((l) => codes(working, at(l))), [[], [], [], ['language:english:working'], ['language:english:working']])
  assert.deepEqual(codes(conversational, at(2)), ['language:english:working'])
  assert.deepEqual(codes(conversational, at(3)), [])
})

test('kalimat yang benar tidak ditandai: kopula netral, penutur asli bahasa tingkat 5, "comfortable working in" (jawaban Kredivo)', () => {
  assert.deepEqual(codes('I am comfortable working in English and Bahasa Indonesia.'), [])
  assert.deepEqual(codes('I am a native Indonesian speaker and can work in English, which helps with colleagues.'), [])
  assert.deepEqual(codes('I communicate clearly in English, Indonesian and Mandarin.'), [])
  assert.deepEqual(codes('I am not fluent in Mandarin yet.'), [], 'penyangkalan bukan klaim')
  assert.deepEqual(codes('I am learning to be fluent in Mandarin.'), [])
  assert.deepEqual(codes('I hold an advanced degree in English literature.'), [], 'gelar bukan kemahiran')
  assert.deepEqual(codes('I have basic proficiency in English.'), [], '"basic proficiency" bukan klaim fasih')
})

test('bentuk klaim lain: bahasa lebih dulu, daftar bahasa, bahasa Indonesia, bahasa yang tidak ada di profil', () => {
  assert.deepEqual(codes('I speak English fluently.'), ['language:english:fluent'])
  assert.deepEqual(codes('English and Indonesian are my native languages.'), ['language:english:native'])
  assert.deepEqual(codes('Bilingual in English and Indonesian.'), ['language:english:native'])
  assert.deepEqual(codes('Saya fasih berbahasa Inggris dan Indonesia.'), ['language:english:fluent'])
  assert.deepEqual(codes('Saya mahir bahasa Mandarin.'), ['language:mandarin:fluent'])
  assert.deepEqual(codes('I am fluent in French.'), ['language:french:fluent'], 'bahasa yang tidak terdaftar tidak punya dasar')
  // Profil tanpa bahasa: klaim apa pun tidak berdasar. Fakta null (pemanggil tidak punya data): dilewati.
  assert.deepEqual(codes('I am fluent in English.', { languages: [] }), ['language:english:fluent'])
  assert.deepEqual(codes('I am fluent in English.', {}), [])
  assert.deepEqual(findClaimGuardViolations('I am fluent in English.', null), [])
})

test('penulisan ulang: Indonesia, awal kalimat, tiga bahasa; bentuk yang tidak aman dibiarkan untuk ditolak', () => {
  const rw = (t: string) => rewriteLanguageOverclaims(t, langs)
  assert.equal(rw('Saya fasih berbahasa Inggris dan Indonesia.').text, 'Saya fasih berbahasa Indonesia dan nyaman bekerja dalam bahasa Inggris.')
  assert.equal(rw('Bilingual in English and Indonesian, with strong command of Python.').text, 'Fluent in Indonesian and comfortable working in English, with strong command of Python.')
  assert.equal(rw('I am fluent in English, Indonesian and Mandarin.').text, 'I am fluent in Indonesian and comfortable working in English and Mandarin.')
  // Bukan bentuk "<kopula> fluent in X": tidak ditulis ulang (pemanggil menolaknya).
  assert.equal(rw('I speak fluent English every day.').changed, false)
  assert.equal(rw('I am a fluent English speaker.').changed, false)
  assert.equal(rw('I am fluent in French and English.').changed, false, 'bahasa tidak terdaftar: tidak ditebak')
  // Tidak ada yang berlebih: teks tidak berubah.
  const ok = 'I am fluent in Indonesian and comfortable working in English.'
  assert.deepEqual(rw(ok), { text: ok, changed: false })
})

test('prompt: daftar bahasa dengan tingkat dan aturan klaim sesuai data yang ada', () => {
  assert.deepEqual(languagePromptLines(langs).slice(0, 2), [
    'Languages and proficiency (scale 1-5: 5 = native or fluent, 4 = fluent or professional, 3 = working or intermediate, 1-2 = basic):',
    '- English: 3 (working proficiency (intermediate))',
  ])
  assert.deepEqual(languagePromptLines([]), [])
  const rules = claimGuardRules(facts).join('\n')
  assert.match(rules, /"fluent", "native" or "bilingual" only for level 4-5/)
  assert.match(rules, /use the year shown for it/)
  assert.match(rules, /never say it is missing from the profile/)
  assert.match(claimGuardRules({ languages: [] }).join('\n'), /lists no languages/)
  assert.deepEqual(claimGuardRules(null), [])
})

// ───────────────────────────────────────────────────────────── 2. BL-025 tahun penghargaan

test('BL-025: tahun ICIC-APTIKOM diambil dari deskripsi (2026), bukan dari tanggal isian 2025-01-01', () => {
  const [icic] = fx.achievements.filter((a: any) => a.issuer === 'ICIC-APTIKOM')
  assert.equal(canonicalAchievementYear(icic), '2026')
  assert.equal(canonicalAchievementYear({ title: 'Udayana Business Plan Competition 2026', achievement_date: '2026-01-01' }), '2026', 'satu tahun di judul menang')
  assert.equal(canonicalAchievementYear({ title: 'Time Series Analysis Workshop', issuer: 'APTIKOM', achievement_date: '2025-01-01', description: '' }), '2025', 'tanpa petunjuk lain: tahun tanggal')
  assert.equal(canonicalAchievementYear({ title: 'X', issuer: 'IEEE', achievement_date: '2025-03-04', description: 'IEEE members only, 2019 edition' }), '2025', 'tahun yang bukan di samping penyelenggara tidak dipakai')
  const before = buildAchievementLines(fx.achievements).find((l) => l.includes('Applicant-Centered'))
  const after = buildAchievementLines(withCanonicalAchievementYears(fx.achievements)).find((l) => l.includes('Applicant-Centered'))
  assert.match(before as string, /ICIC-APTIKOM, 2025\)$/, 'sebelum perbaikan baris prompt memuat 2025 (akar masalah)')
  assert.match(after as string, /ICIC-APTIKOM, 2026\)$/)
  // Baris teks dan baris dengan tahun benar tidak berubah.
  assert.deepEqual(withCanonicalAchievementYears(['Juara 1 (2024)']), ['Juara 1 (2024)'])
  assert.equal(withCanonicalAchievementYears(fx.achievements)[0].achievement_date, '2025-01-01')
})

test('BL-025: kalimat surat dengan tahun salah (kutipan buku bug) ditandai, yang benar lolos', () => {
  for (const s of fx.bl025.wrongYearLetterSentences) assert.deepEqual(codes(s), ['achievement_year:icic aptikom:2025'], s)
  for (const s of fx.bl025.correctLetterSentences) assert.deepEqual(codes(s), [], s)
  const v = findClaimGuardViolations(fx.bl025.wrongYearLetterSentences[1], facts)[0]
  assert.match(v.message, /2025.*Development of An Applicant-Centered.*2026/)
})

test('BL-025: tahun diikat ke penghargaan terdekat; penyelenggara yang sama tidak saling mengacaukan', () => {
  assert.deepEqual(codes('I attended the Time Series Analysis Workshop by APTIKOM in 2025.'), [], 'APTIKOM 2025 benar untuk workshop')
  assert.deepEqual(codes('Time Series Analysis Workshop (APTIKOM, 2025) and ICIC-APTIKOM (2026).'), [])
  assert.deepEqual(codes('In 2025 ICIC-APTIKOM accepted my paper.'), ['achievement_year:icic aptikom:2025'], 'tahun di depan nama')
  assert.deepEqual(codes('I joined UKDW in 2023 and published at IEEE.'), [], 'tahun yang tidak menempel pada penghargaan diabaikan')
  assert.deepEqual(codes('I placed third at the Udayana Business Plan Competition in 2025.'), ['achievement_year:udayana business plan competition:2025'])
  assert.deepEqual(codes('Time Series Analysis Workshop by APTIKOM, 2026.'), ['achievement_year:aptikom:2026'])
  assert.equal(achievementYearFacts(fx.achievements).find((a) => a.title.startsWith('Development'))?.year, '2026')
})

// ───────────────────────────────────────────────────────────── 3. UAT-025 IPK

test('UAT-025: strategi asli Grab menyebut IPK dan status mahasiswa "tidak ada di profil" padahal ada, dan kalimatnya dibuang', () => {
  const notes = fx.uat025.aiNotes as string
  const v = findClaimGuardViolations(notes, facts)
  assert.deepEqual(v.map((x) => x.code), ['missing_fact:gpa'])
  assert.match(v[0].sentence, /^Pastikan IPK minimal 3\.25/)
  const clean = dropViolatingSentences(notes, v)
  assert.ok(!clean.includes('3.25') && !clean.includes('tidak ada di profil'))
  assert.ok(clean.startsWith('Kekuatan utama Budi') && clean.endsWith('wawancara teknis.'), clean)
  // Tanpa data pendidikan di profil, kalimat yang sama bukan kebohongan.
  assert.deepEqual(codes(notes, { gpa: [], hasEducation: false }), [])
})

test('UAT-025: IPK di surat harus IPK profil; syarat lowongan boleh disebut sebagai syarat, bukan sebagai milik kandidat', () => {
  assert.deepEqual(codes('My GPA is 3.79/4.00 as an Information Systems student.'), [])
  assert.deepEqual(codes('IPK saya 3,79 dari 4,00.'), [])
  assert.deepEqual(codes('I hold a GPA of 3.8.'), [], 'pembulatan satu desimal')
  assert.deepEqual(codes('My GPA is 3.25, above the cutoff.'), ['gpa:3.25'])
  assert.deepEqual(codes('With 3.50 GPA, I fit the profile.'), ['gpa:3.50'])
  assert.deepEqual(codes('Grab asks for a minimum GPA of 3.25/4.00, and mine is 3.79.'), [])
  assert.deepEqual(codes(fx.uat025.jobRequirementText), [], 'teks lowongan sendiri tidak ditandai')
  assert.deepEqual(codes('IPK 3.25 atau di atasnya diminta lowongan ini.'), [])
  // Profil tanpa IPK: angka IPK apa pun tidak berdasar.
  assert.deepEqual(codes('My GPA is 3.79.', { gpa: [], hasEducation: true }), ['gpa:3.79'])
})

test('pendidikan di prompt: gelar, kampus, status studi, dan IPK', () => {
  assert.deepEqual(educationPromptLines(fx.education), [
    '- B.Sc. in Information Systems, Universitas Kristen Duta Wacana (UKDW), 2023 to present, currently studying, GPA 3.79/4.00',
  ])
  assert.deepEqual(gpaFactsFromRows(fx.education), [{ value: 3.79, scale: 4 }])
  assert.deepEqual(gpaFactsFromRows([{ gpa: null }, { gpa: '' }, { gpa: 0 }]), [])
  assert.deepEqual(educationPromptLines([]), [])
})

test('buang kalimat: jeda paragraf dan kalimat lain tidak berubah', () => {
  const text = 'Kalimat satu. Kalimat dua salah.\n\nParagraf dua utuh.'
  const out = dropViolatingSentences(text, [{ kind: 'gpa', sentence: 'Kalimat dua salah.', claim: '', code: 'gpa:1', message: '' }])
  assert.equal(out, 'Kalimat satu.\n\nParagraf dua utuh.')
  assert.equal(dropViolatingSentences(text, []), text)
})

// ───────────────────────────────────────────────────────────── salinan Edge Function

test('salinan claim-guards untuk Edge Function (supabase/functions/_shared/claim-guards.ts) identik dengan backend', (t) => {
  const copy = path.resolve(HERE, '..', '..', 'applify-smart-job-applications', 'supabase', 'functions', '_shared', 'claim-guards.ts')
  let edge: string
  try {
    edge = readFileSync(copy, 'utf8')
  } catch {
    t.skip('repositori frontend tidak ada di sebelah backend')
    return
  }
  assert.equal(edge, readFileSync(path.join(HERE, '..', 'services', 'claim-guards.ts'), 'utf8'))
})
