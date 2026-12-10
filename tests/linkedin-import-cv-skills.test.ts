// Tes unit untuk services/linkedin-import.ts dan linkedin-import.service.ts: pembacaan skill dari CV biasa (bukan hanya "Top Skills" LinkedIn).
// Jenis: unit murni dan layanan dengan LLM palsu; teks SINTETIS. Jalankan: npx tsx --test tests/linkedin-import-cv-skills.test.ts
// Padanan Laravel: tes parser daftar dari teks bebas ke koleksi nama skill, dengan data provider.
import { test } from 'node:test'
import assert from 'node:assert/strict'  // strict assertions
import { NOW } from './helpers/linkedinFixture.ts'  // NOW: tanggal tetap
import { buildModelPrompt, cleanPdfText, normalizeExtraction, parseWithRules, splitSections } from '../services/linkedin-import.ts'  // pembuat prompt model, pembersih teks, normalisasi, parser aturan, dan pemisah seksi
import { LinkedInImportService } from '../services/linkedin-import.service.ts'  // layanan impor PDF

/**
 * Celah skill pada CV biasa: impor hanya membaca seksi "Top Skills" milik PDF LinkedIn. Seksi "Skills", "Keahlian",
 * "Kemampuan", "Keterampilan", "Technical Skills", "Hard Skills", "Soft Skills", dan "Tools" di CV biasa diabaikan,
 * jadi skill tidak masuk profil. Teks SINTETIS (tokoh fiktif), tanpa jaringan.
 */

const norm = (raw: unknown, sourceText: string) => normalizeExtraction(raw, { sourceText, now: NOW })  // pembantu: normalisasi dengan teks sumber
// Pembantu: baca skill dari teks CV memakai parser aturan, hasil berupa pasangan [nama, kategori].
const skillsOf = (cv: string) => {
  const text = cleanPdfText([cv])
  return norm(parseWithRules(text), text).skills.map((s) => [s.name, s.category])
}

// Perilaku: judul skill CV biasa dikenali sebagai seksi skills; "Top Skills" LinkedIn tetap topSkills.
test('splitSections: judul skill CV biasa dikenali sebagai seksi skills; "Top Skills" LinkedIn tetap topSkills', () => {
  for (const h of ['Skills', 'KEAHLIAN', 'Kemampuan', 'Keterampilan', 'Technical Skills', 'Hard Skills', 'Soft Skills', 'Tools', 'Keterampilan Teknis', 'Skills:']) {  // berbagai judul seksi skill
    const blocks = splitSections(`Nama Sintetis\n${h}\nPython`)  // teks dengan satu judul lalu satu skill
    assert.deepEqual(blocks.map((b) => b.key), ['preamble', 'skills'], h)  // dua seksi: preamble dan skills
  }
  assert.deepEqual(splitSections('Top Skills\nPython').map((b) => b.key), ['preamble', 'topSkills'])  // Top Skills tetap topSkills
  assert.deepEqual(splitSections('Kemampuan Teratas\nPython').map((b) => b.key), ['preamble', 'topSkills'])  // versi Indonesia juga
})

// Perilaku: skill CV biasa dipisah koma, titik koma, pipa, garis miring, poin, dan baris baru.
test('aturan: skill CV biasa dipisah koma, titik koma, pipa, garis miring, poin, dan baris baru', () => {
  const names = skillsOf(  // baca skill dari CV palsu
    [
      'Dewi Lestari Sintetis',
      'KEAHLIAN',
      'Python, SQL | Excel; Power BI',  // koma, titik koma, pipa
      '• React',  // poin bullet
      '- Node.js/Express',  // garis miring memisahkan dua alat
      'HTML/CSS',  // HTML/CSS dipisah
      'Python / R',
    ].join('\n'),
  ).map((s) => s[0])
  assert.deepEqual(names, ['Python', 'SQL', 'Excel', 'Power BI', 'React', 'Node.js', 'Express', 'HTML', 'CSS', 'R'])  // hanya ambil nama
})

// Perilaku: singkatan berslash (CI/CD, UI/UX, TCP/IP, A/B Testing) tidak dipecah.
test('aturan: singkatan berslash tidak dipecah (CI/CD, UI/UX, TCP/IP, A/B Testing)', () => {
  const names = skillsOf(['Skills', 'CI/CD, UI/UX, TCP/IP', 'A/B Testing'].join('\n')).map((s) => s[0])  // baca skill dari CV
  assert.deepEqual(names, ['CI/CD', 'UI/UX', 'TCP/IP', 'A/B Testing'])  // empat singkatan utuh
})

// Perilaku: label di depan daftar ("Bahasa Pemrograman: Java, Go") dibuang; beberapa seksi skill digabung.
test('aturan: label di depan daftar ("Bahasa Pemrograman: Java, Go") dibuang, dan beberapa seksi skill digabung', () => {
  const names = skillsOf(['Technical Skills', 'Bahasa Pemrograman: Java, Go', 'Tools: Git, Docker', 'Soft Skills', 'Komunikasi, Kerja Tim'].join('\n')).map((s) => s[0])
  assert.deepEqual(names, ['Java', 'Go', 'Git', 'Docker', 'Komunikasi', 'Kerja Tim'])  // label dibuang, item digabung
})

// Perilaku: duplikat beda huruf dibuang sekali; kalimat dan item lebih dari 40 karakter dibuang.
test('aturan: duplikat tanpa memandang huruf besar dibuang sekali; kalimat dan item lebih dari 40 karakter tidak masuk', () => {
  const long = 'Sertifikasi Manajemen Proyek Profesional Tingkat Lanjut Internasional'  // item terlalu panjang
  const sentence = 'Saya berpengalaman membangun dasbor untuk tim operasional.'  // kalimat, bukan skill
  const text = cleanPdfText([['Keahlian', 'Python, python, PYTHON', sentence, long, 'SQL'].join('\n')])  // susun teks CV
  const n = norm(parseWithRules(text), text)  // parse dan normalkan
  assert.deepEqual(n.skills.map((s) => s.name), ['Python', 'SQL'])  // hanya Python dan SQL
  assert.equal(n.dropped.skills, 2 + 0, 'kalimat dan item panjang dihitung terbuang; duplikat tidak dihitung dua kali sebagai karangan')  // kalimat dan item panjang dihitung terbuang
})

// Perilaku: paling banyak 40 skill teknis dari seksi skill; sisanya dihitung terbuang.
test('aturan: paling banyak 40 skill teknis dari seksi skill; sisanya dihitung terbuang', () => {
  const items = Array.from({ length: 55 }, (_, i) => `Alat${String(i + 1).padStart(2, '0')}`)  // 55 alat bernomor
  const text = cleanPdfText([['Skills', items.join(', ')].join('\n')])  // satu seksi Skills berisi semuanya
  const n = norm(parseWithRules(text), text)
  assert.equal(n.skills.filter((s) => s.category === 'technical').length, 40)  // 40 yang disimpan
  assert.equal(n.dropped.skills, 15)  // 15 dibuang
})

// Perilaku: skill LinkedIn "Top Skills" tetap terbaca seperti sebelumnya.
test('aturan: skill LinkedIn "Top Skills" tetap terbaca seperti sebelumnya', () => {
  assert.deepEqual(skillsOf(['Top Skills', 'Python', 'Data Visualization', 'Experience', 'Fiktif', 'Engineer', 'January 2020 - Present'].join('\n')), [  // hasil: nama dan kategori
    ['Python', 'technical'],
    ['Data Visualization', 'technical'],
  ])
})

// Perilaku: jawaban model berisi daftar dipisah koma dipecah; kalimat dan item panjang dibuang.
test('normalizeExtraction: jawaban model berisi daftar dipisah koma dipecah, kalimat dan item panjang dibuang, bahasa tidak terpengaruh', () => {
  const src = 'Keahlian\nPython, SQL, Excel\nSaya berpengalaman membangun dasbor untuk tim operasional\nBahasa\nIndonesia (Native)\nInggris'  // teks sumber PDF
  const n = norm(  // jawaban model campuran
    {
      skills: ['Python, SQL, excel', 'Saya berpengalaman membangun dasbor untuk tim operasional', 'python'],
      languages: [{ name: 'Indonesia', level: 'Native' }, { name: 'Inggris', level: null }],
    },
    src,
  )
  assert.deepEqual(n.skills.map((s) => [s.name, s.category]), [  // hasil akhir
    ['Python', 'technical'],
    ['SQL', 'technical'],
    ['excel', 'technical'],
    ['Indonesia', 'language'],
    ['Inggris', 'language'],
  ])
  assert.equal(n.dropped.skills, 2, 'kalimat dan duplikat "python"')  // kalimat dan duplikat python dibuang
})

// Perilaku: prompt ke model memuat aturan: skill dari Top Skills atau seksi skill, maksimal 40 karakter, dipisah koma.
test('prompt model: skill diambil dari Top Skills atau seksi Skills/Keahlian/Kemampuan/Keterampilan/Tools CV biasa, satu nama pendek per item', () => {
  const { user } = buildModelPrompt('Keahlian\nPython')  // bangun prompt untuk teks contoh
  const rule = user.split('\n').find((l) => l.startsWith('- "skills"')) ?? ''  // ambil baris aturan skills
  for (const word of ['Top Skills', 'Skills', 'Technical Skills', 'Hard Skills', 'Soft Skills', 'Tools', 'Keahlian', 'Kemampuan', 'Keterampilan']) assert.ok(rule.includes(word), word)  // semua nama judul seksi disebut
  assert.match(rule, /40 characters/)  // batas 40 karakter disebut
  assert.match(rule, /comma/i)  // aturan pemisah koma disebut
})

// Teks CV palsu dengan seksi Keahlian.
const CV_TEXT = ['Dewi Lestari Sintetis', 'PENGALAMAN KERJA', 'Studio Fiktif Cahaya', 'Analis Data', 'Januari 2022 - Sekarang', 'KEAHLIAN', 'Python, SQL | Excel'].join('\n')

// Pembuat layanan palsu: LLM mengembalikan JSON tertentu.
const svc = (llmJson: unknown) =>
  new LinkedInImportService({  // layanan impor dengan dependensi palsu
    now: () => NOW,  // waktu tetap
    log: () => {},
    extractPages: async () => [CV_TEXT],  // pembaca teks palsu
    llm: async () => ({ text: JSON.stringify(llmJson), model: 'tiruan' }),  // LLM palsu
  })

// Perilaku: AI mengembalikan pengalaman tetapi skill kosong padahal CV punya seksi Keahlian; skill diambil dari aturan.
test('layanan: AI mengembalikan pengalaman tetapi skill kosong padahal CV punya seksi Keahlian -> skill dibaca parser aturan, dengan peringatan', async () => {
  const preview = await svc({  // LLM palsu mengembalikan skill kosong
    experiences: [{ company: 'Studio Fiktif Cahaya', title: 'Analis Data', date_range: 'Januari 2022 - Sekarang' }],
    skills: [],
  }).importFromPdf(Buffer.from('%PDF-tiruan'), { userId: 'u1' })  // impor PDF tiruan
  assert.equal(preview.meta.method, 'ai')  // metode AI
  assert.deepEqual(preview.skills.map((s) => s.name), ['Python', 'SQL', 'Excel'])  // skill dari parser aturan
  assert.ok(preview.warnings.some((w) => /skill.*aturan sederhana/i.test(w)), preview.warnings.join(' | '))  // ada peringatan bahwa skill diambil dari aturan sederhana
})

// Perilaku: AI sudah menemukan skill; hasil AI dipakai apa adanya.
test('layanan: AI sudah menemukan skill -> hasil AI dipakai apa adanya', async () => {
  const preview = await svc({  // LLM palsu dengan skill
    experiences: [{ company: 'Studio Fiktif Cahaya', title: 'Analis Data', date_range: 'Januari 2022 - Sekarang' }],
    skills: ['Python', 'Excel'],
  }).importFromPdf(Buffer.from('%PDF-tiruan'), { userId: 'u1' })
  assert.deepEqual(preview.skills.map((s) => s.name), ['Python', 'Excel'])  // skill dari AI
  assert.ok(!preview.warnings.some((w) => /skill.*aturan sederhana/i.test(w)))  // tidak ada peringatan aturan
})

// Perilaku: AI gagal total; skill CV biasa terbaca oleh parser aturan.
test('layanan: AI gagal total, skill CV biasa terbaca parser aturan', async () => {
  const failing = new LinkedInImportService({  // layanan dengan LLM yang melempar galat
    now: () => NOW,
    log: () => {},
    extractPages: async () => [CV_TEXT],
    llm: async () => {  // LLM palsu gagal
      throw new Error('boom')
    },
  })
  const preview = await failing.importFromPdf(Buffer.from('%PDF-tiruan'), { userId: 'u1' })  // impor PDF tiruan
  assert.equal(preview.meta.method, 'rules')  // metode rules (cadangan tanpa AI)
  assert.deepEqual(preview.skills.map((s) => s.name), ['Python', 'SQL', 'Excel'])  // skill dari aturan
})
