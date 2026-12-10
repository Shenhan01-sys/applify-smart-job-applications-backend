// Tes unit untuk `normalizeExtraction` (services/linkedin-import.ts): berbagai model AI menjawab dengan nama bidang dan bentuk tanggal
// yang berbeda (camelCase, sinonim, objek, larik, dibungkus). Semuanya harus terbaca sama, sedangkan grounding tetap berlaku.
// Jenis tes: unit berbasis tabel (satu daftar bentuk dicoba satu per satu), data sintetis, tanpa jaringan.
// Jalankan: `npx tsx --test tests/linkedin-import-ai-shapes.test.ts`. Padanan Laravel: Pest dataset (`->with([...])`).
import { test } from 'node:test'  // Runner tes bawaan Node
import assert from 'node:assert/strict'  // Assertion strict
import { NOW } from './helpers/linkedinFixture.ts'  // Tanggal acuan tetap (20 November 2026)
import { normalizeExtraction } from '../services/linkedin-import.ts'  // Fungsi normalisasi yang diuji

/**
 * Model yang berbeda menjawab dengan nama bidang dan bentuk tanggal yang berbeda: camelCase, nama sinonim ("employer",
 * "qualification"), awal dan akhir terpisah, angka, objek {year, month}, larik, dan jawaban yang dibungkus
 * ({"data": {...}}). Semuanya harus terbaca sama, sedangkan grounding (perusahaan, jabatan, sekolah harus ada di
 * teks sumber) tetap berlaku. Semua teks SINTETIS. Tanpa jaringan. NOW = 2026-11-20.
 */

// Teks sumber CV sintetis. Grounding: perusahaan, jabatan, dan sekolah dari model harus ada di teks ini.
const SRC = [
  'Rina Contoh', 'Bandung',
  'EXPERIENCE', 'Backend Engineer | Contoh Labs | Mar 2016 - Present',
  'EDUCATION', 'Universitas Contoh Nusantara | S1 Sistem Informasi | B.Sc. Information Systems | IPK 3,75/4,00 | 2019 - 2023',
  'SMA Negeri 1 Contoh | IPA | 2016 - 2019',  // Baris sekolah menengah
].join('\n')
const norm = (raw: unknown, sourceText = SRC) => normalizeExtraction(raw, { sourceText, now: NOW })  // Pembantu: normalisasi dengan teks sumber bawaan

type ExpRow = [string, string, string, string | null, boolean]  // Tipe baris pengalaman: perusahaan, jabatan, mulai, akhir, masih berjalan
const expRows = (n: ReturnType<typeof norm>): ExpRow[] => n.experiences.map((e) => [e.company_name, e.role_title, e.start_date, e.end_date, e.is_current])  // Pembantu: ubah pengalaman hasil normalisasi menjadi baris tabel
const CO = 'Contoh Labs'  // Nama perusahaan di teks sumber
const RO = 'Backend Engineer'  // Jabatan di teks sumber

// Tabel bentuk jawaban model untuk pengalaman: nama, item mentah, mulai, akhir, apakah masih berjalan.
const EXPERIENCE_SHAPES: Array<[string, Record<string, unknown>, string, string | null, boolean]> = [
  ['date_range teks', { company: CO, title: RO, date_range: 'Mar 2016 - Present' }, '2016-03-01', null, true],  // Rentang tanggal sebagai teks
  ['company_name, role_title, dates', { company_name: CO, role_title: RO, dates: 'Mar 2016 - Dec 2021' }, '2016-03-01', '2021-12-01', false],  // Nama kolom company_name, role_title, dates
  ['employer, position, period', { employer: CO, position: RO, period: 'Mar 2016 - Dec 2021' }, '2016-03-01', '2021-12-01', false],  // Sinonim employer, position, period
  ['organization, job_title, duration', { organization: CO, job_title: RO, duration: 'March 2016 - December 2021' }, '2016-03-01', '2021-12-01', false],  // Sinonim organization, job_title, duration
  ['camelCase dengan isCurrent', { companyName: CO, jobTitle: RO, startDate: '2016-03', endDate: null, isCurrent: true }, '2016-03-01', null, true],  // camelCase dengan isCurrent
  ['camelCase awal akhir', { companyName: CO, roleTitle: RO, startDate: '2016-03-01', endDate: '2021-12-31' }, '2016-03-01', '2021-12-01', false],  // camelCase awal dan akhir ISO
  ['start dan end teks', { company: CO, role: RO, start: 'March 2016', end: 'Present' }, '2016-03-01', null, true],  // start dan end teks, akhir "Present"
  ['start_date dan end_date ISO', { company: CO, title: RO, start_date: '2016-03-01', end_date: '2021-12-31' }, '2016-03-01', '2021-12-01', false],  // Tanggal ISO penuh
  ['start dan end berupa objek {year, month}', { company: CO, title: RO, start: { year: 2016, month: 3 }, end: { year: 2021, month: 12 } }, '2016-03-01', '2021-12-01', false],  // Awal dan akhir sebagai objek {year, month}
  ['objek dengan nama bulan', { company: CO, title: RO, start: { year: 2016, month: 'March' }, end: { year: 2021, month: 'December' } }, '2016-03-01', '2021-12-01', false],  // Objek dengan nama bulan
  ['date_range berupa larik', { company: CO, title: RO, date_range: ['Mar 2016', 'Dec 2021'] }, '2016-03-01', '2021-12-01', false],  // Rentang sebagai larik
  ['date_range berupa objek {start, end}', { company: CO, title: RO, date_range: { start: '2016-03', end: 'present' } }, '2016-03-01', null, true],  // Rentang sebagai objek {start, end}
  ['start_year dan end_year angka', { company: CO, title: RO, start_year: 2016, end_year: 2021 }, '2016-01-01', '2021-12-01', false],  // Hanya tahun, angka
  ['satu tanggal mulai + is_current', { company: CO, title: RO, date_range: 'Mar 2016', is_current: true }, '2016-03-01', null, true],  // Satu tanggal mulai dengan is_current
  ['bulan awal tanpa tahun', { company: CO, title: RO, date_range: 'Aug - Dec 2025' }, '2025-08-01', '2025-12-01', false],  // Bulan awal tanpa tahun
  ['ISO penuh dengan strip', { company: CO, title: RO, date_range: '2020-01-01 - 2021-12-31' }, '2020-01-01', '2021-12-01', false],  // ISO penuh dengan strip
  ['garis miring sisa PDF', { company: CO, title: RO, date_range: 'Mar /2016 /– /Dec /2021' }, '2016-03-01', '2021-12-01', false],  // Garis miring sisa ekstraksi PDF
  ['s/d dan nama bulan Indonesia', { company: CO, title: RO, date_range: 'Maret 2016 s/d Desember 2021' }, '2016-03-01', '2021-12-01', false],  // "s/d" dan nama bulan Indonesia
  ['hingga kini', { company: CO, title: RO, date_range: 'Mar 2016 - Hingga kini' }, '2016-03-01', null, true],  // "Hingga kini" berarti masih berjalan
  ['bidang berhuruf besar-kecil campur', { Company: CO, Title: RO, DateRange: 'Mar 2016 - Present' }, '2016-03-01', null, true],  // Nama bidang berhuruf besar kecil campur
]

// Perilaku: semua bentuk jawaban model dalam tabel terbaca sama.
// Kenapa penting: model berbeda menjawab dengan format berbeda; impor tidak boleh gagal hanya karena nama bidang.
test('pengalaman: semua bentuk jawaban model terbaca sama', () => {
  for (const [name, item, start, end, current] of EXPERIENCE_SHAPES) {  // Ulangi untuk tiap bentuk
    const n = norm({ experiences: [item] })  // Normalisasi satu item pengalaman
    assert.deepEqual(expRows(n), [[CO, RO, start, end, current]], name)  // Hasil harus sama dengan harapan di tabel
    assert.equal(n.dropped.experiences, 0, name)  // Tidak ada yang dibuang
  }
})

// Perilaku: nama kunci daftar (experience, jobs, work_experience, dan lain-lain) dan jawaban yang dibungkus dikenali.
test('pengalaman: nama kunci daftar dan jawaban yang dibungkus', () => {
  const item = { company: CO, title: RO, date_range: 'Mar 2016 - Present' }  // Satu item pengalaman standar
  for (const raw of [  // Variasi nama kunci daftar dan pembungkus
    { experience: [item] },
    { work_experience: [item] },
    { workExperience: [item] },
    { employment_history: [item] },
    { jobs: [item] },
    { data: { experiences: [item] } },  // Dibungkus dalam `data`
    { profile: { work_experience: [item] } },  // Dibungkus dalam `profile`
    { result: { experiences: [item] } },  // Dibungkus dalam `result`
  ]) {
    assert.deepEqual(expRows(norm(raw)), [[CO, RO, '2016-03-01', null, true]], JSON.stringify(Object.keys(raw)))  // Semua menghasilkan satu pengalaman yang sama
  }
})

// Perilaku: deskripsi berupa larik digabung per baris; deskripsi karangan yang tidak ada di sumber dibuang.
test('pengalaman: deskripsi berupa larik digabung per baris, dan deskripsi karangan dibuang', () => {
  const n = norm({ experiences: [{ company: CO, title: RO, date_range: 'Mar 2016 - Present', responsibilities: ['Backend Engineer at Contoh Labs', 'Mar 2016 Present Contoh'] }] })  // Deskripsi larik dari model
  assert.equal(n.experiences[0].description, 'Backend Engineer at Contoh Labs\nMar 2016 Present Contoh')  // Digabung dengan baris baru
  const fake = norm({ experiences: [{ company: CO, title: RO, date_range: 'Mar 2016 - Present', description: 'Pioneered quantum blockchain synergy across fictional galaxies' }] })  // Deskripsi karangan model
  assert.equal(fake.experiences[0].description, null)  // Karangan dibuang menjadi null
})

// Perilaku: grounding tetap berlaku untuk semua bentuk; perusahaan atau jabatan karangan dibuang.
test('pengalaman: grounding tetap berlaku untuk semua bentuk (perusahaan atau jabatan karangan dibuang)', () => {
  for (const [name, item] of EXPERIENCE_SHAPES) {  // Setiap bentuk
    const fakeCompany = JSON.parse(JSON.stringify(item).replace(CO, 'Perusahaan Karangan'))  // Ganti perusahaan dengan nama karangan
    const fakeTitle = JSON.parse(JSON.stringify(item).replace(RO, 'Chief Imagination Officer'))  // Ganti jabatan dengan jabatan karangan
    const n = norm({ experiences: [fakeCompany, fakeTitle] })  // Normalisasi keduanya
    assert.equal(n.experiences.length, 0, name)  // Dua-duanya dibuang, tidak ada pengalaman
    assert.equal(n.dropped.experiences, 2, name)  // Dua item dihitung dibuang
  }
})

type EduRow = [string, string, string | null, number, number | null, boolean]  // Tipe baris pendidikan
const eduRows = (n: ReturnType<typeof norm>): EduRow[] => n.education.map((e) => [e.institution, e.degree, e.field_of_study, e.start_year, e.end_year, e.is_current])  // Pembantu: ubah pendidikan hasil normalisasi menjadi baris tabel
const UNI = 'Universitas Contoh Nusantara'  // Nama universitas di teks sumber

// Tabel bentuk jawaban model untuk pendidikan: nama, item mentah, tahun mulai, tahun akhir, apakah akan datang.
const EDUCATION_SHAPES: Array<[string, Record<string, unknown>, number, number | null, boolean]> = [
  ['years teks', { school: UNI, degree: 'S1', field: 'Sistem Informasi', years: '2019 - 2023' }, 2019, 2023, false],  // Tahun sebagai teks
  ['institution_name, qualification, major, period', { institution_name: UNI, qualification: 'S1', major: 'Sistem Informasi', period: '2019 - 2023' }, 2019, 2023, false],  // Sinonim institution_name, qualification, major, period
  ['university, degree_name, study_program, start_year, end_year', { university: UNI, degree_name: 'S1', study_program: 'Sistem Informasi', start_year: 2019, end_year: 2023 }, 2019, 2023, false],  // Sinonim university, degree_name, study_program
  ['camelCase', { schoolName: UNI, degreeName: 'S1', fieldOfStudy: 'Sistem Informasi', startYear: 2019, endYear: 2023 }, 2019, 2023, false],  // camelCase
  ['start dan end berupa objek {year, month}', { school: UNI, degree: 'S1', field: 'Sistem Informasi', start: { year: 2019, month: 8 }, end: { year: 2023, month: 7 } }, 2019, 2023, false],  // Awal dan akhir sebagai objek
  ['years berupa larik', { school: UNI, degree: 'S1', field: 'Sistem Informasi', years: [2019, 2023] }, 2019, 2023, false],  // Tahun sebagai larik
  ['years berupa objek {start, end} sampai present', { school: UNI, degree: 'S1', field: 'Sistem Informasi', years: { start: 2019, end: 'present' } }, 2019, null, true],  // Tahun objek sampai present
  ['start_date dan end_date ISO', { school: UNI, degree: 'S1', field: 'Sistem Informasi', start_date: '2019-08-01', end_date: '2023-07-31' }, 2019, 2023, false],  // Tanggal ISO
  ['hanya tahun lulus', { school: UNI, degree: 'S1', field: 'Sistem Informasi', graduation_year: 2023 }, 2023, 2023, false],  // Hanya tahun lulus
  ['is_current tanpa tahun akhir', { school: UNI, degree: 'S1', field: 'Sistem Informasi', start_year: 2022, end_year: null, is_current: true }, 2022, null, true],  // Masih kuliah tanpa tahun akhir
  ['tahun akhir di masa depan', { school: UNI, degree: 'S1', field: 'Sistem Informasi', years: '2023 - 2027' }, 2023, 2027, true],  // Tahun akhir di masa depan
  ['expected sebagai bendera', { school: UNI, degree: 'S1', field: 'Sistem Informasi', start_year: 2023, end_year: 2027, expected: true }, 2023, 2027, true],  // Bendera expected
  ['expected_graduation bernilai', { school: UNI, degree: 'S1', field: 'Sistem Informasi', start_year: 2023, expected_graduation: 'Mar 2027' }, 2023, 2027, true],  // expected_graduation bernilai
  ['gelar singkatan lain dari PDF (B.Sc. = Bachelor of Science)', { school: UNI, degree: 'Bachelor of Science', field: 'Information Systems', years: '2019 - 2023' }, 2019, 2023, false],  // Gelar singkatan lain, B.Sc.
]

// Perilaku: semua bentuk jawaban pendidikan terbaca sama.
test('pendidikan: semua bentuk jawaban model terbaca sama', () => {
  for (const [name, item, start, end, current] of EDUCATION_SHAPES) {  // Ulangi untuk tiap bentuk
    const n = norm({ education: [item] })  // Normalisasi satu pendidikan
    assert.equal(n.education.length, 1, name)  // Satu pendidikan terbaca
    assert.equal(n.dropped.education, 0, name)  // Tidak ada yang dibuang
    const [inst, , , s, e, c] = eduRows(n)[0]  // Ambil institusi, tahun, dan status
    assert.deepEqual([inst, s, e, c], [UNI, start, end, current], name)  // Sama dengan harapan di tabel
    assert.ok(eduRows(n)[0][1].length > 0, `${name}: gelar tidak kosong`)  // Gelar tidak kosong
  }
})

// Perilaku: gelar singkatan hasil model tetap gelar, bukan bidang yang naik menjadi gelar.
test('pendidikan: gelar singkatan hasil model tetap gelar, bukan bidang yang naik jadi gelar', () => {
  const n = norm({ education: [{ school: UNI, degree: 'Bachelor of Science', field: 'Information Systems', years: '2019 - 2023' }] })  // Model memberi "Bachelor of Science" sebagai gelar
  assert.deepEqual(eduRows(n), [[UNI, 'Bachelor of Science', 'Information Systems', 2019, 2023, false]])  // Gelar dan bidang tetap pada kolomnya
})

// Perilaku: sekolah menengah dengan gelar SMA dikenali sebagai jenjang.
test('pendidikan: sekolah menengah dengan gelar = jenjang', () => {
  const n = norm({ education: [{ school: 'SMA Negeri 1 Contoh', degree: 'SMA', field: 'IPA', years: '2016 - 2019' }] })  // Pendidikan SMA
  assert.deepEqual(eduRows(n), [['SMA Negeri 1 Contoh', 'SMA', 'IPA', 2016, 2019, false]])  // Hasil sama dengan masukan
})

// Perilaku: IPK dalam berbagai bentuk dan nama bidang terbaca 3,75 dari 4.
test('pendidikan: IPK dalam berbagai bentuk dan nama bidang', () => {
  for (const extra of [  // Enam variasi nama dan format IPK
    { gpa: 3.75, gpa_scale: 4 },
    { gpa: '3,75/4,00' },
    { ipk: '3,75' },
    { cgpa: '3.75/4.00' },
    { gpa: 3.75, max_gpa: 4 },
    { GPA: '3,75 dari 4,00' },
  ]) {
    const n = norm({ education: [{ school: UNI, degree: 'S1', field: 'Sistem Informasi', years: '2019 - 2023', ...extra }] })  // Normalisasi dengan variasi IPK
    assert.deepEqual([n.education[0].gpa, n.education[0].max_gpa], [3.75, 4], JSON.stringify(extra))  // IPK 3,75 dan skala 4
  }
  // IPK karangan yang tidak ada di PDF dibuang.
  // IPK karangan yang tidak ada di PDF dibuang
  const fake = norm({ education: [{ school: UNI, degree: 'S1', field: 'Sistem Informasi', years: '2019 - 2023', gpa: 3.99 }] })  // IPK 3,99 tidak ada di sumber
  assert.equal(fake.education[0].gpa, null)  // Menjadi null
})

// Perilaku: nama kunci daftar pendidikan dan pembungkus jawaban dikenali.
test('pendidikan: nama kunci daftar dan jawaban yang dibungkus', () => {
  const item = { school: UNI, degree: 'S1', field: 'Sistem Informasi', years: '2019 - 2023' }  // Satu item pendidikan standar
  for (const raw of [{ education: [item] }, { educations: [item] }, { education_history: [item] }, { academic_background: [item] }, { data: { education: [item] } }, { profile: { educations: [item] } }]) {  // Variasi nama kunci dan pembungkus
    assert.deepEqual(eduRows(norm(raw)), [[UNI, 'S1', 'Sistem Informasi', 2019, 2023, false]], JSON.stringify(Object.keys(raw)))  // Semua menghasilkan satu pendidikan yang sama
  }
})

// Perilaku: grounding berlaku untuk pendidikan; sekolah karangan dibuang dalam bentuk apa pun.
test('pendidikan: grounding tetap berlaku (sekolah karangan dibuang, bentuk apa pun)', () => {
  for (const [name, item] of EDUCATION_SHAPES) {  // Setiap bentuk
    const fake = JSON.parse(JSON.stringify(item).replace(UNI, 'Universitas Karangan Abadi'))  // Ganti nama kampus dengan nama karangan
    const n = norm({ education: [fake] })  // Normalisasi
    assert.equal(n.education.length, 0, name)  // Tidak ada pendidikan tersisa
    assert.equal(n.dropped.education, 1, name)  // Satu item dihitung dibuang
  }
})
