// Tes unit untuk services/claim-guards.ts (findClaimGuardViolations, applyClaimGuards, rewriteLanguageOverclaims, dan lainnya): penjaga klaim agar surat lamaran tidak melebih-lebihkan bahasa, IPK, status studi, atau tahun penghargaan.
// Data uji dibaca dari fixture JSON di tests/fixtures (baris profil nyata yang sudah disamarkan). Fixture tidak diubah. Salinan source untuk Edge Function dibandingkan teks per teks di tes terakhir.
// Padanan Laravel: unit test class pemeriksa kalimat dengan data provider. Jalankan: npx tsx --test tests/claim-guards.test.ts
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { readFileSync } from 'node:fs'  // Impor readFileSync dari node:fs
import path from 'node:path'  // Impor path dari node:path
import { fileURLToPath } from 'node:url'  // Impor fileURLToPath dari node:url
import {  // Impor fungsi dan tipe dari claim-guards
  achievementYearFacts,  // Impor achievementYearFacts
  applyClaimGuards,  // Impor applyClaimGuards
  buildClaimFacts,  // Impor buildClaimFacts
  canonicalAchievementYear,  // Impor canonicalAchievementYear
  claimGuardRules,  // Impor claimGuardRules
  dropViolatingSentences,  // Impor dropViolatingSentences
  educationPromptLines,  // Impor educationPromptLines
  findClaimGuardViolations,  // Impor findClaimGuardViolations
  gpaFactsFromRows,  // Impor gpaFactsFromRows
  languageFactsFromRows,  // Impor languageFactsFromRows
  languagePromptLines,  // Impor languagePromptLines
  rewriteLanguageOverclaims,  // Impor rewriteLanguageOverclaims
  withCanonicalAchievementYears,  // Impor withCanonicalAchievementYears
} from '../services/claim-guards.js'  // Sumber impor: ../services/claim-guards.js
import { buildAchievementLines } from '../services/profile-context.js'  // Impor buildAchievementLines dari ../services/profile-context.js

// STATUS UAT-060: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/claim-guards.test.ts) | E2E BELUM
// STATUS UAT-025: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/claim-guards.test.ts) | E2E BELUM
// STATUS BL-025: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/claim-guards.test.ts) | E2E BELUM
/**
 * REQ-071 G1, kejujuran isi AI. Fixture: baris production pengguna uji (tests/fixtures/g1-honesty-rows.json) dan teks yang benar-benar
 * dihasilkan model (jawaban "Mengapa tertarik" Team Online, strategi Grab, surat BJAK/Grab/amarbank).
 */
const HERE = path.dirname(fileURLToPath(import.meta.url))
const fx = JSON.parse(readFileSync(path.join(HERE, 'fixtures', 'g1-honesty-rows.json'), 'utf8'))  // Baca fixture jujur (baris profil, skill, pendidikan, penghargaan)
const teamOnline = JSON.parse(readFileSync(path.join(HERE, 'fixtures', 'uat062-team-online-answers.json'), 'utf8'))  // Baca fixture jawaban lowongan tim online

const langs = languageFactsFromRows(fx.skills)  // Daftar bahasa dari baris skill
const facts = buildClaimFacts({ skills: fx.skills, education: fx.education, achievements: fx.achievements })  // Fakta klaim gabungan dari profil
const codes = (text: string, f = facts) => findClaimGuardViolations(text, f).map((v) => v.code)  // Pembantu: kode pelanggaran suatu teks terhadap fakta

// ───────────────────────────────────────────────────────────── 1. UAT-060 kemahiran bahasa

// Tes: bahasa dibaca dari user_skills kategori language lengkap dengan tingkatnya
test('bahasa dibaca dari user_skills kategori language, lengkap dengan tingkatnya', () => {
  assert.deepEqual(langs, [  // Daftar bahasa yang diharapkan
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

// Tes: kalimat asli "fluent in English and Indonesian" (English hanya 3 dari 5) ditandai dan ditulis ulang
test('UAT-060: kalimat asli "I am fluent in English and Indonesian" (English 3 dari 5) ditandai dan ditulis ulang sesuai tingkat', () => {
  const original = teamOnline.answers.at(-1).answer as string  // Kalimat asli dari fixture
  assert.ok(original.includes(teamOnline.overclaim))  // Cek: original.includes(teamOnline.overclaim) bernilai benar
  assert.deepEqual(codes(original), ['language:english:fluent'])  // Cek: codes(original) berisi sama persis dengan ['language:english:fluent']
  const r = applyClaimGuards(original, facts)  // Terapkan penjaga klaim
  assert.equal(r.rewritten, true)  // Cek: r.rewritten sama dengan true
  assert.ok(r.text.includes('I am fluent in Indonesian and comfortable working in English, which helps in communicating'), r.text)  // Teks hasil sudah ditulis ulang tanpa klaim berlebih
  assert.ok(!/fluent in English/i.test(r.text))  // Cek: /fluent in English/i.test(r.text) bernilai salah
  assert.deepEqual(r.violations, [], 'sesudah ditulis ulang tidak ada pelanggaran')  // Cek: r.violations berisi sama persis dengan [] (sesudah ditulis ulang tidak ada pelanggaran)
  // Bagian lain jawaban tidak disentuh.
  assert.equal(r.text.replace('I am fluent in Indonesian and comfortable working in English', teamOnline.overclaim), original)
})

// Tes: tingkat 5, 4, 3, 1-2: klaim fasih, penutur asli, dan kemampuan kerja yang boleh dan tidak
test('tingkat 5, 4, 3, 1-2: klaim yang boleh dan tidak boleh', () => {
  const at = (level: number): ReturnType<typeof buildClaimFacts> => ({ languages: [{ name: 'English', key: 'english', level }] })  // Fakta dengan satu bahasa dan tingkat tertentu
  const fluent = 'I am fluent in English.'  // Klaim fasih
  const native = 'I am a native English speaker.'  // Klaim penutur asli
  const working = 'I have working proficiency in English.'  // Klaim kemampuan kerja
  const conversational = 'I am conversational in English.'  // Klaim percakapan
  assert.deepEqual([5, 4, 3, 2, 1].map((l) => codes(fluent, at(l))), [[], [], ['language:english:fluent'], ['language:english:fluent'], ['language:english:fluent']])  // Fasih hanya boleh untuk tingkat 4 ke atas
  assert.deepEqual([5, 4, 3].map((l) => codes(native, at(l))), [[], ['language:english:native'], ['language:english:native']])
  assert.deepEqual([5, 4, 3, 2, 1].map((l) => codes(working, at(l))), [[], [], [], ['language:english:working'], ['language:english:working']])
  assert.deepEqual(codes(conversational, at(2)), ['language:english:working'])  // Cek: codes(conversational, at(2)) berisi sama persis dengan ['language:english:working']
  assert.deepEqual(codes(conversational, at(3)), [])  // Cek: codes(conversational, at(3)) berisi sama persis dengan []
})

// Tes: kalimat yang benar tidak ditandai (kopula netral, penutur asli bahasa tingkat 5, comfortable working)
test('kalimat yang benar tidak ditandai: kopula netral, penutur asli bahasa tingkat 5, "comfortable working in" (jawaban Kredivo)', () => {
  assert.deepEqual(codes('I am comfortable working in English and Bahasa Indonesia.'), [])  // Tidak ada pelanggaran
  assert.deepEqual(codes('I am a native Indonesian speaker and can work in English, which helps with colleagues.'), [])
  assert.deepEqual(codes('I communicate clearly in English, Indonesian and Mandarin.'), [])
  assert.deepEqual(codes('I am not fluent in Mandarin yet.'), [], 'penyangkalan bukan klaim')  // Cek: codes('I am not fluent in Mandarin yet.') berisi sama persis dengan [] (penyangkalan bukan klaim)
  assert.deepEqual(codes('I am learning to be fluent in Mandarin.'), [])  // Cek: codes('I am learning to be fluent in Mandarin.') berisi sama persis dengan []
  assert.deepEqual(codes('I hold an advanced degree in English literature.'), [], 'gelar bukan kemahiran')  // Cek: codes('I hold an advanced degree in English literature.') berisi sama persis dengan [] (gelar bukan kemahiran)
  assert.deepEqual(codes('I have basic proficiency in English.'), [], '"basic proficiency" bukan klaim fasih')  // Cek: codes('I have basic proficiency in English.') berisi sama persis dengan [] ("basic proficiency" bukan klaim fasih)
})

// Tes: bentuk klaim lain: bahasa lebih dulu, daftar bahasa, bahasa Indonesia, dan bahasa yang tidak ada di profil
test('bentuk klaim lain: bahasa lebih dulu, daftar bahasa, bahasa Indonesia, bahasa yang tidak ada di profil', () => {
  assert.deepEqual(codes('I speak English fluently.'), ['language:english:fluent'])  // Cek: codes('I speak English fluently.') berisi sama persis dengan ['language:english:fluent']
  assert.deepEqual(codes('English and Indonesian are my native languages.'), ['language:english:native'])  // Daftar bahasa asli
  assert.deepEqual(codes('Bilingual in English and Indonesian.'), ['language:english:native'])
  assert.deepEqual(codes('Saya fasih berbahasa Inggris dan Indonesia.'), ['language:english:fluent'])
  assert.deepEqual(codes('Saya mahir bahasa Mandarin.'), ['language:mandarin:fluent'])
  assert.deepEqual(codes('I am fluent in French.'), ['language:french:fluent'], 'bahasa yang tidak terdaftar tidak punya dasar')  // Cek: codes('I am fluent in French.') berisi sama persis dengan ['language:french:fluent']
  // Profil tanpa bahasa: klaim apa pun tidak berdasar. Fakta null (pemanggil tidak punya data): dilewati.
  assert.deepEqual(codes('I am fluent in English.', { languages: [] }), ['language:english:fluent'])
  assert.deepEqual(codes('I am fluent in English.', {}), [])  // Cek: codes('I am fluent in English.', {}) berisi sama persis dengan []
  assert.deepEqual(findClaimGuardViolations('I am fluent in English.', null), [])  // Cek: findClaimGuardViolations('I am fluent in English.', null) berisi sama persis dengan []
})

// Tes: penulisan ulang untuk Indonesia, awal kalimat, dan tiga bahasa; bentuk tidak aman dibiarkan untuk ditolak
test('penulisan ulang: Indonesia, awal kalimat, tiga bahasa; bentuk yang tidak aman dibiarkan untuk ditolak', () => {
  const rw = (t: string) => rewriteLanguageOverclaims(t, langs)  // Pembantu penulis ulang
  assert.equal(rw('Saya fasih berbahasa Inggris dan Indonesia.').text, 'Saya fasih berbahasa Indonesia dan nyaman bekerja dalam bahasa Inggris.')
  assert.equal(rw('Bilingual in English and Indonesian, with strong command of Python.').text, 'Fluent in Indonesian and comfortable working in English, with strong command of Python.')
  assert.equal(rw('I am fluent in English, Indonesian and Mandarin.').text, 'I am fluent in Indonesian and comfortable working in English and Mandarin.')
  // Bukan bentuk "<kopula> fluent in X": tidak ditulis ulang (pemanggil menolaknya).
  assert.equal(rw('I speak fluent English every day.').changed, false)
  assert.equal(rw('I am a fluent English speaker.').changed, false)  // Cek: rw('I am a fluent English speaker.').changed sama dengan false
  assert.equal(rw('I am fluent in French and English.').changed, false, 'bahasa tidak terdaftar: tidak ditebak')  // Cek: rw('I am fluent in French and English.').changed sama dengan false (bahasa tidak terdaftar: tidak ditebak)
  // Tidak ada yang berlebih: teks tidak berubah.
  const ok = 'I am fluent in Indonesian and comfortable working in English.'
  assert.deepEqual(rw(ok), { text: ok, changed: false })  // Cek: rw(ok) berisi sama persis dengan { text: ok, changed: false }
})

// Tes: prompt memuat daftar bahasa dengan tingkat dan aturan klaim sesuai data
test('prompt: daftar bahasa dengan tingkat dan aturan klaim sesuai data yang ada', () => {
  assert.deepEqual(languagePromptLines(langs).slice(0, 2), [  // Dua baris pertama prompt
    'Languages and proficiency (scale 1-5: 5 = native or fluent, 4 = fluent or professional, 3 = working or intermediate, 1-2 = basic):',
    '- English: 3 (working proficiency (intermediate))',
  ])
  assert.deepEqual(languagePromptLines([]), [])  // Cek: languagePromptLines([]) berisi sama persis dengan []
  const rules = claimGuardRules(facts).join('\n')  // Aturan klaim digabung
  assert.match(rules, /"fluent", "native" or "bilingual" only for level 4-5/)  // Cek: rules cocok dengan pola /"fluent", "native" or "bilingual" only for level 4-5/
  assert.match(rules, /use the year shown for it/)  // Cek: rules cocok dengan pola /use the year shown for it/
  assert.match(rules, /never say it is missing from the profile/)  // Cek: rules cocok dengan pola /never say it is missing from the profile/
  assert.match(claimGuardRules({ languages: [] }).join('\n'), /lists no languages/)  // Cek: claimGuardRules({ languages: [] }).join('\n') cocok dengan pola /lists no languages/
  assert.deepEqual(claimGuardRules(null), [])  // Cek: claimGuardRules(null) berisi sama persis dengan []
})

// ───────────────────────────────────────────────────────────── 2. BL-025 tahun penghargaan

// Tes: tahun penghargaan diambil dari deskripsi (2026), bukan tanggal isian 2025-01-01
test('BL-025: tahun ICIC-APTIKOM diambil dari deskripsi (2026), bukan dari tanggal isian 2025-01-01', () => {
  const [icic] = fx.achievements.filter((a: any) => a.issuer === 'ICIC-APTIKOM')  // Ambil penghargaan ICIC-APTIKOM
  assert.equal(canonicalAchievementYear(icic), '2026')  // Cek: canonicalAchievementYear(icic) sama dengan '2026'
  assert.equal(canonicalAchievementYear({ title: 'Udayana Business Plan Competition 2026', achievement_date: '2026-01-01' }), '2026', 'satu tahun di judul menang')  // Cek: satu tahun di judul menang
  assert.equal(canonicalAchievementYear({ title: 'Time Series Analysis Workshop', issuer: 'APTIKOM', achievement_date: '2025-01-01', description: '' }), '2025', 'tanpa petunjuk lain: tahun tanggal')  // Cek: tanpa petunjuk lain: tahun tanggal
  assert.equal(canonicalAchievementYear({ title: 'X', issuer: 'IEEE', achievement_date: '2025-03-04', description: 'IEEE members only, 2019 edition' }), '2025', 'tahun yang bukan di samping penyelenggara tidak dipakai')  // Cek: tahun yang bukan di samping penyelenggara tidak dipakai
  const before = buildAchievementLines(fx.achievements).find((l) => l.includes('Applicant-Centered'))  // Baris sebelum dikoreksi
  const after = buildAchievementLines(withCanonicalAchievementYears(fx.achievements)).find((l) => l.includes('Applicant-Centered'))  // Baris sesudah dikoreksi
  assert.match(before as string, /ICIC-APTIKOM, 2025\)$/, 'sebelum perbaikan baris prompt memuat 2025 (akar masalah)')  // Cek: before as string cocok dengan pola /ICIC-APTIKOM, 2025\)$/ (sebelum perbaikan baris prompt memuat 2025 (akar masalah))
  assert.match(after as string, /ICIC-APTIKOM, 2026\)$/)  // Cek: after as string cocok dengan pola /ICIC-APTIKOM, 2026\)$/
  // Baris teks dan baris dengan tahun benar tidak berubah.
  assert.deepEqual(withCanonicalAchievementYears(['Juara 1 (2024)']), ['Juara 1 (2024)'])
  assert.equal(withCanonicalAchievementYears(fx.achievements)[0].achievement_date, '2025-01-01')  // Tanggal asli tidak diubah
})

// Tes: kalimat surat dengan tahun salah ditandai, yang benar lolos
test('BL-025: kalimat surat dengan tahun salah (kutipan buku bug) ditandai, yang benar lolos', () => {
  for (const s of fx.bl025.wrongYearLetterSentences) assert.deepEqual(codes(s), ['achievement_year:icic aptikom:2025'], s)  // Ulangi untuk setiap data: cek: codes(s) berisi sama persis dengan ['achievement_year:icic aptikom:2025']
  for (const s of fx.bl025.correctLetterSentences) assert.deepEqual(codes(s), [], s)  // Ulangi untuk setiap data: cek: codes(s) berisi sama persis dengan []
  const v = findClaimGuardViolations(fx.bl025.wrongYearLetterSentences[1], facts)[0]  // Ambil pelanggaran pertama
  assert.match(v.message, /2025.*Development of An Applicant-Centered.*2026/)  // Cek: v.message cocok dengan pola /2025.*Development of An Applicant-Centered.*2026/
})

// Tes: tahun diikat ke penghargaan terdekat; penyelenggara yang sama tidak saling mengacaukan
test('BL-025: tahun diikat ke penghargaan terdekat; penyelenggara yang sama tidak saling mengacaukan', () => {
  assert.deepEqual(codes('I attended the Time Series Analysis Workshop by APTIKOM in 2025.'), [], 'APTIKOM 2025 benar untuk workshop')  // Cek: APTIKOM 2025 benar untuk workshop
  assert.deepEqual(codes('Time Series Analysis Workshop (APTIKOM, 2025) and ICIC-APTIKOM (2026).'), [])
  assert.deepEqual(codes('In 2025 ICIC-APTIKOM accepted my paper.'), ['achievement_year:icic aptikom:2025'], 'tahun di depan nama')  // Cek: tahun di depan nama
  assert.deepEqual(codes('I joined UKDW in 2023 and published at IEEE.'), [], 'tahun yang tidak menempel pada penghargaan diabaikan')  // Cek: codes('I joined UKDW in 2023 and published at IEEE.') berisi sama persis dengan []
  assert.deepEqual(codes('I placed third at the Udayana Business Plan Competition in 2025.'), ['achievement_year:udayana business plan competition:2025'])  // Tahun salah ditandai
  assert.deepEqual(codes('Time Series Analysis Workshop by APTIKOM, 2026.'), ['achievement_year:aptikom:2026'])
  assert.equal(achievementYearFacts(fx.achievements).find((a) => a.title.startsWith('Development'))?.year, '2026')
})

// ───────────────────────────────────────────────────────────── 3. UAT-025 IPK

// Tes: strategi asli yang menyebut IPK dan status mahasiswa tidak ada di profil padahal ada ditandai
test('UAT-025: strategi asli Grab menyebut IPK dan status mahasiswa "tidak ada di profil" padahal ada, dan kalimatnya dibuang', () => {
  const notes = fx.uat025.aiNotes as string  // Catatan AI asli dari fixture
  const v = findClaimGuardViolations(notes, facts)  // Cari pelanggaran
  assert.deepEqual(v.map((x) => x.code), ['missing_fact:gpa'])  // Cek: v.map((x) => x.code) berisi sama persis dengan ['missing_fact:gpa']
  assert.match(v[0].sentence, /^Pastikan IPK minimal 3\.25/)  // Cek: v[0].sentence cocok dengan pola /^Pastikan IPK minimal 3\.25/
  const clean = dropViolatingSentences(notes, v)  // Buang kalimat yang melanggar
  assert.ok(!clean.includes('3.25') && !clean.includes('tidak ada di profil'))  // Cek: clean.includes('3.25') && !clean.includes('tidak ada di profil') bernilai salah
  assert.ok(clean.startsWith('Kekuatan utama Budi') && clean.endsWith('wawancara teknis.'), clean)
  // Tanpa data pendidikan di profil, kalimat yang sama bukan kebohongan.
  assert.deepEqual(codes(notes, { gpa: [], hasEducation: false }), [])
})

// Tes: IPK di surat harus IPK profil; syarat lowongan boleh disebut sebagai syarat
test('UAT-025: IPK di surat harus IPK profil; syarat lowongan boleh disebut sebagai syarat, bukan sebagai milik kandidat', () => {
  assert.deepEqual(codes('My GPA is 3.79/4.00 as an Information Systems student.'), [])
  assert.deepEqual(codes('IPK saya 3,79 dari 4,00.'), [])  // Cek: codes('IPK saya 3,79 dari 4,00.') berisi sama persis dengan []
  assert.deepEqual(codes('I hold a GPA of 3.8.'), [], 'pembulatan satu desimal')  // Cek: codes('I hold a GPA of 3.8.') berisi sama persis dengan [] (pembulatan satu desimal)
  assert.deepEqual(codes('My GPA is 3.25, above the cutoff.'), ['gpa:3.25'])  // Cek: codes('My GPA is 3.25, above the cutoff.') berisi sama persis dengan ['gpa:3.25']
  assert.deepEqual(codes('With 3.50 GPA, I fit the profile.'), ['gpa:3.50'])  // Cek: codes('With 3.50 GPA, I fit the profile.') berisi sama persis dengan ['gpa:3.50']
  assert.deepEqual(codes('Grab asks for a minimum GPA of 3.25/4.00, and mine is 3.79.'), [])
  assert.deepEqual(codes(fx.uat025.jobRequirementText), [], 'teks lowongan sendiri tidak ditandai')
  assert.deepEqual(codes('IPK 3.25 atau di atasnya diminta lowongan ini.'), [])  // Cek: codes('IPK 3.25 atau di atasnya diminta lowongan ini.') berisi sama persis dengan []
  // Profil tanpa IPK: angka IPK apa pun tidak berdasar.
  assert.deepEqual(codes('My GPA is 3.79.', { gpa: [], hasEducation: true }), ['gpa:3.79'])
})

// Tes: pendidikan di prompt memuat gelar, kampus, status studi, dan IPK
test('pendidikan di prompt: gelar, kampus, status studi, dan IPK', () => {
  assert.deepEqual(educationPromptLines(fx.education), [
    '- B.Sc. in Information Systems, Universitas Kristen Duta Wacana (UKDW), 2023 to present, currently studying, GPA 3.79/4.00',
  ])
  assert.deepEqual(gpaFactsFromRows(fx.education), [{ value: 3.79, scale: 4 }])  // Cek: gpaFactsFromRows(fx.education) berisi sama persis dengan [{ value: 3.79, scale: 4 }]
  assert.deepEqual(gpaFactsFromRows([{ gpa: null }, { gpa: '' }, { gpa: 0 }]), [])  // Cek: gpaFactsFromRows([{ gpa: null }, { gpa: '' }, { gpa: 0 }]) berisi sama persis dengan []
  assert.deepEqual(educationPromptLines([]), [])  // Cek: educationPromptLines([]) berisi sama persis dengan []
})

// Tes: membuang kalimat melanggar tidak mengubah jeda paragraf dan kalimat lain
test('buang kalimat: jeda paragraf dan kalimat lain tidak berubah', () => {
  const text = 'Kalimat satu. Kalimat dua salah.\n\nParagraf dua utuh.'  // Teks uji dengan dua paragraf
  const out = dropViolatingSentences(text, [{ kind: 'gpa', sentence: 'Kalimat dua salah.', claim: '', code: 'gpa:1', message: '' }])  // Panggil dropViolatingSentences
  assert.equal(out, 'Kalimat satu.\n\nParagraf dua utuh.')  // Cek: out sama dengan 'Kalimat satu.\n\nParagraf dua utuh.'
  assert.equal(dropViolatingSentences(text, []), text)  // Cek: dropViolatingSentences(text, []) sama dengan text
})

// ───────────────────────────────────────────────────────────── salinan Edge Function

// Tes: salinan claim-guards untuk Edge Function identik dengan source backend (paritas)
test('salinan claim-guards untuk Edge Function (supabase/functions/_shared/claim-guards.ts) identik dengan backend', (t) => {
  const copy = path.resolve(HERE, '..', '..', 'applify-smart-job-applications', 'supabase', 'functions', '_shared', 'claim-guards.ts')  // Jalur salinan di repo frontend
  let edge: string  // Isi salinan
  try {  // Coba baca
    edge = readFileSync(copy, 'utf8')
  } catch {  // Repo frontend tidak ada: lewati tes
    t.skip('repositori frontend tidak ada di sebelah backend')
    return
  }
  assert.equal(edge, readFileSync(path.join(HERE, '..', 'services', 'claim-guards.ts'), 'utf8'))  // Isi dua file harus sama persis
})
