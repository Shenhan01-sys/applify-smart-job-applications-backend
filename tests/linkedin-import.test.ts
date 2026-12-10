// Tes unit untuk impor profil dari PDF LinkedIn: services/linkedin-pdf.ts, linkedin-import.ts (parser, normalisasi, prompt), linkedin-import.service.ts (alur AI lalu aturan), dan json-output.ts.
// Jenis: unit dengan fixture PDF/teks sintetis dan model AI palsu; tanpa jaringan. Jalankan: npx tsx --test tests/linkedin-import.test.ts
// Konsep: PDF dibaca per halaman, email dan telepon disamarkan sebelum ke model, hasil model divalidasi kode (karangan dibuang dan dihitung), dan bila AI gagal parser aturan menjadi cadangan dengan peringatan.
// Padanan Laravel: unit test service dengan data provider dan Http::fake() untuk LLM; fixture PDF di tests/fixtures.
import { test } from 'node:test'
import assert from 'node:assert/strict'  // assert versi ketat
import { makePdf } from './helpers/makePdf.ts'  // pembuat PDF kecil untuk test
import { NOW, fixturePages, fixturePdf, fixtureText } from './helpers/linkedinFixture.ts'  // waktu tetap dan pembaca fixture PDF/teks
// Pembaca PDF dan galat impor:
import { LinkedInImportError, PDF_MAX_BYTES, assertPdfUpload, extractPdfPages } from '../services/linkedin-pdf.ts'
// Parser dan penormal dari service impor:
import {
  LIMITS,  // batas panjang kolom
  MAX_TECHNICAL_SKILLS,  // batas keahlian teknis
  assemblePreview,  // menyusun pratinjau akhir
  buildModelPrompt,  // menyusun prompt untuk model
  cleanPdfText,  // membersihkan teks PDF
  extractLinkedInUrl,  // mengambil tautan LinkedIn
  languageLevel,  // mengubah tingkat bahasa jadi angka
  normalizeExtraction,  // normalisasi hasil model
  parseDateRange,  // parser rentang tanggal bulan-tahun
  parseWithRules,  // parser aturan (cadangan)
  parseYearRange,  // parser rentang tahun
  redactForModel,  // menyamarkan email dan telepon
  splitSections,  // memecah teks jadi seksi
} from '../services/linkedin-import.ts'
import { LinkedInImportService } from '../services/linkedin-import.service.ts'  // layanan impor lengkap
import { acceptJsonObject } from '../services/json-output.ts'  // penerima JSON dari jawaban model

/**
 * Impor profil dari PDF LinkedIn, tanpa jaringan: model AI diganti tiruan, PDF dibuat di memori oleh makePdf,
 * dan teksnya dari fixture SINTETIS (tokoh fiktif; lihat tests/fixtures/linkedin/synthetic-profile-en.txt).
 */

const TEXT = cleanPdfText([fixtureText()])  // teks fixture yang sudah dibersihkan
const norm = (raw: unknown, sourceText = TEXT) => normalizeExtraction(raw, { sourceText, now: NOW })  // pembantu: normalisasi dengan teks sumber dan waktu tetap

// ───────────────────────────────────────────────────────────── validasi unggahan

// Perilaku: assertPdfUpload menolak bukan Buffer, kosong, teks biasa, dan gambar dengan 400; terlalu besar 413; tepat 5 MB diterima.
test('assertPdfUpload: bukan Buffer, kosong, teks biasa, dan gambar ditolak 400; lewat 5 MB ditolak 413', () => {
  const code = (body: unknown) => {  // pembantu: ubah hasil jadi kode status:kode
    try {  // coba validasi
      assertPdfUpload(body)
      return 'ok'  // lolos
    } catch (e) {  // ditolak
      assert.ok(e instanceof LinkedInImportError)  // harus galat impor
      return `${e.statusCode}:${e.code}`  // status dan kode
    }
  }
  assert.equal(code({ file: 'x' }), '400:not_pdf')  // bukan Buffer
  assert.equal(code(undefined), '400:not_pdf')  // tanpa isi
  assert.equal(code(Buffer.alloc(0)), '400:empty_file')  // kosong
  assert.equal(code(Buffer.from('Halo, ini bukan PDF')), '400:not_pdf')  // teks biasa
  assert.equal(code(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), '400:not_pdf')  // tanda tangan PNG
  assert.equal(code(Buffer.from('<html>%PDF</html>')), '400:not_pdf', 'penanda harus di awal berkas')  // penanda PDF di tengah HTML ditolak
  const big = Buffer.alloc(PDF_MAX_BYTES + 1, 0x20)  // lebih 1 byte dari batas
  big.write('%PDF-1.4')  // awali penanda PDF
  assert.equal(code(big), '413:file_too_large')  // 413 terlalu besar
  const exact = Buffer.alloc(PDF_MAX_BYTES, 0x20)  // tepat batas
  exact.write('%PDF-1.4')  // awali penanda PDF
  assert.equal(code(exact), 'ok', 'tepat 5 MB masih diterima')  // masih diterima
})

// Perilaku: PDF sungguhan dibaca per halaman, urutan baris terjaga.
test('extractPdfPages: PDF sungguhan dibaca per halaman, urutan baris terjaga', async () => {
  const pages = await extractPdfPages(fixturePdf())  // baca halaman
  assert.equal(pages.length, 2)  // dua halaman
  assert.match(pages[0], /^Contact\nwww\.linkedin\.com\/in\/rina-kusuma-sintetis \(LinkedIn\)/)  // halaman 1 diawali kontak
  assert.match(pages[1], /Bachelor of Engineering - BE, Information Systems · \(2014 - 2018\)/)  // halaman 2 memuat pendidikan
})

// Perilaku: PDF rusak 422 pdf_unreadable; tanpa teks (pindai) 422 pdf_no_text; terlalu banyak halaman ditolak.
test('extractPdfPages: rusak = 422 pdf_unreadable; tanpa teks (pindai) = 422 pdf_no_text; terlalu panjang = 422 pdf_too_long', async () => {
  const fail = async (buf: Buffer) => {  // pembantu: ambil kode galat
    try {  // coba baca
      await extractPdfPages(buf)
      return 'ok'  // tidak ada galat
    } catch (e) {  // galat
      assert.ok(e instanceof LinkedInImportError, String(e))  // harus galat impor
      assert.equal(e.statusCode, 422)  // 422
      return e.code  // kode
    }
  }
  assert.equal(await fail(Buffer.from('%PDF-1.4\nini bukan isi PDF yang sah\n%%EOF')), 'pdf_unreadable')  // PDF rusak
  assert.equal(await fail(makePdf([[], []])), 'pdf_no_text')  // PDF pindai tanpa teks
  assert.equal(await fail(makePdf(Array.from({ length: 26 }, () => ['x']))), 'pdf_too_long')  // 26 halaman melebihi batas
})

// ───────────────────────────────────────────────────────────── tanggal

// Perilaku: parseDateRange: Inggris, Indonesia, sampai sekarang, ISO; hasil YYYY-MM-01.
test('parseDateRange: Inggris, Indonesia, sampai sekarang, ISO; hasil YYYY-MM-01 dan is_current', () => {
  assert.deepEqual(parseDateRange('January 2022 - Present (2 years 11 months)', NOW), { start: '2022-01-01', end: null, is_current: true, notes: [] })  // Inggris sampai Present
  assert.deepEqual(parseDateRange('Maret 2019 - Agustus 2021', NOW), { start: '2019-03-01', end: '2021-08-01', is_current: false, notes: [] })  // Indonesia dua bulan
  assert.deepEqual(parseDateRange('Mei 2020 - Sekarang', NOW), { start: '2020-05-01', end: null, is_current: true, notes: [] })  // Sekarang
  assert.deepEqual(parseDateRange('Sep 2018 - Feb 2020 (1 year 6 months)', NOW), { start: '2018-09-01', end: '2020-02-01', is_current: false, notes: [] })  // dengan durasi dalam kurung
  assert.deepEqual(parseDateRange('2022-01 - 2023-05', NOW), { start: '2022-01-01', end: '2023-05-01', is_current: false, notes: [] })  // format ISO
  assert.equal(parseDateRange('Des 2021 – Jan 2022', NOW)?.start, '2021-12-01', 'en dash dan singkatan Desember')  // tanda en dash
})

// Perilaku: hanya tahun diisi Januari dan Desember dengan catatan; tahun berjalan dibatasi bulan ini.
test('parseDateRange: hanya tahun diisi Januari dan Desember dengan catatan; tahun ini berakhir di bulan ini', () => {
  const r = parseDateRange('2019 - 2021', NOW)  // rentang tahun saja
  assert.equal(r?.start, '2019-01-01')  // mulai Januari
  assert.equal(r?.end, '2021-12-01')  // akhir Desember
  assert.equal(r?.notes.length, 2)  // dua catatan
  assert.match(r!.notes.join(' '), /Januari/)  // catatan menyebut Januari
  assert.match(r!.notes.join(' '), /Desember/)  // catatan menyebut Desember
  const thisYear = parseDateRange('2025 - 2026', NOW)  // tahun berjalan
  assert.equal(thisYear?.end, '2026-11-01', 'tahun berjalan: bulan ini, bukan Desember di masa depan')  // akhir: bulan ini, bukan Desember
  assert.match(thisYear!.notes.join(' '), /bulan ini/)  // catatan menyebut bulan ini
})

// Perilaku: tanggal tidak sah menghasilkan null (masa depan, selesai sebelum mulai, nama bulan salah, bukan teks).
test('parseDateRange: tidak sah = null (masa depan, selesai sebelum mulai, sampah, kosong)', () => {
  assert.equal(parseDateRange('January 2027 - Present', NOW), null, 'mulai di masa depan')  // mulai di masa depan
  assert.equal(parseDateRange('January 2020 - March 2027', NOW), null, 'selesai di masa depan')  // selesai di masa depan
  assert.equal(parseDateRange('June 2021 - May 2021', NOW), null, 'selesai sebelum mulai')  // selesai sebelum mulai
  assert.equal(parseDateRange('Smarch 2021 - May 2022', NOW), null, 'bulan tidak dikenal')  // nama bulan salah
  assert.equal(parseDateRange('sejak dulu', NOW), null)  // tanpa tanggal
  assert.equal(parseDateRange('', NOW), null)  // kosong
  assert.equal(parseDateRange(null, NOW), null)  // null
  assert.equal(parseDateRange(42, NOW), null)  // bukan teks
})

// Perilaku: parseYearRange dan languageLevel: tahun, Present, dan tingkat bahasa Inggris dan Indonesia.
test('parseYearRange dan languageLevel: tahun, Present, tingkat bahasa Inggris dan Indonesia', () => {
  assert.deepEqual(parseYearRange('2020 - 2024'), { start: 2020, end: 2024 })  // rentang tahun
  assert.deepEqual(parseYearRange('(2021 - Present)'), { start: 2021, end: 'present' })  // sampai Present
  assert.deepEqual(parseYearRange('2018'), { start: 2018, end: null })  // tahun tunggal
  // Format PDF LinkedIn: nama bulan di depan tahun (bahasa Indonesia dan Inggris)
  assert.deepEqual(parseYearRange('(Agustus 2023 - November 2026)'), { start: 2023, end: 2026 })
  assert.deepEqual(parseYearRange('Februari 2025 - Maret 2025'), { start: 2025, end: 2025 })  // bulan Indonesia
  assert.deepEqual(parseYearRange('Sep 2019 – Jun 2023'), { start: 2019, end: 2023 })  // bulan Inggris dengan en dash
  assert.deepEqual(parseYearRange('Jan. 2024 - Present'), { start: 2024, end: 'present' })  // dengan titik
  assert.deepEqual(parseYearRange('Juli 2020 - Saat ini'), { start: 2020, end: 'present' })  // Saat ini
  assert.equal(parseYearRange('tanpa tahun'), null)  // tanpa tahun
  assert.equal(languageLevel('Native or Bilingual'), 5)  // asli: 5
  assert.equal(languageLevel('Asli atau dwibahasa'), 5)  // asli (Indonesia): 5
  assert.equal(languageLevel('Full Professional'), 4)  // profesional penuh: 4
  assert.equal(languageLevel('Profesional penuh'), 4)  // Indonesia: 4
  assert.equal(languageLevel('Professional Working'), 3)  // kerja profesional: 3
  assert.equal(languageLevel('Kemampuan kerja profesional'), 3)  // Indonesia: 3
  assert.equal(languageLevel('Limited Working'), 2)  // terbatas: 2
  assert.equal(languageLevel('Elementary'), 1)  // dasar: 1
  assert.equal(languageLevel(null), 3)  // tanpa tingkat: 3 bawaan
})

// ───────────────────────────────────────────────────────────── teks

// Perilaku: cleanPdfText membuang penanda halaman dan karakter tak terlihat; redactForModel menyamarkan email dan telepon.
test('cleanPdfText membuang penanda halaman dan karakter tak terlihat; redactForModel membuang email dan nomor telepon', () => {
  const cleaned = cleanPdfText(['Contact X​\nPage 1 of 2', 'Halaman 2 dari 2\nExperience'])  // teks dengan penanda halaman dan karakter lebar nol
  assert.equal(cleaned, 'Contact X\nExperience')  // hasil bersih
  const red = redactForModel(TEXT)  // samarkan teks fixture
  assert.ok(!red.includes('rina.sintetis@example.com'))  // email hilang
  assert.ok(!red.includes('+62 812 0000 0000'))  // telepon hilang
  assert.ok(red.includes('linkedin.com/in/rina-kusuma-sintetis'), 'tautan LinkedIn tetap ada')  // tautan LinkedIn tetap ada
  assert.equal(redactForModel('Hubungi saya: a.b@contoh.id sekarang'), 'Hubungi saya: [email] sekarang')  // email di kalimat diganti
})

// Perilaku: extractLinkedInUrl: biasa, terpotong dua baris, dan tidak ada.
test('extractLinkedInUrl: biasa, terpotong dua baris, dan tidak ada', () => {
  assert.equal(extractLinkedInUrl(TEXT), 'https://www.linkedin.com/in/rina-kusuma-sintetis')  // tautan biasa
  assert.equal(extractLinkedInUrl('Contact\nwww.linkedin.com/in/nama-yang-sangat-panjang-\nabc123 (LinkedIn)\nTop Skills'), 'https://www.linkedin.com/in/nama-yang-sangat-panjang-abc123')  // terpotong dua baris
  assert.equal(extractLinkedInUrl('Contact\nhttps://id.linkedin.com/in/budi-santoso (LinkedIn)'), 'https://www.linkedin.com/in/budi-santoso')  // subdomain bahasa
  assert.equal(extractLinkedInUrl('Contact\nwww.example.com (Personal)'), null)  // tanpa tautan LinkedIn
})

// Perilaku: splitSections: judul Inggris dan Indonesia dikenali.
test('splitSections: judul Inggris dan Indonesia dikenali', () => {
  const keys = (t: string) => splitSections(t).map((b) => b.key).filter((k) => k !== 'preamble')  // pembantu: kunci seksi selain pembuka
  assert.deepEqual(keys(TEXT), ['contact', 'topSkills', 'languages', 'certifications', 'summary', 'experience', 'education'])  // urutan seksi fixture Inggris
  assert.deepEqual(keys('Kontak\nx\nKemampuan Teratas\ny\nBahasa\nz\nSertifikasi\nq\nRingkasan\nr\nPengalaman\ns\nPendidikan\nt'), [  // judul Indonesia
    'contact', 'topSkills', 'languages', 'certifications', 'summary', 'experience', 'education',
  ])
})

// ───────────────────────────────────────────────────────────── parser aturan + validator

// Perilaku: parser aturan pada fixture: profil, 4 jabatan (grup perusahaan jadi dua jabatan), pendidikan, sertifikasi, keahlian, dan bahasa.
test('parser aturan pada fixture sintetis: profil, 4 jabatan (grup perusahaan), pendidikan, sertifikat, skill, bahasa', () => {
  const preview = assemblePreview(norm(parseWithRules(TEXT)), TEXT, { method: 'rules', model: null, pages: 2, truncated: false }, [])  // susun pratinjau
  assert.deepEqual(preview.profile, {  // profil
    full_name: 'Rina Kusuma Wardhani',  // nama
    current_title: 'Senior Data Analyst',  // jabatan
    location: 'Yogyakarta, Daerah Istimewa Yogyakarta, Indonesia',  // lokasi
    linkedin_url: 'https://www.linkedin.com/in/rina-kusuma-sintetis',  // tautan
  })
  assert.deepEqual(  // pengalaman
    preview.experiences.map((e) => [e.company_name, e.role_title, e.start_date, e.end_date, e.is_current, e.employment_type, e.location_type]),
    [
      ['Biru Langit Labs', 'Senior Data Analyst', '2022-01-01', null, true, 'full-time', 'on-site'],  // jabatan sedang berjalan
      ['PT Nusantara Digital Solusi', 'Data Analyst', '2020-03-01', '2021-12-01', false, 'full-time', 'on-site'],  // dua jabatan di perusahaan yang sama
      ['PT Nusantara Digital Solusi', 'Junior Data Analyst', '2018-09-01', '2020-02-01', false, 'full-time', 'on-site'],
      ['Studio Kopi Hitam', 'Data Intern', '2018-06-01', '2018-08-01', false, 'internship', 'remote'],  // magang
    ],
  )
  assert.match(preview.experiences[0].description!, /^Lead a team of three analysts\. Built a demand forecasting model that reduced stock-outs\./)  // deskripsi jabatan pertama
  assert.equal(preview.experiences[3].description, null)  // jabatan terakhir tanpa deskripsi
  assert.deepEqual(  // pendidikan
    preview.education.map((e) => [e.institution, e.degree, e.field_of_study, e.start_year, e.end_year, e.is_current]),
    [
      ['Universitas Fiktif Nusantara', 'Bachelor of Engineering - BE', 'Information Systems', 2014, 2018, false],  // sarjana
      ['Sekolah Menengah Atas Contoh 1 Yogyakarta', 'SMA', 'IPA', 2011, 2014, false],  // SMA
    ],
  )
  assert.deepEqual(preview.certifications, [  // sertifikasi
    { name: 'Google Data Analytics Professional Certificate', issuer: '' },
    { name: 'AWS Certified Cloud Practitioner', issuer: '' },
  ])
  assert.deepEqual(preview.skills.map((s) => [s.name, s.category, s.proficiency_level]), [  // keahlian
    ['Python', 'technical', 3], ['Data Analysis', 'technical', 3], ['Project Management', 'technical', 3],  // keahlian teknis dan lunak
    ['Indonesian', 'language', 5], ['English', 'language', 4], ['Japanese', 'language', 1],  // bahasa
  ])
  assert.deepEqual(preview.meta.dropped, { experiences: 0, education: 0, certifications: 0, achievements: 0, skills: 0 })  // tidak ada yang dibuang
})

// Perilaku: parser aturan pada judul Indonesia: Pengalaman, Pendidikan, Sekarang, tingkat bahasa.
test('parser aturan pada judul Indonesia: Pengalaman, Pendidikan, Sekarang, tanggal Indonesia', () => {
  const id = [  // teks profil Indonesia
    'Kontak', 'www.linkedin.com/in/budi-sintetis (LinkedIn)',
    'Kemampuan Teratas', 'Akuntansi',
    'Bahasa', 'Inggris (Kemampuan kerja profesional)',
    'Budi Pratama Sintetis', 'Akuntan di Toko Fiktif', 'Surabaya, Jawa Timur, Indonesia',
    'Pengalaman', 'Toko Fiktif Sejahtera', 'Akuntan', 'Januari 2021 - Sekarang (3 tahun 11 bulan)', 'Surabaya, Jawa Timur, Indonesia',
    'Pendidikan', 'Universitas Fiktif Surabaya', 'Sarjana Ekonomi, Akuntansi · (2016 - 2020)',
  ].join('\n')
  const n = norm(parseWithRules(id), id)  // parse dan normalisasi
  assert.equal(n.fullName, 'Budi Pratama Sintetis')  // nama
  assert.equal(n.experiences[0].start_date, '2021-01-01')  // tanggal mulai
  assert.equal(n.experiences[0].is_current, true)  // sedang berjalan
  assert.equal(n.education[0].degree, 'Sarjana Ekonomi')  // gelar
  assert.equal(n.education[0].field_of_study, 'Akuntansi')  // bidang
  assert.deepEqual(n.skills.map((s) => [s.name, s.category, s.proficiency_level]), [['Akuntansi', 'technical', 3], ['Inggris', 'language', 3]])  // keahlian dan bahasa
})

// Perilaku: item tidak sah dibuang dan dihitung (kosong, masa depan, terlalu panjang, bukan objek).
test('normalizeExtraction: item tidak sah dibuang dan dihitung (kosong, masa depan, urutan terbalik, panjang, ganda, bukan objek)', () => {
  const longName = 'A'.repeat(LIMITS.name + 1)  // nama terlalu panjang
  const n = norm({  // hasil model campuran
    experiences: [
      { company: 'Biru Langit Labs', title: 'Senior Data Analyst', date_range: 'January 2022 - Present' }, // sah
      { company: '', title: 'Data Analyst', date_range: 'March 2020 - December 2021' }, // perusahaan kosong
      { company: 'PT Nusantara Digital Solusi', title: '', date_range: 'March 2020 - December 2021' }, // jabatan kosong
      { company: 'PT Nusantara Digital Solusi', title: 'Data Analyst', date_range: 'March 2020 - December 2027' }, // selesai di masa depan
      { company: 'PT Nusantara Digital Solusi', title: 'Junior Data Analyst', date_range: 'December 2021 - March 2020' }, // terbalik
      { company: 'Studio Kopi Hitam', title: 'Data Intern', date_range: 'tanpa tanggal' }, // tanggal tidak terbaca
      { company: longName, title: 'Data Analyst', date_range: 'March 2020 - December 2021' }, // terlalu panjang
      { company: 'Biru Langit Labs', title: 'Senior Data Analyst', date_range: 'January 2022 - Present' }, // ganda
      'bukan objek',  // bukan objek
      null,  // null
    ],
  })
  assert.equal(n.experiences.length, 1)  // hanya satu lolos
  assert.equal(n.dropped.experiences, 9)  // sembilan dibuang
})

// Perilaku: tanggal dinormalkan YYYY-MM-01, Present menjadi is_current, dan urutan terbaru dulu.
test('normalizeExtraction: tanggal dinormalkan YYYY-MM-01, Present = is_current dan end_date null, urut terbaru dulu', () => {
  const n = norm({  // hasil model
    experiences: [
      { company: 'Studio Kopi Hitam', title: 'Data Intern', date_range: 'June 2018 - August 2018 (3 months)' },  // magang
      { company: 'Biru Langit Labs', title: 'Senior Data Analyst', date_range: 'January 2022 - Present (2 years 11 months)' },  // jabatan sedang berjalan
      { company: 'PT Nusantara Digital Solusi', title: 'Data Analyst', date_range: 'March 2020 - December 2021' },  // jabatan sebelumnya
    ],
  })
  assert.deepEqual(n.experiences.map((e) => [e.role_title, e.start_date, e.end_date, e.is_current]), [  // urutan hasil
    ['Senior Data Analyst', '2022-01-01', null, true],  // terbaru dulu
    ['Data Analyst', '2020-03-01', '2021-12-01', false],  // berikutnya
    ['Data Intern', '2018-06-01', '2018-08-01', false],  // terlama
  ])
})

// Perilaku: perusahaan, jabatan, sekolah, dan sertifikat karangan model dibuang; hanya yang ada di PDF yang dipakai.
test('normalizeExtraction: perusahaan, jabatan, sekolah, dan sertifikat karangan model (tidak ada di PDF) dibuang', () => {
  const n = norm({  // hasil model dengan karangan
    full_name: 'Tokoh Karangan',  // nama karangan
    headline: 'Chief Everything Officer',  // headline karangan
    experiences: [  // pengalaman
      { company: 'Biru Langit Labs', title: 'Senior Data Analyst', date_range: 'January 2022 - Present' },  // sah
      { company: 'Google LLC', title: 'Senior Data Analyst', date_range: 'January 2019 - December 2021' },  // perusahaan karangan
      { company: 'Biru Langit Labs', title: 'Chief Data Officer', date_range: 'January 2019 - December 2021' },  // jabatan karangan
    ],
    education: [  // pendidikan
      { school: 'Universitas Fiktif Nusantara', degree: 'Bachelor of Engineering - BE', field: 'Information Systems', years: '2014 - 2018' },  // sah
      { school: 'Stanford University', degree: 'PhD', field: 'Computer Science', years: '2018 - 2022' },  // sekolah karangan
    ],
    certifications: [{ name: 'AWS Certified Cloud Practitioner' }, { name: 'Certified Kubernetes Administrator' }],  // sertifikat sah dan karangan
    skills: ['Python', 'Rust'],  // keahlian: satu sah, satu karangan
    languages: [{ name: 'English', level: 'Full Professional' }, { name: 'Mandarin', level: 'Native or Bilingual' }],  // bahasa
  })
  assert.equal(n.fullName, null)  // nama karangan dibuang
  assert.equal(n.headline, null)  // headline karangan dibuang
  assert.deepEqual(n.experiences.map((e) => e.company_name + '/' + e.role_title), ['Biru Langit Labs/Senior Data Analyst'])  // pengalaman sah
  assert.deepEqual(n.education.map((e) => e.institution), ['Universitas Fiktif Nusantara'])  // pendidikan sah
  assert.deepEqual(n.certifications.map((c) => c.name), ['AWS Certified Cloud Practitioner'])  // sertifikasi sah
  assert.deepEqual(n.skills.map((s) => s.name), ['Python', 'English'])  // keahlian sah
  assert.deepEqual(n.dropped, { experiences: 2, education: 1, certifications: 1, achievements: 0, skills: 2 })  // hitungan dibuang
})

// Perilaku: pendidikan: Present menjadi is_current, bidang dipindah ke tempat benar, dan duplikat atau entri tak sah dibuang.
test('normalizeExtraction pendidikan: Present = is_current, bidang dipindah ke jenjang bila jenjang kosong, tanpa tahun atau jenjang dibuang', () => {
  const src = 'Universitas Fiktif Nusantara\nInformation Systems · (2022 - Present)\nSekolah Menengah Atas Contoh 1 Yogyakarta\nSMA, IPA · (2011 - 2014)\nUniversitas Contoh Lain'  // teks sumber
  const n = norm(  // normalisasi
    {
      education: [  // pendidikan dari model
        { school: 'Universitas Fiktif Nusantara', degree: null, field: 'Information Systems', years: '2022 - Present' },  // jenjang kosong, bidang terisi
        { school: 'Sekolah Menengah Atas Contoh 1 Yogyakarta', degree: 'SMA', field: 'IPA', years: '2011 - 2014' },  // SMA sah
        { school: 'Universitas Contoh Lain', degree: 'S1', field: null, years: null },  // entri jenjang kosong dua kali
        { school: 'Sekolah Menengah Atas Contoh 1 Yogyakarta', degree: 'SMA', field: 'IPA', years: '2011 - 2014' },  // SMA ganda
        { school: 'Universitas Contoh Lain', degree: 'SMA', field: null, years: '1900 - 1903' },  // entri tak sah
        { school: 'Universitas Contoh Lain', degree: 'SMA', field: null, years: '2030 - 2060' },  // entri tak sah
      ],
    },
    src,  // teks sumber
  )
  assert.deepEqual(n.education.map((e) => [e.institution, e.degree, e.field_of_study, e.start_year, e.end_year, e.is_current]), [  // hasil
    ['Universitas Fiktif Nusantara', 'Information Systems', null, 2022, null, true],  // bidang dipindah ke jenjang
    ['Sekolah Menengah Atas Contoh 1 Yogyakarta', 'SMA', 'IPA', 2011, 2014, false],  // SMA sah
  ])
  assert.equal(n.dropped.education, 4)  // empat dibuang
})

// Perilaku: deskripsi dengan kata karangan dibuang dengan catatan; deskripsi sah dipertahankan dan yang panjang dipotong.
test('normalizeExtraction deskripsi: kata karangan membuat deskripsi dibuang dengan catatan; terlalu panjang dipotong; baris dipertahankan', () => {
  const src = 'Biru Langit Labs\nSenior Data Analyst\nJanuary 2022 - Present\nBuilt dashboards for operations teams.\nMaintain executive reporting.'  // teks sumber
  const base = { company: 'Biru Langit Labs', title: 'Senior Data Analyst', date_range: 'January 2022 - Present' }  // dasar entri
  const kept = norm({ experiences: [{ ...base, description: 'Built dashboards for operations teams.\nMaintain executive reporting.' }] }, src).experiences[0]  // deskripsi sah
  assert.equal(kept.description, 'Built dashboards for operations teams.\nMaintain executive reporting.')  // dipertahankan
  assert.deepEqual(kept.notes, [])  // tanpa catatan
  const invented = norm({ experiences: [{ ...base, description: 'Increased revenue by 400 percent across Southeast Asian subsidiaries through blockchain automation.' }] }, src).experiences[0]  // deskripsi dengan klaim karangan
  assert.equal(invented.description, null)  // dibuang
  assert.match(invented.notes.join(' '), /Deskripsi tidak dimasukkan/)  // ada catatan
  const word = 'dashboards '  // kata berulang
  const longSrc = `${src}\n${word.repeat(400)}`  // teks sumber panjang
  const long = norm({ experiences: [{ ...base, description: word.repeat(400) }] }, longSrc).experiences[0]  // deskripsi panjang
  assert.ok(long.description!.length <= LIMITS.longText)  // dipotong sesuai batas
  assert.match(long.notes.join(' '), /dipotong/)  // ada catatan dipotong
})

// Perilaku: keahlian ganda dan terlalu panjang dibuang; keahlian teknis dibatasi.
test('normalizeExtraction skill: ganda dan terlalu panjang dibuang, skill teknis paling banyak 40, kategori selalu sah', () => {
  const names = Array.from({ length: 60 }, (_, i) => `Skill${i}`)  // enam puluh nama
  const n = norm({ skills: [...names, 'Skill1', 'x'.repeat(61)], languages: [] }, names.join('\n') + '\n' + 'x'.repeat(61))  // ditambah duplikat dan nama terlalu panjang
  assert.equal(n.skills.length, MAX_TECHNICAL_SKILLS)  // dibatasi
  assert.ok(n.skills.every((s) => ['technical', 'tool', 'language', 'soft'].includes(s.category) && s.proficiency_level >= 1 && s.proficiency_level <= 5))  // kategori sah
  assert.equal(n.dropped.skills, 60 + 2 - MAX_TECHNICAL_SKILLS)  // hitungan dibuang
})

// Perilaku: keahlian teknis dan bahasa bersama tetap dibatasi.
test('normalizeExtraction skill: skill teknis dan bahasa bersama tetap dibatasi LIMITS.maxSkills (50)', () => {
  const tech = Array.from({ length: 40 }, (_, i) => `Skill${i}`)  // empat puluh teknis
  const langs = Array.from({ length: 15 }, (_, i) => `Bahasa${i}`)  // lima belas bahasa
  const n = norm({ skills: tech, languages: langs.map((name) => ({ name, level: 'Native' })) }, [...tech, ...langs].join('\n'))  // normalisasi
  assert.equal(n.skills.length, LIMITS.maxSkills)  // dibatasi jumlah total
  assert.equal(n.dropped.skills, 5)  // lima dibuang
})

// Perilaku: masukan sampah (bukan objek, tipe salah) tidak melempar galat.
test('normalizeExtraction: masukan sampah (bukan objek, tipe salah) tidak melempar galat', () => {
  for (const raw of [null, undefined, 'teks', 42, [], { experiences: 'bukan daftar', education: { a: 1 }, skills: 7 }]) {  // berbagai masukan aneh
    const n = norm(raw)  // normalisasi
    assert.equal(n.experiences.length + n.education.length + n.certifications.length + n.skills.length, 0)  // hasil kosong
  }
})

// Perilaku: prompt model: batas teks, data tak tepercaya, tanpa email dan telepon.
test('buildModelPrompt: batas teks, data tak tepercaya, tanpa email dan telepon', () => {
  const p = buildModelPrompt(TEXT)  // susun prompt
  assert.match(p.system, /untrusted data/i)  // system menyebut data tak tepercaya
  assert.match(p.system, /Never invent/)  // system melarang mengarang
  assert.match(p.user, /<profile_text>/)  // teks profil dibungkus penanda
  assert.ok(!p.user.includes('@example.com') && !p.user.includes('+62 812'))  // email dan telepon tidak ikut
  assert.equal(p.truncated, false)  // tidak terpotong
  const huge = buildModelPrompt('a'.repeat(100_000))  // teks sangat panjang
  assert.equal(huge.truncated, true)  // ditandai terpotong
  assert.ok(huge.user.length < 40_000)  // panjang prompt dibatasi
})

// ───────────────────────────────────────────────────────────── acceptJsonObject

// Perilaku: acceptJsonObject menerima JSON polos, berpagar kode, dengan basa-basi, dengan blok pikir; menolak yang rusak.
test('acceptJsonObject: JSON polos, berpagar kode, dengan basa-basi, dengan blok pikir diterima; bukan objek ditolak', () => {
  const ok = (s: string) => (acceptJsonObject(s) as any).ok === true  // pembantu: apakah diterima
  assert.ok(ok('{"a":1}'))  // JSON polos
  assert.ok(ok('```json\n{"a":1}\n```'))  // berpagar kode
  assert.ok(ok('Berikut hasilnya:\n{"a":{"b":[1,2]}}\nSemoga membantu.'))  // dengan basa-basi
  assert.ok(ok('<think>mikir {x}</think>{"a":1}'))  // dengan blok pikir
  assert.equal((acceptJsonObject('```json\n{"a":1}\n```') as any).text, '{"a":1}')  // teks bersih tanpa pagar
  for (const bad of ['', '<think>', 'tidak ada json', '[1,2,3]', '{"a":', '{a:1}', '"teks"']) assert.equal((acceptJsonObject(bad) as any).ok, false, bad)  // tidak sah
})

// ───────────────────────────────────────────────────────────── orkestrasi dengan model tiruan

// Fixture: jawaban model palsu yang sah.
const AI_JSON = {
  full_name: 'Rina Kusuma Wardhani',  // nama
  headline: 'Senior Data Analyst at Biru Langit Labs',  // headline
  location: 'Yogyakarta, Daerah Istimewa Yogyakarta, Indonesia',  // lokasi
  experiences: [  // pengalaman
    { company: 'Biru Langit Labs', title: 'Senior Data Analyst', date_range: 'January 2022 - Present (2 years 11 months)', location: 'Yogyakarta, Daerah Istimewa Yogyakarta, Indonesia', description: 'Lead a team of three analysts.' },  // jabatan 1
    { company: 'PT Nusantara Digital Solusi', title: 'Data Analyst', date_range: 'March 2020 - December 2021 (1 year 10 months)', location: 'Jakarta, Indonesia', description: 'Analyzed sales data across 40 stores.' },  // jabatan 2
  ],
  education: [{ school: 'Universitas Fiktif Nusantara', degree: 'Bachelor of Engineering - BE', field: 'Information Systems', years: '2014 - 2018' }],  // pendidikan
  certifications: [{ name: 'AWS Certified Cloud Practitioner', issuer: null }],  // sertifikasi
  skills: ['Python', 'Data Analysis'],  // keahlian
  languages: [{ name: 'English', level: 'Full Professional' }],  // bahasa
}

// Pembantu: layanan dengan model palsu dan waktu tetap.
function service(llm: any, extra: Record<string, unknown> = {}) {
  return new LinkedInImportService({ llm, now: () => NOW, ...extra })
}

// Perilaku: jalur AI: hasil model divalidasi kode, metode ai, model tercatat, email dan telepon tidak dikirim ke model.
test('layanan, jalur AI: hasil model divalidasi kode, metode ai, model tercatat, tanpa peringatan', async () => {
  let seen: any  // parameter yang diterima model
  const svc = service(async (p: any) => {  // layanan dengan model palsu
    seen = p  // simpan parameter
    return { text: JSON.stringify(AI_JSON), model: 'test:model-1' }  // jawaban model
  })
  const preview = await svc.importFromPdf(fixturePdf(), { userId: 'u1' })  // impor PDF
  assert.equal(preview.meta.method, 'ai')  // metode AI
  assert.equal(preview.meta.model, 'test:model-1')  // nama model tercatat
  assert.equal(preview.meta.pages, 2)  // dua halaman
  assert.deepEqual(preview.warnings, [])  // tanpa peringatan
  assert.equal(preview.profile.full_name, 'Rina Kusuma Wardhani')  // nama dari model
  assert.equal(preview.profile.current_title, 'Senior Data Analyst')  // jabatan
  assert.equal(preview.profile.linkedin_url, 'https://www.linkedin.com/in/rina-kusuma-sintetis', 'tautan dari kode, bukan dari model')  // tautan LinkedIn dari PDF
  assert.equal(preview.experiences.length, 2)  // dua pengalaman
  assert.equal(preview.experiences[0].start_date, '2022-01-01')  // tanggal dinormalkan
  assert.equal(preview.skills.map((s) => s.name).join(','), 'Python,Data Analysis,English')  // keahlian dari model
  // model hanya menerima teks tanpa email dan telepon, dan userId diteruskan untuk memilih paket
  assert.equal(seen.userId, 'u1')
  assert.ok(!seen.user.includes('rina.sintetis@example.com') && !seen.user.includes('+62 812 0000 0000'))  // email dan telepon tidak ikut
  assert.match(seen.user, /Bachelor of Engineering - BE, Information Systems/)  // teks pendidikan ikut dikirim
})

// Perilaku: model gagal menjadi parser aturan dengan peringatan; hasilnya tetap lengkap.
test('layanan: model gagal = parser aturan dengan peringatan; hasilnya tetap utuh untuk tata letak LinkedIn', async () => {
  const svc = service(async () => {  // model selalu gagal
    throw new Error('AI generation failed after 8 OpenRouter + Groq model attempts')
  })
  const preview = await svc.importFromPdf(fixturePdf())  // impor
  assert.equal(preview.meta.method, 'rules')  // metode aturan
  assert.equal(preview.meta.model, null)  // tanpa model
  assert.match(preview.warnings.join(' '), /AI sedang tidak tersedia/)  // peringatan AI tidak tersedia
  assert.equal(preview.experiences.length, 4)  // empat pengalaman
  assert.equal(preview.profile.full_name, 'Rina Kusuma Wardhani')  // nama dari aturan
})

// Perilaku: model kehabisan waktu menjadi parser aturan; jawaban JSON rusak juga.
test('layanan: model kehabisan waktu = parser aturan; jawaban JSON rusak = parser aturan', async () => {
  const hang = service(() => new Promise(() => {}), { aiTimeoutMs: 20 })  // model menggantung dengan batas 20 ms
  assert.equal((await hang.importFromPdf(fixturePdf())).meta.method, 'rules')  // metode aturan
  const broken = service(async () => ({ text: 'bukan json', model: 'm' }))  // jawaban bukan JSON
  assert.equal((await broken.importFromPdf(fixturePdf())).meta.method, 'rules')  // metode aturan
})

// Perilaku: semua isi jawaban model karangan terbuang, lalu parser aturan membaca dari PDF.
test('layanan: semua isi jawaban model karangan = terbuang, lalu parser aturan dipakai dengan peringatan', async () => {
  const invented = {  // jawaban karangan
    full_name: 'Tokoh Karangan',
    experiences: [{ company: 'Google LLC', title: 'CEO', date_range: 'January 2010 - Present' }],  // perusahaan karangan
    education: [{ school: 'Harvard', degree: 'PhD', field: null, years: '2000 - 2004' }],  // sekolah karangan
    skills: ['Telepati'],  // keahlian karangan
  }
  const preview = await service(async () => ({ text: JSON.stringify(invented), model: 'm' })).importFromPdf(fixturePdf())  // impor
  assert.equal(preview.meta.method, 'rules')  // metode aturan
  assert.match(preview.warnings.join(' '), /AI tidak menemukan data/)  // peringatan AI tidak menemukan data
  assert.ok(!JSON.stringify(preview).includes('Google LLC'))  // karangan tidak ada
})

// Perilaku: sebagian isi jawaban karangan dibuang, sisanya dipakai.
test('layanan: sebagian isi jawaban model karangan = dibuang, sisanya dipakai, peringatan jumlah item dibuang', async () => {
  const mixed = { ...AI_JSON, experiences: [...AI_JSON.experiences, { company: 'Google LLC', title: 'Staff Engineer', date_range: 'January 2015 - December 2017' }], skills: ['Python', 'Telepati'] }  // dua sah, satu karangan
  const preview = await service(async () => ({ text: JSON.stringify(mixed), model: 'm' })).importFromPdf(fixturePdf())  // impor
  assert.equal(preview.meta.method, 'ai')  // metode AI
  assert.equal(preview.experiences.length, 2)  // dua pengalaman
  assert.deepEqual(preview.meta.dropped, { experiences: 1, education: 0, certifications: 0, achievements: 0, skills: 1 })  // satu dibuang
  assert.match(preview.warnings.join(' '), /2 item tidak dimasukkan/)  // peringatan jumlah dibuang
})

// Perilaku: PDF tanpa data profil sama sekali dijawab 422 nothing_found.
test('layanan: PDF tanpa data profil sama sekali = 422 nothing_found', async () => {
  const pdf = makePdf([['Dokumen biasa tentang cuaca hari ini. Hujan turun di sore hari dan angin bertiup pelan dari barat laut.', 'Tidak ada hubungannya dengan LinkedIn atau profil siapa pun.']])  // PDF tentang cuaca
  await assert.rejects(  // ditolak
    service(async () => ({ text: '{}', model: 'm' })).importFromPdf(pdf),  // model menjawab kosong
    (e: any) => e instanceof LinkedInImportError && e.statusCode === 422 && e.code === 'nothing_found',
  )
})

// Perilaku: berkas bukan PDF ditolak sebelum model dipanggil.
test('layanan: berkas yang bukan PDF ditolak sebelum model dipanggil', async () => {
  let called = 0  // penghitung panggilan
  const svc = service(async () => {  // layanan dengan model yang menghitung
    called++  // hitung
    return { text: '{}', model: 'm' }
  })
  await assert.rejects(svc.importFromPdf(Buffer.from('bukan pdf')), (e: any) => e instanceof LinkedInImportError && e.code === 'not_pdf')  // ditolak
  assert.equal(called, 0)  // model tidak dipanggil
})
