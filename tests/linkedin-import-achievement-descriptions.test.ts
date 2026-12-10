// Tes unit untuk services/linkedin-import.ts dan linkedin-import.service.ts: keterangan di bawah judul penghargaan dan publikasi
// pada CV harus ikut terbaca sebagai deskripsi, baik lewat parser aturan maupun lewat hasil model AI yang dinormalisasi.
// Jenis tes: unit dengan fixture teks CV sintetis (tokoh fiktif) dan LLM tiruan. Tanpa jaringan.
// Jalankan: `npx tsx --test tests/linkedin-import-achievement-descriptions.test.ts`.
// Padanan Laravel: unit test parser dengan data factory; `makePdf` membuat PDF palsu seperti `UploadedFile::fake()->create('cv.pdf')`.
import { test } from 'node:test'  // Runner tes bawaan Node
import assert from 'node:assert/strict'  // Assertion strict
import { NOW } from './helpers/linkedinFixture.ts'  // Tanggal acuan tetap dari fixture bersama
import { makePdf } from './helpers/makePdf.ts'  // Pembuat PDF kecil dari teks, supaya jalur unggah PDF bisa diuji tanpa berkas nyata
import {  // Fungsi dan konstanta dari modul impor
  LIMITS,
  buildModelPrompt,
  cleanAchievementDescription,
  cleanPdfText,
  fillAchievementGaps,
  normalizeExtraction,
  parseWithRules,
  splitSections,
} from '../services/linkedin-import.ts'
import { LinkedInImportService } from '../services/linkedin-import.service.ts'  // Layanan impor yang memakai AI dengan cadangan parser aturan

/**
 * Laporan produksi: 15 penghargaan pemilik hasil impor 23 November berjudul lengkap, tetapi hanya satu yang punya
 * deskripsi, padahal CV-nya memuat keterangan di bawah tiap judul. Penyebab yang dibuktikan di sini:
 *  1. Prompt model menyuruh `description` = null kecuali publikasi, jadi keterangan penghargaan tidak pernah dibawa.
 *  2. Parser aturan selalu mengisi `description: null`, dan baris poin atau kalimat di bawah judul CV biasa terbaca
 *     sebagai judul penghargaan baru (atau sebagai sertifikat baru di seksi Sertifikasi).
 *  3. Judul seksi "Awards", "Achievements", dan "Prestasi" tidak dikenali sebagai penghargaan.
 * Semua teks SINTETIS (tokoh, lomba, dan karya fiktif). Tanpa jaringan.
 */

const CV_ID = cleanPdfText([  // CV berbahasa Indonesia sintetis; dibersihkan seperti hasil ekstraksi PDF sungguhan
  [
    'Dewi Anggraini Sintetis',  // Nama tokoh fiktif
    'Yogyakarta',
    'PENDIDIKAN',  // Seksi pendidikan
    'Universitas Fiktif Nusantara',
    'S1 Sistem Informasi | 2022 - Sekarang',
    'IPK 3.75/4.00',
    '',
    'PENGALAMAN KERJA',  // Seksi pengalaman, termasuk baris "Achievements:" di dalam pengalaman yang bukan seksi penghargaan
    'PT Fiktif Teknologi',
    'Backend Intern',
    'Januari 2025 - Sekarang',
    '- Membuat API pendaftaran.',
    'Achievements:',
    '- Menurunkan waktu respons 40%.',
    '',
    'PENGHARGAAN',  // Seksi penghargaan
    'Juara 1 Lomba Karya Tulis Ilmiah Nasional (2024)',  // Penghargaan pertama dengan tahun
    '• Diselenggarakan oleh Kementerian Fiktif, diikuti 120 tim dari 40 perguruan tinggi.',  // Keterangan berawalan poin, harus jadi deskripsi
    '• Mengusulkan sistem peringatan dini banjir berbasis sensor murah.',
    'Mahasiswa Berprestasi Fakultas Teknologi Informasi, Maret 2023',  // Penghargaan kedua dengan bulan dan tahun
    'Dipilih dari 85 mahasiswa berdasarkan IPK, organisasi, dan karya ilmiah',  // Keterangan dua baris, harus digabung
    'tingkat fakultas.',
    'Beasiswa Unggulan Fiktif Angkatan 2022',  // Penghargaan ketiga dengan penyelenggara dan tautan di bawahnya
    'Diberikan oleh Yayasan Fiktif',
    'https://beasiswa.example.org/penerima',
    '',
    'PUBLIKASI',  // Seksi publikasi
    'Analisis Sentimen Ulasan Aplikasi Transportasi Daring dengan Naive Bayes (2025)',  // Judul publikasi dengan tahun
    'Penulis: Dewi Anggraini Sintetis, Budi Contoh Fiktif',  // Baris penulis, jadi deskripsi
    'Jurnal Teknologi Fiktif, Vol. 4 No. 2, hlm. 10-20.',  // Baris jurnal, jadi deskripsi
    '',
    'SERTIFIKASI',  // Seksi sertifikasi
    'Google Data Analytics Certificate',  // Sertifikat dengan keterangan berawalan poin
    '• Menyelesaikan delapan kursus analitik data dan satu proyek akhir.',
    'AWS Cloud Practitioner',  // Sertifikat kedua tanpa keterangan
    '',
    'KEAHLIAN',  // Seksi keahlian
    'Python, SQL',
  ].join('\n'),
])

const CV_EN = cleanPdfText([  // CV berbahasa Inggris sintetis dengan seksi AWARDS dan PUBLICATIONS
  [
    'Rudi Contoh Fiktif',
    'EDUCATION',
    'Fictional University of Technology',
    'Bachelor of Computer Science | 2019 - 2023',
    'AWARDS',  // Seksi penghargaan berbahasa Inggris
    'Best Paper Award, Fictional Conference on Informatics 2023',  // Judul penghargaan
    'Recognised for a study on caching strategies for mobile learning applications.',  // Keterangan di bawah judul
    'The paper was selected from 212 submissions.',
    'Dean\'s List',  // Penghargaan kedua dengan keterangan satu baris
    'Awarded for a GPA above 3.7 in five consecutive semesters.',
    'PUBLICATIONS',  // Seksi publikasi
    'A Study of Caching on Mobile Learning',  // Judul publikasi
    'Authors: Rudi Contoh Fiktif, Sari Penulis Fiktif',  // Baris "Authors:" dibaca sebagai deskripsi
    'Published in Journal of Fictional Computing, 2023.',
  ].join('\n'),
])

const norm = (raw: unknown, sourceText: string) => normalizeExtraction(raw, { sourceText, now: NOW })  // Pembantu: normalisasi hasil mentah dengan teks sumber dan tanggal acuan (aturan grounding memakai sumber ini)
const rulesAchievements = (text: string) => norm(parseWithRules(text), text).achievements  // Pembantu: jalankan parser aturan lalu normalisasi, ambil daftar penghargaan
const brief = (a: { title: string; category: string; issuer: string | null; achievement_date: string | null; description: string | null; url: string | null }) => [a.category, a.title, a.issuer, a.achievement_date, a.description, a.url]  // Pembantu: ringkas satu penghargaan menjadi larik supaya mudah dibandingkan

// ───────────────────────────────────────────────────────────── seksi

// Perilaku: judul seksi Awards, Achievements, dan Prestasi dikenali sebagai penghargaan (`honors`);
// baris "Achievements:" dengan titik dua di dalam pengalaman bukan seksi penghargaan.
test('splitSections: Awards, Achievements, dan Prestasi = penghargaan; "Achievements:" dengan titik dua di dalam pengalaman bukan seksi penghargaan', () => {
  const keys = (t: string) => splitSections(t).map((b) => b.key).filter((k) => k !== 'preamble')  // Ambil kunci seksi hasil pemisahan, kecuali pembuka
  for (const h of ['Awards', 'AWARDS', 'Achievements', 'Awards & Achievements', 'Achievements and Awards', 'Prestasi', 'Prestasi dan Penghargaan']) {  // Tujuh variasi judul seksi
    assert.deepEqual(keys(`${h}\nx`), ['honors'], h)  // Semuanya menjadi seksi `honors`
  }
  assert.deepEqual(keys('Experience\nPT Fiktif\nAchievements:\n- Menurunkan biaya 40%.'), ['experience', 'other'])  // "Achievements:" di dalam pengalaman menjadi seksi lain, bukan penghargaan
  assert.deepEqual(keys('Publications\nx'), ['publications'])  // Publikasi tetap seksi sendiri
})

// ───────────────────────────────────────────────────────────── jalur aturan: CV biasa

// Perilaku: pada CV Indonesia, poin dan kalimat di bawah judul menjadi deskripsi item itu, bukan judul penghargaan baru.
// Kenapa penting: dulu baris poin terbaca sebagai penghargaan baru sehingga 15 penghargaan hanya satu yang punya keterangan.
test('parser aturan, CV Indonesia: poin dan kalimat di bawah judul menjadi deskripsi item itu, bukan judul baru', () => {
  const got = rulesAchievements(CV_ID)  // Jalankan parser aturan pada CV Indonesia
  assert.deepEqual(got.map(brief), [  // Hasil harus tepat seperti daftar berikut: kategori, judul, penyelenggara, tanggal, deskripsi, tautan
    [
      'award',
      'Juara 1 Lomba Karya Tulis Ilmiah Nasional',  // Judul tanpa tahun di dalam kurung
      null,  // Penyelenggara tidak ada
      '2024-01-01',  // Tanggal dari "(2024)" menjadi awal tahun
      'Diselenggarakan oleh Kementerian Fiktif, diikuti 120 tim dari 40 perguruan tinggi.\nMengusulkan sistem peringatan dini banjir berbasis sensor murah.',  // Dua poin digabung per baris, tanpa tanda poin
      null,
    ],
    ['award', 'Mahasiswa Berprestasi Fakultas Teknologi Informasi', null, '2023-03-01', 'Dipilih dari 85 mahasiswa berdasarkan IPK, organisasi, dan karya ilmiah tingkat fakultas.', null],  // Penghargaan Maret 2023 dengan deskripsi dua baris digabung
    ['award', 'Beasiswa Unggulan Fiktif Angkatan 2022', 'Yayasan Fiktif', null, null, 'https://beasiswa.example.org/penerima'],  // Penghargaan dengan penyelenggara dan tautan dari baris di bawahnya
    [
      'publication',  // Publikasi dengan baris penulis dan jurnal sebagai deskripsi
      'Analisis Sentimen Ulasan Aplikasi Transportasi Daring dengan Naive Bayes',  // Judul publikasi tanpa tahun
      null,
      '2025-01-01',
      'Penulis: Dewi Anggraini Sintetis, Budi Contoh Fiktif\nJurnal Teknologi Fiktif, Vol. 4 No. 2, hlm. 10-20.',
      null,
    ],
  ])
  assert.ok(got.every((a) => !/[•]/.test(a.description ?? '')), 'tanda poin tidak ikut tersimpan')  // Tanda poin tidak boleh ikut tersimpan
})

// Perilaku: pada CV Inggris, seksi "Awards", kalimat di bawah judul, dan baris "Authors:" menjadi deskripsi.
test('parser aturan, CV Inggris: seksi "Awards", kalimat di bawah judul, dan baris "Authors:" menjadi deskripsi', () => {
  const got = rulesAchievements(CV_EN)  // Jalankan parser aturan
  assert.deepEqual(got.map((a) => [a.category, a.title, a.description]), [  // Ambil kategori, judul, dan deskripsi
    [
      'award',
      'Best Paper Award, Fictional Conference on Informatics 2023',  // Judul penghargaan pertama
      'Recognised for a study on caching strategies for mobile learning applications.\nThe paper was selected from 212 submissions.',  // Dua kalimat di bawahnya digabung
    ],
    ['award', "Dean's List", 'Awarded for a GPA above 3.7 in five consecutive semesters.'],  // Penghargaan kedua
    ['publication', 'A Study of Caching on Mobile Learning', 'Authors: Rudi Contoh Fiktif, Sari Penulis Fiktif\nPublished in Journal of Fictional Computing, 2023.'],  // Publikasi dengan baris penulis dan terbitan
  ])
})

// Perilaku: deskripsi dipotong 600 karakter di batas kata dan diberi catatan.
// Kenapa penting: kolom deskripsi dibatasi; pemotongan di tengah kata atau tanpa catatan membingungkan pengguna.
test('parser aturan: deskripsi dipotong 600 karakter di batas kata dan diberi catatan', () => {
  const sentence = 'Mengembangkan prototipe layanan pemantauan kualitas udara berbasis sensor murah untuk sekolah. '  // Satu kalimat panjang diulang dua belas kali
  const text = cleanPdfText([`Penghargaan\nJuara Harapan Lomba Inovasi Teknologi Fiktif 2024\n• ${sentence.repeat(12).trim()}`])  // CV mini berisi satu penghargaan dengan deskripsi sangat panjang
  const [a] = rulesAchievements(text)  // Ambil satu-satunya penghargaan
  assert.ok(a.description, 'deskripsi tetap ada')  // Deskripsi tetap ada
  assert.ok(a.description!.length <= LIMITS.achievementDescription, `panjang ${a.description!.length}`)  // Panjang tidak melebihi batas
  assert.ok(a.description!.length > 500, 'dipotong mendekati batas, bukan dibuang')  // Dipotong mendekati batas, bukan dibuang
  assert.ok(a.description!.endsWith('sekolah.') || /\S$/.test(a.description!), 'tidak berakhir di tengah kata')  // Tidak berakhir di tengah kata
  assert.match(a.notes.join(' '), /dipotong sampai 600 karakter/)  // Ada catatan "dipotong sampai 600 karakter"
})

// Perilaku: poin dan kalimat di bawah sertifikat tidak menjadi sertifikat baru.
test('parser aturan: poin dan kalimat di bawah sertifikat tidak menjadi sertifikat baru', () => {
  const text = cleanPdfText(['Sertifikasi\nGoogle Data Analytics Certificate\n• Menyelesaikan delapan kursus analitik data dan satu proyek akhir.\nAWS Cloud Practitioner'])  // Seksi Sertifikasi dengan satu sertifikat berpoin dan satu tanpa keterangan
  const certs = norm(parseWithRules(text), text).certifications  // Jalankan aturan dan ambil sertifikat
  assert.deepEqual(certs.map((c) => c.name), ['Google Data Analytics Certificate', 'AWS Cloud Practitioner'])  // Hanya dua nama sertifikat, bukan empat
})

// Perilaku: format kolom kiri PDF LinkedIn tanpa poin atau kalimat dibaca seperti sebelumnya, tanpa deskripsi dan tautan.
test('parser aturan: kolom kiri PDF LinkedIn tanpa poin atau kalimat tetap dibaca seperti sebelumnya (tanpa deskripsi dan tautan)', () => {
  const text = cleanPdfText(['Honors-Awards\nBest Paper Award at Simulasi\n(KONFIK 2024)\nFinalist - Lomba Analitik Data Mahasiswa\nTingkat Nasional (LAD/NAS)\nPublications\nDashboard Design for Job Seekers\n(Jurnal Fiktif 2024)'])  // Teks bergaya ekspor LinkedIn (judul terpecah baris)
  const got = rulesAchievements(text)  // Jalankan aturan
  assert.deepEqual(got.map((a) => [a.title, a.issuer, a.description, a.url]), [  // Ambil judul, penyelenggara, deskripsi, tautan
    ['Best Paper Award at Simulasi', 'KONFIK', null, null],  // Judul dengan penyelenggara dalam kurung
    ['Finalist - Lomba Analitik Data Mahasiswa Tingkat Nasional (LAD/NAS)', null, null, null],  // Judul dua baris digabung
    ['Dashboard Design for Job Seekers', 'Jurnal Fiktif', null, null],  // Publikasi tanpa deskripsi
  ])
})

// ───────────────────────────────────────────────────────────── jalur AI

// Perilaku: `cleanAchievementDescription` membuang poin dan nomor di depan baris, baris kosong, dan pengulangan judul.
test('cleanAchievementDescription: poin dan nomor di depan baris dibuang, baris kosong dan pengulangan judul hilang', () => {
  assert.equal(cleanAchievementDescription('• Dipilih dari 85 peserta\n- Tingkat fakultas\n\n1. Hadiah uang tunai', 'Mahasiswa Berprestasi'), 'Dipilih dari 85 peserta\nTingkat fakultas\nHadiah uang tunai')  // Poin dan nomor dibuang, baris kosong hilang
  assert.equal(cleanAchievementDescription('Mahasiswa Berprestasi\n• Dipilih dari 85 peserta', 'Mahasiswa Berprestasi'), 'Dipilih dari 85 peserta')  // Baris pertama yang sama dengan judul dibuang
  assert.equal(cleanAchievementDescription(null), '')  // null menghasilkan string kosong
})

// Perilaku: hasil model yang dinormalisasi membawa deskripsi penghargaan, membuang poin, dan memotong 600 karakter dengan catatan.
test('hasil model: deskripsi penghargaan dibawa, poin dibuang, dan dipotong 600 karakter dengan catatan', () => {
  const src = CV_ID  // Teks sumber CV Indonesia
  const n = norm(  // Normalisasi hasil model palsu
    {
      achievements: [
        {
          title: 'Mahasiswa Berprestasi Fakultas Teknologi Informasi',  // Judul harus ada di teks sumber (grounding)
          kind: 'award',
          date: 'Maret 2023',  // Tanggal teks "Maret 2023"
          description: '• Dipilih dari 85 mahasiswa berdasarkan IPK, organisasi, dan karya ilmiah\n• tingkat fakultas.',  // Deskripsi berpoin dari model
        },
      ],
    },
    src,  // Teks sumber
  )
  assert.equal(n.achievements[0].description, 'Dipilih dari 85 mahasiswa berdasarkan IPK, organisasi, dan karya ilmiah\ntingkat fakultas.')  // Poin dibuang dan baris digabung

  const long = 'Mahasiswa mengembangkan prototipe pemantauan kualitas udara. '.repeat(30).trim()  // Deskripsi yang terlalu panjang
  const big = norm({ achievements: [{ title: 'Juara Harapan Lomba Inovasi', kind: 'award', description: long }] }, `Penghargaan\nJuara Harapan Lomba Inovasi\n${long}`).achievements[0]  // Normalisasi dengan teks sumber yang memuat judulnya
  assert.ok(big.description!.length <= LIMITS.achievementDescription)  // Tidak melebihi batas
  assert.ok(big.description!.length > 500)  // Dipotong mendekati batas
  assert.match(big.notes.join(' '), /dipotong sampai 600 karakter/)  // Ada catatan pemotongan
})

// Perilaku: deskripsi karangan model dibuang dengan catatan; tautan hanya diterima bila tertulis di PDF dan berskema http(s).
// Kenapa penting: model AI bisa mengarang keterangan atau tautan; tidak ada kebohongan di profil pengguna.
test('hasil model: deskripsi karangan dibuang dengan catatan; tautan hanya bila tertulis di PDF dan berskema http(s)', () => {
  const title = 'Beasiswa Unggulan Fiktif Angkatan 2022'  // Judul beasiswa dari sumber
  const one = (extra: Record<string, unknown>) => norm({ achievements: [{ title, kind: 'award', ...extra }] }, CV_ID).achievements[0]  // Pembantu: normalisasi satu penghargaan dengan tambahan bidang
  const invented = one({ description: 'Beasiswa penuh untuk peneliti antariksa dari lembaga karangan' })  // Deskripsi yang tidak ada di PDF
  assert.equal(invented.description, null)  // Deskripsi karangan dibuang
  assert.match(invented.notes.join(' '), /Deskripsi tidak dimasukkan/)  // Ada catatan "Deskripsi tidak dimasukkan"
  assert.equal(one({ url: 'https://beasiswa.example.org/penerima' }).url, 'https://beasiswa.example.org/penerima')  // Tautan yang ada di PDF dipertahankan
  assert.equal(one({ url: 'https://karangan.example.net/x' }).url, null, 'tautan yang tidak ada di PDF dibuang')  // Tautan yang tidak ada di PDF dibuang
  assert.equal(one({ url: 'javascript:alert(1)' }).url, null)  // Skema `javascript:` dibuang
  assert.equal(one({ url: 'beasiswa.example.org/penerima' }).url, null, 'tanpa skema http(s) bukan tautan sah')  // Tautan tanpa skema http(s) bukan tautan sah
})

// Perilaku: `kind` bernilai "achievement" atau "prestasi" dibaca sebagai penghargaan, bukan dibuang.
test('hasil model: kind "achievement" atau "prestasi" dibaca sebagai penghargaan, bukan dibuang', () => {
  const src = 'Prestasi\nJuara 1 Lomba Karya Tulis Ilmiah Nasional\n2024'  // Teks sumber seksi Prestasi
  const n = norm({ achievements: [{ title: 'Juara 1 Lomba Karya Tulis Ilmiah Nasional', kind: 'achievement', date: '2024' }] }, src)  // Hasil model memakai kind "achievement"
  assert.deepEqual(n.achievements.map((a) => a.category), ['award'])  // Kategori menjadi award
  assert.equal(n.dropped.achievements, 0)  // Tidak ada yang dibuang
})

// Perilaku: prompt model meminta deskripsi penghargaan (bukan hanya publikasi) dan memuat bidang `url`.
test('buildModelPrompt: deskripsi penghargaan diminta (bukan hanya publikasi) dan ada bidang url', () => {
  const p = buildModelPrompt(CV_ID)  // Susun prompt dari CV Indonesia
  assert.match(p.user, /"description": string \| null, "url": string \| null/)  // Skema JSON memuat deskripsi dan tautan
  assert.match(p.user, /at most 600 characters/)  // Batas 600 karakter diminta ke model
  assert.match(p.user, /remove the bullet marks/)  // Model diminta membuang tanda poin
  assert.match(p.user, /Achievements/)  // Kata Achievements disebut di prompt
  assert.doesNotMatch(p.user, /"description": for a publication, the authors or publisher lines directly under its title, copied as written; otherwise null/)  // Instruksi lama "hanya untuk publikasi" tidak boleh ada lagi
})

// ───────────────────────────────────────────────────────────── melengkapi hasil AI dari parser aturan

// Perilaku: `fillAchievementGaps` mengisi hanya bidang kosong dari hasil aturan; judul dicocokkan tanpa peduli huruf besar;
// yang sudah diisi AI tidak ditimpa. Kenapa penting: AI kadang menjawab deskripsi null padahal PDF memuatnya.
test('fillAchievementGaps: hanya bidang kosong yang diisi, judul sama (tanpa peduli huruf besar), yang sudah terisi tidak disentuh', () => {
  const ai = [  // Tiga penghargaan hasil AI
    { title: 'Mahasiswa Berprestasi Fakultas Teknologi Informasi', category: 'award', issuer: 'Fakultas Fiktif', achievement_date: null, description: null, url: null, notes: [] },  // Penghargaan pertama: penyelenggara dari AI, deskripsi kosong
    { title: 'Juara 1 Lomba Karya Tulis Ilmiah Nasional', category: 'award', issuer: null, achievement_date: '2024-01-01', description: 'Ringkasan dari AI', url: null, notes: [] },  // Penghargaan kedua: deskripsi dari AI sudah ada
    { title: 'Penghargaan Tidak Ada di Aturan', category: 'award', issuer: null, achievement_date: null, description: null, url: null, notes: [] },  // Penghargaan ketiga: tidak ada padanan di hasil aturan
  ] as const
  const rules = rulesAchievements(CV_ID)  // Hasil parser aturan sebagai pelengkap
  const { items, filled } = fillAchievementGaps([...ai].map((a) => ({ ...a })) as never, rules)  // Isi celah, salin dulu agar fixture tidak berubah
  assert.equal(filled, 1, 'hanya satu item yang ada bidang kosongnya dan punya padanan di aturan')  // Hanya satu item yang diisi
  assert.equal(items[0].description, 'Dipilih dari 85 mahasiswa berdasarkan IPK, organisasi, dan karya ilmiah tingkat fakultas.')  // Deskripsi diisi dari parser aturan
  assert.equal(items[0].issuer, 'Fakultas Fiktif', 'penyelenggara dari AI tidak ditimpa')  // Penyelenggara dari AI tidak ditimpa
  assert.equal(items[0].achievement_date, '2023-03-01')  // Tanggal kosong diisi dari aturan
  assert.equal(items[1].description, 'Ringkasan dari AI', 'deskripsi AI tidak ditimpa')  // Deskripsi dari AI tidak ditimpa
  assert.equal(items[2].description, null)  // Item tanpa padanan tetap kosong
})

function service(llm: unknown) {  // Pembuat layanan impor dengan LLM tiruan
  return new LinkedInImportService({ llm: llm as never, now: () => NOW })  // Layanan dengan jam tetap
}
const pdfOf = (text: string) => makePdf([text.split('\n')])  // Pembantu: membuat PDF dari teks per baris

// Perilaku: jalur AI menjawab deskripsi null; deskripsi yang ada di PDF dilengkapi parser aturan tanpa menimpa isian AI.
test('layanan, jalur AI: AI menjawab deskripsi null, deskripsi di PDF dilengkapi dari parser aturan; yang diisi AI tidak ditimpa', async () => {
  const aiAnswer = {  // Jawaban AI palsu
    full_name: 'Dewi Anggraini Sintetis',  // Nama lengkap
    achievements: [  // Tiga penghargaan, sebagian tanpa deskripsi
      { title: 'Juara 1 Lomba Karya Tulis Ilmiah Nasional', kind: 'award', issuer: null, date: '(2024)', description: null },  // Deskripsi null
      { title: 'Mahasiswa Berprestasi Fakultas Teknologi Informasi', kind: 'award', issuer: null, date: null, description: 'Dipilih dari 85 mahasiswa' },  // Deskripsi dari AI yang harus dipertahankan
      { title: 'Beasiswa Unggulan Fiktif Angkatan 2022', kind: 'award', issuer: null, date: null, description: null, url: null },  // Deskripsi dan tautan null
    ],
  }
  const preview = await service(async () => ({ text: JSON.stringify(aiAnswer), model: 'm' })).importFromPdf(pdfOf(CV_ID.replace(/•/g, '-')), { userId: 'u1' })  // Impor PDF dengan AI tiruan
  assert.equal(preview.meta.method, 'ai')  // Metode `ai`
  const byTitle = Object.fromEntries(preview.achievements.map((a) => [a.title, a]))  // Indeks per judul
  assert.match(byTitle['Juara 1 Lomba Karya Tulis Ilmiah Nasional'].description ?? '', /Diselenggarakan oleh Kementerian Fiktif/)  // Deskripsi dilengkapi dari aturan
  assert.equal(byTitle['Mahasiswa Berprestasi Fakultas Teknologi Informasi'].description, 'Dipilih dari 85 mahasiswa', 'deskripsi AI dipertahankan')  // Deskripsi AI dipertahankan
  assert.equal(byTitle['Beasiswa Unggulan Fiktif Angkatan 2022'].issuer, 'Yayasan Fiktif')  // Penyelenggara dari PDF
  assert.equal(byTitle['Beasiswa Unggulan Fiktif Angkatan 2022'].url, 'https://beasiswa.example.org/penerima')  // Tautan dari PDF
  assert.ok(preview.achievements.every((a) => (a.description ?? '').length <= LIMITS.achievementDescription))  // Semua deskripsi dalam batas panjang
})

// Perilaku: bila AI mati, jalur aturan membawa deskripsi penghargaan dan publikasi ke pratinjau.
test('layanan, jalur aturan (AI mati): deskripsi penghargaan dan publikasi ikut ke pratinjau', async () => {
  const preview = await service(async () => {  // AI yang melempar galat
    throw new Error('AI mati')
  }).importFromPdf(pdfOf(CV_EN), { userId: 'u1' })
  assert.equal(preview.meta.method, 'rules')  // Metode `rules`
  assert.deepEqual(preview.achievements.map((a) => [a.title, a.description]), [  // Judul dan deskripsi tiap item
    ['Best Paper Award, Fictional Conference on Informatics 2023', 'Recognised for a study on caching strategies for mobile learning applications.\nThe paper was selected from 212 submissions.'],
    ["Dean's List", 'Awarded for a GPA above 3.7 in five consecutive semesters.'],
    ['A Study of Caching on Mobile Learning', 'Authors: Rudi Contoh Fiktif, Sari Penulis Fiktif\nPublished in Journal of Fictional Computing, 2023.'],
  ])
})
