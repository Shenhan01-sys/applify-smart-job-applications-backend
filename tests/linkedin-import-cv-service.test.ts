// Tes unit untuk prompt model dan layanan impor CV biasa (bukan PDF LinkedIn) di services/linkedin-import.service.ts:
// jaring pengaman seksi Pendidikan bila AI melewatkannya, dan jalur AI mati. Pasangan tes linkedin-import-cv-education.
// Jenis tes: unit dengan LLM tiruan, teks sintetis, tanpa jaringan. Jalankan: `npx tsx --test tests/linkedin-import-cv-service.test.ts`.
import { test } from 'node:test'  // Runner tes bawaan Node
import assert from 'node:assert/strict'  // Assertion strict
import { NOW } from './helpers/linkedinFixture.ts'  // Tanggal acuan tetap
import { buildModelPrompt } from '../services/linkedin-import.ts'  // Pembuat prompt untuk model
import { LinkedInImportService } from '../services/linkedin-import.service.ts'  // Layanan impor

/**
 * Prompt model dan layanan impor untuk CV biasa (bukan PDF LinkedIn): jaring pengaman Pendidikan bila AI
 * melewatkannya, dan jalur AI mati. Pasangan tests/linkedin-import-cv-education.test.ts. Teks SINTETIS, tanpa jaringan.
 */

// ───────────────────────────────────────────────────────────── prompt dan layanan

// Perilaku: prompt memuat aturan tahun tunggal dan IPK untuk CV biasa dan PDF LinkedIn.
test('prompt model: untuk CV biasa dan PDF LinkedIn, memuat aturan tahun tunggal dan IPK', () => {
  const { system, user } = buildModelPrompt('Pendidikan\nUniversitas Fiktif Barat')  // Bangun prompt dari teks pendek
  assert.match(system, /CV|resume/i)  // Pesan sistem menyebut CV atau resume
  assert.match(user, /"gpa"/)  // Skema memuat kolom IPK
  assert.match(user, /single year|only one year/i)  // Aturan tahun tunggal ada
  assert.match(system, /Riwayat Pendidikan|Education Background/i)  // Pesan sistem menyebut Riwayat Pendidikan
})

const CV_TEXT = [  // Teks CV sintetis dengan seksi pengalaman, pendidikan, dan keahlian
  'Dewi Lestari Sintetis', 'Analis Data',
  'PENGALAMAN KERJA', 'Studio Fiktif Cahaya', 'Analis Data', 'Januari 2022 - Sekarang',
  'RIWAYAT PENDIDIKAN', 'Universitas Fiktif Nusantara', 'S1 Sistem Informasi, IPK 3,75/4,00', '2018 s/d 2022',
  'KEAHLIAN', 'Python',
].join('\n')

// Pembantu: layanan dengan LLM tiruan yang menjawab JSON tertentu.
const svc = (llmJson: unknown) =>
  new LinkedInImportService({  // Layanan baru
    now: () => NOW,  // Jam tetap
    log: () => {},  // Log dimatikan
    extractPages: async () => [CV_TEXT],  // Halaman PDF tiruan berisi CV sintetis
    llm: async () => ({ text: JSON.stringify(llmJson), model: 'tiruan' }),  // LLM tiruan menjawab JSON yang diberikan
  })

// Perilaku: AI mengembalikan pengalaman tetapi pendidikan kosong; seksi Pendidikan ada di CV, jadi diisi dari parser aturan.
// Kenapa penting: AI kadang melewatkan seksi; pengguna tidak boleh kehilangan pendidikannya.
test('layanan: AI mengembalikan pengalaman tetapi pendidikan kosong, seksi Pendidikan ada di CV -> pendidikan diisi dari parser aturan dengan peringatan', async () => {
  const preview = await svc({  // Jawaban AI tanpa pendidikan
    full_name: 'Dewi Lestari Sintetis',
    experiences: [{ company: 'Studio Fiktif Cahaya', title: 'Analis Data', date_range: 'Januari 2022 - Sekarang' }],
    education: [],
    skills: ['Python'],
  }).importFromPdf(Buffer.from('%PDF-tiruan'), { userId: 'u1' })  // Impor PDF palsu
  assert.equal(preview.meta.method, 'ai')  // Metode ai
  assert.equal(preview.experiences.length, 1)  // Satu pengalaman dari AI
  assert.deepEqual(preview.education.map((e) => [e.institution, e.degree, e.field_of_study, e.start_year, e.end_year, e.gpa]), [  // Pendidikan diisi dari parser aturan
    ['Universitas Fiktif Nusantara', 'S1', 'Sistem Informasi', 2018, 2022, 3.75],
  ])
  assert.ok(preview.warnings.some((w) => /Pendidikan.*aturan sederhana/i.test(w)), preview.warnings.join(' | '))  // Ada peringatan bahwa pendidikan diisi aturan sederhana
  assert.ok(!preview.warnings.some((w) => /Bagian Pendidikan ada di PDF tetapi isinya tidak berhasil dibaca/.test(w)))  // Tidak ada peringatan gagal baca
})

// Perilaku: bila AI sudah menemukan pendidikan, hasil AI dipakai apa adanya tanpa peringatan aturan.
test('layanan: AI sudah menemukan pendidikan -> hasil AI dipakai apa adanya, tanpa peringatan aturan', async () => {
  const preview = await svc({  // Jawaban AI lengkap
    experiences: [{ company: 'Studio Fiktif Cahaya', title: 'Analis Data', date_range: 'Januari 2022 - Sekarang' }],
    education: [{ school: 'Universitas Fiktif Nusantara', degree: 'S1', field: 'Sistem Informasi', years: '2018 s/d 2022', gpa: '3,75/4,00' }],
  }).importFromPdf(Buffer.from('%PDF-tiruan'), { userId: 'u1' })  // Impor PDF palsu
  assert.deepEqual(preview.education.map((e) => [e.institution, e.start_year, e.end_year, e.gpa, e.max_gpa]), [['Universitas Fiktif Nusantara', 2018, 2022, 3.75, 4]])  // Pendidikan dari AI
  assert.ok(!preview.warnings.some((w) => /Pendidikan.*aturan sederhana/i.test(w)))  // Tidak ada peringatan aturan
})

// Perilaku: AI gagal total; CV biasa dibaca parser aturan dan pendidikannya ikut terbaca.
test('layanan: AI gagal total, CV biasa dibaca parser aturan dan pendidikannya ikut terbaca', async () => {
  const failing = new LinkedInImportService({  // Layanan dengan LLM yang melempar galat
    now: () => NOW,
    log: () => {},
    extractPages: async () => [CV_TEXT],
    llm: async () => {  // LLM melempar galat
      throw new Error('boom')
    },
  })
  const preview = await failing.importFromPdf(Buffer.from('%PDF-tiruan'), { userId: 'u1' })  // Impor PDF palsu
  assert.equal(preview.meta.method, 'rules')  // Metode rules
  assert.deepEqual(preview.education.map((e) => [e.institution, e.degree, e.start_year, e.end_year]), [['Universitas Fiktif Nusantara', 'S1', 2018, 2022]])  // Pendidikan terbaca dari aturan
})
