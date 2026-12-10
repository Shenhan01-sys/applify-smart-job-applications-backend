// Tes unit untuk services/claim-guards.ts: pagar klaim agar surat lamaran tidak melebih-lebihkan pengalaman kerja atau gelar.
// Jenis: unit murni dengan data sintetis. Jalankan: npx tsx --test dengan nama file tes ini.
// Padanan Laravel: PHPUnit yang menguji service class pemfilter teks (assertStringNotContainsString).
// File ini punya salinan paritas di repo lain; bila source berubah, salinan harus ikut.
import { test } from 'node:test'
import assert from 'node:assert/strict'  // assert strict: gagal bila nilai tidak persis sama
import { applyClaimGuards, buildClaimFacts, educationPromptLines } from '../services/claim-guards.js'  // applyClaimGuards: koreksi teks AI; buildClaimFacts: hitung fakta dari profil; educationPromptLines: baris pendidikan untuk prompt

// Perilaku: kerja teknis dan studi berjalan tidak boleh dihitung sebagai total pengalaman kerja "3 tahun".
test('UAT-064: separates technical work and current study from total work', () => {
  // The technical end dates below are test assumptions; only the start month was supplied.
  const facts = buildClaimFacts({  // fakta pengalaman dihitung dari daftar kerja di bawah
    workExperiences: [  // tiga pengalaman kerja fiktif, sebagian tumpang tindih waktunya
      { role_title: 'Fitness Coach', start_date: '2023-12-01', end_date: '2025-12-01' },
      { role_title: 'Teaching Assistant IS', start_date: '2025-08-01', end_date: '2026-08-01' },
      { role_title: 'PM/Lead Dev SmartDev LMS', start_date: '2025-08-01', end_date: '2026-08-01' },
    ],
    education: [{ degree: 'B.Sc.', field_of_study: 'Information Systems', is_current: true, end_year: null }],  // satu pendidikan masih berjalan (is_current true, belum lulus)
  })
  for (const input of [  // tiga kalimat AI yang melebih-lebihkan "3 years"
    'I am a Web 3 Developer with 3 years of work experience across full-stack, blockchain and AI projects',
    'I have 3 years of work experience, mostly in software development',
    'I have 3 years of experience, and I work in Python, JavaScript',
  ]) assert.doesNotMatch(applyClaimGuards(input, facts).text, /3 years/)  // kalimat hasil koreksi tidak boleh lagi memuat "3 years"
  assert.match(applyClaimGuards('I hold a B.Sc. in Information Systems at University with a GPA of 3.79/4.00, and I am still studying', facts).text, /currently pursuing a B\.Sc\./)  // klaim gelar diubah jadi "sedang menempuh" (masih kuliah)
  assert.match(applyClaimGuards('Saya memiliki gelar B.Sc. di bidang Sistem Informasi', facts).text, /sedang menempuh gelar B\.Sc\./)  // versi bahasa Indonesia ikut dikoreksi
  assert.equal(applyClaimGuards('I have 3 years of work experience.', facts).text, 'I have 3 years of work experience.')  // kalimat yang sudah benar tidak diubah
  assert.equal(applyClaimGuards('I have 3 years of work experience. I am interested in software.', facts).text, 'I have 3 years of work experience. I am interested in software.')  // hanya kalimat bermasalah yang diganti, kalimat lain utuh
  assert.match(applyClaimGuards('Saya memiliki 3 tahun pengalaman di bidang software', facts).text, /sekitar 1 tahun/)  // "3 tahun" diganti perkiraan wajar "sekitar 1 tahun"
  assert.ok(facts.experience && facts.experience.totalYears > 2.6 && facts.experience.totalYears < 2.7)  // total tahun kerja sekitar 2,65 (antara 2,6 dan 2,7)
  assert.ok(facts.experience && facts.experience.relevantYears > 0.99 && facts.experience.relevantYears < 1.01)  // tahun relevan sekitar 1
  assert.match(educationPromptLines([{ degree: 'B.Sc.', is_current: true, end_year: null }]).join(' '), /currently studying/)  // prompt menyebut "currently studying" untuk gelar yang masih berjalan
})
