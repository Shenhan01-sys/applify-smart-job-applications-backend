// Tes unit untuk services/linkedin-import.ts dan linkedin-import.service.ts: seksi Penghargaan (Honors-Awards) dan Publikasi pada PDF profil LinkedIn.
// Jenis: unit dengan fixture teks/PDF sintetis dan model AI palsu (tanpa jaringan). Jalankan: npx tsx --test tests/linkedin-import-achievements.test.ts
// Konsep: hasil model AI tidak dipercaya mentah; judul harus ada di teks PDF, tahun hanya yang tercantum, dan yang karangan dibuang dengan hitungan "dibuang". Parser aturan menjadi cadangan bila AI gagal.
// Padanan Laravel: unit test service dengan data provider dan Http::fake() untuk model; fixture PDF di tests/fixtures.
import { test } from 'node:test'
import assert from 'node:assert/strict'  // assert versi ketat
import { NOW, fixturePdf, fixtureText } from './helpers/linkedinFixture.ts'  // NOW tetap, pembaca fixture PDF dan teks
// Fungsi dan konstanta dari service parser yang diuji:
import {
  LIMITS,  // batas panjang dan jumlah
  buildModelPrompt,  // penyusun prompt untuk model
  cleanPdfText,  // pembersih teks PDF
  isEmptyExtraction,  // cek hasil kosong
  normalizeExtraction,  // normalisasi hasil model
  parseAchievementDate,  // parser tanggal penghargaan
  parseWithRules,  // parser aturan (cadangan)
  readAchievementDate,  // pembaca tanggal penghargaan
  splitSections,  // pemecah seksi PDF
} from '../services/linkedin-import.ts'
import { LinkedInImportService } from '../services/linkedin-import.service.ts'  // layanan impor lengkap (AI lalu aturan)

/**
 * Impor penghargaan (Honors-Awards) dan publikasi (Publications) dari PDF LinkedIn ke tabel achievements.
 * Semua teks di sini SINTETIS (tokoh dan karya fiktif; lihat tests/fixtures/linkedin/synthetic-profile-awards-*.txt).
 * Tata letaknya meniru PDF LinkedIn: judul di kolom kiri terpotong 2 sampai 3 baris, tanggal di baris sendiri.
 */

const EN = cleanPdfText([fixtureText('synthetic-profile-awards-en.txt')])  // teks fixture PDF Inggris
const ID = cleanPdfText([fixtureText('synthetic-profile-awards-id.txt')])  // teks fixture PDF Indonesia
const norm = (raw: unknown, sourceText = EN) => normalizeExtraction(raw, { sourceText, now: NOW })  // pembantu: normalisasi dengan teks sumber dan waktu tetap
const YEAR_NOTE = 'Hanya tahun yang tercantum di PDF, tanggal diisi 1 Januari.'  // catatan yang muncul bila hanya tahun yang terbaca

// Pembantu: ringkas satu penghargaan menjadi [kategori, judul, penyelenggara, tanggal].
const brief = (a: { category: string; title: string; issuer: string | null; achievement_date: string | null }) => [a.category, a.title, a.issuer, a.achievement_date]

// ───────────────────────────────────────────────────────────── seksi

// Perilaku: pemecah seksi mengenali Honors-Awards dan Publications (Inggris) serta Penghargaan dan Publikasi (Indonesia).
test('splitSections: Honors-Awards dan Publications (Inggris) serta Penghargaan dan Publikasi (Indonesia) dikenali', () => {
  const keys = (t: string) => splitSections(t).map((b) => b.key).filter((k) => k !== 'preamble')  // pembantu: kunci seksi selain pembuka
  assert.deepEqual(keys(EN), ['contact', 'topSkills', 'languages', 'honors', 'publications', 'summary', 'experience', 'education'])  // PDF Inggris
  assert.deepEqual(keys(ID), ['contact', 'topSkills', 'languages', 'honors', 'publications', 'summary', 'experience', 'education'])  // PDF Indonesia
  for (const h of ['Honors-Awards', 'Honors & Awards', 'Honors and Awards', 'Honors–Awards', 'Penghargaan', 'Penghargaan dan Prestasi', 'Penghargaan & Prestasi']) {  // variasi penulisan judul seksi penghargaan
    assert.deepEqual(keys(`${h}\nx`), ['honors'], h)  // semuanya jadi seksi honors
  }
  for (const h of ['Publications', 'Publication', 'Publikasi']) assert.deepEqual(keys(`${h}\nx`), ['publications'], h)  // judul publikasi
  // seksi lain yang tidak diimpor tetap "other", dan tidak ikut terbaca sebagai penghargaan
  assert.deepEqual(keys('Patents\nx\nProjects\ny'), ['other', 'other'])
  // judul seksi hanya dikenali bila seluruh barisnya judul: judul penghargaan yang memuat kata "Awards" bukan seksi
  assert.deepEqual(keys('Honors-Awards\nBest Awards Night\nPublications Chair'), ['honors'])
})

// ───────────────────────────────────────────────────────────── tanggal

// Perilaku: parseAchievementDate membaca tahun, bulan, penyelenggara, dan hari; hasilnya tanggal YYYY-MM-01.
test('readAchievementDate dan parseAchievementDate: tahun, bulan, penyelenggara, hari; hasil YYYY-MM-01', () => {
  const ok = (raw: unknown) => parseAchievementDate(raw, NOW)  // pembantu: parse dengan waktu tetap
  assert.deepEqual(ok('2025'), { year: 2025, month: null, issuer: null, date: '2025-01-01' })  // tahun saja
  assert.deepEqual(ok('(2025)'), { year: 2025, month: null, issuer: null, date: '2025-01-01' })  // tahun dalam kurung
  assert.deepEqual(ok('(APTIKOM 2025)'), { year: 2025, month: null, issuer: 'APTIKOM', date: '2025-01-01' })  // penyelenggara dan tahun
  assert.deepEqual(ok('March 2025'), { year: 2025, month: 3, issuer: null, date: '2025-03-01' })  // bulan Inggris
  assert.deepEqual(ok('(Maret 2022)'), { year: 2022, month: 3, issuer: null, date: '2022-03-01' })  // bulan Indonesia
  assert.deepEqual(ok('Mar 5, 2025'), { year: 2025, month: 3, issuer: null, date: '2025-03-01' })  // format Mar 5, 2025
  assert.deepEqual(ok('5 Maret 2025'), { year: 2025, month: 3, issuer: null, date: '2025-03-01' })  // format 5 Maret 2025
  assert.deepEqual(ok('Issued Mar 2025'), { year: 2025, month: 3, issuer: null, date: '2025-03-01' })  // awalan Issued
  assert.deepEqual(ok('(Universitas Fiktif 2023)'), { year: 2023, month: null, issuer: 'Universitas Fiktif', date: '2023-01-01' })  // penyelenggara berkata
  assert.deepEqual(ok('Jurnal Fiktif, Mei 2024'), { year: 2024, month: 5, issuer: 'Jurnal Fiktif', date: '2024-05-01' })  // penyelenggara dengan koma
  assert.deepEqual(ok('Juara 1 2025'), { year: 2025, month: null, issuer: 'Juara 1', date: '2025-01-01' }, 'angka bukan hari bila tidak di samping nama bulan')  // "Juara 1" terbaca sebagai penyelenggara
  assert.equal(ok('November 2026')?.date, '2026-11-01', 'bulan ini masih sah')  // bulan ini masih sah
  assert.equal(ok('2026')?.date, '2026-01-01', 'tahun berjalan masih sah')  // tahun berjalan masih sah
  // tidak sah
  assert.equal(ok('December 2026'), null, 'bulan di masa depan')
  assert.equal(ok('2027'), null, 'tahun di masa depan')  // tahun di masa depan ditolak
  assert.equal(ok('1899'), null, 'terlalu lama')  // terlalu lama ditolak
  assert.equal(ok('12025'), null)  // angka salah ditolak
  assert.equal(ok('tanpa tahun'), null)  // tanpa tahun ditolak
  assert.equal(ok('Satu Dua Tiga Empat Lima Enam Tujuh 2025')?.issuer, null, 'lebih dari 6 kata bukan nama penyelenggara')  // lebih dari 6 kata tidak jadi penyelenggara
  for (const bad of [null, undefined, 2025, {}, []]) assert.equal(ok(bad), null)  // masukan bukan teks ditolak
  // readAchievementDate tidak menolak masa depan dekat (dipakai untuk mengenali baris tanggal)
  assert.equal(readAchievementDate('December 2026', NOW)?.year, 2026)
})

// ───────────────────────────────────────────────────────────── parser aturan

// Perilaku: parser aturan PDF Inggris menggabungkan judul terpotong 2-3 baris dan membaca tahun serta (Penyelenggara Tahun).
test('parser aturan, PDF Inggris: judul terpotong 2-3 baris digabung, tahun dan (Penyelenggara Tahun) dibaca, label Authors bukan isi', () => {
  const n = norm(parseWithRules(EN))  // parse dengan aturan
  assert.equal(n.fullName, 'Dewi Anggraini Sintetis', 'nama, judul profil, dan lokasi dilepas dari ujung seksi Publications')  // nama, judul profil, dan lokasi tidak ikut jadi penghargaan
  assert.deepEqual(n.achievements.map(brief), [  // tujuh entri
    ['award', 'Best Paper Award at Simulasi', 'KONFIK', '2024-01-01'],  // penghargaan dengan penyelenggara dan tahun
    ['award', '3rd Place Winner of Hackathon (Smart City Category)', null, '2023-01-01'],  // juara hackathon
    ['award', 'Finalist - Lomba Analitik Data Mahasiswa Tingkat Nasional (LAD/NAS)', null, null],  // finalis tanpa tanggal
    ['award', 'Beasiswa Unggulan Fiktif Angkatan 2022', null, null],
    ["award", "Dean's List Award Semester 3", null, '2022-03-01'],  // dean's list dengan bulan
    ['publication', 'A Study of Caching on Mobile Learning: Understanding the Effect on Memory and Retrieval Speed', null, null],  // publikasi panjang
    ['publication', 'Dashboard Design for Job Seekers', 'Jurnal Fiktif', '2024-01-01'],  // publikasi dengan penyelenggara
  ])
  assert.deepEqual(n.achievements[0].notes, [YEAR_NOTE])  // tahun saja: ada catatan
  assert.deepEqual(n.achievements[4].notes, [], 'bulan tercantum, jadi tanpa catatan')  // bulan tercantum: tanpa catatan
  assert.deepEqual(n.achievements[2].notes, [])  // tanpa tanggal: tanpa catatan
  assert.ok(n.achievements.every((a) => a.description === null), 'tanpa baris penulis di PDF, deskripsi kosong (bukan kata "Authors")')  // tanpa baris penulis deskripsi kosong
  assert.deepEqual(n.dropped, { experiences: 0, education: 0, certifications: 0, achievements: 0, skills: 0 })  // tidak ada yang dibuang
  assert.ok(!n.achievements.some((a) => /Dewi|Surabaya|Data Analyst/.test(a.title)), 'nama dan lokasi profil tidak jadi penghargaan')  // baris profil tidak bocor ke judul
})

// Perilaku: parser aturan PDF Indonesia membaca tahun di baris sendiri dan (Penyelenggara Tahun).
test('parser aturan, PDF Indonesia: Penghargaan dan Publikasi, tahun di baris sendiri, (Penyelenggara Tahun)', () => {
  const n = norm(parseWithRules(ID), ID)  // parse fixture Indonesia
  assert.equal(n.fullName, 'Budi Santoso Sintetis')  // nama terbaca
  assert.deepEqual(n.achievements.map(brief), [  // tiga entri
    ['award', 'Juara 2 Lomba Karya Tulis Ilmiah (Nasional)', null, '2024-01-01'],  // juara dengan tahun
    ['award', 'Mahasiswa Berprestasi Fakultas', 'Universitas Fiktif', '2023-01-01'],  // penghargaan dengan penyelenggara
    ['publication', 'Analisis Sentimen Ulasan Aplikasi Transportasi Daring Menggunakan Metode Naive Bayes', null, null],  // publikasi
  ])
  assert.equal(n.dropped.achievements, 0)  // tidak ada yang dibuang
})

// Perilaku: halaman tanpa seksi penghargaan atau publikasi menghasilkan daftar kosong.
test('parser aturan: halaman tanpa seksi penghargaan atau publikasi menghasilkan daftar kosong', () => {
  const raw = parseWithRules(cleanPdfText([fixtureText('synthetic-profile-en.txt')])) as any  // PDF profil biasa
  assert.deepEqual(raw.achievements, [])  // daftar kosong
})

// ───────────────────────────────────────────────────────────── hasil model (normalizeExtraction)

// Perilaku: hasil model dengan judul yang barisnya terpotong (juga lintas halaman) tetap lolos pemeriksaan.
test('hasil model: judul yang barisnya terpotong (juga lintas halaman) tetap lolos pemeriksaan sumber', () => {
  const src = cleanPdfText(['Honors-Awards\nBest Paper Award at\nSimulasi Nasional', 'Page 2 of 2\n(KONFIK 2024)\nPublications\nA Study of Caching on Mobile\nLearning: Understanding the Effect\non Memory and Retrieval Speed\nAuthors'])  // teks sumber dua halaman
  const n = norm(  // normalisasi hasil model
    {
      achievements: [  // dua penghargaan dari model
        { title: 'Best Paper Award at Simulasi Nasional', kind: 'award', issuer: null, date: '(KONFIK 2024)', description: null },  // judul utuh
        { title: 'A Study of Caching on Mobile\nLearning: Understanding the Effect\n  on Memory and Retrieval Speed', kind: 'publication', issuer: null, date: null, description: 'Authors' },  // judul bersambung baris
      ],
    },
    src,
  )
  assert.deepEqual(n.achievements.map(brief), [  // judul disatukan
    ['award', 'Best Paper Award at Simulasi Nasional', 'KONFIK', '2024-01-01'],  // penyelenggara dan tahun dari PDF
    ['publication', 'A Study of Caching on Mobile Learning: Understanding the Effect on Memory and Retrieval Speed', null, null],  // publikasi
  ])
  assert.equal(n.achievements[1].description, null, 'label "Authors" saja bukan deskripsi')  // label "Authors" saja bukan deskripsi
  assert.deepEqual(n.achievements[1].notes, [], 'label dibuang tanpa catatan')  // label dibuang tanpa catatan
  assert.equal(n.dropped.achievements, 0)  // tidak ada yang dibuang
})

// Perilaku: judul karangan, kind tidak dikenal, ganda, kosong, terlalu panjang, dan bukan objek dibuang dan dihitung.
test('hasil model: judul karangan, kind tidak dikenal, ganda, kosong, terlalu panjang, dan bukan objek dibuang dan dihitung', () => {
  const longTitle = 'Judul sangat panjang '.repeat(12)  // judul sangat panjang
  const src = `${EN}\n${longTitle}`  // teks sumber memuat judul panjang
  const n = norm(  // normalisasi
    {
      achievements: [  // campuran entri bermasalah
        { title: 'Best Paper Award at Simulasi', kind: 'award', date: '(KONFIK 2024)' }, // sah
        { title: 'Nobel Prize in Physics', kind: 'award', date: '2024' }, // karangan
        { title: 'Quantum Gravity Revisited', kind: 'publication' }, // karangan
        { title: 'Best Paper Award at Simulasi 2025', kind: 'award' }, // kata ada tetapi urutannya tidak ada di PDF
        { title: 'Dashboard Design for Job Seekers', kind: 'patent' }, // kind tidak dikenal
        { title: 'Dashboard Design for Job Seekers', kind: 'publication', issuer: 'Jurnal Fiktif', date: '(Jurnal Fiktif 2024)' }, // sah
        { title: 'dashboard design for job seekers', kind: 'publication' }, // ganda (huruf besar beda)
        { title: '', kind: 'award' }, // kosong
        { title: longTitle, kind: 'award' }, // lebih dari 200 karakter, walau ada di PDF
        'bukan objek',  // bukan objek
        null,  // null
      ],
    },
    src,
  )
  assert.deepEqual(n.achievements.map((a) => a.title), ['Best Paper Award at Simulasi', 'Dashboard Design for Job Seekers'])  // hanya entri sah yang lolos
  assert.equal(n.dropped.achievements, 9)  // sembilan yang dibuang
  assert.ok(longTitle.trim().length > LIMITS.achievementTitle)  // judul terlalu panjang memang melewati batas
})

// Perilaku: kategori dipetakan dari kind (Inggris dan Indonesia): award atau publication.
test('hasil model: kategori dipetakan dari kind (Inggris dan Indonesia): award atau publication', () => {
  const n = norm({  // normalisasi
    achievements: [
      { title: 'Best Paper Award at Simulasi', kind: 'award' },  // kind award
      { title: '3rd Place Winner of Hackathon (Smart City Category)', kind: 'Honors-Awards' },  // kind Honors-Awards
      { title: "Dean's List Award Semester 3", category: 'Penghargaan' },  // kolom category berbahasa Indonesia
      { title: 'Dashboard Design for Job Seekers', kind: 'Publications' },  // kind Publications
      { title: 'Beasiswa Unggulan Fiktif Angkatan 2022', type: 'publikasi' },  // kolom type: publikasi
    ],
  })
  assert.deepEqual(n.achievements.map((a) => a.category), ['award', 'award', 'award', 'publication', 'publication'])  // urutan kategori hasil
})

// Perilaku: tanggal dari model hanya tahun yang ada di seksi; bulan hanya bila tertulis.
test('hasil model, tanggal: hanya tahun yang ada di seksi penghargaan atau publikasi; bulan hanya bila tertulis persis; masa depan dibuang tanpa membuang item', () => {
  const n = norm({  // normalisasi
    achievements: [
      { title: 'Best Paper Award at Simulasi', kind: 'award', date: '2024' }, // tahun ada di seksi
      { title: '3rd Place Winner of Hackathon (Smart City Category)', kind: 'award', date: 'March 2023' }, // bulan karangan: hanya tahun
      { title: "Dean's List Award Semester 3", kind: 'award', date: 'Maret 2022' }, // bulan tertulis di PDF: dipertahankan
      { title: 'Beasiswa Unggulan Fiktif Angkatan 2022', kind: 'award', date: '2019' }, // 2019 hanya di bagian Education
      { title: 'Finalist - Lomba Analitik Data Mahasiswa Tingkat Nasional (LAD/NAS)', kind: 'award', date: '2031' }, // masa depan
      { title: 'A Study of Caching on Mobile Learning: Understanding the Effect on Memory and Retrieval Speed', kind: 'publication', date: 2024 }, // angka, bukan teks
      { title: 'Dashboard Design for Job Seekers', kind: 'publication', date: 'tanpa tahun' },  // tanggal tanpa tahun
    ],
  })
  assert.deepEqual(n.achievements.map((a) => a.achievement_date), ['2024-01-01', '2023-01-01', '2022-03-01', null, null, '2024-01-01', null])  // tanggal hasil
  assert.equal(n.dropped.achievements, 0, 'tanggal yang buruk tidak membuang item')  // tanggal buruk tidak membuang item
  assert.deepEqual(n.achievements[1].notes, [YEAR_NOTE])  // tahun saja: ada catatan
  assert.deepEqual(n.achievements[2].notes, [])  // bulan tertulis: tanpa catatan
  assert.deepEqual(n.achievements[3].notes, [], 'tanpa tanggal tidak ada catatan')  // tanpa tanggal: tanpa catatan
})

// Perilaku: penyelenggara dari model harus ada di PDF; kosong diisi dari "(Penyelenggara Tahun)".
test('hasil model, penyelenggara: harus ada di PDF; kosong diisi dari "(Penyelenggara Tahun)"', () => {
  const n = norm({  // normalisasi
    achievements: [
      { title: 'Best Paper Award at Simulasi', kind: 'award', issuer: 'Google', date: '(KONFIK 2024)' }, // Google tidak ada di PDF, diganti dari tanggal
      { title: "Dean's List Award Semester 3", kind: 'award', issuer: 'Universitas Fiktif Surabaya', date: '(Maret 2022)' }, // ada di PDF
      { title: 'Beasiswa Unggulan Fiktif Angkatan 2022', kind: 'award', issuer: 'x'.repeat(121) }, // terlalu panjang
      { title: 'Dashboard Design for Job Seekers', kind: 'publication', issuer: 'Penerbit Karangan' },  // penyelenggara karangan
    ],
  })
  assert.deepEqual(n.achievements.map((a) => a.issuer), ['KONFIK', 'Universitas Fiktif Surabaya', null, null])  // hasil penyelenggara
})

// Perilaku: deskripsi publikasi hanya yang ada di PDF; karangan dibuang dengan catatan; label saja bukan deskripsi; panjang dibatasi.
test('hasil model, deskripsi publikasi: hanya yang ada di PDF; karangan dibuang dengan catatan; label Authors dan pengulangan judul dibuang diam-diam', () => {
  const src = `${EN}\nAuthors: Dewi Anggraini Sintetis, Budi Contoh Fiktif\nPublisher: Penerbit Fiktif Press`  // teks sumber dengan baris penulis dan penerbit
  const title = 'Dashboard Design for Job Seekers'  // judul publikasi
  const base = { title, kind: 'publication' }  // dasar entri
  const desc = (d: unknown) => norm({ achievements: [{ ...base, description: d }] }, src).achievements[0]  // pembantu: normalisasi dengan deskripsi tertentu
  assert.equal(desc('Authors: Dewi Anggraini Sintetis, Budi Contoh Fiktif\nPublisher: Penerbit Fiktif Press').description, 'Authors: Dewi Anggraini Sintetis, Budi Contoh Fiktif\nPublisher: Penerbit Fiktif Press')  // deskripsi yang ada di PDF diterima
  const invented = desc('Prof. Zeno Quasar, Lembaga Antariksa Karangan')  // deskripsi karangan
  assert.equal(invented.description, null)  // dibuang
  assert.match(invented.notes.join(' '), /Deskripsi tidak dimasukkan/)  // ada catatan deskripsi tidak dimasukkan
  for (const label of ['Authors', 'authors:', 'Penulis', 'Co-authors', title.toUpperCase()]) {  // label saja tidak dianggap deskripsi
    const a = desc(label)  // normalisasi
    assert.equal(a.description, null, label)  // deskripsi kosong
    assert.deepEqual(a.notes, [], label)  // tanpa catatan
  }
  const long = norm({ achievements: [{ ...base, description: 'Penerbit '.repeat(400) }] }, `${src}\n${'Penerbit '.repeat(400)}`).achievements[0]  // deskripsi sangat panjang
  assert.ok(long.description!.length <= LIMITS.longText)  // dipotong sesuai batas
  assert.match(long.notes.join(' '), /dipotong/)  // ada catatan dipotong
})

// Perilaku: batas 30 penghargaan dan publikasi; kelebihannya dihitung sebagai dibuang.
test('hasil model: batas 30 penghargaan dan publikasi; kelebihannya dihitung sebagai dibuang', () => {
  const titles = Array.from({ length: 35 }, (_, i) => `Penghargaan Contoh Nomor ${i + 1} Fiktif`)  // 35 judul
  const n = norm({ achievements: titles.map((title) => ({ title, kind: 'award' })) }, `Honors-Awards\n${titles.join('\n')}`)  // normalisasi
  assert.equal(n.achievements.length, LIMITS.maxAchievements)  // hanya 30 yang lolos
  assert.equal(n.dropped.achievements, 35 - LIMITS.maxAchievements)  // sisanya dihitung dibuang
})

// Perilaku: achievements bukan daftar atau bertipe salah tidak melempar galat; hasil kosong dikenali.
test('hasil model: achievements bukan daftar atau tipe salah tidak melempar galat; isEmptyExtraction memperhitungkan penghargaan', () => {
  for (const raw of [{ achievements: 'bukan daftar' }, { achievements: { a: 1 } }, { achievements: 7 }, { achievements: [[], [1]] }]) {  // tipe salah
    const n = norm(raw)  // normalisasi tidak melempar
    assert.equal(n.achievements.length, 0)  // daftar kosong
  }
  assert.equal(isEmptyExtraction(norm({})), true)  // hasil kosong dikenali
  assert.equal(isEmptyExtraction(norm({ achievements: [{ title: 'Best Paper Award at Simulasi', kind: 'award' }] })), false)  // ada achievements: tidak kosong
})

// ───────────────────────────────────────────────────────────── prompt dan layanan

// Perilaku: prompt model memuat bentuk achievements, kind, aturan judul terpotong, dan label Authors; email tidak ikut terkirim.
test('buildModelPrompt: bentuk achievements, kind, aturan judul terpotong, dan label Authors dijelaskan', () => {
  const p = buildModelPrompt(EN)  // susun prompt
  assert.match(p.system, /Honors-Awards, Publications/)  // system menyebut seksi
  assert.match(p.user, /"achievements": \[ \{ "title": string, "kind": "award" \| "publication", "issuer": string \| null, "date": string \| null, "description": string \| null, "url": string \| null \} \]/)  // bentuk JSON achievements
  assert.match(p.user, /Join the wrapped lines of ONE title/)  // aturan menggabung judul terpotong
  assert.match(p.user, /Penghargaan/)  // kata Penghargaan
  assert.match(p.user, /Publikasi/)  // kata Publikasi
  assert.match(p.user, /only says "Authors" is a label/)  // label Authors bukan deskripsi
  assert.ok(p.user.includes('3rd Place Winner of Hackathon'), 'teks seksi ikut terkirim ke model')  // teks seksi ikut terkirim
  assert.ok(!p.user.includes('dewi.sintetis@example.com'), 'email tetap tidak ikut terkirim')  // email tidak ikut terkirim
})

// Fixture: jawaban model palsu berisi pengalaman dan tujuh penghargaan/publikasi (satu karangan akan dibuang).
const AI_ACHIEVEMENTS = {
  full_name: 'Dewi Anggraini Sintetis',  // nama
  experiences: [{ company: 'Perusahaan Fiktif', title: 'Data Analyst', date_range: 'January 2023 - Present (1 year 10 months)' }],  // pengalaman
  achievements: [  // daftar penghargaan
    { title: 'Best Paper Award at Simulasi', kind: 'award', issuer: null, date: '(KONFIK 2024)', description: null },  // penghargaan dengan penyelenggara
    { title: '3rd Place Winner of Hackathon (Smart City Category)', kind: 'award', issuer: null, date: '2023', description: null },
    { title: 'Finalist - Lomba Analitik Data Mahasiswa Tingkat Nasional (LAD/NAS)', kind: 'award', issuer: null, date: null, description: null },
    { title: 'Beasiswa Unggulan Fiktif Angkatan 2022', kind: 'award', issuer: null, date: null, description: null },
    { title: "Dean's List Award Semester 3", kind: 'award', issuer: null, date: 'Maret 2022', description: null },  // dean's list
    { title: 'A Study of Caching on Mobile Learning: Understanding the Effect on Memory and Retrieval Speed', kind: 'publication', issuer: null, date: null, description: 'Authors' },  // publikasi
    { title: 'Dashboard Design for Job Seekers', kind: 'publication', issuer: 'Jurnal Fiktif', date: '(Jurnal Fiktif 2024)', description: null },
    { title: 'Turing Award for Fictional Computing', kind: 'award', issuer: 'ACM', date: '1999', description: null }, // karangan
  ],
}

// Pembantu: layanan impor dengan model palsu dan waktu tetap.
function service(llm: any) {
  return new LinkedInImportService({ llm, now: () => NOW })
}

// Perilaku: jalur AI memasukkan penghargaan dan publikasi ke pratinjau; yang karangan dibuang dan diberi peringatan.
test('layanan, jalur AI: penghargaan dan publikasi masuk pratinjau, yang karangan dibuang dan dihitung di meta.dropped.achievements', async () => {
  let seen: any  // parameter yang diterima model
  const preview = await service(async (p: any) => {  // layanan dengan model palsu
    seen = p  // simpan parameter
    return { text: JSON.stringify(AI_ACHIEVEMENTS), model: 'test:model-1' }  // jawaban model palsu
  }).importFromPdf(fixturePdf('synthetic-profile-awards-en.txt'), { userId: 'u1' })  // impor PDF Inggris
  assert.equal(preview.meta.method, 'ai')  // metode AI
  assert.equal(preview.achievements.length, 7)  // tujuh entri
  assert.deepEqual(preview.achievements.filter((a) => a.category === 'award').length, 5)  // lima penghargaan
  assert.deepEqual(preview.achievements.filter((a) => a.category === 'publication').length, 2)  // dua publikasi
  assert.equal(preview.achievements[0].issuer, 'KONFIK')  // penyelenggara
  assert.equal(preview.achievements[0].achievement_date, '2024-01-01')  // tanggal
  assert.ok(!preview.achievements.some((a) => /Turing/.test(a.title)))  // entri karangan tidak masuk
  assert.deepEqual(preview.meta.dropped, { experiences: 0, education: 0, certifications: 0, achievements: 1, skills: 0 })  // hitungan dibuang
  assert.match(preview.warnings.join(' '), /1 item tidak dimasukkan/)  // peringatan satu item dibuang
  assert.match(seen.user, /Dashboard Design for Job Seekers/)  // teks seksi ikut dikirim ke model
})

// Perilaku: hanya penghargaan yang terbaca (tanpa pengalaman atau pendidikan) tetap dihitung berhasil, dengan peringatan bagian lain.
test('layanan: hanya penghargaan yang terbaca (tanpa pengalaman atau pendidikan) tetap dihitung sebagai hasil AI yang berguna', async () => {
  const only = { achievements: AI_ACHIEVEMENTS.achievements.slice(0, 2) }  // dua penghargaan saja
  const preview = await service(async () => ({ text: JSON.stringify(only), model: 'm' })).importFromPdf(fixturePdf('synthetic-profile-awards-en.txt'))  // impor
  assert.equal(preview.meta.method, 'ai')  // metode AI
  assert.equal(preview.achievements.length, 2)  // dua entri
  // Pendidikan yang dilewatkan model dibaca ulang oleh parser aturan (dengan peringatan); Pengalaman tetap kosong dan diperingatkan.
  assert.deepEqual(preview.education.map((e) => [e.institution, e.start_year, e.end_year]), [['Universitas Fiktif Surabaya', 2019, 2023]])
  assert.deepEqual(preview.warnings, [  // peringatan bagian pendidikan dan pengalaman
    'AI tidak menemukan riwayat pendidikan, jadi bagian Pendidikan dibaca dengan aturan sederhana. Periksa hasilnya dengan teliti.',
    'Bagian Pengalaman ada di PDF tetapi isinya tidak berhasil dibaca. Tambahkan manual bila perlu.',
  ])
})

// Perilaku: bila model gagal, parser aturan tetap membaca penghargaan dan publikasi dari kedua fixture.
test('layanan, jalur aturan: model gagal = parser aturan tetap membaca penghargaan dan publikasi dari PDF (Inggris dan Indonesia)', async () => {
  const failing = service(async () => {  // model yang selalu gagal
    throw new Error('AI generation failed after 8 OpenRouter + Groq model attempts')
  })
  const en = await failing.importFromPdf(fixturePdf('synthetic-profile-awards-en.txt'))  // PDF Inggris
  assert.equal(en.meta.method, 'rules')  // metode aturan
  assert.equal(en.achievements.length, 7)  // tujuh entri
  assert.equal(en.profile.full_name, 'Dewi Anggraini Sintetis')  // nama dari aturan
  assert.equal(en.experiences.length, 1)  // satu pengalaman
  const id = await failing.importFromPdf(fixturePdf('synthetic-profile-awards-id.txt'))  // PDF Indonesia
  assert.equal(id.meta.method, 'rules')  // metode aturan
  assert.deepEqual(id.achievements.map((a) => a.category), ['award', 'award', 'publication'])  // kategori hasil
})

// Perilaku: bila seluruh jawaban model karangan, semuanya dibuang dan parser aturan membaca yang asli.
test('layanan: seluruh jawaban model karangan = dibuang, parser aturan membaca penghargaan asli dengan peringatan', async () => {
  const invented = { achievements: [{ title: 'Nobel Prize in Physics', kind: 'award', date: '2024' }] }  // jawaban karangan
  const preview = await service(async () => ({ text: JSON.stringify(invented), model: 'm' })).importFromPdf(fixturePdf('synthetic-profile-awards-en.txt'))  // impor
  assert.equal(preview.meta.method, 'rules')  // metode aturan
  assert.match(preview.warnings.join(' '), /AI tidak menemukan data/)  // peringatan AI tidak menemukan data
  assert.ok(!JSON.stringify(preview).includes('Nobel'))  // tidak ada entri karangan
  assert.equal(preview.achievements.length, 7)  // tujuh entri asli
})
