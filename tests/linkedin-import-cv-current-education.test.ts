// Tes unit untuk services/linkedin-import.ts dan linkedin-import.service.ts: pendidikan yang masih berjalan pada CV mahasiswa
// ("2022 - Sekarang") harus terbaca `is_current = true` dengan `end_year = null`. Jenis tes: unit dengan teks CV sintetis dan LLM tiruan.
// Jalankan: `npx tsx --test tests/linkedin-import-cv-current-education.test.ts`. Padanan Laravel: Pest dataset untuk parser teks.
import { test } from 'node:test'  // Runner tes bawaan Node
import assert from 'node:assert/strict'  // Assertion strict
import { NOW } from './helpers/linkedinFixture.ts'  // Tanggal acuan tetap dari fixture bersama
import { makePdf } from './helpers/makePdf.ts'  // Pembuat PDF kecil dari teks
import { cleanPdfText, normalizeExtraction, parseWithRules, parseYearRange } from '../services/linkedin-import.ts'  // Pembersih teks PDF, normalisasi hasil, parser aturan, dan pembaca rentang tahun
import { LinkedInImportService } from '../services/linkedin-import.service.ts'  // Layanan impor dengan cadangan parser aturan

/**
 * Pendidikan yang masih berjalan pada CV mahasiswa Indonesia ("2022 - Sekarang"): is_current = true, end_year = null.
 * Tabel `education` tidak punya batasan CHECK; kolom end_year boleh null, dan validator frontend (validateEducation)
 * menerima is_current tanpa tahun lulus. Semua teks SINTETIS. Tanpa jaringan.
 */

const norm = (raw: unknown, sourceText: string) => normalizeExtraction(raw, { sourceText, now: NOW })  // Pembantu: normalisasi hasil mentah dengan teks sumber
const row = (e: { institution: string; degree: string; field_of_study: string | null; start_year: number; end_year: number | null; is_current: boolean; gpa: number | null; max_gpa: number | null }) => [  // Pembantu: ubah satu baris pendidikan menjadi larik, supaya mudah dibandingkan
  e.institution,  // Nama institusi
  e.degree,  // Gelar
  e.field_of_study,  // Bidang studi
  e.start_year,  // Tahun masuk
  e.end_year,  // Tahun lulus (null bila masih berjalan)
  e.is_current,  // Status masih berjalan
  e.gpa,  // IPK
  e.max_gpa,  // Skala IPK
]

const CV = (dates: string) => cleanPdfText([`Dewi Anggraini Sintetis\nYogyakarta\nPENDIDIKAN\nUniversitas Kristen Duta Wacana\nS1 Sistem Informasi | ${dates}\nIPK 3.75/4.00\n\nKEAHLIAN\nPython, SQL`])  // Pembantu: membuat teks CV mahasiswa dengan tanggal tertentu

// Perilaku: "S1 Sistem Informasi | 2022 - Sekarang" dan IPK terbaca is_current, end_year null, IPK 3,75 dari 4.
// Kenapa penting: dulu mahasiswa aktif dianggap lulus tahun mulai sehingga profilnya salah.
test('CV mahasiswa: "S1 Sistem Informasi | 2022 - Sekarang" + IPK terbaca sebagai is_current, end_year null, IPK 3,75 dari 4', () => {
  const text = CV('2022 - Sekarang')  // CV dengan "Sekarang"
  const n = norm(parseWithRules(text), text)  // Parser aturan lalu normalisasi
  assert.deepEqual(n.education.map(row), [['Universitas Kristen Duta Wacana', 'S1', 'Sistem Informasi', 2022, null, true, 3.75, 4]])  // Satu entri pendidikan dengan end_year null dan is_current true
  assert.equal(n.dropped.education, 0)  // Tidak ada yang terbuang
})

// Perilaku: berbagai penanda "masih berjalan" dalam bahasa Indonesia dan Inggris dikenali.
test('penanda "masih berjalan" yang lazim di CV Indonesia dan Inggris: Present, Saat ini, s/d Sekarang, Ongoing, Sedang menempuh', () => {
  for (const dates of [  // Tiga belas variasi penanda
    '2022 - Present',  // Bahasa Inggris
    '2022 - present',  // Huruf kecil
    '2022 \u2013 Saat ini',  // "Saat ini" dengan en dash
    '2022 - Sekarang',  // "Sekarang" baku
    '2022 s/d Sekarang',  // "s/d Sekarang"
    '2022 s.d. Sekarang',  // "s.d. Sekarang"
    '2022 sampai sekarang',  // "sampai sekarang"
    '2022 - Hingga Sekarang',  // "Hingga Sekarang"
    '2022 - Current',  // "Current"
    '2022 - Ongoing',  // "Ongoing"
    '2022 - Sedang menempuh',  // "Sedang menempuh"
    '2022 - Masih kuliah',  // "Masih kuliah"
    '2022 - Berlangsung',  // "Berlangsung"
  ]) {
    const text = CV(dates)  // CV dengan variasi tanggal
    const n = norm(parseWithRules(text), text)  // Parser aturan lalu normalisasi
    assert.deepEqual(n.education.map(row), [['Universitas Kristen Duta Wacana', 'S1', 'Sistem Informasi', 2022, null, true, 3.75, 4]], dates)  // Hasil sama untuk semua variasi
    assert.deepEqual(parseYearRange(dates), { start: 2022, end: 'present' }, dates)  // Pembaca rentang tahun menandai akhir `present`
  }
})

// Perilaku: CV dengan SMA sebelumnya, kuliah yang berjalan is_current dan SMA yang selesai punya end_year.
test('CV mahasiswa dengan SMA sebelumnya: yang berjalan is_current, yang selesai punya end_year', () => {
  const text = cleanPdfText(['PENDIDIKAN\nUniversitas Kristen Duta Wacana\nS1 Sistem Informasi | 2022 - Sekarang\nIPK 3.75/4.00\nSMA Kristen 1 Yogyakarta\nIPA | 2019 - 2022'])  // CV dengan kuliah dan SMA
  const n = norm(parseWithRules(text), text)  // Parser aturan lalu normalisasi
  assert.deepEqual(n.education.map((e) => [e.institution, e.start_year, e.end_year, e.is_current]), [  // Ambil institusi, tahun, dan status
    ['Universitas Kristen Duta Wacana', 2022, null, true],  // Kuliah berjalan tanpa tahun akhir
    ['SMA Kristen 1 Yogyakarta', 2019, 2022, false],  // SMA selesai dengan tahun akhir
  ])
})

// Perilaku: hasil model dengan is_current true dan hanya tahun masuk tetap berjalan, bukan tahun lulus.
test('hasil model: is_current true dengan hanya tahun masuk ("2022") tetap berjalan, bukan tahun lulus 2022', () => {
  const text = CV('2022 - Sekarang')  // CV sumber
  const base = { school: 'Universitas Kristen Duta Wacana', degree: 'S1', field: 'Sistem Informasi' }  // Dasar item pendidikan dari model
  for (const shape of [  // Berbagai bentuk jawaban model
    { years: '2022', is_current: true },  // Satu tahun dengan is_current
    { years: 2022, is_current: true },  // Tahun sebagai angka
    { start_year: 2022, end_year: null, is_current: true },  // Tahun masuk dan akhir null
    { start_year: 2022, end_year: 'Sekarang' },  // Akhir bertuliskan Sekarang
    { years: '2022 - Sekarang' },  // Rentang dengan Sekarang
    { years: '2022 - Present', is_current: true },  // Rentang Present dengan is_current
  ]) {
    const n = norm({ education: [{ ...base, ...shape }] }, text)  // Normalisasi hasil model
    assert.deepEqual(n.education.map((e) => [e.start_year, e.end_year, e.is_current]), [[2022, null, true]], JSON.stringify(shape))  // Semua menghasilkan 2022 sampai null dan berjalan
    assert.deepEqual(n.education[0].notes, [], 'tidak ada catatan "hanya satu tahun" untuk pendidikan yang berjalan')  // Tidak ada catatan "hanya satu tahun"
  }
  // Tanpa is_current, satu tahun tetap dibaca sebagai tahun lulus (perilaku lama).
  // tanpa is_current, satu tahun tetap dibaca sebagai tahun lulus (perilaku lama)
  const graduated = norm({ education: [{ ...base, years: '2022' }] }, text)  // Hanya "2022" tanpa penanda
  assert.deepEqual(graduated.education.map((e) => [e.start_year, e.end_year, e.is_current]), [[2022, 2022, false]])  // Mulai dan akhir 2022, tidak berjalan
})

// Perilaku: jalur aturan dan jalur AI menghasilkan pratinjau dengan is_current true dan end_year null, dan JSON-nya tetap bulat.
test('layanan, jalur aturan dan jalur AI: pratinjau memuat is_current true dan end_year null, dan JSON-nya tetap bulat', async () => {
  const text = 'Dewi Anggraini Sintetis\nYogyakarta\nPENDIDIKAN\nUniversitas Kristen Duta Wacana\nS1 Sistem Informasi | 2022 - Sekarang\nIPK 3.75/4.00'  // Teks CV mahasiswa
  const pdf = makePdf([text.split('\n')])  // PDF dari teks
  const mk = (llm: unknown) => new LinkedInImportService({ llm: llm as never, now: () => NOW, log: () => {} })  // Pembuat layanan dengan LLM tiruan

  const byRules = await mk(async () => {  // Jalur aturan: LLM melempar galat
    throw new Error('AI mati')  // AI sengaja gagal
  }).importFromPdf(pdf, { userId: 'u1' })  // Impor PDF palsu
  const byAi = await mk(async () => ({  // Jalur AI: LLM menjawab JSON
    text: JSON.stringify({ full_name: 'Dewi Anggraini Sintetis', education: [{ school: 'Universitas Kristen Duta Wacana', degree: 'S1', field: 'Sistem Informasi', years: '2022', is_current: true, gpa: '3.75/4.00' }] }),  // Jawaban AI berisi pendidikan
    model: 'm',  // Nama model tiruan
  })).importFromPdf(pdf, { userId: 'u1' })  // Impor PDF palsu

  for (const preview of [byRules, byAi]) {  // Kedua jalur diperiksa
    const [e] = JSON.parse(JSON.stringify(preview)).education  // Lewat JSON agar tidak ada nilai yang hilang (undefined)
    assert.deepEqual([e.institution, e.degree, e.field_of_study, e.start_year, e.end_year, e.is_current, e.gpa, e.max_gpa], ['Universitas Kristen Duta Wacana', 'S1', 'Sistem Informasi', 2022, null, true, 3.75, 4])  // Isi pendidikan sama untuk dua jalur
  }
  assert.equal(byRules.meta.method, 'rules')  // Metode rules
  assert.equal(byAi.meta.method, 'ai')  // Metode ai
})
