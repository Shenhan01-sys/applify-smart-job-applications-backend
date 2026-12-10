// Tes unit untuk services/linkedin-import.ts: bagian pendidikan pada CV biasa (bukan PDF LinkedIn).
// Jenis: unit murni tanpa jaringan dan tanpa database, semua teks CV sintetis. Jalankan: npx tsx --test tests/linkedin-import-cv-education.test.ts
// Konsep: node:test menjalankan test() satu per satu; assert/strict memakai === (assert.equal) dan membandingkan isi array/objek (assert.deepEqual).
// Padanan Laravel: unit test PHPUnit/Pest untuk service class; assert.equal = assertSame, assert.deepEqual = assertEquals pada array.
import { test } from 'node:test'
import assert from 'node:assert/strict'  // assert versi ketat: equal memakai ===
import { NOW } from './helpers/linkedinFixture.ts'  // tanggal tetap NOW supaya hasil tes tidak bergantung jam sungguhan
import { cleanPdfText, normalizeExtraction, parseWithRules, parseYearRange, splitSections } from '../services/linkedin-import.ts'  // lima fungsi service yang diuji: pembersih teks PDF, normalisasi hasil AI, parser aturan, parser rentang tahun, pemecah seksi

/**
 * Laporan produksi: pengguna mengunggah CV biasa (bukan PDF LinkedIn) dan profilnya terisi, kecuali Pendidikan.
 * Penyebab yang dibuktikan di sini, semuanya pada CV yang lazim di Indonesia dan luar negeri:
 *  1. Tahun tunggal ("Lulus 2023", angka 2023 dari model) membuat seluruh riwayat pendidikan dibuang.
 *  2. Tanda rentang "s/d", "s.d.", "08/2019 - 07/2023" dan minus Unicode tidak terbaca, tahun akhir kosong, item dibuang.
 *  3. Judul "Riwayat Pendidikan", "Pendidikan Formal", "Education Background" tidak dikenali, jadi tidak ada cadangan aturan.
 *  4. Parser aturan hanya mengenal format baris LinkedIn "gelar, bidang · (tahun)"; CV biasa menghasilkan nol.
 *  5. IPK / GPA tidak pernah dibawa ke pratinjau.
 * Semua teks SINTETIS (tokoh dan institusi fiktif). Tanpa jaringan.
 */

// Pembantu: menjalankan normalizeExtraction dengan teks sumber CV dan waktu tetap.
const norm = (raw: unknown, sourceText: string) => normalizeExtraction(raw, { sourceText, now: NOW })
// Pembantu: meratakan baris pendidikan jadi array [institusi, jenjang, bidang, tahun mulai, tahun akhir, sedang berjalan] agar mudah dibandingkan.
const rows = (n: ReturnType<typeof norm>) => n.education.map((e) => [e.institution, e.degree, e.field_of_study, e.start_year, e.end_year, e.is_current])

// ───────────────────────────────────────────────────────────── tahun tunggal dan bentuk angka

// Perilaku: tahun lulus tunggal ("Lulus 2023") dan tahun berupa angka dari model tetap diterima; dulu seluruh riwayat pendidikan terbuang.
test('normalizeExtraction: tahun lulus tunggal ("Lulus 2023") dan tahun berupa angka dari model tidak lagi membuang pendidikan', () => {
  const src = 'Universitas Fiktif Nusantara\nS1 Sistem Informasi\nLulus 2023\nSMA Fiktif 1 Yogyakarta\nIPA\n2020'  // teks CV sumber: dipakai untuk memastikan data dari model ada di CV
  const n = norm(  // data buatan model AI + teks sumber masuk ke normalisasi
    {
      education: [  // daftar pendidikan seperti yang dikembalikan model
        { school: 'Universitas Fiktif Nusantara', degree: 'S1', field: 'Sistem Informasi', years: 'Lulus 2023' },  // tahun berupa teks "Lulus 2023"
        { school: 'SMA Fiktif 1 Yogyakarta', degree: 'SMA', field: 'IPA', years: 2020 },  // tahun berupa angka 2020
      ],
    },
    src,
  )
  assert.deepEqual(rows(n), [  // hasilnya harus dua baris dengan tahun mulai = tahun akhir
    ['Universitas Fiktif Nusantara', 'S1', 'Sistem Informasi', 2023, 2023, false],
    ['SMA Fiktif 1 Yogyakarta', 'SMA', 'IPA', 2020, 2020, false],
  ])
  assert.equal(n.dropped.education, 0)  // tidak ada pendidikan yang dibuang
  assert.ok(n.education.every((e) => e.notes.some((t) => /satu tahun/i.test(t))), 'pengguna diberi tahu tahun masuk diisi dari tahun yang sama')  // pengguna diberi catatan bahwa hanya satu tahun yang terbaca
})

// Perilaku: tahun tunggal di masa depan (rencana lulus) tetap dibuang dan dihitung agar tidak jadi riwayat palsu.
test('normalizeExtraction: tahun tunggal di masa depan (rencana lulus) tetap dibuang dan dihitung, bukan ditebak', () => {
  const src = 'Universitas Fiktif Nusantara\nS1 Sistem Informasi\nEstimasi lulus 2030'  // teks CV menyebut estimasi lulus 2030
  const n = norm({ education: [{ school: 'Universitas Fiktif Nusantara', degree: 'S1', field: 'Sistem Informasi', years: 'Estimasi lulus 2030' }] }, src)
  assert.equal(n.education.length, 0)  // tidak ada baris pendidikan yang lolos
  assert.equal(n.dropped.education, 1)  // tapi jumlah yang dibuang tercatat 1
})

// Perilaku: nama kunci alternatif dari model (educations, graduation_year, start_year/end_year) tetap dipahami.
test('normalizeExtraction: bentuk lain nama kunci dari model (educations, graduation_year, start_year/end_year) tetap terbaca', () => {
  const src = 'Politeknik Fiktif Pasundan\nD3 Manajemen Informatika 2018 2021\nUniversitas Fiktif Timur\nS2 Ilmu Komputer 2022'  // teks sumber untuk dua pendidikan
  const n = norm(  // model memakai kunci educations bukan education
    {
      educations: [
        { institution: 'Politeknik Fiktif Pasundan', degree: 'D3', field_of_study: 'Manajemen Informatika', start_year: 2018, end_year: 2021 },  // kunci institution, field_of_study, start_year, end_year
        { school: 'Universitas Fiktif Timur', degree: 'S2', field: 'Ilmu Komputer', graduation_year: '2022' },
      ],
    },
    src,
  )
  assert.deepEqual(rows(n), [  // urutan hasil: yang tahun akhirnya paling baru di atas
    ['Universitas Fiktif Timur', 'S2', 'Ilmu Komputer', 2022, 2022, false],  // S2 lulus 2022 lebih baru
    ['Politeknik Fiktif Pasundan', 'D3', 'Manajemen Informatika', 2018, 2021, false],  // D3 2018-2021 sesudahnya
  ])
})

// ───────────────────────────────────────────────────────────── bentuk rentang tahun

// Perilaku: parseYearRange mengenali s/d, s.d., sd, until, nomor bulan, ISO, dan tanda minus Unicode sebagai rentang.
test('parseYearRange: s/d, s.d., sd, until, nomor bulan, ISO, dan minus Unicode terbaca sebagai rentang', () => {
  const cases: Array<[string, unknown]> = [  // tabel kasus: [teks masukan, hasil yang diharapkan]
    ['Juli 2019 s/d Juli 2023', { start: 2019, end: 2023 }],  // "s/d" dengan nama bulan
    ['2019 s.d. 2023', { start: 2019, end: 2023 }],  // "s.d." dengan titik
    ['2019 s.d 2023', { start: 2019, end: 2023 }],
    ['2019 sd 2023', { start: 2019, end: 2023 }],  // "sd" tanpa titik
    ['Aug 2019 until Jul 2023', { start: 2019, end: 2023 }],  // kata Inggris "until"
    ['08/2019 - 07/2023', { start: 2019, end: 2023 }],  // format bulan/tahun
    ['08/2019 – 07/2023', { start: 2019, end: 2023 }],  // tanda en dash
    ['2019-08 - 2023-07', { start: 2019, end: 2023 }],  // format ISO tahun-bulan
    ['2019 − 2023', { start: 2019, end: 2023 }],  // minus Unicode (U+2212)
    ['2019 – 2023', { start: 2019, end: 2023 }],
    ['2019‑2023', { start: 2019, end: 2023 }],  // tanda hubung tak terputus
    ['2021 s/d sekarang', { start: 2021, end: 'present' }],  // "s/d sekarang" berarti masih berjalan (end: 'present')
    ['2021 - sampai sekarang', { start: 2021, end: 'present' }],
    ['2021 – now', { start: 2021, end: 'present' }],  // "now" bahasa Inggris
    ['2021 - Kini', { start: 2021, end: 'present' }],
    ['2018', { start: 2018, end: null }],  // tahun tunggal: end null
  ]
  for (const [input, expected] of cases) assert.deepEqual(parseYearRange(input), expected, input)  // satu assert per kasus; argumen ketiga (input) muncul bila gagal
})

// Perilaku: rentang gaya CV Indonesia dan "s/d Sekarang" masuk; entri yang sedang berjalan ditandai is_current.
test('normalizeExtraction: rentang tahun gaya CV Indonesia ("s/d", "08/2019 - 07/2023") masuk, "s/d Sekarang" = masih menempuh', () => {
  const src = [  // teks sumber berisi tiga pendidikan
    'Universitas Fiktif Barat', 'S1 Teknik Informatika', 'Agustus 2019 s/d Juli 2023',
    'Universitas Fiktif Timur', 'S2 Ilmu Komputer', '08/2023 - 07/2025',
    'Universitas Fiktif Utara', 'S3 Informatika', '2025 s/d Sekarang',
  ].join('\n')  // digabung jadi satu teks dengan baris baru
  const n = norm(  // jalankan normalisasi
    {
      education: [  // tiga entri dari model
        { school: 'Universitas Fiktif Barat', degree: 'S1', field: 'Teknik Informatika', years: 'Agustus 2019 s/d Juli 2023' },
        { school: 'Universitas Fiktif Timur', degree: 'S2', field: 'Ilmu Komputer', years: '08/2023 - 07/2025' },
        { school: 'Universitas Fiktif Utara', degree: 'S3', field: 'Informatika', years: '2025 s/d Sekarang' },
      ],
    },
    src,
  )
  assert.deepEqual(rows(n), [  // urutan: yang sedang berjalan dulu, lalu menurut tahun akhir
    ['Universitas Fiktif Utara', 'S3', 'Informatika', 2025, null, true],  // S3 2025 sampai sekarang: end null, is_current true
    ['Universitas Fiktif Timur', 'S2', 'Ilmu Komputer', 2023, 2025, false],  // S2 2023-2025
    ['Universitas Fiktif Barat', 'S1', 'Teknik Informatika', 2019, 2023, false],  // S1 2019-2023
  ])
  assert.equal(n.dropped.education, 0)  // tidak ada yang dibuang
})

// ───────────────────────────────────────────────────────────── IPK / GPA

// Perilaku: IPK yang tertulis di CV ikut ke pratinjau (koma desimal, skala 4,00, bentuk "of", skala 100).
test('normalizeExtraction: IPK yang tercantum di CV ikut ke pratinjau (koma desimal, skala, "of")', () => {
  const src = 'Universitas Fiktif Barat S1 Teknik Informatika IPK 3,75 / 4,00 2019 - 2023\nFiktif Institute GPA: 3.40 of 4.00 Master of Science 2023 - 2025\nPoliteknik Fiktif D3 IP kumulatif 85.5/100 2016 - 2019'  // teks CV memuat IPK dalam beberapa format
  const n = norm(
    {
      education: [  // tiga entri dengan gpa/max_gpa dari model
        { school: 'Universitas Fiktif Barat', degree: 'S1', field: 'Teknik Informatika', years: '2019 - 2023', gpa: 'IPK 3,75 / 4,00' },
        { school: 'Fiktif Institute', degree: 'Master of Science', field: null, years: '2023 - 2025', gpa: '3.40' },
        { school: 'Politeknik Fiktif', degree: 'D3', field: null, years: '2016 - 2019', gpa: 85.5, max_gpa: 100 },
      ],
    },
    src,
  )
  const g = (inst: string) => n.education.find((e) => e.institution === inst)!  // pembantu: cari baris pendidikan menurut nama institusi
  assert.deepEqual([g('Universitas Fiktif Barat').gpa, g('Universitas Fiktif Barat').max_gpa], [3.75, 4])  // 3,75 dari 4,00
  assert.deepEqual([g('Fiktif Institute').gpa, g('Fiktif Institute').max_gpa], [3.4, 4])  // 3.4 dari 4 (skala diisi default 4)
  assert.deepEqual([g('Politeknik Fiktif').gpa, g('Politeknik Fiktif').max_gpa], [85.5, 100])  // 85.5 dari 100
})

// Perilaku: IPK karangan model (angka tidak ada di CV) atau melebihi skala dibuang, pendidikannya tetap dipertahankan.
test('normalizeExtraction: IPK karangan model (angka tidak ada di CV) atau melebihi skala dibuang, pendidikannya tetap masuk', () => {
  const src = 'Universitas Fiktif Barat\nS1 Teknik Informatika\n2019 - 2023\nIPK 3,10\nUniversitas Fiktif Timur\nS2 Ilmu Komputer\n2023 - 2025\nIPK 4,50/4,00'  // teks CV hanya memuat IPK 3,10
  const n = norm(  // model mengarang IPK yang tidak ada di CV
    {
      education: [
        { school: 'Universitas Fiktif Barat', degree: 'S1', field: 'Teknik Informatika', years: '2019 - 2023', gpa: '3.95' },
        { school: 'Universitas Fiktif Timur', degree: 'S2', field: 'Ilmu Komputer', years: '2023 - 2025', gpa: '4,50/4,00' },
      ],
    },
    src,
  )
  assert.equal(n.education.length, 2)  // dua pendidikan tetap ada
  assert.deepEqual(n.education.map((e) => e.gpa), [null, null])  // kedua IPK dikosongkan (null)
  const timur = n.education.find((e) => e.institution === 'Universitas Fiktif Timur')!  // ambil entri Timur
  assert.ok(timur.notes.some((t) => /IPK/.test(t)), 'IPK yang melebihi skala diberi catatan')  // pengguna diberi catatan soal IPK yang melebihi skala
})

// Perilaku: tanpa IPK, gpa dan max_gpa bernilai null (bentuk data lama tetap sah).
test('normalizeExtraction: tanpa IPK, gpa dan max_gpa null (bentuk lama tetap sah)', () => {
  const src = 'Universitas Fiktif Barat\nS1 Teknik Informatika\n2019 - 2023'  // CV tanpa IPK
  const n = norm({ education: [{ school: 'Universitas Fiktif Barat', degree: 'S1', field: 'Teknik Informatika', years: '2019 - 2023' }] }, src)
  assert.deepEqual([n.education[0].gpa, n.education[0].max_gpa], [null, null])  // gpa dan max_gpa null
})

// ───────────────────────────────────────────────────────────── judul seksi CV biasa

// Perilaku: judul seksi Pendidikan versi CV biasa dikenali (huruf kapital, Indonesia dan Inggris).
test('splitSections: judul Pendidikan versi CV biasa dikenali (kapital, bahasa Indonesia dan Inggris)', () => {
  for (const h of ['RIWAYAT PENDIDIKAN', 'Pendidikan Formal', 'Latar Belakang Pendidikan', 'PENDIDIKAN:', 'Education Background', 'EDUCATION & TRAINING', 'Education and Training', 'Academic Background', 'Educational Background', 'Pendidikan dan Pelatihan']) {  // daftar judul seksi yang harus dikenali
    const blocks = splitSections(`Nama Sintetis\n${h}\nUniversitas Fiktif Barat`)  // sisipkan judul ke teks CV mini
    assert.deepEqual(blocks.map((b) => b.key), ['preamble', 'education'], h)  // dua blok: preamble lalu education
    assert.deepEqual(blocks[1].lines, ['Universitas Fiktif Barat'], h)  // isi blok education adalah baris institusi
  }
})

// Perilaku: judul seksi CV biasa sesudah Pendidikan menutup bloknya; Keahlian tidak ikut terbaca sebagai pendidikan.
test('splitSections: judul seksi CV biasa sesudah Pendidikan menutup bloknya (Keahlian tidak ikut terbaca sebagai pendidikan)', () => {
  const blocks = splitSections('RIWAYAT PENDIDIKAN\nUniversitas Fiktif Barat\nKEAHLIAN\nPython\nPENGALAMAN KERJA\nAnalis')  // CV mini dengan empat seksi
  assert.deepEqual(blocks.map((b) => [b.key, b.lines]), [  // urutan blok dan isi barisnya
    ['preamble', []],  // preamble kosong
    ['education', ['Universitas Fiktif Barat']],  // education hanya satu institusi
    ['skills', ['Python']],  // skills berisi Python
    ['experience', ['Analis']],  // experience berisi Analis
  ])
})

// ───────────────────────────────────────────────────────────── parser aturan untuk CV biasa

// Pembantu: jalankan parser aturan (tanpa AI) pada teks CV lalu normalisasi hasilnya.
const eduRules = (cv: string) => {
  const text = cleanPdfText([cv])  // bersihkan teks (sambungan baris PDF, spasi ganda)
  return norm(parseWithRules(text), text)  // parser aturan lalu normalisasi
}

// Perilaku: CV Indonesia dengan institusi, jenjang + jurusan + IPK, dan tahun di baris sendiri terbaca benar.
test('aturan: CV Indonesia, institusi, jenjang + jurusan + IPK, lalu tahun di baris sendiri', () => {
  const n = eduRules(  // CV disusun dari array baris lalu digabung
    [
      'Dewi Lestari Sintetis', 'Analis Data', 'RIWAYAT PENDIDIKAN',
      'Universitas Fiktif Nusantara, Yogyakarta', 'S1 Sistem Informasi | IPK 3,75/4,00', '2022 - 2026',
      'SMA Negeri 1 Fiktif', 'Jurusan IPA', '2019 - 2022',
      'KEAHLIAN', 'Python', 'Excel',
    ].join('\n'),
  )
  assert.deepEqual(rows(n), [  // dua baris pendidikan
    ['Universitas Fiktif Nusantara', 'S1', 'Sistem Informasi', 2022, 2026, false],  // S1 Sistem Informasi 2022-2026
    ['SMA Negeri 1 Fiktif', 'SMA', 'IPA', 2019, 2022, false],  // SMA jurusan IPA 2019-2022
  ])
  assert.deepEqual([n.education[0].gpa, n.education[0].max_gpa], [3.75, 4])  // IPK 3,75 dari 4,00
  assert.equal(n.dropped.education, 0)  // tidak ada yang dibuang
})

// Perilaku: tahun di depan (tanggal, institusi, gelar) dan "s/d Sekarang" dibaca benar.
test('aturan: CV Indonesia, tahun di depan (tanggal, lalu institusi, lalu gelar) dan "s/d Sekarang"', () => {
  const n = eduRules(  // parser aturan
    [
      'PENDIDIKAN FORMAL',
      '2023 s/d Sekarang', 'Universitas Fiktif Timur', 'Magister (S2) Ilmu Komputer',
      '2017 - 2021', 'Politeknik Fiktif Pasundan', 'Diploma Empat (D4) Teknik Informatika', 'IPK: 3,52',
    ].join('\n'),
  )
  assert.deepEqual(rows(n), [  // dua baris
    ['Universitas Fiktif Timur', 'S2', 'Ilmu Komputer', 2023, null, true],  // S2 sedang berjalan sejak 2023
    ['Politeknik Fiktif Pasundan', 'D4', 'Teknik Informatika', 2017, 2021, false],  // D4 2017-2021
  ])
  assert.equal(n.education[1].gpa, 3.52)  // IPK 3,52 terbaca
})

// Perilaku: CV Inggris, satu baris per entri (tahun, institusi, gelar, GPA) dan tahun lulus saja.
test('aturan: CV Inggris, satu baris per entri (tahun, institusi, gelar, GPA) dan tahun lulus saja', () => {
  const n = eduRules(  // parser aturan untuk CV Inggris
    [
      'EDUCATION',
      'Aug 2019 - Jul 2023 | Fiktif Institute of Technology - Bachelor of Computer Science, GPA 3.80/4.00',
      'Universitas Fiktif Barat, Master of Science in Data Science, 2025',
    ].join('\n'),
  )
  assert.deepEqual(rows(n), [  // dua baris
    ['Universitas Fiktif Barat', 'Master of Science', 'Data Science', 2025, 2025, false],  // Master hanya tahun lulus 2025
    ['Fiktif Institute of Technology', 'Bachelor', 'Computer Science', 2019, 2023, false],  // Bachelor 2019-2023
  ])
  assert.equal(n.education[1].gpa, 3.8)  // GPA 3.80 terbaca sebagai 3.8
})

// Perilaku: nama institusi yang memuat tahun ("Universitas 17 Agustus 1945") tidak dikira tanggal.
test('aturan: nama institusi yang memuat tahun ("Universitas 17 Agustus 1945") tidak dikira tanggal', () => {
  const n = eduRules(['Pendidikan', 'Universitas 17 Agustus 1945 Fiktif', 'S1 Hukum', '2018 - 2022'].join('\n'))
  assert.deepEqual(rows(n), [['Universitas 17 Agustus 1945 Fiktif', 'S1', 'Hukum', 2018, 2022, false]])  // angka 17 Agustus 1945 tetap bagian nama
})

// Perilaku: baris format LinkedIn tetap dibaca seperti sebelumnya, tidak tertimpa parser CV biasa.
test('aturan: baris format LinkedIn tetap dibaca seperti sebelumnya (tidak tertimpa parser CV biasa)', () => {
  const n = eduRules(['Education', 'Universitas Fiktif Barat', "Bachelor's degree, Computer Science · (2019 - 2023)"].join('\n'))  // baris "gelar, bidang · (tahun)"
  assert.deepEqual(rows(n), [['Universitas Fiktif Barat', "Bachelor's degree", 'Computer Science', 2019, 2023, false]])  // hasil sama seperti perilaku lama
})

// Perilaku: CV tanpa jenjang memakai program studi sebagai gelar (jenjang tidak ditebak); institusi tanpa tahun dibuang.
test('aturan: CV tanpa jenjang memakai program studi sebagai gelar (jenjang tidak ditebak); tanpa tahun hanya dihitung sebagai dibuang', () => {
  const n = eduRules(['Pendidikan', 'Universitas Fiktif Barat', 'Teknik Informatika', '2019 - 2023', 'Universitas Fiktif Timur', 'S1 Akuntansi'].join('\n'))  // dua institusi, hanya satu yang punya tahun
  assert.deepEqual(rows(n), [['Universitas Fiktif Barat', 'Teknik Informatika', null, 2019, 2023, false]])  // program studi jadi degree, bidang null
  assert.equal(n.dropped.education, 1)  // yang tanpa tahun dibuang dan dihitung
})

// Perilaku: institusi tanpa gelar dan tanpa program studi tetap dibuang dan dihitung.
test('aturan: institusi tanpa gelar dan tanpa program studi sama sekali tetap dibuang dan dihitung', () => {
  const n = eduRules(['Pendidikan', 'Universitas Fiktif Barat', '2019 - 2023'].join('\n'))  // CV hanya nama institusi dan tahun
  assert.deepEqual(rows(n), [])  // tidak ada baris pendidikan
  assert.equal(n.dropped.education, 1)  // jumlah dibuang 1
})
