// Tes unit untuk parser aturan CV (services/linkedin-import.ts dan linkedin-import.service.ts): pendidikan satu baris pada CV modern
// ("Institusi (SINGKATAN), Kota | Gelar Bidang Tanggal"), dan baris penghargaan, bootcamp, inkubator, serta daftar nilai bukan pendidikan.
// Jenis tes: unit dengan teks sintetis dan LLM tiruan. Jalankan: `npx tsx --test tests/linkedin-import-cv-oneline-education.test.ts`.
import { test } from 'node:test'  // Runner tes bawaan Node
import assert from 'node:assert/strict'  // Assertion strict
import { NOW } from './helpers/linkedinFixture.ts'  // Tanggal acuan tetap
import { cleanPdfText, normalizeExtraction, parseWithRules } from '../services/linkedin-import.ts'  // Pembersih teks, normalisasi, dan parser aturan
import { LinkedInImportService } from '../services/linkedin-import.service.ts'  // Layanan impor dengan LLM tiruan

/**
 * Pendidikan satu baris pada CV modern: "Institusi (SINGKATAN), Kota | Gelar Bidang Tanggal", dengan IPK di baris
 * berikutnya dan baris penghargaan, bootcamp, inkubator, serta daftar nilai di bawahnya yang BUKAN pendidikan.
 * Parser aturan sebelumnya menghasilkan tiga entri palsu (institusi dari baris penghargaan dan bootcamp) tanpa gelar,
 * lalu semuanya terbuang. Semua teks SINTETIS. Tanpa jaringan. NOW = 2026-11-20.
 */

const wrap = (education: string[]) => cleanPdfText([['Rina Contoh', 'Mahasiswa Sistem Informasi', 'Bandung', 'EDUCATION', ...education, 'EXPERIENCE', 'Asisten Lab, Universitas Contoh Nusantara 2025'].join('\n')])  // Pembantu: membungkus baris pendidikan menjadi CV lengkap
const read = (education: string[]) => {  // Pembantu: baca CV lalu normalisasi dengan teks sumber
  const text = wrap(education)
  return normalizeExtraction(parseWithRules(text), { sourceText: text, now: NOW })
}
const row = (e: { institution: string; degree: string; field_of_study: string | null; start_year: number; end_year: number | null; is_current: boolean; gpa: number | null; max_gpa: number | null }) => [  // Pembantu: ubah satu baris pendidikan menjadi larik
  e.institution,
  e.degree,
  e.field_of_study,
  e.start_year,
  e.end_year,
  e.is_current,
  e.gpa,
  e.max_gpa,
]

const UCN = 'Universitas Contoh Nusantara (UCN), Bandung | B.Sc. Computer Science Sep 2023 - Expected Mar 2027'  // Baris pendidikan satu baris dengan perkiraan lulus
const NOISE = [  // Baris pengganggu yang bukan pendidikan
  'GPA 3.62/4.00. Grade A: Basis Data, Statistika, Pemrograman Web, Jaringan Komputer, Struktur Data',  // Daftar nilai
  'Structures. 2nd Place, University-Level Outstanding Student Award (PILCONTOH) 2025 and 2026; Regional Region V official delegate.',  // Penghargaan dan delegasi
  'Program Inkubasi Contoh, angkatan 3 | Akademi Contoh dan Yayasan Contoh Accepted Jun 2026',  // Program inkubasi
  'Contoh International Bootcamp | Pulau Labs Mar 2026',  // Bootcamp
]

// Perilaku: satu baris pendidikan ditambah IPK, penghargaan, inkubator, dan bootcamp menghasilkan tepat satu entri lengkap.
// Kenapa penting: dulu baris pengganggu menghasilkan tiga entri palsu tanpa gelar, lalu semuanya terbuang.
test('satu baris + IPK + penghargaan, inkubator, bootcamp: tepat satu entri pendidikan lengkap', () => {
  const n = read([UCN, ...NOISE])  // Baca baris pendidikan plus pengganggu
  assert.deepEqual(n.education.map(row), [['Universitas Contoh Nusantara (UCN)', 'B.Sc.', 'Computer Science', 2023, 2027, true, 3.62, 4]])  // Satu pendidikan dengan IPK 3,62
  assert.equal(n.dropped.education, 0, 'tidak ada entri palsu yang terbuang')  // Tidak ada entri palsu yang terbuang
})

// Perilaku: baris penghargaan, bootcamp, inkubator, dan daftar nilai sendirian bukan pendidikan.
test('baris penghargaan, bootcamp, inkubator, dan daftar nilai sendirian bukan pendidikan', () => {
  const n = read(NOISE)  // Hanya baris pengganggu
  assert.equal(n.education.length, 0)  // Tidak ada pendidikan
  assert.equal(n.dropped.education, 0, 'tidak dibuka sebagai entri, jadi tidak dihitung terbuang')  // Tidak dibuka sebagai entri, jadi tidak dihitung terbuang
})

// Perilaku: kata institusi umum (Academy, College, School) tanpa gelar bukan sekolah; dengan gelar menjadi sekolah.
test('kata institusi umum (Academy, College, School) tanpa gelar di baris yang sama bukan sekolah; dengan gelar, sekolah', () => {
  assert.equal(read(['Contoh Digital Academy | Backend Bootcamp Jan 2026', 'Contoh Creative College | Online Short Course 2025']).education.length, 0)  // Bootcamp dan kursus pendek tidak jadi pendidikan
  assert.deepEqual(  // Akademi dengan gelar Diploma menjadi sekolah
    read(['Contoh Design Academy, Jakarta | Diploma Desain Grafis 2019 - 2021']).education.map(row),  // Baca satu baris Diploma
    [['Contoh Design Academy', 'Diploma', 'Desain Grafis', 2019, 2021, false, null, null]],  // Hasil: Diploma Desain Grafis 2019 sampai 2021
  )
})

// Perilaku: daftar nilai yang memuat kata institusi tidak membuka entri baru.
test('daftar nilai yang memuat kata institusi tidak membuka entri baru', () => {
  const n = read([UCN, 'Coursework: University Physics, Calculus II, Linear Algebra', 'Grade B: University Chemistry, Statistics'])  // Satu pendidikan dengan dua baris daftar nilai
  assert.deepEqual(n.education.map(row), [['Universitas Contoh Nusantara (UCN)', 'B.Sc.', 'Computer Science', 2023, 2027, true, null, null]])  // Tetap satu entri
})

// Perilaku: beberapa entri satu baris: tahun selesai, gelar bernama lengkap, singkatan Indonesia, pemisah en dash, IPK koma.
test('beberapa entri satu baris: tahun selesai, gelar bernama lengkap, singkatan Indonesia, pemisah en dash, IPK koma', () => {
  const n = read([  // Tiga entri pendidikan
    'Institut Contoh Teknologi, Surabaya | Bachelor of Science in Data Science Aug 2018 - Jul 2022',  // Gelar lengkap, tahun selesai
    'IPK 3,60',  // IPK memakai koma
    'Politeknik Contoh Pasundan | S.Kom. Teknik Informatika 2014 - 2017',  // Gelar S.Kom. singkatan Indonesia
    'Universitas Contoh Barat – M.Sc. Information Systems 2022 - Present',  // Pemisah en dash dan masih berjalan
  ])
  assert.deepEqual(n.education.map(row), [  // Hasil terurut: yang berjalan lebih dulu
    ['Universitas Contoh Barat', 'M.Sc.', 'Information Systems', 2022, null, true, null, null],  // Magister berjalan
    ['Institut Contoh Teknologi', 'Bachelor of Science', 'Data Science', 2018, 2022, false, 3.6, 4],  // Sarjana dengan IPK 3,6 dari 4
    ['Politeknik Contoh Pasundan', 'S.Kom.', 'Teknik Informatika', 2014, 2017, false, null, null],  // Politeknik tanpa IPK
  ])
  assert.equal(n.dropped.education, 0)  // Tidak ada yang terbuang
})

// Perilaku: singkatan gelar juga dikenali pada tata letak banyak baris.
test('singkatan gelar juga dikenali pada tata letak banyak baris', () => {
  const n = read(['Universitas Contoh Nusantara', 'B.Sc. Computer Science | 2019 - 2023', 'IPK 3.40/4.00'])  // Institusi, gelar, dan IPK di baris terpisah
  assert.deepEqual(n.education.map(row), [['Universitas Contoh Nusantara', 'B.Sc.', 'Computer Science', 2019, 2023, false, 3.4, 4]])  // Satu entri pendidikan dengan IPK 3,4
})

// Perilaku: entri SMA di bawah entri kuliah tetap terbaca, dan baris tanpa institusi di kiri tidak jadi entri.
test('entri SMA di bawah entri kuliah tetap terbaca dan baris tanpa institusi di kiri tidak diubah menjadi entri', () => {
  const n = read([UCN, 'SMA Negeri 1 Contoh', 'IPA | 2017 - 2020'])  // Kuliah lalu SMA
  assert.deepEqual(n.education.map(row), [  // Dua entri
    ['Universitas Contoh Nusantara (UCN)', 'B.Sc.', 'Computer Science', 2023, 2027, true, null, null],  // Kuliah berjalan
    ['SMA Negeri 1 Contoh', 'SMA', 'IPA', 2017, 2020, false, null, null],  // SMA selesai
  ])
})

// Perilaku: jalur AI: gelar "Bachelor of Science" dan tahun "Expected" dari model lolos walau PDF menulis "B.Sc.".
test('layanan, jalur AI: gelar "Bachelor of Science" dan tahun "Expected" dari model lolos meski PDF menulis "B.Sc."', async () => {
  const text = wrap([UCN, ...NOISE])  // CV sumber
  const svc = new LinkedInImportService({  // Layanan dengan ekstraksi halaman dan LLM tiruan
    now: () => NOW,  // Jam tetap
    log: () => {},
    extractPages: async () => [text],  // Halaman PDF tiruan dari teks sumber
    llm: async () => ({  // LLM tiruan menjawab JSON
      text: JSON.stringify({  // Isi jawaban
        full_name: 'Rina Contoh',
        education: [
          { school: 'Universitas Contoh Nusantara (UCN)', degree: 'Bachelor of Science', field: 'Computer Science', years: 'Sep 2023 - Expected Mar 2027', gpa: '3.62/4.00' },
        ],
      }),
      model: 'tiruan',
    }),
  })
  const preview = await svc.importFromPdf(Buffer.from('%PDF-1.4 tiruan'))  // Impor PDF palsu
  assert.equal(preview.meta.method, 'ai')  // Metode ai
  assert.deepEqual(preview.education.map(row), [['Universitas Contoh Nusantara (UCN)', 'Bachelor of Science', 'Computer Science', 2023, 2027, true, 3.62, 4]])  // Pendidikan terbaca dengan gelar lengkap
  assert.equal(preview.meta.dropped.education, 0)  // Tidak ada yang terbuang
})
