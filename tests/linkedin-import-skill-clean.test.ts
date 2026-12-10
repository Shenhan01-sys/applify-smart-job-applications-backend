// Tes unit untuk services/linkedin-import.ts (cleanSkillName, splitSkillItems, decodeHtmlEntities, normalizeExtraction) dan linkedin-import.service.ts: pembersihan nama skill hasil impor CV.
// Jenis: unit murni + layanan impor dengan LLM palsu. Fixture JSON dari baris produksi nyata (tidak diubah). Jalankan: npx tsx --test tests/linkedin-import-skill-clean.test.ts
// Latar: skill kotor tersimpan di profil (kurung terpotong koma, hiasan "Dasar", entitas HTML &amp;). Padanan Laravel: tes mutator/sanitizer atribut dengan data provider dari fixture JSON.
import { test } from 'node:test'
import assert from 'node:assert/strict'  // strict assertions
import { readFileSync } from 'node:fs'  // baca fixture dari disk
import { NOW } from './helpers/linkedinFixture.ts'  // NOW: tanggal tetap
import { cleanPdfText, cleanSkillName, decodeHtmlEntities, normalizeExtraction, parseWithRules, splitSkillItems } from '../services/linkedin-import.ts'  // pembersih nama skill, pemecah daftar skill, dan pendekode entitas HTML
import { LinkedInImportService } from '../services/linkedin-import.service.ts'  // layanan impor PDF

/**
 * BL-002: impor CV menyimpan skill kotor di user_skills. Fixture dari baris production (tests/fixtures/real-cv-skills-bl002-2026-12-04.json):
 * koma di dalam kurung memecah satu skill ("Microsoft Excel (Chart" + "Pivot Table)"), hiasan ikut menempel ("SQL Dasar",
 * "Python (Dasar)", "dan CapCut"), dan entitas HTML ("&amp;") bisa ikut dari jawaban model.
 */

const fx = JSON.parse(readFileSync(new URL('./fixtures/real-cv-skills-bl002-2026-12-04.json', import.meta.url), 'utf8')) as {  // fixture hasil rekaman produksi
  dirtyRows: string[]  // baris skill kotor yang pernah tersimpan
  cvSkillLines: string[]  // baris seksi skill dari CV nyata
  cleanNames: string[]  // nama bersih yang diharapkan
  keepAsIs: string[]  // skill yang sudah bersih dan tidak boleh berubah
}

const norm = (raw: unknown, sourceText: string) => normalizeExtraction(raw, { sourceText, now: NOW })  // normalisasi dengan teks sumber
// Pembantu: baca skill dari baris seksi KEAHLIAN lewat parser aturan.
const rulesSkills = (lines: string[]) => {
  const text = cleanPdfText([['KEAHLIAN', ...lines].join('\n')])
  const n = norm(parseWithRules(text), text)
  return { names: n.skills.map((s) => s.name), dropped: n.dropped.skills }
}

// Perilaku: seksi skill CV nyata menghasilkan nama bersih, bukan potongan kurung dan hiasan tingkat.
test('data production: seksi skill CV nyata menghasilkan nama bersih, bukan potongan kurung dan hiasan', () => {
  const { names, dropped } = rulesSkills(fx.cvSkillLines)  // baca skill dari fixture
  assert.deepEqual(names, fx.cleanNames)  // nama sama dengan yang diharapkan
  assert.equal(dropped, 0)  // tidak ada yang dibuang
  for (const dirty of fx.dirtyRows) assert.ok(!names.includes(dirty), dirty)  // tidak ada nama kotor yang tersisa
})

// Perilaku: koma di dalam kurung tidak memisahkan skill; koma di luar kurung tetap memisahkan.
test('splitSkillItems: koma di dalam kurung tidak memisahkan; koma di luar kurung tetap memisahkan', () => {
  assert.deepEqual(splitSkillItems(['Python, Microsoft Excel (Chart, Pivot Table), Tableau']), ['Python', 'Microsoft Excel (Chart, Pivot Table)', 'Tableau'])  // satu skill berkurung tetap utuh
  assert.deepEqual(splitSkillItems(['Excel (Chart; Pivot | Macro)']), ['Excel (Chart; Pivot | Macro)'])  // pemisah lain di dalam kurung juga
})

// Perilaku: garis miring di dalam kurung tidak memisahkan; di luar kurung tetap ("HTML/CSS" jadi dua).
test('splitSkillItems: garis miring di dalam kurung tidak memisahkan, di luar kurung tetap ("HTML/CSS")', () => {
  assert.deepEqual(splitSkillItems(['Microsoft Office (Word/Excel), HTML/CSS']), ['Microsoft Office (Word/Excel)', 'HTML', 'CSS'])  // Word/Excel tetap di dalam kurung
})

// Perilaku: kurung yang terpotong di akhir baris PDF disambung dari baris berikutnya.
test('splitSkillItems: kurung yang terpotong di akhir baris PDF disambung dari baris berikutnya', () => {
  assert.deepEqual(splitSkillItems(['SQL, Microsoft Excel (Chart,', 'Pivot Table), Canva']), ['SQL', 'Microsoft Excel (Chart, Pivot Table)', 'Canva'])  // kurung dibuka di satu baris, ditutup di baris berikutnya
  // Baris berikutnya poin baru: tidak disambung.
  assert.deepEqual(splitSkillItems(['Microsoft Excel (Chart', '• Canva']), ['Microsoft Excel', 'Canva'])  // kurung tak pernah ditutup: dibuang
})

// Perilaku: hiasan tingkat dibuang; hiasan lain dan nama biasa dibiarkan.
test('cleanSkillName: hiasan tingkat dibuang, hiasan lain dan nama biasa dibiarkan', () => {
  const cases: Array<[string, string]> = [  // pasangan [mentah, hasil]
    ['SQL Dasar', 'SQL'],  // "Dasar" dibuang
    ['Python (Dasar)', 'Python'],  // tingkat dalam kurung dibuang
    ['Excel (Basic - Intermediate)', 'Excel'],
    ['Figma [Advanced]', 'Figma'],
    ['Excel Advanced', 'Excel'],
    ['Tenaga Ahli', 'Tenaga Ahli'],
    ['Manajemen Basis Data (MySQL)', 'Manajemen Basis Data (MySQL)'],  // kurung berisi nama alat dipertahankan
    ['UU Pelindungan Data Pribadi (UU PDP)', 'UU Pelindungan Data Pribadi (UU PDP)'],  // singkatan resmi dipertahankan
    ['Bahasa Indonesia dan Bahasa Inggris', 'Bahasa Indonesia dan Bahasa Inggris'],  // "dan" dalam nama tetap
    ['P&L', 'P&L'],
    ['CI/CD', 'CI/CD'],
  ]
  for (const [raw, want] of cases) assert.equal(cleanSkillName(raw), want, raw)  // uji tiap pasangan
})

// Perilaku: kata sambung di depan potongan dibuang.
test('cleanSkillName: kata sambung di depan potongan dibuang', () => {
  assert.equal(cleanSkillName('dan CapCut'), 'CapCut')  // dan CapCut jadi CapCut
  assert.equal(cleanSkillName('dan problem solving'), 'problem solving')
  assert.equal(cleanSkillName('& Excel'), 'Excel')  // tanda & di depan dibuang
  assert.equal(cleanSkillName('and Photoshop'), 'Photoshop')  // kata "and"
  assert.equal(cleanSkillName('serta SQL Dasar'), 'SQL')  // "serta" lalu hiasan tingkat ikut dibuang
})

// Perilaku: kurung tanpa pasangan dibuang (keterangan terpotong atau penutup yatim).
test('cleanSkillName: kurung tanpa pasangan dibuang (keterangan terpotong atau penutup yatim)', () => {
  assert.equal(cleanSkillName('Microsoft Excel (Chart'), 'Microsoft Excel')  // kurung terbuka tanpa penutup
  assert.equal(cleanSkillName('Pivot Table)'), 'Pivot Table')  // penutup tanpa pembuka
  assert.equal(cleanSkillName('Python (Dasar'), 'Python')
  assert.equal(cleanSkillName('(Dasar)'), '')  // hanya hiasan: kosong
})

// Perilaku: keterangan dalam kurung yang membuat nama kepanjangan dibuang supaya skill ringkas.
test('cleanSkillName: keterangan dalam kurung yang membuat nama kepanjangan dibuang supaya skill utamanya tidak ditolak', () => {
  const name = cleanSkillName('Microsoft Excel (Pivot Table, VLOOKUP, Macro, Power Query)')  // keterangan panjang
  assert.equal(name, 'Microsoft Excel')  // hasil hanya nama utama
})

// Perilaku: entitas HTML lazim didekode satu putaran; yang tak dikenal dibiarkan.
test('decodeHtmlEntities: entitas lazim didekode satu putaran, yang tidak dikenal dibiarkan', () => {
  assert.equal(decodeHtmlEntities('Komunikasi &amp; Negosiasi'), 'Komunikasi & Negosiasi')  // &amp; jadi &
  assert.equal(decodeHtmlEntities('R&#38;D &#x26; QA'), 'R&D & QA')  // entitas numerik desimal dan heksa
  assert.equal(decodeHtmlEntities('Tom&apos;s &quot;Tool&quot; &lt;3'), `Tom's "Tool" <3`)  // apostrof, tanda kutip, dan lebih kecil dari
  assert.equal(decodeHtmlEntities('&amp;lt;'), '&lt;')  // hanya satu putaran (tidak berantai)
  assert.equal(decodeHtmlEntities('AT&T &unknown; &#0; &#xD800;'), 'AT&T &unknown; &#0; &#xD800;')  // entitas tak dikenal atau tak sah dibiarkan
})

// Perilaku: entitas HTML didekode dan "&" di tengah nama tetap ada.
test('splitSkillItems: entitas HTML didekode dan "&" di tengah nama tetap ada', () => {
  assert.deepEqual(splitSkillItems(['Komunikasi &amp; Negosiasi, Kreativitas &amp; Problem Solving']), ['Komunikasi & Negosiasi', 'Kreativitas & Problem Solving'])
})

// Perilaku: skill yang sudah bersih dari produksi tidak berubah.
test('data production: skill yang sudah bersih tidak berubah', () => {
  for (const name of fx.keepAsIs) assert.deepEqual(splitSkillItems([name]), [name], name)  // tiap nama bersih harus lolos tanpa perubahan
})

// Perilaku: duplikat sesudah dibersihkan dibuang sekali.
test('duplikat sesudah dibersihkan dibuang sekali ("SQL Dasar" dan "SQL")', () => {
  assert.deepEqual(splitSkillItems(['SQL Dasar, SQL, sql (Dasar)']), ['SQL'])  // hanya "SQL" tersisa
})

// Perilaku (jalur model): skill dari model dibersihkan sama seperti jalur aturan.
test('normalizeExtraction (jalur model): skill dari model dibersihkan sama seperti jalur aturan, tanpa dihitung terbuang', () => {
  const src = [  // teks sumber PDF
    'KEAHLIAN',
    'Microsoft Excel (Chart, Pivot Table), SQL Dasar, Python (Dasar), dan CapCut',
    'Komunikasi & Negosiasi',
  ].join('\n')
  const n = norm(  // normalisasi jawaban model
    {
      skills: [  // jawaban model yang kotor
        'Microsoft Excel (Chart, Pivot Table)',
        'SQL Dasar',
        { name: 'Python (Dasar)' },  // bentuk objek
        'dan CapCut',
        'Komunikasi &amp; Negosiasi',
      ],
    },
    src,  // teks sumber untuk pemeriksaan dasar
  )
  assert.deepEqual(n.skills.map((s) => s.name), ['Microsoft Excel (Chart, Pivot Table)', 'SQL', 'Python', 'CapCut', 'Komunikasi & Negosiasi'])  // hasil bersih
  assert.equal(n.dropped.skills, 0)  // tidak ada yang dibuang
})

// Perilaku (jalur model): satu string berisi daftar dengan kurung berkoma tetap dipecah benar.
test('normalizeExtraction (jalur model): satu string berisi daftar dengan kurung berkoma tidak terpecah di kurung', () => {
  const src = 'KEAHLIAN\nPython, Microsoft Excel (Chart, Pivot Table), Canva'  // teks sumber
  const n = norm({ skills: ['Python, Microsoft Excel (Chart, Pivot Table), Canva'] }, src)  // satu string berisi tiga skill
  assert.deepEqual(n.skills.map((s) => s.name), ['Python', 'Microsoft Excel (Chart, Pivot Table)', 'Canva'])  // tiga skill terpisah, kurung tetap utuh
})

// ----- integrasi: PDF -> teks -> (AI atau aturan) -> pratinjau yang dibaca frontend dan ditulis ke user_skills -----

// Teks CV palsu: satu pengalaman dan seksi keahlian dari fixture.
const CV_TEXT = [
  'Dewi Lestari Sintetis',
  'PENGALAMAN KERJA',
  'Studio Fiktif Cahaya',
  'Analis Data',
  'Januari 2022 - Sekarang',
  ...['KEAHLIAN', ...fx.cvSkillLines],
].join('\n')

// Pembuat layanan palsu: LLM mengembalikan JSON tertentu.
const svc = (llmJson: unknown) =>
  new LinkedInImportService({  // layanan dengan dependensi palsu
    now: () => NOW,  // waktu tetap
    log: () => {},  // log dibuang
    extractPages: async () => [CV_TEXT],  // pembaca teks palsu
    llm: async () => ({ text: JSON.stringify(llmJson), model: 'tiruan' }),  // LLM palsu
  })

// Pengalaman tetap yang dipakai di tes layanan.
const EXPERIENCE = [{ company: 'Studio Fiktif Cahaya', title: 'Analis Data', date_range: 'Januari 2022 - Sekarang' }]

// Perilaku: AI mengembalikan skill kosong; skill dibaca parser aturan dan hasilnya bersih.
test('layanan, AI mengembalikan skill kosong: skill dibaca parser aturan dan pratinjau memuat nama bersih', async () => {
  const preview = await svc({ experiences: EXPERIENCE, skills: [] }).importFromPdf(Buffer.from('%PDF-tiruan'), { userId: 'u1' })  // impor dengan AI tanpa skill
  assert.equal(preview.meta.method, 'ai')  // metode AI
  assert.deepEqual(preview.skills.map((s) => s.name), fx.cleanNames)  // skill sama dengan nama bersih fixture
  assert.equal(preview.skills.every((s) => s.category === 'technical' && s.proficiency_level === 3), true)  // semua teknis tanpa tingkat
})

// Perilaku: AI mengembalikan skill kotor; pratinjau tetap memuat nama bersih.
test('layanan, AI mengembalikan skill kotor (entitas HTML, hiasan, kurung): pratinjau memuat nama bersih', async () => {
  const preview = await svc({  // impor dengan skill kotor dari AI
    experiences: EXPERIENCE,
    skills: ['Microsoft Excel (Chart, Pivot Table)', 'SQL Dasar', 'Python (Dasar)', 'dan CapCut', 'Komunikasi &amp; Negosiasi', 'dan problem solving'],
  }).importFromPdf(Buffer.from('%PDF-tiruan'), { userId: 'u1' })  // impor PDF tiruan
  assert.deepEqual(preview.skills.map((s) => s.name), ['Microsoft Excel (Chart, Pivot Table)', 'SQL', 'Python', 'CapCut', 'Komunikasi & Negosiasi', 'problem solving'])  // nama bersih
  for (const s of preview.skills) assert.doesNotMatch(s.name, /&amp;|&#|^dan\s|\sDasar$|^[^(]*\)|\([^)]*$/i, s.name)  // tidak ada sisa entitas atau hiasan
})
