// Tes unit untuk services/linkedin-import.ts: parser aturan bagian pendidikan tidak boleh bergantung pada satu tata letak CV.
// Jenis: unit murni dengan tabel kasus (judul seksi, urutan baris, gelar, sekolah, format tanggal); teks sintetis, tanpa jaringan. Jalankan: npx tsx --test tests/linkedin-import-education-formats.test.ts
// Konsep: tes berbasis tabel; satu test() mengulang banyak kasus lewat for...of dan memakai pesan ketiga assert (nama kasus) agar kegagalan mudah dilacak.
// Padanan Laravel: @dataProvider PHPUnit atau dataset Pest ->with([...]).
import { test } from 'node:test'
import assert from 'node:assert/strict'  // assert versi ketat
import { NOW } from './helpers/linkedinFixture.ts'  // tanggal tetap NOW
import { cleanPdfText, normalizeExtraction, parseWithRules } from '../services/linkedin-import.ts'  // tiga fungsi service: pembersih teks PDF, normalisasi, parser aturan

/**
 * Parser aturan untuk pendidikan: tidak boleh bergantung pada satu tata letak CV. Judul seksi Indonesia dan Inggris,
 * entri satu baris atau tersebar di 2 sampai 4 baris dengan urutan institusi, gelar, tanggal yang bebas, tanggal
 * kiri atau kanan, gelar Indonesia (SD sampai S3, S.Kom., M.T., ...) dan Inggris (High School, Associate, BSc, MBA, PhD),
 * serta sekolah tanpa kode gelar (jenjang = nama sekolah). Semua teks SINTETIS. Tanpa jaringan. NOW = 2026-11-20.
 */

// Tipe baris hasil: [institusi, gelar, bidang, tahun mulai, tahun akhir, sedang berjalan].
type Row = [string, string, string | null, number, number | null, boolean]

// Pembantu: susun teks CV mini: judul seksi, baris pendidikan, lalu seksi sesudahnya sebagai penutup blok.
const cv = (heading: string, lines: string[], after: string[] = ['SKILLS', 'Python, SQL']) => cleanPdfText([['Rina Contoh', 'Mahasiswa', 'Bandung', heading, ...lines, ...after].join('\n')])
// Pembantu: jalankan parser aturan + normalisasi lalu ratakan hasilnya dan jumlah entri yang dibuang.
const rowsOf = (text: string): { rows: Row[]; dropped: number } => {
  const n = normalizeExtraction(parseWithRules(text), { sourceText: text, now: NOW })  // parse lalu normalkan dengan waktu tetap
  return { rows: n.education.map((e) => [e.institution, e.degree, e.field_of_study, e.start_year, e.end_year, e.is_current]), dropped: n.dropped.education }
}
// Pembantu: baca baris pendidikan dari daftar baris dengan judul seksi tertentu.
const read = (lines: string[], heading = 'EDUCATION') => rowsOf(cv(heading, lines))

// Data bersama: institusi, gelar, tanggal, dan baris hasil yang diharapkan untuk dua pendidikan.
const I1 = 'Universitas Contoh Nusantara'
const D1 = 'S1 Sistem Informasi'
const T1 = 'Agustus 2019 - Juli 2023'
const E1: Row = [I1, 'S1', 'Sistem Informasi', 2019, 2023, false]  // hasil yang diharapkan entri 1
const I2 = 'Politeknik Contoh Pasundan'
const D2 = 'D3 Manajemen Informatika'
const T2 = '2015 - 2018'
const E2: Row = [I2, 'D3', 'Manajemen Informatika', 2015, 2018, false]  // hasil yang diharapkan entri 2

// Perilaku: judul seksi pendidikan Indonesia dan Inggris, huruf besar dan judul, semuanya dikenali.
test('judul seksi pendidikan Indonesia dan Inggris, huruf besar dan judul', () => {
  for (const heading of [  // daftar judul seksi
    'PENDIDIKAN', 'Pendidikan', 'RIWAYAT PENDIDIKAN', 'Riwayat Pendidikan', 'Pendidikan Formal', 'PENDIDIKAN FORMAL', 'Pendidikan Terakhir',
    'Latar Belakang Pendidikan', 'Pendidikan dan Pelatihan', 'EDUCATION', 'Education', 'Education Background', 'Educational Background',
    'Academic Background', 'EDUCATION & TRAINING', 'Education and Training', 'Educational Qualifications', 'Academic Qualifications', 'Pendidikan:',
  ]) {
    assert.deepEqual(read([I1, D1, T1], heading).rows, [E1], heading)  // hasil sama dengan entri 1
  }
})

// Tabel tata letak satu entri: nama tata letak dan susunan baris (urutan institusi, gelar, tanggal; satu baris dengan pemisah).
const SINGLE_LAYOUTS: Array<[string, string[]]> = [
  ['institusi, gelar, tanggal', [I1, D1, T1]],  // urutan standar
  ['tanggal, institusi, gelar', [T1, I1, D1]],  // tanggal di depan
  ['gelar, institusi, tanggal', [D1, I1, T1]],
  ['institusi, tanggal, gelar', [I1, T1, D1]],
  ['gelar, tanggal, institusi', [D1, T1, I1]],
  ['tanggal, gelar, institusi', [T1, D1, I1]],
  ['satu baris: institusi | gelar | tanggal', [`${I1} | ${D1} | ${T1}`]],  // satu baris dengan pipa
  ['satu baris: gelar | institusi | tanggal', [`${D1} | ${I1} | ${T1}`]],
  ['satu baris: tanggal | institusi | gelar', [`${T1} | ${I1} | ${D1}`]],
  ['satu baris: institusi, kota | gelar tanggal', [`${I1}, Bandung | ${D1} ${T1}`]],  // institusi dengan kota
  ['satu baris: institusi - gelar (tanggal)', [`${I1} - ${D1} (${T1})`]],  // tanggal dalam kurung
  ['satu baris: institusi – gelar – tanggal (en dash)', [`${I1} – ${D1} – ${T1}`]],  // pemisah en dash
  ['dua baris: institusi, lalu "gelar (tanggal)"', [I1, `${D1} (${T1})`]],  // dua baris dengan gelar dan tanggal bergabung
  ['dua baris: institusi (tanggal), lalu gelar', [`${I1} (${T1})`, D1]],
  ['dua baris: "institusi tanggal", lalu gelar', [`${I1} | ${T1}`, D1]],
  ['empat baris: institusi, gelar, bidang, tanggal', [I1, 'S1', 'Sistem Informasi', T1]],  // empat baris dengan bidang terpisah
]

// Perilaku: satu entri terbaca benar dalam semua urutan baris dan penempatan tanggal.
test('satu entri dalam semua urutan baris dan penempatan tanggal', () => {
  for (const [name, lines] of SINGLE_LAYOUTS) assert.deepEqual(read(lines).rows, [E1], name)  // tiap tata letak harus menghasilkan entri 1
})

// Tabel tata letak dua entri berurutan.
const DOUBLE_LAYOUTS: Array<[string, string[]]> = [
  ['institusi, gelar, tanggal', [I1, D1, T1, I2, D2, T2]],  // urutan standar dua kali
  ['tanggal, institusi, gelar', [T1, I1, D1, T2, I2, D2]],  // tanggal di depan
  ['gelar, institusi, tanggal', [D1, I1, T1, D2, I2, T2]],
  ['institusi, tanggal, gelar', [I1, T1, D1, I2, T2, D2]],
  ['gelar, tanggal, institusi', [D1, T1, I1, D2, T2, I2]],
  ['satu baris institusi | gelar | tanggal', [`${I1} | ${D1} | ${T1}`, `${I2} | ${D2} | ${T2}`]],  // satu baris tiap entri
  ['satu baris gelar | institusi | tanggal', [`${D1} | ${I1} | ${T1}`, `${D2} | ${I2} | ${T2}`]],
  ['satu baris tanggal | institusi | gelar', [`${T1} | ${I1} | ${D1}`, `${T2} | ${I2} | ${D2}`]],
]

// Perilaku: dua entri berurutan tidak saling bertukar gelar atau tanggal dalam semua urutan.
test('dua entri berurutan tidak saling bertukar gelar atau tanggal dalam semua urutan baris', () => {
  for (const [name, lines] of DOUBLE_LAYOUTS) assert.deepEqual(read(lines), { rows: [E1, E2], dropped: 0 }, name)  // hasil: entri 1 dan entri 2, tanpa yang dibuang
})

// Tabel gelar: [teks gelar + bidang, gelar yang diharapkan, bidang yang diharapkan].
const DEGREES: Array<[string, string, string | null]> = [
  // Indonesia
  ['S1 Sistem Informasi', 'S1', 'Sistem Informasi'],  // jenjang S1
  ['S2 Ilmu Komputer', 'S2', 'Ilmu Komputer'],
  ['S3 Ilmu Komputer', 'S3', 'Ilmu Komputer'],
  ['D3 Manajemen Informatika', 'D3', 'Manajemen Informatika'],  // diploma D3
  ['D4 Teknik Informatika', 'D4', 'Teknik Informatika'],
  ['D-IV Teknik Informatika', 'D-IV', 'Teknik Informatika'],  // gaya D-IV
  ['Sarjana Teknik Informatika', 'Sarjana', 'Teknik Informatika'],  // kata Sarjana
  ['Diploma III Akuntansi', 'Diploma III', 'Akuntansi'],
  ['S.Kom. Sistem Informasi', 'S.Kom.', 'Sistem Informasi'],  // gelar akademik Indonesia dengan titik (S.Kom.)
  ['S.T. Teknik Sipil', 'S.T.', 'Teknik Sipil'],
  ['S.E. Akuntansi', 'S.E.', 'Akuntansi'],
  ['S.Si Matematika', 'S.Si', 'Matematika'],
  ['S.Pd Pendidikan Matematika', 'S.Pd', 'Pendidikan Matematika'],
  ['M.Kom. Ilmu Komputer', 'M.Kom.', 'Ilmu Komputer'],  // gelar magister Indonesia (M.Kom.)
  ['M.T. Teknik Elektro', 'M.T.', 'Teknik Elektro'],
  ['M.M. Manajemen Keuangan', 'M.M.', 'Manajemen Keuangan'],
  // Inggris
  ['Bachelor of Science in Computer Science', 'Bachelor of Science', 'Computer Science'],  // gelar Inggris lengkap
  ['Bachelor of Engineering in Civil Engineering', 'Bachelor of Engineering', 'Civil Engineering'],
  ["Bachelor's degree in Accounting", "Bachelor's degree", 'Accounting'],
  ['BSc Computer Science', 'BSc', 'Computer Science'],  // singkatan BSc
  ['B.A. English Literature', 'B.A.', 'English Literature'],
  ['B.Eng. Electrical Engineering', 'B.Eng.', 'Electrical Engineering'],
  ['Master of Science in Data Science', 'Master of Science', 'Data Science'],  // master Inggris
  ['MSc Data Science', 'MSc', 'Data Science'],
  ['MBA Finance', 'MBA', 'Finance'],
  ['M.Eng. Mechatronics', 'M.Eng.', 'Mechatronics'],
  ['PhD Computer Science', 'PhD', 'Computer Science'],  // doktor
  ['Associate Degree in Accounting', 'Associate Degree', 'Accounting'],  // associate degree
]

// Perilaku: gelar Indonesia dan Inggris (kode, kata, singkatan bergelar) terbaca dengan bidangnya pada tiga tata letak.
test('gelar Indonesia dan Inggris (kode, kata, singkatan bergelar) terbaca dengan bidangnya, di tata letak banyak baris dan satu baris', () => {
  for (const [degreeText, degree, field] of DEGREES) {  // tiap gelar
    const want: Row = [I1, degree, field, 2019, 2023, false]  // baris hasil yang diharapkan
    assert.deepEqual(read([I1, degreeText, '2019 - 2023']).rows, [want], `banyak baris: ${degreeText}`)  // tata letak banyak baris
    assert.deepEqual(read([`${I1}, Bandung | ${degreeText} 2019 - 2023`]).rows, [want], `satu baris: ${degreeText}`)  // tata letak satu baris dengan kota
    assert.deepEqual(read([`${degreeText} | ${I1} | 2019 - 2023`]).rows, [want], `gelar di depan: ${degreeText}`)  // gelar di depan dengan pipa
  }
})

// Tabel sekolah: [baris CV, jenjang yang diharapkan, jurusan].
const SCHOOLS: Array<[string[], string, string | null]> = [
  [['SMA Negeri 1 Contoh', 'Jurusan IPA', '2016 - 2019'], 'SMA', 'IPA'],  // SMA dengan jurusan
  [['SMA Negeri 1 Contoh', '2016 - 2019'], 'SMA', null],
  [['SMAN 1 Contoh', 'IPS', '2016 - 2019'], 'SMAN', 'IPS'],  // SMAN dengan jurusan IPS
  [['SMK Negeri 2 Contoh', 'Teknik Komputer dan Jaringan', '2016 - 2019'], 'SMK', 'Teknik Komputer dan Jaringan'],
  [['SMP Negeri 3 Contoh', '2013 - 2016'], 'SMP', null],
  [['SD Negeri 5 Contoh', '2007 - 2013'], 'SD', null],  // SD tanpa jurusan
  [['Madrasah Aliyah Negeri 1 Contoh', '2016 - 2019'], 'Madrasah Aliyah', null],
  [['Contoh High School', '2012 - 2016'], 'High School', null],  // sekolah berbahasa Inggris
  [['Contoh Senior High School', 'Science Track', '2012 - 2016'], 'Senior High School', 'Science Track'],
  [['SMA Negeri 1 Contoh | IPA | 2016 - 2019'], 'SMA', 'IPA'],  // satu baris dengan pipa
  [['SMA Negeri 1 Contoh, Bandung | 2016 - 2019'], 'SMA', null],
  [['SMA Negeri 1 Contoh, Bandung', '2016 - 2019'], 'SMA', null],
  [['2016 - 2019 | SMA Negeri 1 Contoh | IPA'], 'SMA', 'IPA'],  // tanggal di depan
]

// Perilaku: sekolah tanpa kode gelar tetap dipertahankan dengan jenjang dari nama sekolah.
test('sekolah tanpa kode gelar tetap dipertahankan dengan jenjang dari nama sekolah sebagai gelar', () => {
  for (const [lines, degree, field] of SCHOOLS) {
    const text = cv('EDUCATION', lines)  // susun CV mini
    const { rows, dropped } = rowsOf(text)  // parse
    assert.equal(dropped, 0, lines.join(' / '))  // tidak ada yang dibuang
    assert.equal(rows.length, 1, lines.join(' / '))  // satu entri
    assert.deepEqual([rows[0][1], rows[0][2]], [degree, field], lines.join(' / '))  // jenjang dan jurusan benar
    assert.equal(rows[0][3] < rows[0][4]!, true, lines.join(' / '))  // tahun mulai sebelum tahun akhir
  }
})

// Perilaku: kuliah dan SMA dalam satu seksi terbaca keduanya dalam urutan sumber.
test('kuliah dan SMA dalam satu seksi: keduanya terbaca dalam urutan sumber', () => {
  assert.deepEqual(read([I1, D1, T1, 'SMA Negeri 1 Contoh', 'Jurusan IPA', '2016 - 2019']).rows, [  // urutan: kuliah lalu SMA
    E1,  // entri kuliah
    ['SMA Negeri 1 Contoh', 'SMA', 'IPA', 2016, 2019, false],  // entri SMA
  ])
  assert.deepEqual(read([`${I1} | ${D1} | ${T1}`, 'SMA Negeri 1 Contoh | IPA | 2016 - 2019']).rows, [E1, ['SMA Negeri 1 Contoh', 'SMA', 'IPA', 2016, 2019, false]])  // versi satu baris sama hasilnya
})

// Tabel format tanggal: [teks tanggal, tahun mulai, tahun akhir, sedang berjalan].
const DATES: Array<[string, number, number | null, boolean]> = [
  ['2019 - 2023', 2019, 2023, false],  // tahun biasa
  ['2019-2023', 2019, 2023, false],
  ['2019 – 2023', 2019, 2023, false],  // en dash
  ['2019 — 2023', 2019, 2023, false],
  ['2019 s/d 2023', 2019, 2023, false],  // singkatan Indonesia s/d
  ['2019 s.d. 2023', 2019, 2023, false],
  ['2019 sampai 2023', 2019, 2023, false],  // kata sampai
  ['2019 sampai dengan 2023', 2019, 2023, false],
  ['2019 hingga 2023', 2019, 2023, false],
  ['2019 to 2023', 2019, 2023, false],  // kata Inggris to
  ['08/2019 - 07/2023', 2019, 2023, false],  // bulan angka
  ['Agustus 2019 - Juli 2023', 2019, 2023, false],  // bulan Indonesia
  ['Agu 2019 - Jul 2023', 2019, 2023, false],
  ['Aug 2019 – Jul 2023', 2019, 2023, false],  // bulan Inggris
  ['September 2019 to June 2023', 2019, 2023, false],
  ['2022 - Present', 2022, null, true],  // masih berjalan: Present
  ['2022 - Now', 2022, null, true],
  ['2022 - Current', 2022, null, true],
  ['2022 - Sekarang', 2022, null, true],  // masih berjalan: Sekarang
  ['2022 - Saat ini', 2022, null, true],
  ['2022 - Hingga kini', 2022, null, true],
  ['2022 s/d Sekarang', 2022, null, true],
  ['Sep 2023 - Expected Mar 2027', 2023, 2027, true],  // perkiraan lulus masa depan
  ['Sep 2023 - Perkiraan Mar 2027', 2023, 2027, true],
  ['2023 - 2027 (expected)', 2023, 2027, true],
  ['2023 - 2027', 2023, 2027, true],  // tahun akhir di masa depan dianggap berjalan
]

// Perilaku: format tanggal pendidikan (rentang, bulan Indonesia dan Inggris, pemisah, masih berjalan) terbaca di tiga tata letak.
test('format tanggal pendidikan: rentang, nama bulan Indonesia dan Inggris, pemisah, penanda masih berjalan atau perkiraan', () => {
  for (const [dates, start, end, current] of DATES) {  // tiap format tanggal
    for (const lines of [[I1, D1, dates], [`${I1} | ${D1} | ${dates}`], [dates, I1, D1], [`${dates} | ${I1} | ${D1}`]]) {  // tiga tata letak
      const { rows, dropped } = read(lines)  // parse
      assert.deepEqual(rows, [[I1, 'S1', 'Sistem Informasi', start, end, current]], `${dates} / ${lines.length} baris`)  // baris sesuai tabel
      assert.equal(dropped, 0)  // tidak ada yang dibuang
    }
  }
})

// Perilaku: tahun tunggal (tahun lulus) dipakai sebagai tahun masuk dan lulus; perkiraan masa depan ditangani.
test('tahun tunggal (tahun lulus) dipakai sebagai tahun masuk dan lulus; perkiraan yang sudah lewat ditandai masih menempuh', () => {
  assert.deepEqual(read([`Bachelor of Science in Ilmu Komputer | ${I1} | 2016`]).rows, [[I1, 'Bachelor of Science', 'Ilmu Komputer', 2016, 2016, false]])  // tahun lulus tunggal
  assert.deepEqual(read([`Bachelor of Science in Manajemen | ${I1} | 2025 (expected)`]).rows, [[I1, 'Bachelor of Science', 'Manajemen', 2025, 2025, true]])  // perkiraan yang masih mungkin
  assert.deepEqual(read([`Bachelor of Science in Manajemen | ${I1} | 2030 (expected)`]), { rows: [], dropped: 1 }) // masa depan: tahun masuk tidak diketahui
})

// Perilaku: pola "Gelar in Bidang | Institusi | tahun" dan "Bidang | Institusi | rentang" tanpa kode gelar terbaca.
test('"Gelar in Bidang | Institusi | tahun" dan "Bidang | Institusi | rentang" tanpa kode gelar', () => {
  assert.deepEqual(read([`Manajemen in Manajemen | Universitas Contoh Barat | 2010-2014`]).rows, [['Universitas Contoh Barat', 'Manajemen', null, 2010, 2014, false]])  // gelar sama dengan bidang
  assert.deepEqual(read([`Manajemen / Komputer in Manajemen / Komputer | Universitas Contoh Barat | 2020-2024`]).rows, [['Universitas Contoh Barat', 'Manajemen / Komputer', null, 2020, 2024, false]])  // dua bidang digabung
  assert.deepEqual(read([`Manajemen Pemasaran | Institut Contoh Bandung | 2014-2018`]).rows, [['Institut Contoh Bandung', 'Manajemen Pemasaran', null, 2014, 2018, false]])  // hanya bidang
})

// Perilaku: baris kontak, tautan, dan penanda dokumen di dalam seksi tidak mengubah hasil.
test('baris kontak, tautan, dan penanda dokumen di dalam seksi tidak mengubah hasil', () => {
  const noise = ['+62-812-3456-7890 | rina@example.com | Bandung | https://linkedin.com/in/rina-contoh', 'Generated by Contoh Pipeline | 2026-08-11 | Tailored for Analyst']  // baris derau: telepon, email, kota, tautan
  assert.deepEqual(read([...noise, I1, D1, T1, ...noise]), { rows: [E1], dropped: 0 })  // derau di atas dan bawah tidak mengubah hasil
})

// Perilaku: seksi gabungan sesudah Pendidikan ("Certifications & Achievements") tidak ikut terbaca sebagai pendidikan.
test('seksi gabungan sesudah Pendidikan ("Certifications & Achievements") tidak ikut terbaca sebagai pendidikan', () => {
  const after = ['CERTIFICATIONS & ACHIEVEMENTS', '• Certified Contoh Developer – Contoh Institute (2022)', '• Winner, Contoh University Hackathon (2021)', 'SKILLS', 'Python']  // seksi sesudahnya berisi sertifikat
  assert.deepEqual(read([`${I1} | ${D1} | ${T1}`], 'EDUCATION').rows, [E1])  // tanpa seksi lanjutan
  assert.deepEqual(rowsOf(cv('EDUCATION', [`${I1} | ${D1} | ${T1}`], after)), { rows: [E1], dropped: 0 })  // dengan seksi lanjutan hasil sama
})

// Perilaku: baris yang bukan pendidikan di dalam seksi (penghargaan, bootcamp, inkubator, mata kuliah) tidak dibuat entri.
test('baris yang bukan pendidikan di dalam seksi: penghargaan, bootcamp, inkubator, kursus, daftar nilai', () => {
  const lines = [  // baris campuran
    `${I1}, Bandung | B.Sc. Computer Science ${T1}`,  // entri sah
    'GPA 3.80/4.00. Grade A: Algorithms, Databases, Capstone Project',  // nilai dan mata kuliah
    '2nd Place, University-Level Contoh Student Award 2025; Regional delegate.',  // penghargaan
    'Contoh Growth Incubator, cohort 4 | Contoh Academy Accepted Jun 2026',  // inkubator
    'Contoh International Bootcamp | Pulau Labs Mar 2026',  // bootcamp
    'Coursework: University Physics, Linear Algebra',  // mata kuliah
  ]
  const text = cv('EDUCATION', lines)
  const n = normalizeExtraction(parseWithRules(text), { sourceText: text, now: NOW })  // parse dan normalkan
  assert.deepEqual(n.education.map((e) => [e.institution, e.degree, e.field_of_study, e.gpa]), [[I1, 'B.Sc.', 'Computer Science', 3.8]])  // hanya satu entri
  assert.equal(n.dropped.education, 0)  // tidak ada yang dibuang
})

// Perilaku: tata letak LinkedIn "Gelar Bidang (tanggal)" tanpa koma memisahkan kode gelar dari bidang.
test('tata letak LinkedIn "Gelar Bidang (tanggal)" tanpa koma memisahkan kode gelar dari bidangnya', () => {
  assert.deepEqual(read([I1, `${D1} (${T1})`]).rows, [E1])  // gelar kode
  assert.deepEqual(read([I1, `Bachelor of Science in Computer Science (2019 - 2023)`]).rows, [[I1, 'Bachelor of Science', 'Computer Science', 2019, 2023, false]])  // gelar kata
})
