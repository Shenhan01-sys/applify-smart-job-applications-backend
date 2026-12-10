// Tes unit untuk services/linkedin-import.ts (normalizeExtraction): gelar dari model harus punya dasar di teks PDF (grounding).
// Jenis: unit murni, teks SINTETIS, tanpa jaringan. Jalankan: npx tsx --test tests/linkedin-import-degree-grounding.test.ts
// Padanan Laravel: tes validasi/normalisasi hasil import CV dengan data provider banyak kasus.
import { test } from 'node:test'
import assert from 'node:assert/strict'  // strict assertions
import { NOW } from './helpers/linkedinFixture.ts'  // NOW: tanggal tetap supaya hasil tes tidak berubah menurut hari
import { normalizeExtraction } from '../services/linkedin-import.ts'  // normalizeExtraction: rapikan dan saring hasil ekstraksi AI

/**
 * Gelar yang dijawab model dalam bentuk lain dari PDF ("Bachelor of Science" padahal PDF menulis "B.Sc.") tidak boleh
 * dikosongkan: padanan yang pasti dianggap ada di teks sumber. Gelar yang tidak ada padanannya di PDF tetap dibuang
 * (grounding). Semua teks SINTETIS. Tanpa jaringan.
 */

// Pembantu: panggil normalizeExtraction dengan satu pendidikan fiktif.
const norm = (degree: string, sourceText: string) =>
  normalizeExtraction(  // hasil ekstraksi AI tiruan
    { education: [{ school: 'Universitas Contoh Nusantara', degree, field: 'Computer Science', years: '2019 - 2023' }] },  // satu pendidikan dengan gelar yang diuji
    { sourceText, now: NOW },  // opsi: teks sumber PDF dan tanggal tetap
  )
// Pembantu: ambil pasangan [gelar, bidang] dari hasil.
const out = (degree: string, sourceText: string) => norm(degree, sourceText).education.map((e) => [e.degree, e.field_of_study])

// Pembantu: bangun teks PDF tiruan dengan satu baris gelar.
const src = (degreeLine: string) => `Universitas Contoh Nusantara | ${degreeLine} Computer Science 2019 - 2023`

// Perilaku: model menulis nama lengkap sedangkan PDF menulis singkatan; gelar dipertahankan, bidang tidak naik jadi gelar.
test('model menulis nama lengkap, PDF menulis singkatan: gelar dipertahankan dan bidang tidak naik jadi gelar', () => {
  assert.deepEqual(out('Bachelor of Science', src('B.Sc.')), [['Bachelor of Science', 'Computer Science']])  // B.Sc. = Bachelor of Science
  assert.deepEqual(out('Bachelor of Science', src('BSc')), [['Bachelor of Science', 'Computer Science']])  // BSc juga
  assert.deepEqual(out('Bachelor of Arts', src('B.A.')), [['Bachelor of Arts', 'Computer Science']])  // B.A.
  assert.deepEqual(out('Bachelor of Engineering', src('B.Eng.')), [['Bachelor of Engineering', 'Computer Science']])  // B.Eng.
  assert.deepEqual(out('Master of Science', src('M.Sc.')), [['Master of Science', 'Computer Science']])  // M.Sc.
  assert.deepEqual(out('Master of Business Administration', src('MBA')), [['Master of Business Administration', 'Computer Science']])  // MBA
  assert.deepEqual(out('Sarjana Komputer', src('S.Kom.')), [['Sarjana Komputer', 'Computer Science']])  // S.Kom. = Sarjana Komputer
})

// Perilaku: kebalikannya (model singkat, PDF lengkap) dan jenjang umum.
test('model menulis singkatan, PDF menulis nama lengkap, dan jenjang umum (S1, Sarjana, Bachelor)', () => {
  assert.deepEqual(out('B.Sc.', src('Bachelor of Science')), [['B.Sc.', 'Computer Science']])  // singkatan vs nama lengkap
  assert.deepEqual(out('S1', src('Sarjana')), [['S1', 'Computer Science']])  // S1 vs Sarjana
  assert.deepEqual(out('Sarjana', src('S1')), [['Sarjana', 'Computer Science']])  // Sarjana vs S1
  assert.deepEqual(out('Bachelor', src('S1')), [['Bachelor', 'Computer Science']])  // Bachelor vs S1
  assert.deepEqual(out('S2', src('Magister')), [['S2', 'Computer Science']])  // S2 vs Magister
  assert.deepEqual(out('Diploma III', src('D3')), [['Diploma III', 'Computer Science']])  // Diploma III vs D3
})

// Perilaku: tulisan yang persis sama tetap lolos.
test('tulisan yang persis sama di PDF tetap lolos seperti sebelumnya', () => {
  assert.deepEqual(out('Bachelor of Science', src('Bachelor of Science in')), [['Bachelor of Science', 'Computer Science']])  // tulisan sama, gelar tetap
})

// Perilaku: gelar tanpa padanan di PDF dikosongkan (bidang naik jadi gelar); tidak ada gelar karangan.
test('gelar tanpa padanan di PDF tetap dikosongkan: bidang naik menjadi gelar, tidak ada karangan', () => {
  // PDF B.Sc., model mengarang Master of Science
  assert.deepEqual(out('Master of Science', src('B.Sc.')), [['Computer Science', null]])  // model mengarang Master padahal PDF B.Sc.
  // PDF B.Sc., model menulis Bachelor of Arts (gelar lain)
  assert.deepEqual(out('Bachelor of Arts', src('B.Sc.')), [['Computer Science', null]])  // model menulis gelar lain
  // PDF tidak menyebut gelar sama sekali
  assert.deepEqual(out('Bachelor of Science', 'Universitas Contoh Nusantara\nComputer Science 2019 - 2023'), [['Computer Science', null]])  // PDF tidak menyebut gelar
  // D3 bukan S1
  assert.deepEqual(out('D3', src('S1')), [['Computer Science', null]])  // D3 bukan S1
})

// Perilaku: singkatan dua huruf yang juga kata biasa tidak dianggap bukti (MS Office bukan Master of Science).
test('singkatan dua huruf yang juga kata biasa tidak dipakai sebagai bukti ("MS Office" bukan Master of Science)', () => {
  assert.deepEqual(out('Master of Science', 'Universitas Contoh Nusantara | Computer Science 2019 - 2023\nSkills: MS Office'), [['Computer Science', null]])  // gelar dikosongkan karena hanya "MS Office"
})
