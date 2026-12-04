import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { NOW } from './helpers/linkedinFixture.ts'
import { cleanPdfText, cleanSkillName, decodeHtmlEntities, normalizeExtraction, parseWithRules, splitSkillItems } from '../services/linkedin-import.ts'
import { LinkedInImportService } from '../services/linkedin-import.service.ts'

/**
 * BL-002: impor CV menyimpan skill kotor di user_skills. Fixture dari baris production (tests/fixtures/real-cv-skills-bl002-2026-12-04.json):
 * koma di dalam kurung memecah satu skill ("Microsoft Excel (Chart" + "Pivot Table)"), hiasan ikut menempel ("SQL Dasar",
 * "Python (Dasar)", "dan CapCut"), dan entitas HTML ("&amp;") bisa ikut dari jawaban model.
 */

const fx = JSON.parse(readFileSync(new URL('./fixtures/real-cv-skills-bl002-2026-12-04.json', import.meta.url), 'utf8')) as {
  dirtyRows: string[]
  cvSkillLines: string[]
  cleanNames: string[]
  keepAsIs: string[]
}

const norm = (raw: unknown, sourceText: string) => normalizeExtraction(raw, { sourceText, now: NOW })
const rulesSkills = (lines: string[]) => {
  const text = cleanPdfText([['KEAHLIAN', ...lines].join('\n')])
  const n = norm(parseWithRules(text), text)
  return { names: n.skills.map((s) => s.name), dropped: n.dropped.skills }
}

test('data production: seksi skill CV nyata menghasilkan nama bersih, bukan potongan kurung dan hiasan', () => {
  const { names, dropped } = rulesSkills(fx.cvSkillLines)
  assert.deepEqual(names, fx.cleanNames)
  assert.equal(dropped, 0)
  for (const dirty of fx.dirtyRows) assert.ok(!names.includes(dirty), dirty)
})

test('splitSkillItems: koma di dalam kurung tidak memisahkan; koma di luar kurung tetap memisahkan', () => {
  assert.deepEqual(splitSkillItems(['Python, Microsoft Excel (Chart, Pivot Table), Tableau']), ['Python', 'Microsoft Excel (Chart, Pivot Table)', 'Tableau'])
  assert.deepEqual(splitSkillItems(['Excel (Chart; Pivot | Macro)']), ['Excel (Chart; Pivot | Macro)'])
})

test('splitSkillItems: garis miring di dalam kurung tidak memisahkan, di luar kurung tetap ("HTML/CSS")', () => {
  assert.deepEqual(splitSkillItems(['Microsoft Office (Word/Excel), HTML/CSS']), ['Microsoft Office (Word/Excel)', 'HTML', 'CSS'])
})

test('splitSkillItems: kurung yang terpotong di akhir baris PDF disambung dari baris berikutnya', () => {
  assert.deepEqual(splitSkillItems(['SQL, Microsoft Excel (Chart,', 'Pivot Table), Canva']), ['SQL', 'Microsoft Excel (Chart, Pivot Table)', 'Canva'])
  // Baris berikutnya poin baru: tidak disambung.
  assert.deepEqual(splitSkillItems(['Microsoft Excel (Chart', '• Canva']), ['Microsoft Excel', 'Canva'])
})

test('cleanSkillName: hiasan tingkat dibuang, hiasan lain dan nama biasa dibiarkan', () => {
  const cases: Array<[string, string]> = [
    ['SQL Dasar', 'SQL'],
    ['Python (Dasar)', 'Python'],
    ['Excel (Basic - Intermediate)', 'Excel'],
    ['Figma [Advanced]', 'Figma'],
    ['Excel Advanced', 'Excel'],
    ['Tenaga Ahli', 'Tenaga Ahli'],
    ['Manajemen Basis Data (MySQL)', 'Manajemen Basis Data (MySQL)'],
    ['UU Pelindungan Data Pribadi (UU PDP)', 'UU Pelindungan Data Pribadi (UU PDP)'],
    ['Bahasa Indonesia dan Bahasa Inggris', 'Bahasa Indonesia dan Bahasa Inggris'],
    ['P&L', 'P&L'],
    ['CI/CD', 'CI/CD'],
  ]
  for (const [raw, want] of cases) assert.equal(cleanSkillName(raw), want, raw)
})

test('cleanSkillName: kata sambung di depan potongan dibuang', () => {
  assert.equal(cleanSkillName('dan CapCut'), 'CapCut')
  assert.equal(cleanSkillName('dan problem solving'), 'problem solving')
  assert.equal(cleanSkillName('& Excel'), 'Excel')
  assert.equal(cleanSkillName('and Photoshop'), 'Photoshop')
  assert.equal(cleanSkillName('serta SQL Dasar'), 'SQL')
})

test('cleanSkillName: kurung tanpa pasangan dibuang (keterangan terpotong atau penutup yatim)', () => {
  assert.equal(cleanSkillName('Microsoft Excel (Chart'), 'Microsoft Excel')
  assert.equal(cleanSkillName('Pivot Table)'), 'Pivot Table')
  assert.equal(cleanSkillName('Python (Dasar'), 'Python')
  assert.equal(cleanSkillName('(Dasar)'), '')
})

test('cleanSkillName: keterangan dalam kurung yang membuat nama kepanjangan dibuang supaya skill utamanya tidak ditolak', () => {
  const name = cleanSkillName('Microsoft Excel (Pivot Table, VLOOKUP, Macro, Power Query)')
  assert.equal(name, 'Microsoft Excel')
})

test('decodeHtmlEntities: entitas lazim didekode satu putaran, yang tidak dikenal dibiarkan', () => {
  assert.equal(decodeHtmlEntities('Komunikasi &amp; Negosiasi'), 'Komunikasi & Negosiasi')
  assert.equal(decodeHtmlEntities('R&#38;D &#x26; QA'), 'R&D & QA')
  assert.equal(decodeHtmlEntities('Tom&apos;s &quot;Tool&quot; &lt;3'), `Tom's "Tool" <3`)
  assert.equal(decodeHtmlEntities('&amp;lt;'), '&lt;')
  assert.equal(decodeHtmlEntities('AT&T &unknown; &#0; &#xD800;'), 'AT&T &unknown; &#0; &#xD800;')
})

test('splitSkillItems: entitas HTML didekode dan "&" di tengah nama tetap ada', () => {
  assert.deepEqual(splitSkillItems(['Komunikasi &amp; Negosiasi, Kreativitas &amp; Problem Solving']), ['Komunikasi & Negosiasi', 'Kreativitas & Problem Solving'])
})

test('data production: skill yang sudah bersih tidak berubah', () => {
  for (const name of fx.keepAsIs) assert.deepEqual(splitSkillItems([name]), [name], name)
})

test('duplikat sesudah dibersihkan dibuang sekali ("SQL Dasar" dan "SQL")', () => {
  assert.deepEqual(splitSkillItems(['SQL Dasar, SQL, sql (Dasar)']), ['SQL'])
})

test('normalizeExtraction (jalur model): skill dari model dibersihkan sama seperti jalur aturan, tanpa dihitung terbuang', () => {
  const src = [
    'KEAHLIAN',
    'Microsoft Excel (Chart, Pivot Table), SQL Dasar, Python (Dasar), dan CapCut',
    'Komunikasi & Negosiasi',
  ].join('\n')
  const n = norm(
    {
      skills: [
        'Microsoft Excel (Chart, Pivot Table)',
        'SQL Dasar',
        { name: 'Python (Dasar)' },
        'dan CapCut',
        'Komunikasi &amp; Negosiasi',
      ],
    },
    src,
  )
  assert.deepEqual(n.skills.map((s) => s.name), ['Microsoft Excel (Chart, Pivot Table)', 'SQL', 'Python', 'CapCut', 'Komunikasi & Negosiasi'])
  assert.equal(n.dropped.skills, 0)
})

test('normalizeExtraction (jalur model): satu string berisi daftar dengan kurung berkoma tidak terpecah di kurung', () => {
  const src = 'KEAHLIAN\nPython, Microsoft Excel (Chart, Pivot Table), Canva'
  const n = norm({ skills: ['Python, Microsoft Excel (Chart, Pivot Table), Canva'] }, src)
  assert.deepEqual(n.skills.map((s) => s.name), ['Python', 'Microsoft Excel (Chart, Pivot Table)', 'Canva'])
})

// ----- integrasi: PDF -> teks -> (AI atau aturan) -> pratinjau yang dibaca frontend dan ditulis ke user_skills -----

const CV_TEXT = [
  'Dewi Lestari Sintetis',
  'PENGALAMAN KERJA',
  'Studio Fiktif Cahaya',
  'Analis Data',
  'Januari 2022 - Sekarang',
  ...['KEAHLIAN', ...fx.cvSkillLines],
].join('\n')

const svc = (llmJson: unknown) =>
  new LinkedInImportService({
    now: () => NOW,
    log: () => {},
    extractPages: async () => [CV_TEXT],
    llm: async () => ({ text: JSON.stringify(llmJson), model: 'tiruan' }),
  })

const EXPERIENCE = [{ company: 'Studio Fiktif Cahaya', title: 'Analis Data', date_range: 'Januari 2022 - Sekarang' }]

test('layanan, AI mengembalikan skill kosong: skill dibaca parser aturan dan pratinjau memuat nama bersih', async () => {
  const preview = await svc({ experiences: EXPERIENCE, skills: [] }).importFromPdf(Buffer.from('%PDF-tiruan'), { userId: 'u1' })
  assert.equal(preview.meta.method, 'ai')
  assert.deepEqual(preview.skills.map((s) => s.name), fx.cleanNames)
  assert.equal(preview.skills.every((s) => s.category === 'technical' && s.proficiency_level === 3), true)
})

test('layanan, AI mengembalikan skill kotor (entitas HTML, hiasan, kurung): pratinjau memuat nama bersih', async () => {
  const preview = await svc({
    experiences: EXPERIENCE,
    skills: ['Microsoft Excel (Chart, Pivot Table)', 'SQL Dasar', 'Python (Dasar)', 'dan CapCut', 'Komunikasi &amp; Negosiasi', 'dan problem solving'],
  }).importFromPdf(Buffer.from('%PDF-tiruan'), { userId: 'u1' })
  assert.deepEqual(preview.skills.map((s) => s.name), ['Microsoft Excel (Chart, Pivot Table)', 'SQL', 'Python', 'CapCut', 'Komunikasi & Negosiasi', 'problem solving'])
  for (const s of preview.skills) assert.doesNotMatch(s.name, /&amp;|&#|^dan\s|\sDasar$|^[^(]*\)|\([^)]*$/i, s.name)
})
