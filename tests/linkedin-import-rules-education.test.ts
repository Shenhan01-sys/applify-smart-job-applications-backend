// Tes unit untuk services/linkedin-import.ts dan linkedin-import.service.ts: parser aturan (cadangan bila AI mati) untuk seksi Pendidikan, Sertifikasi, dan jalur layanan impor PDF.
// Jenis: unit dengan fixture PDF/teks SINTETIS dan model AI palsu (tanpa jaringan). Jalankan: npx tsx --test tests/linkedin-import-rules-education.test.ts
// Konsep: impor profil punya dua jalur, AI lebih dulu dan parser aturan sebagai cadangan; hasilnya harus tetap sama bila AI gagal, lengkap dengan peringatan untuk pengguna.
// Padanan Laravel: feature test service dengan dependency yang di-mock (Http::fake untuk LLM) dan file fixture di tests/fixtures.
import { test } from 'node:test'
import assert from 'node:assert/strict'  // assert versi ketat
import { NOW, fixturePdf, fixtureText } from './helpers/linkedinFixture.ts'  // NOW tetap, dan pembaca fixture teks dan PDF sintetis
import { cleanPdfText, emptyMainSections, normalizeExtraction, parseWithRules } from '../services/linkedin-import.ts'  // pembersih teks, deteksi seksi kosong, normalisasi, parser aturan
import { LinkedInImportService } from '../services/linkedin-import.service.ts'  // layanan impor (alur AI lalu aturan)

/**
 * Parser aturan (cadangan bila AI tidak tersedia) untuk seksi Pendidikan dan Sertifikasi, dan baris log selesai.
 * Semua teks SINTETIS (tokoh fiktif): tests/fixtures/linkedin/synthetic-profile-id-pendidikan.txt dan teks inline.
 * Tanpa jaringan: model AI diganti tiruan.
 */

const ID_NAME = 'synthetic-profile-id-pendidikan.txt'  // nama fixture profil berbahasa Indonesia
const ID_TEXT = cleanPdfText([fixtureText(ID_NAME)])  // teks fixture yang sudah dibersihkan
const norm = (raw: unknown, sourceText: string) => normalizeExtraction(raw, { sourceText, now: NOW })  // pembantu: normalisasi hasil mentah dengan waktu tetap
const eduOf = (text: string) => norm(parseWithRules(text), text).education.map((e) => [e.institution, e.degree, e.field_of_study, e.start_year, e.end_year, e.is_current])  // pembantu: parse dengan aturan lalu ratakan pendidikan

// ───────────────────────────────────────────────────────────── Pendidikan

// Perilaku: Pendidikan berbahasa Indonesia, tanggal bernama bulan, satu baris per entri terbaca dengan urutan terbaru dulu.
test('aturan: Pendidikan berbahasa Indonesia, tanggal bernama bulan, satu baris dan terpotong di tengah tanggal', () => {
  const n = norm(parseWithRules(ID_TEXT), ID_TEXT)  // parser aturan pada fixture Indonesia
  assert.deepEqual(  // empat entri pendidikan
    n.education.map((e) => [e.institution, e.degree, e.field_of_study, e.start_year, e.end_year, e.is_current]),
    [
      ['Akademi Fiktif Parahyangan', 'Diploma Tiga', 'Manajemen Informatika', 2026, 2026, false], // "(Juni" / "2026 - September 2026)"
      ['Universitas Fiktif Nusantara', 'Gelar Sarjana', 'Sistem Informasi', 2023, 2026, false], // satu baris
      ['Politeknik Fiktif Pasundan', 'Gelar Sarjana Terapan', 'Teknik Informatika', 2020, 2023, false], // "(Juli" / "2020 - Juli 2023)"
      ['Sekolah Menengah Atas Fiktif 1', 'Ilmu Pengetahuan Alam', null, 2017, 2020, false], // tahun saja, tanpa bidang
    ],
  )
  assert.equal(n.dropped.education, 0)  // tidak ada yang dibuang
})

// Perilaku: bagian lain fixture Indonesia (nama, pengalaman, sertifikasi, keahlian) tetap terbaca.
test('aturan: bagian lain dari fixture Indonesia tetap terbaca (pengalaman, sertifikat yang terpotong, skill, bahasa)', () => {
  const n = norm(parseWithRules(ID_TEXT), ID_TEXT)  // parse fixture
  assert.equal(n.fullName, 'Dewi Lestari Sintetis')  // nama lengkap
  assert.deepEqual(n.experiences.map((e) => [e.company_name, e.role_title, e.is_current]), [  // pengalaman: perusahaan, jabatan, sedang berjalan
    ['Studio Fiktif Cahaya', 'Analis Data', true],  // pekerjaan saat ini
    ['Toko Fiktif Mandiri', 'Staf Administrasi', false],  // pekerjaan lama
  ])
  // judul sertifikat di kolom kiri terpotong: baris pendek sesudah baris penuh, dan baris berawalan huruf kecil, menyambung
  assert.deepEqual(n.certifications.map((c) => c.name), [  // tiga sertifikasi
    'Analis Data Profesional Bersertifikat Tingkat Lanjut',
    'Cloud Practitioner Associate Certified dan Keamanan Informasi',
    'Scrum Fundamentals',
  ])
  assert.deepEqual(n.skills.map((s) => [s.name, s.category]), [  // keahlian dan kategorinya
    ['Analisis Data', 'technical'], ['Pemrograman Python', 'technical'], ['Manajemen Proyek', 'technical'],  // keahlian teknis
    ['Indonesia', 'language'], ['Inggris', 'language'],  // bahasa
  ])
})

// Perilaku: Pendidikan berbahasa Inggris, tahun saja dan bernama bulan, sedang berjalan, terbaca lewat aturan.
test('aturan: Pendidikan berbahasa Inggris, tahun saja dan bernama bulan, sedang berjalan, dan tanggal turun ke baris berikutnya', () => {
  const text = [  // teks profil gaya LinkedIn Inggris
    'Contact', 'www.linkedin.com/in/tokoh-sintetis (LinkedIn)',
    'Top Skills', 'Python',
    'Tokoh Sintetis Satu', 'Engineer at Fiktif', 'Jakarta, Indonesia',
    'Education',  // seksi pendidikan
    'Universitas Fiktif Barat', "Bachelor's degree, Computer Science · (2019 - 2023)",  // Bachelor 2019
    'Fiktif Institute of Technology', 'Master of Science - MS, Data Science · (Aug 2023 - Jun 2025)',  // Master dengan nama bulan
    'Universitas Fiktif Timur', 'Doctor of Philosophy - PhD, Informatics · (Agustus 2025 - Sekarang)',  // PhD sedang berjalan
    'Universitas Fiktif Utara', 'Associate degree, Business Administration ·', '(2015 - 2017)',  // Associate dengan tahun di baris kedua
  ].join('\n')  // gabung jadi satu teks
  assert.deepEqual(eduOf(text), [  // urutan: terbaru dulu
    ['Universitas Fiktif Timur', 'Doctor of Philosophy - PhD', 'Informatics', 2025, null, true],  // PhD
    ['Fiktif Institute of Technology', 'Master of Science - MS', 'Data Science', 2023, 2025, false],  // Master
    ['Universitas Fiktif Barat', "Bachelor's degree", 'Computer Science', 2019, 2023, false],  // Bachelor
    ['Universitas Fiktif Utara', 'Associate degree', 'Business Administration', 2015, 2017, false],  // Associate
  ])
})

// Perilaku: nama sekolah yang terpotong (baris kedua diawali huruf kecil) disambung, bukan jadi dua institusi.
test('aturan: nama sekolah yang terpotong (baris kedua diawali huruf kecil) disambung; gelar sebelumnya tidak ikut tertelan', () => {
  const text = [  // teks profil
    'Contact', 'www.linkedin.com/in/tokoh-sintetis (LinkedIn)',
    'Top Skills', 'Python',
    'Tokoh Sintetis Dua', 'Engineer at Fiktif', 'Jakarta, Indonesia',
    'Pendidikan',  // seksi pendidikan
    'Universitas Fiktif A', 'Gelar Sarjana, Sistem Informasi · (2010 - 2014)',  // entri pertama
    'Sekolah Tinggi Teknologi Fiktif', 'dan Bisnis Nusantara', 'Gelar Sarjana, Manajemen · (2014 - 2018)',  // nama sekolah dua baris + gelar
  ].join('\n')
  assert.deepEqual(eduOf(text).map((e) => e[0]), ['Sekolah Tinggi Teknologi Fiktif dan Bisnis Nusantara', 'Universitas Fiktif A'])  // dua entri, nama sekolah tersambung
})

// Perilaku: kurung tanpa tahun atau rentang yang menggantung ("2018 -") tidak membuat entri palsu.
test('aturan: kurung yang tidak berisi tahun, atau rentang yang menggantung ("2018 -"), tidak menelan baris lain dan dihitung terbuang', () => {
  const text = [  // teks profil
    'Contact', 'www.linkedin.com/in/tokoh-sintetis (LinkedIn)',
    'Top Skills', 'Python',
    'Tokoh Sintetis Tiga', 'Engineer at Fiktif', 'Jakarta, Indonesia',
    'Pendidikan',  // seksi pendidikan
    'Universitas Fiktif (UF)', 'Gelar Sarjana, Hukum · (2012 - 2016)',  // kurung "(UF)" bukan tahun
    'Universitas Fiktif Tengah', 'Gelar Sarjana, Ekonomi · (2018 -)',  // rentang menggantung
  ].join('\n')
  const n = norm(parseWithRules(text), text)  // parse dan normalisasi
  assert.deepEqual(n.education.map((e) => e.institution), ['Universitas Fiktif (UF)'])  // yang lolos hanya entri sah
  assert.equal(n.dropped.education, 1, 'rentang menggantung = terbuang dan dihitung, bukan hilang diam-diam')  // rentang menggantung dibuang dan dihitung
})

// Perilaku: satu tahun saja di kurung ("(2018)") dipakai sebagai tahun masuk dan lulus.
test('aturan: satu tahun saja di kurung ("(2018)") dipakai sebagai tahun masuk dan lulus, dengan catatan', () => {
  const text = ['Education', 'Universitas Fiktif Tengah', 'Gelar Sarjana, Ekonomi · (2018)'].join('\n')  // teks profil singkat
  const n = norm(parseWithRules(text), text)  // parse
  assert.deepEqual(n.education.map((e) => [e.institution, e.start_year, e.end_year]), [['Universitas Fiktif Tengah', 2018, 2018]])  // tahun masuk = tahun lulus
  assert.match(n.education[0].notes.join(' '), /satu tahun/)  // catatan satu tahun untuk pengguna
  assert.equal(n.dropped.education, 0)  // tidak ada yang dibuang
})

// ───────────────────────────────────────────────────────────── peringatan bagian kosong

// Perilaku: emptyMainSections menyebut bagian yang ada di PDF tetapi nol item; bagian yang tidak ada di PDF tidak disebut.
test('emptyMainSections: bagian yang ada di PDF tetapi nol item disebut; bagian yang memang tidak ada tidak disebut', () => {
  assert.deepEqual(emptyMainSections(ID_TEXT, { experience: 2, education: 0 }), ['Pendidikan'])  // pendidikan kosong disebut
  assert.deepEqual(emptyMainSections(ID_TEXT, { experience: 0, education: 0 }), ['Pengalaman', 'Pendidikan'])  // dua bagian kosong disebut
  assert.deepEqual(emptyMainSections(ID_TEXT, { experience: 2, education: 4 }), [])  // tidak ada yang kosong
  const noEdu = 'Contact\nwww.linkedin.com/in/x-sintetis (LinkedIn)\nExperience\nFiktif\nEngineer\nJanuary 2020 - Present'  // PDF tanpa seksi pendidikan
  assert.deepEqual(emptyMainSections(noEdu, { experience: 1, education: 0 }), [])  // tidak disebut
})

// Perilaku: jalur AI tanpa pendidikan padahal PDF punya seksi Pendidikan dilengkapi parser aturan, dengan peringatan.
test('layanan: jalur AI tanpa pendidikan padahal PDF punya seksi Pendidikan = dibaca ulang oleh parser aturan, dengan peringatan', async () => {
  const withoutEdu = {  // jawaban AI tanpa pendidikan
    full_name: 'Dewi Lestari Sintetis',
    experiences: [{ company: 'Studio Fiktif Cahaya', title: 'Analis Data', date_range: 'Maret 2022 - Sekarang (4 tahun 9 bulan)' }],  // satu pengalaman
    skills: ['Analisis Data'],  // satu keahlian
  }
  const svc = new LinkedInImportService({ llm: async () => ({ text: JSON.stringify(withoutEdu), model: 'm' }), now: () => NOW, log: () => {} })  // layanan dengan AI palsu
  const preview = await svc.importFromPdf(fixturePdf(ID_NAME))  // impor PDF fixture
  assert.equal(preview.meta.method, 'ai')  // metode tetap AI
  assert.equal(preview.education.length, 4)  // empat pendidikan dari aturan
  assert.match(preview.warnings.join(' '), /bagian Pendidikan dibaca dengan aturan sederhana/)  // peringatan: pendidikan dibaca dengan aturan
  assert.doesNotMatch(preview.warnings.join(' '), /Bagian Pendidikan ada di PDF tetapi isinya tidak berhasil dibaca/)  // tidak ada peringatan bagian kosong
})

// Perilaku: AI tanpa pendidikan dan parser aturan juga tidak bisa membacanya menghasilkan peringatan bagian kosong.
test('layanan: AI tanpa pendidikan dan parser aturan juga tidak bisa membacanya = peringatan "tidak berhasil dibaca", bukan diam', async () => {
  const pages = ['Tokoh Sintetis\nPengalaman\nFiktif\nEngineer\nJanuari 2020 - Sekarang\nPendidikan\nbelajar di mana-mana sejak kecil dengan tekun dan sabar\nSkill\nPython dan banyak hal lain yang cukup panjang']  // halaman PDF tiruan tanpa pendidikan terbaca
  const svc = new LinkedInImportService({  // layanan dengan halaman tiruan
    llm: async () => ({ text: JSON.stringify({ experiences: [{ company: 'Fiktif', title: 'Engineer', date_range: 'Januari 2020 - Sekarang' }] }), model: 'm' }),
    extractPages: async () => pages,  // ekstraksi teks palsu
    now: () => NOW,  // waktu tetap
    log: () => {},  // log dimatikan
  })
  const preview = await svc.importFromPdf(Buffer.from('%PDF-tiruan'))  // impor
  assert.equal(preview.education.length, 0)  // tidak ada pendidikan
  assert.match(preview.warnings.join(' '), /Bagian Pendidikan ada di PDF tetapi isinya tidak berhasil dibaca/)  // peringatan bagian ada di PDF tapi kosong
})

// ───────────────────────────────────────────────────────────── jalur cadangan dan baris log

// Perilaku: AI mati (semua model gagal) maka parser aturan memberi empat pendidikan dari PDF, tanpa pesan galat.
test('layanan: AI mati = parser aturan memberi 4 pendidikan dari PDF, tanpa peringatan bagian kosong', async () => {
  const logs: string[] = []  // penampung log
  const svc = new LinkedInImportService({  // layanan dengan AI yang selalu gagal
    llm: async () => {  // model melempar anggaran habis
      throw Object.assign(new Error('semua model gagal'), { name: 'AiBudgetExhausted' })
    },
    now: () => NOW,  // waktu tetap
    log: (l) => logs.push(l),  // catat log
  })
  const preview = await svc.importFromPdf(fixturePdf(ID_NAME))  // impor
  assert.equal(preview.meta.method, 'rules')  // metode aturan
  assert.equal(preview.education.length, 4)  // empat pendidikan
  assert.equal(preview.experiences.length, 2)  // dua pengalaman
  assert.equal(preview.certifications.length, 3)  // tiga sertifikasi
  assert.doesNotMatch(preview.warnings.join(' '), /Bagian .* ada di PDF/)  // tanpa peringatan bagian kosong
  assert.match(preview.warnings.join(' '), /AI sedang tidak tersedia/)  // peringatan AI sedang tidak tersedia
  assert.equal(logs.length, 1)  // satu baris log
})

// Perilaku: log selesai satu baris JSON berawalan tetap; berisi metode, model, durasi, hitungan; tanpa data pribadi.
test('log selesai: satu baris JSON berawalan tetap; metode, model, durasi, hitungan per bagian, dibuang; tanpa data pribadi', async () => {
  const logs: string[] = []  // penampung log
  let t = 1_000  // jam palsu mulai 1000
  const svc = new LinkedInImportService({
    llm: async () => {
      throw Object.assign(new Error('Teks galat Dewi Lestari Sintetis tidak boleh bocor'), { name: 'AiBudgetExhausted' })  // galat berisi data pribadi yang tidak boleh masuk log
    },
    now: () => NOW,  // waktu tetap
    log: (l) => logs.push(l),
    clock: () => (t += 250),  // jam maju 250 ms tiap dibaca
  })
  await svc.importFromPdf(fixturePdf(ID_NAME))  // impor
  assert.equal(logs.length, 1)  // satu baris log
  assert.ok(logs[0].startsWith('[linkedin-import] {'), logs[0])  // berawalan penanda
  const entry = JSON.parse(logs[0].slice('[linkedin-import] '.length))  // urai JSON
  assert.equal(entry.event, 'import_done')  // peristiwa selesai
  assert.equal(entry.method, 'rules')  // metode aturan
  assert.equal(entry.model, null)  // tanpa model
  assert.equal(entry.aiFailed, true)  // AI gagal
  assert.equal(entry.aiError, 'AiBudgetExhausted')  // jenis galat
  assert.equal(typeof entry.durationMs, 'number')  // durasi berupa angka
  assert.ok(entry.durationMs >= entry.aiMs && entry.aiMs > 0)  // durasi total lebih besar dari durasi AI
  assert.equal(entry.pages, 1)  // satu halaman
  assert.deepEqual(entry.counts, { experiences: 2, education: 4, certifications: 3, awards: 0, publications: 0, skills: 3, languages: 2 })  // jumlah per seksi
  assert.deepEqual(entry.dropped, { experiences: 0, education: 0, certifications: 0, achievements: 0, skills: 0 })  // jumlah yang dibuang
  assert.deepEqual(entry.emptySections, [])  // tidak ada seksi kosong
  for (const secret of ['Dewi', 'Lestari', 'Fiktif', 'example.com', 'bocor']) assert.ok(!logs[0].includes(secret), `log memuat "${secret}"`)  // data pribadi tidak ada di log
})

// Perilaku: log jalur AI mencatat metode ai dan nama model; kegagalan nothing_found juga tercatat.
test('log selesai: jalur AI mencatat metode ai dan nama model; nothing_found juga dicatat tanpa isi PDF', async () => {
  const logs: string[] = []  // penampung log
  const ai = new LinkedInImportService({  // layanan dengan AI palsu yang berhasil
    llm: async () => ({ text: JSON.stringify({ full_name: 'Dewi Lestari Sintetis', skills: ['Analisis Data'] }), model: 'gemini:contoh-model' }),
    now: () => NOW,  // waktu tetap
    log: (l) => logs.push(l),  // catat log
  })
  await ai.importFromPdf(fixturePdf(ID_NAME))  // impor
  const done = JSON.parse(logs[0].slice('[linkedin-import] '.length))  // urai log pertama
  assert.equal(done.method, 'ai')  // metode ai
  assert.equal(done.model, 'gemini:contoh-model')  // nama model
  assert.equal(done.aiFailed, false)  // AI tidak gagal
  assert.equal(done.aiError, null)  // tanpa galat

  const none = new LinkedInImportService({ llm: async () => ({ text: '{}', model: 'm' }), extractPages: async () => ['Dokumen biasa tentang cuaca hari ini, tanpa profil siapa pun di dalamnya.'], now: () => NOW, log: (l) => logs.push(l) })  // AI yang menjawab kosong
  await assert.rejects(none.importFromPdf(fixturePdf(ID_NAME)), (e: any) => e.code === 'nothing_found')  // impor harus ditolak
  const failed = JSON.parse(logs[1].slice('[linkedin-import] '.length))  // urai log kedua
  assert.equal(failed.event, 'import_failed')  // peristiwa gagal
  assert.equal(failed.code, 'nothing_found')  // kode nothing_found
})

// ───────────────────────────────────────────────────────────── anggaran waktu AI

// Perilaku: anggaran AI dikirim ke rantai model sebagai deadline mutlak (sekitar sekarang + anggaran).
test('layanan: anggaran AI dikirim ke rantai sebagai deadline mutlak (sekitar sekarang + anggaran), bukan batas lepas', async () => {
  let seen: any  // parameter yang diterima model
  const before = Date.now()  // catat waktu mulai
  const svc = new LinkedInImportService({
    llm: async (p) => {  // model palsu yang merekam parameter
      seen = p  // simpan parameter
      return { text: JSON.stringify({ full_name: 'Dewi Lestari Sintetis', skills: ['Analisis Data'] }), model: 'm' }
    },
    now: () => NOW,  // waktu tetap
    aiBudgetMs: 12_345,  // anggaran 12345 ms
    log: () => {},  // log dimatikan
  })
  await svc.importFromPdf(fixturePdf(ID_NAME))  // impor
  assert.ok(seen.deadlineAt >= before + 12_345 && seen.deadlineAt <= Date.now() + 12_345, `deadlineAt=${seen.deadlineAt - before}`)  // deadline berada dalam rentang yang wajar
})

// Perilaku: AI yang menggantung melewati pagar keras menghasilkan pratinjau dari parser aturan tanpa menunggu lama.
test('layanan: AI menggantung melewati pagar keras = pratinjau dari parser aturan, tidak ikut menunggu selamanya', async () => {
  const t0 = Date.now()  // catat waktu mulai
  const svc = new LinkedInImportService({ llm: () => new Promise(() => {}), aiTimeoutMs: 30, now: () => NOW, log: () => {} })  // model yang tidak pernah selesai
  const preview = await svc.importFromPdf(fixturePdf(ID_NAME))  // impor
  assert.equal(preview.meta.method, 'rules')  // metode aturan
  assert.equal(preview.education.length, 4)  // empat pendidikan
  assert.ok(Date.now() - t0 < 5_000)  // selesai di bawah 5 detik
})
