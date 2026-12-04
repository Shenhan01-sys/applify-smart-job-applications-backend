import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BaseMCPClient, MCPResponse, SearchParams, JobPosting } from '../shared/types.js'
import { compareKeywordScore, keywordScore, matchesKeywords, matchesPortalKeywords, requiredKeywordTokens } from '../shared/utils.js'
import { mcpRegistry } from '../../services/mcp-registry.js'
import { aggregateJobs, buildSearchHints, DEFAULT_MAX_BOARDS, type SourceStat } from '../../services/job-aggregation.service.js'
import { deriveKeywordsFromProfile } from '../../services/automation.service.js'
import { isSearchableSkill, searchableSkillName } from '../../services/profile-search-terms.js'

/**
 * REQ-071 gelombang 2: hasil "Cari lowongan baru" harus nyambung dengan profil (UAT-003, REQ-010) dan kata kunci (UAT-022).
 * Data uji nyata, diambil 4 Des 2026 (lihat _catatan di berkas fixture): hasil langsung API Dealls dan Kalibrr untuk "QA intern",
 * judul QA dari tabel jobs, dan profil responden tanpa identitas. Tanpa jaringan saat tes berjalan.
 */

const here = dirname(fileURLToPath(import.meta.url))
const fx = JSON.parse(readFileSync(join(here, 'fixtures', 'search-relevance', 'real-search-data-2026-12-04.json'), 'utf8')) as {
  portal_qa_intern: Record<string, { mode: string; jobs: Array<{ t: string; c: string; l: string }> }>
  db_qa: Array<{ p: string; t: string; c: string; l: string; w: string }>
  profiles: Record<string, { current_title: string; skills: string[] }>
}

const job = (id: string, title: string, location: string, extra: Partial<JobPosting> = {}): JobPosting => ({
  id,
  title,
  company: 'PT Uji',
  location,
  description: '',
  url: `https://example.test/${id}`,
  ...extra,
})

// ---------------------------------------------------------------------------------------------------------------------
// Sinonim QA (UAT-022) pada judul nyata
// ---------------------------------------------------------------------------------------------------------------------

test('kata kunci "QA": judul nyata QA, Tester, SDET, dan Test Engineer perangkat lunak cocok; QC manufaktur, penetration tester, dan test engineer perangkat keras tidak', () => {
  const kept = fx.db_qa.filter((r) => matchesKeywords({ title: r.t }, 'QA', 'title')).map((r) => r.t)
  for (const t of [
    'Web/App Test Engineer',
    'Software Quality Assurance Engineer',
    'Senior Software Engineer, Mobile QA',
    'Test Engineer',
    'Senior QA Engineer, Axon 911',
    'QA/DevOps Engineer',
    'Senior Software Development Engineer in Test',
    'QA Engineer (SDE 2) - Merchant',
    'IT Tester (Yogyakarta) - DM division',
    'Quality Assurance Operation',
    'QA Automation (Project New CRM)',
    'IT Software Quality Assurance/Tester',
    'Software Engineer In Test Automation Testing (junior- senior level)',
    'Software Quality Assurance  -  Manual Testing (Senior)',
    'QA Tester Intern',
    'Quality Assurance (QA) Internship',
  ]) {
    assert.ok(kept.includes(t), `harus cocok: ${t}`)
  }
  for (const t of [
    'Penetration Tester',
    'Red Team / Penetration Tester (Network & System) Staff',
    'Manufacturing Test Engineer II (Onsite)',
    'Field Operations Test Engineer II (Onsite)',
    'Electrical Engineer II, RF Test Engineer',
    'Quality Control Collection',
    'Quality Control Staff Furniture Workshop',
    'SUPERVISOR QUALITY CONTROL',
    'Quality Control (Proyek Konstruksi)',
  ]) {
    assert.ok(!kept.includes(t), `tidak boleh cocok: ${t}`)
  }
})

test('"Tester" dan "SDET" saling menemukan keluarga QA, dan "test" bukan "tester" bagi sinonim', () => {
  assert.ok(matchesKeywords({ title: 'Quality Assurance Engineer' }, 'Tester', 'title'))
  assert.ok(matchesKeywords({ title: 'QA Analyst' }, 'SDET', 'title'))
  assert.ok(matchesKeywords({ title: 'Software Development Engineer in Test' }, 'QA', 'title'))
  assert.ok(matchesKeywords({ title: 'Penguji Perangkat Lunak' }, 'QA', 'title'))
  assert.ok(!matchesKeywords({ title: 'Manufacturing Test Engineer' }, 'QA', 'title'), 'akhiran -er tidak boleh membuat "test" jadi "tester"')
  assert.ok(!matchesKeywords({ title: 'Penetration Tester' }, 'QA', 'title'))
  // Kata yang diketik pengguna sendiri tetap cocok apa adanya.
  assert.ok(matchesKeywords({ title: 'Penetration Tester' }, 'Penetration Tester', 'title'))
})

test('padanan Indonesia untuk jabatan: Staf, Analis, Akuntan, Manajer, Desainer', () => {
  assert.ok(matchesKeywords({ title: 'Admin Staff' }, 'Staf Admin', 'title'))
  assert.ok(matchesKeywords({ title: 'Analis Data' }, 'Data Analyst', 'title'))
  assert.ok(matchesKeywords({ title: 'Akuntan Pajak' }, 'Accountant Pajak', 'title'))
  assert.ok(matchesKeywords({ title: 'Project Manager' }, 'Manajer Project', 'title'))
  assert.ok(!matchesKeywords({ title: 'Staff Accountant' }, 'Staf Admin', 'title'))
})

// ---------------------------------------------------------------------------------------------------------------------
// Penentu jenjang ("QA intern") mengurutkan, tidak menggugurkan; "Intern" saja tetap ketat
// ---------------------------------------------------------------------------------------------------------------------

test('requiredKeywordTokens: kata jabatan wajib, penentu jenjang opsional; kueri yang hanya penentu tetap wajib semua', () => {
  assert.deepEqual(requiredKeywordTokens(['qa', 'intern']), ['qa'])
  assert.deepEqual(requiredKeywordTokens(['senior', 'backend', 'remote']), ['backend'])
  assert.deepEqual(requiredKeywordTokens(['intern']), ['intern'])
  assert.deepEqual(requiredKeywordTokens(['fresh', 'graduate']), ['graduate'], '"graduate" bukan penentu, jadi jadi kata jabatan')
  assert.deepEqual(requiredKeywordTokens(['data', 'entry']), ['data', 'entry'], '"Data Entry" adalah jabatan, bukan jenjang')
})

test('"QA intern": QA Tester dan Junior Tester tetap lolos tetapi di bawah QA magang; Accounting Intern dan Internal Audit tidak lolos', () => {
  const q = 'QA intern'
  assert.ok(matchesKeywords({ title: 'QA Tester' }, q, 'title'))
  assert.ok(matchesKeywords({ title: 'Junior Tester Automation' }, q, 'title'))
  assert.ok(matchesKeywords({ title: 'Quality Assurance (QA) Internship' }, q, 'title'))
  assert.ok(!matchesKeywords({ title: 'Accounting Intern' }, q, 'title'))
  assert.ok(!matchesKeywords({ title: 'Internal Audit Manager' }, q, 'title'))

  const internship = keywordScore({ title: 'Quality Assurance (QA) Internship' }, q)
  const tester = keywordScore({ title: 'QA Tester' }, q)
  assert.equal(internship.all, true)
  assert.equal(tester.all, false)
  assert.ok(compareKeywordScore(internship, tester) < 0, 'QA magang di atas QA biasa')

  // Kueri yang hanya penentu tetap ketat (perilaku UAT-038): "Intern" hanya menemukan magang.
  assert.ok(matchesKeywords({ title: 'Marketing Intern' }, 'Intern', 'title'))
  assert.ok(!matchesKeywords({ title: 'International Sales Manager' }, 'Intern', 'title'))
})

test('hasil portal nyata "QA intern" (4 Des 2026): Dealls 29 -> 5 dan Kalibrr 25 -> 12, semuanya QA, magang QA lebih dulu', () => {
  const jobsOf = (name: string) => fx.portal_qa_intern[name].jobs.map((j) => ({ title: j.t, description: '' }))
  const dealls = jobsOf('dealls')
  const kalibrr = jobsOf('kalibrr')
  assert.equal(dealls.length, 29)
  assert.equal(kalibrr.length, 25)

  const dKept = dealls.filter((j) => matchesPortalKeywords(j, 'QA intern', 'title')).map((j) => j.title)
  assert.deepEqual(dKept, [
    'Quality Assurance (QA) Internship',
    'QA Engineer [Internship for maternity leave]',
    'QA Automation Playwright (Surabaya)',
    'Quality Assurance (QA) Officer (Makassar)',
    'QA - Lead Engineering (Automation)',
  ])

  const kKept = kalibrr.filter((j) => matchesPortalKeywords(j, 'QA intern', 'title')).map((j) => j.title)
  assert.equal(kKept.length, 12)
  for (const t of ['QA Tester', 'Jr. QA Manual', 'Junior Tester Automation', 'Quality Assurance', 'Software Quality Assurance (QA) Engineer']) {
    assert.ok(kKept.includes(t), t)
  }
  for (const t of ['Accounting Intern', 'Internal Audit Manager', 'Internal Audit', 'UI/UX Designer - Intern', 'Fullstack Developer Project']) {
    assert.ok(!kKept.includes(t), t)
  }
})

test('matchesPortalKeywords: kata jabatan harus di judul seperti ATS (deskripsi yang menyebut QA tidak cukup); relevance tetap satu token; teks kosong dibiarkan', () => {
  assert.ok(!matchesPortalKeywords({ title: 'Campaign Operations Intern', description: 'bekerja sama dengan tim QA' }, 'QA intern', 'title'))
  assert.ok(!matchesPortalKeywords({ title: 'Business Intelligence', description: 'dashboard data analyst' }, 'data analyst', 'title'))
  assert.ok(matchesPortalKeywords({ title: 'Backend Developer', description: 'Kami memakai SQL' }, 'Data Analyst SQL Python Tableau', 'relevance'))
  assert.ok(matchesPortalKeywords({ title: 'Apa saja' }, '', 'title'))
  assert.ok(matchesPortalKeywords({ title: '', description: '' }, 'QA', 'title'), 'tanpa judul dan deskripsi tidak ada dasar menilai')
})

// ---------------------------------------------------------------------------------------------------------------------
// aggregateJobs: portal nyata disaring lokal, lokasi memberi petunjuk, "any" memprioritaskan yang bisa diambil dari Indonesia
// ---------------------------------------------------------------------------------------------------------------------

class FixturePortal extends BaseMCPClient {
  baseUrl = 'https://fixture.portal'
  kind = 'board' as const
  constructor(
    public name: string,
    private readonly source: string,
  ) {
    super()
    this.displayName = name
  }
  async searchJobs(): Promise<MCPResponse> {
    const src = fx.portal_qa_intern[this.source]
    const jobs = src.jobs.map((j, i) => job(`${this.name}-${i}`, j.t, j.l, { company: j.c }))
    return { success: true, data: { jobs, keywordMode: src.mode } }
  }
  async getJobDetails(): Promise<MCPResponse> {
    return { success: false, error: 'n/a' }
  }
}

class FixtureAts extends BaseMCPClient {
  name = 'g6ats'
  baseUrl = 'https://fixture.ats'
  displayName = 'G6 ATS'
  kind = 'ats' as const
  requiresCompany = true
  constructor(private readonly platforms: string[]) {
    super()
  }
  async searchJobs(p: SearchParams): Promise<MCPResponse> {
    const rows = fx.db_qa.filter((r) => this.platforms.includes(r.p))
    return {
      success: true,
      data: { jobs: rows.map((r, i) => job(`${p.company}-${i}`, r.t, r.l, { company: r.c, work_type: r.w as JobPosting['work_type'] })) },
    }
  }
  async getJobDetails(): Promise<MCPResponse> {
    return { success: false, error: 'n/a' }
  }
}

mcpRegistry.register('g6dealls', new FixturePortal('g6dealls', 'dealls'))
mcpRegistry.register('g6kalibrr', new FixturePortal('g6kalibrr', 'kalibrr'))
mcpRegistry.register('g6gh', new FixtureAts(['greenhouse', 'lever']))
mcpRegistry.register('g6mix', new FixtureAts(['greenhouse', 'lever', 'breezy', 'manatal']))

test('aggregateJobs "QA intern" (UAT-022): hanya lowongan QA, magang QA di urutan teratas, bukan retail dan legal', async () => {
  const r = await aggregateJobs({ keywords: 'QA intern', location: 'Indonesia', platforms: ['g6dealls', 'g6kalibrr'], nowMs: Date.parse('2026-12-04T00:00:00Z') })
  const titles = r.jobs.map((j) => j.title)
  assert.equal(r.total, 17, '5 dari Dealls + 12 dari Kalibrr')
  assert.ok(titles.every((t) => /\bqa\b|quality assurance|tester/i.test(t)), titles.join(' | '))
  assert.deepEqual(titles.slice(0, 2).sort(), ['QA Engineer [Internship for maternity leave]', 'Quality Assurance (QA) Internship'], 'cocok semua kata (QA dan intern) di atas')
  for (const bad of ['Legal Intern', 'Accounting Intern', 'Internal Audit Manager', 'Senior Recruitment Specialist']) assert.ok(!titles.includes(bad), bad)

  const dealls = r.stats.find((s) => s.platform === 'g6dealls')!
  assert.equal(dealls.fetched, 29)
  assert.equal(dealls.afterFilter, 5)
  assert.equal(dealls.droppedByKeywords, 24)
  const kalibrr = r.stats.find((s) => s.platform === 'g6kalibrr')!
  assert.equal(kalibrr.droppedByKeywords, 13)
  assert.deepEqual(r.hints, [], 'hasil cukup banyak, tidak perlu petunjuk')
})

test('aggregateJobs: kueri turunan profil (mode relevance) pada portal yang menjawab kueri utuh tidak disaring lokal', async () => {
  const r = await aggregateJobs({ keywords: 'QA intern', keywordMode: 'relevance', location: 'Indonesia', platforms: ['g6kalibrr'] })
  assert.equal(r.stats[0].droppedByKeywords, 0)
  assert.equal(r.total, 25)
})

test('aggregateJobs: jalur token fallback pada mode relevance menyaring hasil yang tidak memuat satu token pun', async () => {
  const r = await aggregateJobs({ keywords: 'QA intern', keywordMode: 'relevance', location: 'Indonesia', platforms: ['g6dealls'] })
  // Relevance: satu token cukup, jadi semua yang memuat "intern" atau "QA" tetap ada; "FA Staff" dan "Content Creator" tidak memuat keduanya.
  const titles = r.jobs.map((j) => j.title)
  assert.ok(titles.includes('Legal Intern'))
  assert.ok(!titles.includes('FA Staff'))
  assert.ok(!titles.includes('Senior Recruitment Specialist'), '"intern" tidak cocok dengan "internasional"')
})

test('Hans 4 Des: Greenhouse "QA Engineer" dengan lokasi Remote atau Indonesia = 0, dengan "any" = semua di luar Indonesia; petunjuk menjelaskan', async () => {
  const run = (location: string) => aggregateJobs({ keywords: 'QA Engineer', location, platforms: ['g6gh'], companies: { g6gh: ['uji'] }, nowMs: Date.parse('2026-12-04T00:00:00Z') })

  const remote = await run('Remote')
  assert.equal(remote.total, 0)
  const indo = await run('Indonesia')
  assert.equal(indo.total, 0)
  const any = await run('any')
  assert.ok(any.total >= 8, `any memberi ${any.total}`)
  assert.ok(any.jobs.every((j) => j.location_eligible === false), 'semua di luar Indonesia (AS, UE, Hong Kong, India, Taiwan)')

  // Petunjuk: jumlah yang cocok tetapi dibuang lokasi, contoh lokasi, dan cara melonggarkan.
  for (const r of [remote, indo]) {
    assert.equal(r.hints.length, 1)
    assert.equal(r.hints[0].code, 'location_filtered')
    assert.equal(r.hints[0].count, any.total)
    assert.ok(r.hints[0].samples!.length > 0 && r.hints[0].samples!.length <= 4)
    assert.match(r.hints[0].message, /[Kk]etik any di kolom lokasi/)
  }
  assert.match(remote.hints[0].message, /di lokasi "Remote"/)
  assert.doesNotMatch(remote.hints[0].message, /Tambahkan Remote/, 'Remote sudah dicoba')
  assert.match(indo.hints[0].message, /Tambahkan Remote \(mis\. "Indonesia, Remote"\) atau ketik any/)
  assert.deepEqual(any.hints, [], 'tanpa saringan lokasi tidak ada yang dibuang')
})

test('lokasi bawaan (Indonesia, Remote): petunjuk menyebut lingkupnya, dan lowongan remote terbuka di Manatal lolos', async () => {
  const r = await aggregateJobs({ keywords: 'QA Engineer', platforms: ['g6mix'], companies: { g6mix: ['uji'] } })
  assert.equal(r.query.location, 'Indonesia, Remote')
  const titles = r.jobs.map((j) => j.title)
  assert.ok(titles.includes('QA Engineer (SDE 2) - Merchant'), 'Kredivo Jakarta')
  assert.ok(titles.includes('Quality Assurance Engineer'), 'Mamikos Remote')
  assert.ok(!titles.includes('Senior QA Engineer, Axon 911'))
  assert.ok(!titles.includes('Senior Software Engineer, Mobile QA'), 'Remote - USA dibatasi AS')
  assert.equal(r.hints.length, 1, 'hanya 2 lolos (kurang dari 5), jadi petunjuk muncul')
  assert.match(r.hints[0].message, /di Indonesia atau remote yang bisa diambil dari Indonesia/)
})

test('"any": lowongan yang bisa diambil dari Indonesia di atas lowongan asing walau kata kuncinya hanya cocok sebagian', async () => {
  const r = await aggregateJobs({ keywords: 'QA Engineer', location: 'any', platforms: ['g6mix'], companies: { g6mix: ['uji'] }, nowMs: Date.parse('2026-12-04T00:00:00Z') })
  const eligible = r.jobs.map((j) => j.location_eligible)
  const firstIneligible = eligible.indexOf(false)
  assert.ok(firstIneligible > 0, 'ada lowongan asing, dan bukan yang pertama')
  assert.ok(eligible.slice(0, firstIneligible).every((e) => e !== false))
  assert.ok(eligible.slice(firstIneligible).every((e) => e === false), 'sesudah yang pertama asing, tidak ada yang eligible lagi')
  assert.deepEqual(
    r.jobs.slice(0, 2).map((j) => j.title).sort(),
    ['QA Engineer (SDE 2) - Merchant', 'Quality Assurance Engineer'],
  )
  const kredivo = r.jobs.find((j) => j.title === 'QA Engineer (SDE 2) - Merchant')!
  assert.equal(kredivo.location_eligible, true)
  const coinbase = r.jobs.find((j) => j.title === 'Senior Software Engineer, Mobile QA')!
  assert.equal(coinbase.location_eligible, false)
  assert.ok(coinbase.score_reasons!.some((x) => /Di luar Indonesia dan remote terbuka/.test(x)))
})

class LocationFilteringAts extends BaseMCPClient {
  name = 'g6locats'
  baseUrl = 'https://fixture.locats'
  displayName = 'G6 ATS lokasi'
  kind = 'ats' as const
  requiresCompany = true
  async searchJobs(p: SearchParams): Promise<MCPResponse> {
    // Seperti Greenhouse: lokasi disaring di dalam klien (sebelum mengunduh deskripsi) dan jumlah yang terbuang dilaporkan.
    const dropped = p.company === 'a' ? 7 : 4
    return { success: true, data: { jobs: [], total: 0, droppedByLocation: dropped, droppedLocationSamples: p.company === 'a' ? ['Taipei,Taiwan', 'Remote - USA'] : ['Remote - USA', 'Vienna, Austria'] } }
  }
  async getJobDetails(): Promise<MCPResponse> {
    return { success: false, error: 'n/a' }
  }
}
mcpRegistry.register('g6locats', new LocationFilteringAts())

test('klien ATS yang menyaring lokasi sendiri (Greenhouse, Ashby, Breezy, ...) melaporkan yang terbuang: dijumlahkan per papan, contoh tanpa duplikat', async () => {
  const r = await aggregateJobs({ keywords: 'QA Engineer', location: 'Remote', platforms: ['g6locats'], companies: { g6locats: ['a', 'b'] } })
  assert.equal(r.total, 0)
  assert.equal(r.stats[0].droppedByLocation, 11)
  assert.deepEqual(r.stats[0].droppedLocationSamples, ['Taipei,Taiwan', 'Remote - USA', 'Vienna, Austria'])
  assert.equal(r.hints.length, 1)
  assert.equal(r.hints[0].code, 'location_filtered')
  assert.equal(r.hints[0].count, 11)
  assert.match(r.hints[0].message, /^11 lowongan cocok dengan kata kunci ditemukan, tetapi tidak di lokasi "Remote" \(contoh: Taipei,Taiwan \/ Remote - USA \/ Vienna, Austria\)/)
})

// ---------------------------------------------------------------------------------------------------------------------
// buildSearchHints (murni)
// ---------------------------------------------------------------------------------------------------------------------

const stat = (over: Partial<SourceStat>): SourceStat => ({ platform: 'x', displayName: 'X', kind: 'ats', boards: [], fetched: 0, afterFilter: 0, errors: [], ms: 0, ...over })

test('buildSearchHints: kata jabatan tidak ada di hasil sama sekali -> saran memakai kata yang lebih umum', () => {
  const hints = buildSearchHints({
    keywords: 'QA intern',
    locFilter: 'Indonesia, Remote',
    jobsKept: 0,
    stats: [stat({ fetched: 29, droppedByKeywords: 29, droppedByLocation: 0 })],
  })
  assert.equal(hints.length, 1)
  assert.equal(hints[0].code, 'keywords_no_title_match')
  assert.match(hints[0].message, /29 lowongan/)
  assert.match(hints[0].message, /"qa"/)
  assert.doesNotMatch(hints[0].message, /intern/, 'penentu jenjang tidak disebut sebagai kata wajib')
})

test('buildSearchHints: tanpa petunjuk bila hasil sudah cukup atau tidak ada yang dibuang', () => {
  assert.deepEqual(buildSearchHints({ keywords: 'qa', locFilter: 'Jakarta', jobsKept: 5, stats: [stat({ droppedByLocation: 40 })] }), [])
  assert.deepEqual(buildSearchHints({ keywords: 'qa', locFilter: 'Jakarta', jobsKept: 0, stats: [stat({ fetched: 0 })] }), [])
  assert.deepEqual(buildSearchHints({ keywords: 'qa', locFilter: '', jobsKept: 0, stats: [stat({ droppedByLocation: 3 })] }), [], '"any" tidak punya saringan lokasi')
})

// ---------------------------------------------------------------------------------------------------------------------
// Kata kunci turunan profil (UAT-003, REQ-010)
// ---------------------------------------------------------------------------------------------------------------------

test('searchableSkillName: hiasan dan potongan dibersihkan, kemampuan umum, bahasa, dan skill terlalu panjang dibuang', () => {
  assert.equal(searchableSkillName('SQL Dasar'), 'SQL')
  assert.equal(searchableSkillName('Python (Dasar)'), 'Python')
  assert.equal(searchableSkillName('Microsoft Excel (Chart'), 'Microsoft Excel')
  assert.equal(searchableSkillName('Pivot Table)'), 'Pivot Table')
  assert.equal(searchableSkillName('dan CapCut'), 'CapCut')
  for (const x of ['Public speaking', 'team work', 'Microsoft Office', 'dan problem solving', 'Kepemimpinan & Koordinasi Tim', 'Bahasa Indonesia', 'Indonesian', 'Mandarin', 'PORTOFOLIO']) {
    assert.equal(searchableSkillName(x), '', x)
  }
  assert.equal(searchableSkillName('perancangan ERD & normalisasi'), '', 'lebih dari dua kata')
  assert.equal(searchableSkillName('Row Level Security'), '')
  assert.equal(searchableSkillName(42), '')
  assert.ok(isSearchableSkill('Figma') && isSearchableSkill('Microsoft Excel') && isSearchableSkill('Python Programming'))
  assert.ok(!isSearchableSkill('Responsive Layout') && !isSearchableSkill('Visual Ethnography'))
})

test('deriveKeywordsFromProfile pada profil responden nyata: jabatan dan teknologi yang bisa dicari, tanpa kata umum', () => {
  const derive = (id: string) => {
    const p = fx.profiles[id]
    return deriveKeywordsFromProfile({ current_title: p.current_title }, p.skills.map((name) => ({ name, proficiency_level: 3 })))
  }
  // Sebelumnya "Staf Admin Canva Responsive Layout Figma": "responsive" dan "layout" meloloskan lowongan desain mana saja.
  assert.equal(derive('ffc9b0'), 'Staf Admin Canva Figma HTML5')
  // Sebelumnya "... PostgreSQL Supabase perancangan ERD & normalisasi".
  assert.equal(derive('b3121b'), 'Fullstack Developer PostgreSQL Supabase JavaScript')
  // Jabatan lima kata (nama proyek) dibuang; sebelumnya seluruh kalimat itu ikut jadi kata kunci.
  assert.equal(derive('0bce14'), 'Python Programming Ethical Hacking Security Compliance')
  // Sebelumnya "Data Analyst Pivot Table) SQL Dasar Microsoft Excel (Chart".
  assert.equal(derive('9aedf7'), 'Data Analyst SQL Microsoft Excel Python')
  // Sebelumnya "Human Resourecs Public speaking team work Microsoft Office": "team" dan "work" ada di hampir semua deskripsi.
  assert.equal(derive('4474ba'), 'Human Resourecs CapCut')
})

test('deriveKeywordsFromProfile: tingkat kemahiran memutus seri sesama skill yang dikenal, dan jabatan pengalaman terbaru menggantikan jabatan yang panjang', () => {
  const kw = deriveKeywordsFromProfile(
    { current_title: 'Keamanan Pengembang Sistem Deteksi Phishing' },
    [
      { name: 'Excel', proficiency_level: 2 },
      { name: 'Python', proficiency_level: 5 },
      { name: 'SQL', proficiency_level: 4 },
      { name: 'Tableau', proficiency_level: 1 },
    ],
    'Data Analyst Intern',
  )
  assert.equal(kw, 'Data Analyst Intern Python SQL Excel')
})

// ---------------------------------------------------------------------------------------------------------------------
// Cakupan papan (config/job-boards.json)
// ---------------------------------------------------------------------------------------------------------------------

test('config/job-boards.json: papan Lever, Workable, dan SmartRecruiters tambahan terdaftar, tanpa duplikat, dan muat di batas papan per sumber', () => {
  for (const [platform, added] of [
    ['lever', ['lamudi', 'lalamove', 'ninjavan', 'nium']],
    ['workable', ['ajaib', 'fundingsocieties']],
    ['smartrecruiters', ['alodokter', 'stockbit', 'logisly']],
  ] as const) {
    const slugs = mcpRegistry.boardsFor(platform).map((b) => b.slug)
    for (const s of added) assert.ok(slugs.includes(s), `${platform}/${s}`)
    assert.equal(new Set(slugs.map((s) => s.toLowerCase())).size, slugs.length, `${platform} tanpa duplikat`)
    assert.ok(slugs.length <= DEFAULT_MAX_BOARDS, `${platform} ${slugs.length} papan`)
  }
  for (const b of mcpRegistry.boardsFor('lever').concat(mcpRegistry.boardsFor('workable'), mcpRegistry.boardsFor('smartrecruiters'))) {
    assert.match(b.slug, /^[A-Za-z0-9._-]+$/)
    assert.ok(b.name, `${b.slug} bernama`)
  }
})
