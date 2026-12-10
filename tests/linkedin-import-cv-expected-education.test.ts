// Tes unit untuk `parseYearRange` dan `normalizeExtraction` (services/linkedin-import.ts): tahun lulus berupa perkiraan
// ("Sep 2023 - Expected Mar 2027") pada CV mahasiswa tingkat akhir. Kata "Expected" dulu membuat seluruh pendidikan terbuang.
// Jenis tes: unit, data sintetis, tanpa jaringan. Jalankan: `npx tsx --test tests/linkedin-import-cv-expected-education.test.ts`.
import { test } from 'node:test'  // Runner tes bawaan Node
import assert from 'node:assert/strict'  // Assertion strict
import { NOW } from './helpers/linkedinFixture.ts'  // Tanggal acuan tetap
import { cleanPdfText, normalizeExtraction, parseWithRules, parseYearRange } from '../services/linkedin-import.ts'  // Fungsi parser dan normalisasi yang diuji

/**
 * Tahun lulus berupa perkiraan ("Sep 2023 - Expected Mar 2027") pada CV mahasiswa tingkat akhir. Sebelumnya kata
 * "Expected" membuat tahun akhir tidak terbaca, sehingga seluruh entri pendidikan terbuang. NOW = 2026-11-20.
 * Semua teks SINTETIS. Tanpa jaringan.
 */

const SRC = 'Universitas Contoh Nusantara (UCN), Bandung | B.Sc. Computer Science Sep 2023 - Expected Mar 2027'  // Teks sumber pendidikan dengan kata Expected
const norm = (raw: unknown, sourceText = SRC) => normalizeExtraction(raw, { sourceText, now: NOW })  // Pembantu: normalisasi dengan teks sumber bawaan
const row = (e: { institution: string; degree: string; field_of_study: string | null; start_year: number; end_year: number | null; is_current: boolean }) => [  // Pembantu: ubah satu baris pendidikan menjadi larik
  e.institution,  // Nama institusi
  e.degree,  // Gelar
  e.field_of_study,  // Bidang studi
  e.start_year,  // Tahun masuk
  e.end_year,  // Tahun lulus perkiraan
  e.is_current,  // Masih berjalan
]
const edu = (extra: Record<string, unknown>) => ({  // Pembantu: membuat hasil model dengan tambahan bidang
  education: [{ school: 'Universitas Contoh Nusantara (UCN)', degree: 'B.Sc.', field: 'Computer Science', ...extra }],
})
const EXPECTED_ROW = ['Universitas Contoh Nusantara (UCN)', 'B.Sc.', 'Computer Science', 2023, 2027, true]  // Baris yang diharapkan: berjalan, 2023 sampai 2027

// Perilaku: kata perkiraan (Expected, Exp., Anticipated, Est., Perkiraan, Rencana lulus) dibuang dan ditandai `expected`.
test('parseYearRange: kata perkiraan dibuang dan ditandai expected', () => {
  for (const text of [  // Dua belas penulisan
    'Sep 2023 - Expected Mar 2027',  // Expected baku
    'Sep 2023 - Expected graduation Mar 2027',  // Expected graduation
    'Sep 2023 - Expected: Mar 2027',  // Expected dengan titik dua
    'Sep 2023 - Exp. Mar 2027',  // Singkatan Exp.
    'Sep 2023 - Anticipated Mar 2027',  // Anticipated
    'Sep 2023 - Est. Mar 2027',  // Est.
    'Sep 2023 - Estimated Mar 2027',  // Estimated
    'Sep 2023 - Perkiraan Mar 2027',  // Perkiraan (Indonesia)
    'Sep 2023 - Rencana lulus Mar 2027',  // Rencana lulus (Indonesia)
    'Sep 2023 - Mar 2027 (expected)',  // Expected di akhir dalam kurung
    '2023 - 2027 (Expected)',  // Hanya tahun, expected di akhir
    '(2023 - Expected 2027)',  // Seluruh rentang dalam kurung
  ]) {
    assert.deepEqual(parseYearRange(text), { start: 2023, end: 2027, expected: true }, text)  // Semuanya menghasilkan mulai 2023, akhir 2027, expected true
  }
})

// Perilaku: rentang biasa tidak diberi penanda expected, dan kata "experience" bukan penanda.
test('parseYearRange: rentang biasa tidak diberi penanda expected, kata "experience" bukan penanda', () => {
  assert.deepEqual(parseYearRange('2019 - 2023'), { start: 2019, end: 2023 })  // Rentang biasa
  assert.deepEqual(parseYearRange('Sep 2023 - Present'), { start: 2023, end: 'present' })  // Sampai sekarang
  assert.deepEqual(parseYearRange('Experience 2019 - 2023'), { start: 2019, end: 2023 })  // "Experience" tidak dianggap penanda perkiraan
})

// Perilaku: "Sep 2023 - Expected Mar 2027" menjadi is_current true dengan end_year 2027 dan catatan untuk pengguna.
test('normalizeExtraction: "Sep 2023 - Expected Mar 2027" menjadi is_current true dengan end_year 2027 dan catatan', () => {
  const n = norm(edu({ years: 'Sep 2023 - Expected Mar 2027' }))  // Normalisasi hasil model
  assert.deepEqual(n.education.map(row), [EXPECTED_ROW])  // Sama dengan baris yang diharapkan
  assert.equal(n.dropped.education, 0)  // Tidak ada yang terbuang
  assert.ok(n.education[0].notes.some((t) => /perkiraan/i.test(t)), 'pengguna diberi tahu tahun lulus masih perkiraan')  // Pengguna diberi tahu bahwa tahun lulus perkiraan
})

// Perilaku: semua penulisan perkiraan dibaca sama.
test('normalizeExtraction: semua penulisan perkiraan dibaca sama', () => {
  for (const years of ['Sep 2023 - Exp. Mar 2027', 'Sep 2023 - Anticipated Mar 2027', 'Sep 2023 - Est. Mar 2027', 'Sep 2023 - Perkiraan Mar 2027', 'Sep 2023 - Rencana lulus Mar 2027', 'Sep 2023 - Mar 2027 (expected)', 'Sep 2023 - Expected graduation Mar 2027']) {  // Variasi penulisan perkiraan
    assert.deepEqual(norm(edu({ years })).education.map(row), [EXPECTED_ROW], years)  // Semuanya sama dengan baris yang diharapkan
  }
})

// Perilaku: tahun akhir di masa depan tanpa kata perkiraan juga is_current; tahun akhir yang sudah lewat tidak.
test('normalizeExtraction: tahun akhir di masa depan tanpa kata perkiraan juga is_current, tahun akhir yang sudah lewat tidak', () => {
  assert.deepEqual(norm(edu({ years: '2023 - 2027' })).education.map(row), [EXPECTED_ROW])  // 2023 - 2027 berjalan
  assert.deepEqual(norm(edu({ years: '2019 - 2023' })).education.map(row), [['Universitas Contoh Nusantara (UCN)', 'B.Sc.', 'Computer Science', 2019, 2023, false]])  // 2019 - 2023 selesai
  assert.deepEqual(norm(edu({ years: '2022 - Present' })).education.map(row), [['Universitas Contoh Nusantara (UCN)', 'B.Sc.', 'Computer Science', 2022, null, true]])  // 2022 - Present berjalan tanpa tahun akhir
})

// Perilaku: bentuk lain jawaban model (awal dan akhir terpisah, bendera, bidang perkiraan) tetap terbaca.
test('normalizeExtraction: bentuk lain jawaban model (bidang awal-akhir terpisah, bendera, bidang perkiraan) tetap terbaca', () => {
  for (const extra of [  // Sembilan bentuk bidang
    { start_year: 'Sep 2023', end_year: 'Expected Mar 2027' },  // Bidang awal dan akhir terpisah
    { start_year: 2023, end_year: 2027, expected: true },  // Bendera expected
    { start_year: 2023, end_year: 2027, is_expected: true },  // Bendera is_expected
    { start_year: 2023, end_year: 2027, expected_graduation: true },  // Bendera expected_graduation
    { start_year: 2023, expected_graduation: 'Mar 2027' },  // Perkiraan lulus bernilai teks
    { start_year: 2023, expected_end_year: 2027 },  // Tahun akhir perkiraan
    { years: 'Sep 2023', expected_graduation_date: 'Mar 2027' },  // Tanggal perkiraan lulus
    { years: '2023 - 2027', expected: true },  // Rentang tahun dengan bendera
    { start: 'Sep 2023', end: 'Mar 2027', is_current: true },  // Bidang start dan end dengan is_current
  ]) {
    assert.deepEqual(norm(edu(extra)).education.map(row), [EXPECTED_ROW], JSON.stringify(extra))  // Semua sama dengan baris yang diharapkan
  }
})

// Perilaku: perkiraan yang terlalu jauh, atau perkiraan tanpa tahun masuk, tetap dibuang dan dihitung.
// Kenapa penting: tahun masuk tidak boleh ditebak; data yang tidak pasti lebih baik dikosongkan.
test('normalizeExtraction: perkiraan yang jauh, atau perkiraan tanpa tahun masuk, tetap dibuang dan dihitung', () => {
  const far = norm(edu({ years: 'Sep 2023 - Expected 2040' }))  // Perkiraan tahun 2040
  assert.equal(far.education.length, 0)  // Tidak ada pendidikan
  assert.equal(far.dropped.education, 1)  // Satu dihitung terbuang
  const onlyExpected = norm(edu({ years: 'Expected Mar 2027' }))  // Perkiraan tanpa tahun masuk
  assert.equal(onlyExpected.education.length, 0, 'tahun masuk tidak diketahui, tidak ditebak')  // Tidak ditebak
  assert.equal(onlyExpected.dropped.education, 1)  // Satu dihitung terbuang
})

// Perilaku: parser aturan pada tata letak CV biasa membaca "Sep 2023 - Expected Mar 2027" sebagai rentang.
test('parser aturan, tata letak CV biasa: "Sep 2023 - Expected Mar 2027" terbaca sebagai rentang', () => {
  const text = cleanPdfText(['Rina Contoh\nPENDIDIKAN\nUniversitas Contoh Nusantara\nS1 Teknik Informatika | Sep 2023 - Expected Mar 2027\nIPK 3,75/4,00\n\nKEAHLIAN\nPython'])  // CV biasa dengan IPK
  const n = norm(parseWithRules(text), text)  // Parser aturan lalu normalisasi
  assert.deepEqual(n.education.map(row), [['Universitas Contoh Nusantara', 'S1', 'Teknik Informatika', 2023, 2027, true]])  // Satu pendidikan berjalan sampai 2027
  assert.equal(n.education[0].gpa, 3.75)  // IPK 3,75 terbaca
})
