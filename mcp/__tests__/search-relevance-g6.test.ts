// FILE TES: mcp/__tests__/search-relevance-g6.test.ts. Menguji kecocokan hasil "Cari lowongan baru" dengan kata kunci dan profil: mcp/shared/utils.ts (matchesKeywords, keywordScore,
// matchesPortalKeywords, requiredKeywordTokens), services/job-aggregation.service.ts (aggregateJobs, buildSearchHints), profile-search-terms.ts (searchableSkillName), config/job-boards.json.
// Jenis: tes integrasi tanpa jaringan; data uji nyata dari API Dealls/Kalibrr dan tabel jobs (fixtures/search-relevance). Cara menjalankan: `npx tsx --test mcp/__tests__/search-relevance-g6.test.ts`.
// Bug yang dicegah: kata kunci "QA" melewatkan "Tester" atau "SDET" tetapi meloloskan QC pabrik; "intern" memunculkan "Internal Audit". Padanan Laravel: feature test pencarian dengan seeder data nyata.
import { test } from 'node:test'  // test: pendaftar kasus uji bawaan Node
import assert from 'node:assert/strict'  // assert strict (equal, deepEqual, ok, match)
import { readFileSync } from 'node:fs'  // baca fixture JSON dari disk
import { dirname, join } from 'node:path'  // dirname/join: menyusun path fixture
import { fileURLToPath } from 'node:url'  // fileURLToPath: path file ini (ESM tidak punya __dirname)
import { BaseMCPClient, MCPResponse, SearchParams, JobPosting } from '../shared/types.js'  // kelas dasar klien MCP dan tipe, untuk portal palsu
import { compareKeywordScore, keywordScore, matchesKeywords, matchesPortalKeywords, requiredKeywordTokens } from '../shared/utils.js'  // fungsi pencocok kata kunci dan penghitung skor yang diuji
import { mcpRegistry } from '../../services/mcp-registry.js'  // registry sumber: tempat mendaftarkan portal palsu
import { aggregateJobs, buildSearchHints, DEFAULT_MAX_BOARDS, type SourceStat } from '../../services/job-aggregation.service.js'  // agregator, pembuat petunjuk, batas papan per sumber, tipe statistik
import { deriveKeywordsFromProfile } from '../../services/automation.service.js'  // turunan kata kunci dari profil
import { isSearchableSkill, searchableSkillName } from '../../services/profile-search-terms.js'  // pembersih nama skill agar layak dicari

/**
 * REQ-071 gelombang 2: hasil "Cari lowongan baru" harus nyambung dengan profil (UAT-003, REQ-010) dan kata kunci (UAT-022).
 * Data uji nyata, diambil 4 Des 2026 (lihat _catatan di berkas fixture): hasil langsung API Dealls dan Kalibrr untuk "QA intern",
 * judul QA dari tabel jobs, dan profil responden tanpa identitas. Tanpa jaringan saat tes berjalan.
 */

const here = dirname(fileURLToPath(import.meta.url))  // folder file tes ini
const fx = JSON.parse(readFileSync(join(here, 'fixtures', 'search-relevance', 'real-search-data-2026-12-04.json'), 'utf8')) as {  // fixture nyata: hasil portal 'QA intern', judul QA dari DB, profil responden (tanpa identitas)
  portal_qa_intern: Record<string, { mode: string; jobs: Array<{ t: string; c: string; l: string }> }>
  db_qa: Array<{ p: string; t: string; c: string; l: string; w: string }>
  profiles: Record<string, { current_title: string; skills: string[] }>
}

// Pembuat lowongan sintetis; extra menimpa bidang tertentu.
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
// Sinonim QA pada judul nyata: judul QA, Tester, SDET cocok; QC manufaktur, penetration tester, test engineer perangkat keras tidak.
// Sinonim QA (UAT-022) pada judul nyata
// ---------------------------------------------------------------------------------------------------------------------

// Kasus: kata kunci QA pada judul nyata dari DB: yang HARUS cocok (QA, Tester, SDET) dan yang TIDAK boleh cocok (QC pabrik, pentester).
test('kata kunci "QA": judul nyata QA, Tester, SDET, dan Test Engineer perangkat lunak cocok; QC manufaktur, penetration tester, dan test engineer perangkat keras tidak', () => {
  const kept = fx.db_qa.filter((r) => matchesKeywords({ title: r.t }, 'QA', 'title')).map((r) => r.t)  // saring judul DB yang cocok dengan 'QA' (mode judul)
  for (const t of [  // judul yang wajib cocok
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
    assert.ok(kept.includes(t), `harus cocok: ${t}`)  // pesan gagal menyebut judulnya
  }
  for (const t of [  // judul yang tidak boleh cocok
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
    assert.ok(!kept.includes(t), `tidak boleh cocok: ${t}`)  // pesan gagal menyebut judulnya
  }
})

// Kasus: 'Tester' dan 'SDET' saling menemukan keluarga QA; 'test' bukan 'tester' (akhiran -er tidak boleh menyamakan).
test('"Tester" dan "SDET" saling menemukan keluarga QA, dan "test" bukan "tester" bagi sinonim', () => {
  assert.ok(matchesKeywords({ title: 'Quality Assurance Engineer' }, 'Tester', 'title'))  // Tester cocok Quality Assurance
  assert.ok(matchesKeywords({ title: 'QA Analyst' }, 'SDET', 'title'))  // SDET cocok QA Analyst
  assert.ok(matchesKeywords({ title: 'Software Development Engineer in Test' }, 'QA', 'title'))  // QA cocok SDET (kepanjangannya)
  assert.ok(matchesKeywords({ title: 'Penguji Perangkat Lunak' }, 'QA', 'title'))  // QA cocok padanan Indonesia
  assert.ok(!matchesKeywords({ title: 'Manufacturing Test Engineer' }, 'QA', 'title'), 'akhiran -er tidak boleh membuat "test" jadi "tester"')  // Test Engineer pabrik tidak cocok QA
  assert.ok(!matchesKeywords({ title: 'Penetration Tester' }, 'QA', 'title'))  // Penetration Tester tidak cocok QA
  // Kata yang diketik pengguna sendiri tetap cocok apa adanya.
  assert.ok(matchesKeywords({ title: 'Penetration Tester' }, 'Penetration Tester', 'title'))  // kata yang diketik sendiri tetap cocok apa adanya
})

// Kasus: padanan istilah jabatan Indonesia-Inggris: Staf/Staff, Analis/Analyst, Akuntan/Accountant, Manajer/Manager.
test('padanan Indonesia untuk jabatan: Staf, Analis, Akuntan, Manajer, Desainer', () => {
  assert.ok(matchesKeywords({ title: 'Admin Staff' }, 'Staf Admin', 'title'))  // Staf cocok Staff
  assert.ok(matchesKeywords({ title: 'Analis Data' }, 'Data Analyst', 'title'))  // Analis cocok Analyst
  assert.ok(matchesKeywords({ title: 'Akuntan Pajak' }, 'Accountant Pajak', 'title'))  // Akuntan cocok Accountant
  assert.ok(matchesKeywords({ title: 'Project Manager' }, 'Manajer Project', 'title'))  // Manajer cocok Manager
  assert.ok(!matchesKeywords({ title: 'Staff Accountant' }, 'Staf Admin', 'title'))  // Staff Accountant bukan Staf Admin
})

// ---------------------------------------------------------------------------------------------------------------------
// Penentu jenjang ("QA intern") mengurutkan, tidak menggugurkan; "Intern" saja tetap ketat
// ---------------------------------------------------------------------------------------------------------------------

// Kasus: requiredKeywordTokens: kata jabatan wajib, penentu jenjang (intern, senior, remote) opsional; kueri yang hanya penentu tetap wajib semua.
test('requiredKeywordTokens: kata jabatan wajib, penentu jenjang opsional; kueri yang hanya penentu tetap wajib semua', () => {
  assert.deepEqual(requiredKeywordTokens(['qa', 'intern']), ['qa'])  // 'intern' opsional, 'qa' wajib
  assert.deepEqual(requiredKeywordTokens(['senior', 'backend', 'remote']), ['backend'])  // senior dan remote opsional
  assert.deepEqual(requiredKeywordTokens(['intern']), ['intern'])  // kueri hanya penentu: tetap wajib
  assert.deepEqual(requiredKeywordTokens(['fresh', 'graduate']), ['graduate'], '"graduate" bukan penentu, jadi jadi kata jabatan')  // 'graduate' bukan penentu jenjang
  assert.deepEqual(requiredKeywordTokens(['data', 'entry']), ['data', 'entry'], '"Data Entry" adalah jabatan, bukan jenjang')  // 'Data Entry' adalah jabatan, keduanya wajib
})

// Kasus: 'QA intern': QA Tester dan Junior Tester tetap lolos tetapi di bawah QA magang; Accounting Intern dan Internal Audit tidak lolos.
test('"QA intern": QA Tester dan Junior Tester tetap lolos tetapi di bawah QA magang; Accounting Intern dan Internal Audit tidak lolos', () => {
  const q = 'QA intern'  // kueri uji
  assert.ok(matchesKeywords({ title: 'QA Tester' }, q, 'title'))  // QA Tester lolos
  assert.ok(matchesKeywords({ title: 'Junior Tester Automation' }, q, 'title'))  // Junior Tester lolos
  assert.ok(matchesKeywords({ title: 'Quality Assurance (QA) Internship' }, q, 'title'))  // QA Internship lolos
  assert.ok(!matchesKeywords({ title: 'Accounting Intern' }, q, 'title'))  // 'Accounting Intern' tidak punya kata QA
  assert.ok(!matchesKeywords({ title: 'Internal Audit Manager' }, q, 'title'))  // 'Internal' bukan 'intern'

  const internship = keywordScore({ title: 'Quality Assurance (QA) Internship' }, q)  // skor judul magang QA
  const tester = keywordScore({ title: 'QA Tester' }, q)  // skor judul QA biasa
  assert.equal(internship.all, true)  // cocok semua kata (QA dan intern)
  assert.equal(tester.all, false)  // tidak cocok semua kata
  assert.ok(compareKeywordScore(internship, tester) < 0, 'QA magang di atas QA biasa')  // perbandingan skor: magang QA di atas

  // Kueri yang hanya penentu tetap ketat (perilaku UAT-038): "Intern" hanya menemukan magang.
  assert.ok(matchesKeywords({ title: 'Marketing Intern' }, 'Intern', 'title'))  // kueri 'Intern' saja tetap ketat: Marketing Intern lolos
  assert.ok(!matchesKeywords({ title: 'International Sales Manager' }, 'Intern', 'title'))  // 'International' tidak lolos
})

// Kasus data nyata 4 Des 2026: hasil portal 'QA intern' disaring lokal; Dealls 29 menjadi 5, Kalibrr 25 menjadi 12.
test('hasil portal nyata "QA intern" (4 Des 2026): Dealls 29 -> 5 dan Kalibrr 25 -> 12, semuanya QA, magang QA lebih dulu', () => {
  const jobsOf = (name: string) => fx.portal_qa_intern[name].jobs.map((j) => ({ title: j.t, description: '' }))  // ambil judul dari fixture portal
  const dealls = jobsOf('dealls')  // 29 lowongan mentah Dealls
  const kalibrr = jobsOf('kalibrr')  // 25 lowongan mentah Kalibrr
  assert.equal(dealls.length, 29)  // jumlah mentah Dealls
  assert.equal(kalibrr.length, 25)  // jumlah mentah Kalibrr

  const dKept = dealls.filter((j) => matchesPortalKeywords(j, 'QA intern', 'title')).map((j) => j.title)  // saringan portal pada Dealls
  assert.deepEqual(dKept, [  // daftar lengkap judul yang lolos (urutan tetap)
    'Quality Assurance (QA) Internship',
    'QA Engineer [Internship for maternity leave]',
    'QA Automation Playwright (Surabaya)',
    'Quality Assurance (QA) Officer (Makassar)',
    'QA - Lead Engineering (Automation)',
  ])

  const kKept = kalibrr.filter((j) => matchesPortalKeywords(j, 'QA intern', 'title')).map((j) => j.title)  // saringan portal pada Kalibrr
  assert.equal(kKept.length, 12)  // 12 lolos
  for (const t of ['QA Tester', 'Jr. QA Manual', 'Junior Tester Automation', 'Quality Assurance', 'Software Quality Assurance (QA) Engineer']) {  // judul yang wajib lolos
    assert.ok(kKept.includes(t), t)  // pesan gagal = judulnya
  }
  for (const t of ['Accounting Intern', 'Internal Audit Manager', 'Internal Audit', 'UI/UX Designer - Intern', 'Fullstack Developer Project']) {  // judul yang wajib tersaring
    assert.ok(!kKept.includes(t), t)  // pesan gagal = judulnya
  }
})

// Kasus: matchesPortalKeywords: kata jabatan harus di judul seperti ATS (deskripsi saja tidak cukup); mode relevance cukup satu token; teks kosong dibiarkan.
test('matchesPortalKeywords: kata jabatan harus di judul seperti ATS (deskripsi yang menyebut QA tidak cukup); relevance tetap satu token; teks kosong dibiarkan', () => {
  assert.ok(!matchesPortalKeywords({ title: 'Campaign Operations Intern', description: 'bekerja sama dengan tim QA' }, 'QA intern', 'title'))  // judul tanpa QA walau deskripsi menyebut QA: ditolak
  assert.ok(!matchesPortalKeywords({ title: 'Business Intelligence', description: 'dashboard data analyst' }, 'data analyst', 'title'))  // deskripsi menyebut data analyst tetapi judulnya tidak: ditolak
  assert.ok(matchesPortalKeywords({ title: 'Backend Developer', description: 'Kami memakai SQL' }, 'Data Analyst SQL Python Tableau', 'relevance'))  // mode relevance: satu token (SQL) di deskripsi cukup
  assert.ok(matchesPortalKeywords({ title: 'Apa saja' }, '', 'title'))  // kueri kosong: semua lolos
  assert.ok(matchesPortalKeywords({ title: '', description: '' }, 'QA', 'title'), 'tanpa judul dan deskripsi tidak ada dasar menilai')  // tanpa judul dan deskripsi: dibiarkan lewat
})

// ---------------------------------------------------------------------------------------------------------------------
// aggregateJobs: portal nyata disaring lokal, lokasi memberi petunjuk, "any" memprioritaskan yang bisa diambil dari Indonesia
// ---------------------------------------------------------------------------------------------------------------------

// Portal palsu: mengembalikan lowongan dari fixture nyata (jawaban mentah portal), supaya saringan lokal agregator diuji dengan data asli.
class FixturePortal extends BaseMCPClient {
  baseUrl = 'https://fixture.portal'
  kind = 'board' as const
  constructor(  // nama portal dan sumber fixture lewat konstruktor
    public name: string,
    private readonly source: string,
  ) {
    super()
    this.displayName = name
  }
  async searchJobs(): Promise<MCPResponse> {
    const src = fx.portal_qa_intern[this.source]  // ambil fixture sesuai sumber
    const jobs = src.jobs.map((j, i) => job(`${this.name}-${i}`, j.t, j.l, { company: j.c }))  // ubah ke JobPosting standar
    return { success: true, data: { jobs, keywordMode: src.mode } }  // mode kata kunci portal ikut fixture
  }
  async getJobDetails(): Promise<MCPResponse> {
    return { success: false, error: 'n/a' }
  }
}

// ATS palsu (papan perusahaan): mengembalikan judul QA dari tabel jobs menurut platform.
class FixtureAts extends BaseMCPClient {
  name = 'g6ats'
  baseUrl = 'https://fixture.ats'
  displayName = 'G6 ATS'
  kind = 'ats' as const
  requiresCompany = true
  constructor(private readonly platforms: string[]) {  // platform yang disimulasikan
    super()
  }
  async searchJobs(p: SearchParams): Promise<MCPResponse> {
    const rows = fx.db_qa.filter((r) => this.platforms.includes(r.p))  // saring baris DB menurut platform
    return {
      success: true,
      data: { jobs: rows.map((r, i) => job(`${p.company}-${i}`, r.t, r.l, { company: r.c, work_type: r.w as JobPosting['work_type'] })) },  // pembuat lowongan memakai work_type dari DB
    }
  }
  async getJobDetails(): Promise<MCPResponse> {
    return { success: false, error: 'n/a' }
  }
}

mcpRegistry.register('g6dealls', new FixturePortal('g6dealls', 'dealls'))  // daftarkan Dealls palsu
mcpRegistry.register('g6kalibrr', new FixturePortal('g6kalibrr', 'kalibrr'))  // daftarkan Kalibrr palsu
mcpRegistry.register('g6gh', new FixtureAts(['greenhouse', 'lever']))  // ATS campuran: Greenhouse dan Lever
mcpRegistry.register('g6mix', new FixtureAts(['greenhouse', 'lever', 'breezy', 'manatal']))  // ATS campuran plus Breezy dan Manatal

// Kasus: aggregateJobs 'QA intern': hanya lowongan QA, magang QA teratas, retail dan legal tersingkir.
test('aggregateJobs "QA intern" (UAT-022): hanya lowongan QA, magang QA di urutan teratas, bukan retail dan legal', async () => {
  const r = await aggregateJobs({ keywords: 'QA intern', location: 'Indonesia', platforms: ['g6dealls', 'g6kalibrr'], nowMs: Date.parse('2026-12-04T00:00:00Z') })  // jalankan dengan dua portal palsu dan waktu tetap (nowMs)
  const titles = r.jobs.map((j) => j.title)  // judul hasil
  assert.equal(r.total, 17, '5 dari Dealls + 12 dari Kalibrr')  // 5 dari Dealls dan 12 dari Kalibrr
  assert.ok(titles.every((t) => /\bqa\b|quality assurance|tester/i.test(t)), titles.join(' | '))  // semua judul memuat QA, quality assurance, atau tester
  assert.deepEqual(titles.slice(0, 2).sort(), ['QA Engineer [Internship for maternity leave]', 'Quality Assurance (QA) Internship'], 'cocok semua kata (QA dan intern) di atas')  // dua teratas: cocok semua kata (QA dan intern)
  for (const bad of ['Legal Intern', 'Accounting Intern', 'Internal Audit Manager', 'Senior Recruitment Specialist']) assert.ok(!titles.includes(bad), bad)  // judul yang tidak boleh muncul

  const dealls = r.stats.find((s) => s.platform === 'g6dealls')!  // statistik Dealls
  assert.equal(dealls.fetched, 29)  // 29 diambil
  assert.equal(dealls.afterFilter, 5)  // 5 lolos
  assert.equal(dealls.droppedByKeywords, 24)  // 24 dibuang kata kunci
  const kalibrr = r.stats.find((s) => s.platform === 'g6kalibrr')!
  assert.equal(kalibrr.droppedByKeywords, 13)  // Kalibrr: 13 dibuang kata kunci
  assert.deepEqual(r.hints, [], 'hasil cukup banyak, tidak perlu petunjuk')  // hasil cukup banyak: tanpa petunjuk
})

// Kasus: kueri turunan profil (mode relevance) pada portal yang menjawab kueri utuh tidak disaring lokal.
test('aggregateJobs: kueri turunan profil (mode relevance) pada portal yang menjawab kueri utuh tidak disaring lokal', async () => {
  const r = await aggregateJobs({ keywords: 'QA intern', keywordMode: 'relevance', location: 'Indonesia', platforms: ['g6kalibrr'] })  // mode relevance
  assert.equal(r.stats[0].droppedByKeywords, 0)  // tidak ada yang dibuang kata kunci
  assert.equal(r.total, 25)  // semua 25 lolos
})

// Kasus: pada mode relevance, hasil dari pencarian ulang per kata disaring: harus memuat salah satu token.
test('aggregateJobs: jalur token fallback pada mode relevance menyaring hasil yang tidak memuat satu token pun', async () => {
  const r = await aggregateJobs({ keywords: 'QA intern', keywordMode: 'relevance', location: 'Indonesia', platforms: ['g6dealls'] })  // portal Dealls palsu mode token
  // Relevance: satu token cukup, jadi semua yang memuat "intern" atau "QA" tetap ada; "FA Staff" dan "Content Creator" tidak memuat keduanya.
  const titles = r.jobs.map((j) => j.title)  // judul hasil
  assert.ok(titles.includes('Legal Intern'))  // memuat 'intern': lolos
  assert.ok(!titles.includes('FA Staff'))  // tidak memuat QA maupun intern: dibuang
  assert.ok(!titles.includes('Senior Recruitment Specialist'), '"intern" tidak cocok dengan "internasional"')  // 'internasional' bukan 'intern'
})

// Kasus: Greenhouse 'QA Engineer' dengan lokasi Remote atau Indonesia = 0; dengan 'any' semuanya di luar Indonesia; petunjuk menjelaskan caranya.
test('Hans 4 Des: Greenhouse "QA Engineer" dengan lokasi Remote atau Indonesia = 0, dengan "any" = semua di luar Indonesia; petunjuk menjelaskan', async () => {
  const run = (location: string) => aggregateJobs({ keywords: 'QA Engineer', location, platforms: ['g6gh'], companies: { g6gh: ['uji'] }, nowMs: Date.parse('2026-12-04T00:00:00Z') })  // fungsi bantu: jalankan agregator dengan lokasi tertentu

  const remote = await run('Remote')  // lokasi Remote
  assert.equal(remote.total, 0)  // 0 hasil
  const indo = await run('Indonesia')  // lokasi Indonesia
  assert.equal(indo.total, 0)  // 0 hasil
  const any = await run('any')  // lokasi 'any': tanpa saringan lokasi
  assert.ok(any.total >= 8, `any memberi ${any.total}`)  // minimal 8 lowongan
  assert.ok(any.jobs.every((j) => j.location_eligible === false), 'semua di luar Indonesia (AS, UE, Hong Kong, India, Taiwan)')  // semuanya ditandai di luar Indonesia

  // Petunjuk: jumlah yang cocok tetapi dibuang lokasi, contoh lokasi, dan cara melonggarkan.
  for (const r of [remote, indo]) {  // kedua pencarian yang kosong harus punya satu petunjuk
    assert.equal(r.hints.length, 1)  // tepat satu petunjuk
    assert.equal(r.hints[0].code, 'location_filtered')  // kode petunjuk: terbuang oleh lokasi
    assert.equal(r.hints[0].count, any.total)  // jumlah sama dengan hasil 'any'
    assert.ok(r.hints[0].samples!.length > 0 && r.hints[0].samples!.length <= 4)  // ada 1 sampai 4 contoh lokasi
    assert.match(r.hints[0].message, /[Kk]etik any di kolom lokasi/)  // pesan menyarankan mengetik any
  }
  assert.match(remote.hints[0].message, /di lokasi "Remote"/)  // pesan menyebut lokasi Remote
  assert.doesNotMatch(remote.hints[0].message, /Tambahkan Remote/, 'Remote sudah dicoba')  // Remote sudah dicoba, jadi tidak disarankan lagi
  assert.match(indo.hints[0].message, /Tambahkan Remote \(mis\. "Indonesia, Remote"\) atau ketik any/)  // Indonesia: disarankan menambah Remote
  assert.deepEqual(any.hints, [], 'tanpa saringan lokasi tidak ada yang dibuang')  // tanpa saringan lokasi tidak ada petunjuk
})

// Kasus: lokasi bawaan 'Indonesia, Remote': petunjuk menyebut lingkupnya, dan lowongan remote terbuka (Manatal) lolos.
test('lokasi bawaan (Indonesia, Remote): petunjuk menyebut lingkupnya, dan lowongan remote terbuka di Manatal lolos', async () => {
  const r = await aggregateJobs({ keywords: 'QA Engineer', platforms: ['g6mix'], companies: { g6mix: ['uji'] } })  // tanpa lokasi: memakai bawaan
  assert.equal(r.query.location, 'Indonesia, Remote')  // lokasi bawaan tercatat di query
  const titles = r.jobs.map((j) => j.title)
  assert.ok(titles.includes('QA Engineer (SDE 2) - Merchant'), 'Kredivo Jakarta')  // lowongan Jakarta lolos
  assert.ok(titles.includes('Quality Assurance Engineer'), 'Mamikos Remote')  // lowongan Remote terbuka lolos
  assert.ok(!titles.includes('Senior QA Engineer, Axon 911'))  // Remote - USA tidak lolos
  assert.ok(!titles.includes('Senior Software Engineer, Mobile QA'), 'Remote - USA dibatasi AS')  // dibatasi AS: tidak lolos
  assert.equal(r.hints.length, 1, 'hanya 2 lolos (kurang dari 5), jadi petunjuk muncul')  // hanya 2 lolos (kurang dari 5): petunjuk muncul
  assert.match(r.hints[0].message, /di Indonesia atau remote yang bisa diambil dari Indonesia/)  // pesan menyebut lingkup lokasi
})

// Kasus: pada 'any', lowongan yang bisa diambil dari Indonesia berada di atas lowongan asing walau kata kuncinya hanya cocok sebagian.
test('"any": lowongan yang bisa diambil dari Indonesia di atas lowongan asing walau kata kuncinya hanya cocok sebagian', async () => {
  const r = await aggregateJobs({ keywords: 'QA Engineer', location: 'any', platforms: ['g6mix'], companies: { g6mix: ['uji'] }, nowMs: Date.parse('2026-12-04T00:00:00Z') })  // lokasi 'any' pada ATS campuran
  const eligible = r.jobs.map((j) => j.location_eligible)  // daftar penanda eligible
  const firstIneligible = eligible.indexOf(false)  // posisi asing pertama
  assert.ok(firstIneligible > 0, 'ada lowongan asing, dan bukan yang pertama')  // ada lowongan asing dan bukan yang pertama
  assert.ok(eligible.slice(0, firstIneligible).every((e) => e !== false))  // sebelum asing: tidak ada yang false
  assert.ok(eligible.slice(firstIneligible).every((e) => e === false), 'sesudah yang pertama asing, tidak ada yang eligible lagi')  // sesudahnya semua asing
  assert.deepEqual(  // dua teratas
    r.jobs.slice(0, 2).map((j) => j.title).sort(),
    ['QA Engineer (SDE 2) - Merchant', 'Quality Assurance Engineer'],  // lowongan Indonesia/remote terbuka
  )
  const kredivo = r.jobs.find((j) => j.title === 'QA Engineer (SDE 2) - Merchant')!  // lowongan Kredivo Jakarta
  assert.equal(kredivo.location_eligible, true)  // eligible
  const coinbase = r.jobs.find((j) => j.title === 'Senior Software Engineer, Mobile QA')!  // lowongan Coinbase
  assert.equal(coinbase.location_eligible, false)  // tidak eligible
  assert.ok(coinbase.score_reasons!.some((x) => /Di luar Indonesia dan remote terbuka/.test(x)))  // alasan skor menyebut di luar Indonesia
})

// ATS palsu yang menyaring lokasi sendiri (seperti Greenhouse): mengembalikan 0 lowongan dan melaporkan jumlah serta contoh yang terbuang.
class LocationFilteringAts extends BaseMCPClient {
  name = 'g6locats'
  baseUrl = 'https://fixture.locats'
  displayName = 'G6 ATS lokasi'
  kind = 'ats' as const
  requiresCompany = true
  async searchJobs(p: SearchParams): Promise<MCPResponse> {  // metode pencarian tiruan
    // Seperti Greenhouse: lokasi disaring di dalam klien (sebelum mengunduh deskripsi) dan jumlah yang terbuang dilaporkan.
    const dropped = p.company === 'a' ? 7 : 4  // papan 'a' membuang 7, lainnya 4
    return { success: true, data: { jobs: [], total: 0, droppedByLocation: dropped, droppedLocationSamples: p.company === 'a' ? ['Taipei,Taiwan', 'Remote - USA'] : ['Remote - USA', 'Vienna, Austria'] } }  // hasil kosong dengan laporan terbuang
  }
  async getJobDetails(): Promise<MCPResponse> {
    return { success: false, error: 'n/a' }
  }
}
mcpRegistry.register('g6locats', new LocationFilteringAts())  // daftarkan

// Kasus: laporan terbuang dijumlahkan per papan (7 + 4 = 11), contoh lokasi tanpa duplikat, dan petunjuk memuat angka itu.
test('klien ATS yang menyaring lokasi sendiri (Greenhouse, Ashby, Breezy, ...) melaporkan yang terbuang: dijumlahkan per papan, contoh tanpa duplikat', async () => {
  const r = await aggregateJobs({ keywords: 'QA Engineer', location: 'Remote', platforms: ['g6locats'], companies: { g6locats: ['a', 'b'] } })  // dua papan, lokasi Remote
  assert.equal(r.total, 0)  // tidak ada hasil
  assert.equal(r.stats[0].droppedByLocation, 11)  // jumlah terbuang dijumlahkan
  assert.deepEqual(r.stats[0].droppedLocationSamples, ['Taipei,Taiwan', 'Remote - USA', 'Vienna, Austria'])  // contoh tanpa duplikat (Remote - USA hanya sekali)
  assert.equal(r.hints.length, 1)  // satu petunjuk
  assert.equal(r.hints[0].code, 'location_filtered')  // kode petunjuk lokasi
  assert.equal(r.hints[0].count, 11)  // jumlah 11
  assert.match(r.hints[0].message, /^11 lowongan cocok dengan kata kunci ditemukan, tetapi tidak di lokasi "Remote" \(contoh: Taipei,Taiwan \/ Remote - USA \/ Vienna, Austria\)/)  // isi pesan persis, memuat contoh lokasi
})

// ---------------------------------------------------------------------------------------------------------------------
// buildSearchHints (murni)
// ---------------------------------------------------------------------------------------------------------------------

// Pembuat statistik sumber sintetis.
const stat = (over: Partial<SourceStat>): SourceStat => ({ platform: 'x', displayName: 'X', kind: 'ats', boards: [], fetched: 0, afterFilter: 0, errors: [], ms: 0, ...over })

// Kasus: buildSearchHints: kata jabatan tidak ada sama sekali di hasil -> saran memakai kata yang lebih umum, tanpa menyebut penentu jenjang.
test('buildSearchHints: kata jabatan tidak ada di hasil sama sekali -> saran memakai kata yang lebih umum', () => {
  const hints = buildSearchHints({  // semua 29 lowongan dibuang kata kunci
    keywords: 'QA intern',
    locFilter: 'Indonesia, Remote',
    jobsKept: 0,
    stats: [stat({ fetched: 29, droppedByKeywords: 29, droppedByLocation: 0 })],
  })
  assert.equal(hints.length, 1)  // satu petunjuk
  assert.equal(hints[0].code, 'keywords_no_title_match')  // kode petunjuk
  assert.match(hints[0].message, /29 lowongan/)  // pesan menyebut jumlah
  assert.match(hints[0].message, /"qa"/)  // pesan menyebut kata wajib 'qa'
  assert.doesNotMatch(hints[0].message, /intern/, 'penentu jenjang tidak disebut sebagai kata wajib')  // 'intern' tidak disebut sebagai kata wajib
})

// Kasus: tanpa petunjuk bila hasil sudah cukup, tidak ada yang diambil, atau lokasi 'any' tanpa saringan.
test('buildSearchHints: tanpa petunjuk bila hasil sudah cukup atau tidak ada yang dibuang', () => {
  assert.deepEqual(buildSearchHints({ keywords: 'qa', locFilter: 'Jakarta', jobsKept: 5, stats: [stat({ droppedByLocation: 40 })] }), [])  // hasil 5 (cukup)
  assert.deepEqual(buildSearchHints({ keywords: 'qa', locFilter: 'Jakarta', jobsKept: 0, stats: [stat({ fetched: 0 })] }), [])  // tidak ada lowongan diambil
  assert.deepEqual(buildSearchHints({ keywords: 'qa', locFilter: '', jobsKept: 0, stats: [stat({ droppedByLocation: 3 })] }), [], '"any" tidak punya saringan lokasi')  // lokasi kosong ('any'): tidak ada saringan lokasi
})

// ---------------------------------------------------------------------------------------------------------------------
// Kata kunci turunan profil (UAT-003, REQ-010)
// ---------------------------------------------------------------------------------------------------------------------

// Kasus: searchableSkillName membersihkan hiasan dan potongan; kemampuan umum, bahasa, dan skill terlalu panjang dibuang (hasil kosong).
test('searchableSkillName: hiasan dan potongan dibersihkan, kemampuan umum, bahasa, dan skill terlalu panjang dibuang', () => {
  assert.equal(searchableSkillName('SQL Dasar'), 'SQL')  // 'Dasar' dibuang
  assert.equal(searchableSkillName('Python (Dasar)'), 'Python')  // tanda kurung dibuang
  assert.equal(searchableSkillName('Microsoft Excel (Chart'), 'Microsoft Excel')  // kurung terpotong dibersihkan
  assert.equal(searchableSkillName('Pivot Table)'), 'Pivot Table')  // kurung penutup liar dibuang
  assert.equal(searchableSkillName('dan CapCut'), 'CapCut')  // awalan 'dan' dibuang
  for (const x of ['Public speaking', 'team work', 'Microsoft Office', 'dan problem solving', 'Kepemimpinan & Koordinasi Tim', 'Bahasa Indonesia', 'Indonesian', 'Mandarin', 'PORTOFOLIO']) {  // daftar kemampuan umum/bahasa: hasil kosong
    assert.equal(searchableSkillName(x), '', x)  // pesan gagal = nama skill
  }
  assert.equal(searchableSkillName('perancangan ERD & normalisasi'), '', 'lebih dari dua kata')  // lebih dari dua kata: dibuang
  assert.equal(searchableSkillName('Row Level Security'), '')  // frasa panjang: dibuang
  assert.equal(searchableSkillName(42), '')  // bukan string: kosong
  assert.ok(isSearchableSkill('Figma') && isSearchableSkill('Microsoft Excel') && isSearchableSkill('Python Programming'))  // skill yang layak dicari
  assert.ok(!isSearchableSkill('Responsive Layout') && !isSearchableSkill('Visual Ethnography'))  // skill yang tidak layak dicari
})

// Kasus: kata kunci turunan profil pada profil responden nyata: jabatan dan teknologi yang bisa dicari, tanpa kata umum.
test('deriveKeywordsFromProfile pada profil responden nyata: jabatan dan teknologi yang bisa dicari, tanpa kata umum', () => {
  const derive = (id: string) => {  // fungsi bantu: ambil profil fixture dan turunkan kata kunci
    const p = fx.profiles[id]  // profil menurut id anonim
    return deriveKeywordsFromProfile({ current_title: p.current_title }, p.skills.map((name) => ({ name, proficiency_level: 3 })))  // jabatan dan skill (tingkat 3 seragam)
  }
  // Sebelumnya "Staf Admin Canva Responsive Layout Figma": "responsive" dan "layout" meloloskan lowongan desain mana saja.
  assert.equal(derive('ffc9b0'), 'Staf Admin Canva Figma HTML5')  // profil admin: Canva Figma HTML5
  // Sebelumnya "... PostgreSQL Supabase perancangan ERD & normalisasi".
  assert.equal(derive('b3121b'), 'Fullstack Developer PostgreSQL Supabase JavaScript')  // profil fullstack
  // Jabatan lima kata (nama proyek) dibuang; sebelumnya seluruh kalimat itu ikut jadi kata kunci.
  assert.equal(derive('0bce14'), 'Python Programming Ethical Hacking Security Compliance')  // jabatan lima kata (nama proyek) dibuang
  // Sebelumnya "Data Analyst Pivot Table) SQL Dasar Microsoft Excel (Chart".
  assert.equal(derive('9aedf7'), 'Data Analyst SQL Microsoft Excel Python')  // profil data analyst
  // Sebelumnya "Human Resourecs Public speaking team work Microsoft Office": "team" dan "work" ada di hampir semua deskripsi.
  assert.equal(derive('4474ba'), 'Human Resourecs CapCut')  // profil HR
})

// Kasus: tingkat kemahiran memutus seri sesama skill yang dikenal; jabatan pengalaman terbaru menggantikan jabatan panjang.
test('deriveKeywordsFromProfile: tingkat kemahiran memutus seri sesama skill yang dikenal, dan jabatan pengalaman terbaru menggantikan jabatan yang panjang', () => {
  const kw = deriveKeywordsFromProfile(  // jabatan panjang (nama proyek), skill dengan tingkat berbeda, jabatan pengalaman terbaru
    { current_title: 'Keamanan Pengembang Sistem Deteksi Phishing' },
    [
      { name: 'Excel', proficiency_level: 2 },
      { name: 'Python', proficiency_level: 5 },
      { name: 'SQL', proficiency_level: 4 },
      { name: 'Tableau', proficiency_level: 1 },
    ],
    'Data Analyst Intern',  // jabatan pengalaman terbaru dipakai
  )
  assert.equal(kw, 'Data Analyst Intern Python SQL Excel')  // jabatan dulu, lalu skill menurun menurut tingkat
})

// ---------------------------------------------------------------------------------------------------------------------
// Cakupan papan (config/job-boards.json)
// ---------------------------------------------------------------------------------------------------------------------

// Kasus: config/job-boards.json memuat papan Lever, Workable, SmartRecruiters tambahan; tanpa duplikat; muat dalam batas papan per sumber.
test('config/job-boards.json: papan Lever, Workable, dan SmartRecruiters tambahan terdaftar, tanpa duplikat, dan muat di batas papan per sumber', () => {
  for (const [platform, added] of [  // platform dan slug yang harus ada
    ['lever', ['lamudi', 'lalamove', 'ninjavan', 'nium']],
    ['workable', ['ajaib', 'fundingsocieties']],
    ['smartrecruiters', ['alodokter', 'stockbit', 'logisly']],
  ] as const) {
    const slugs = mcpRegistry.boardsFor(platform).map((b) => b.slug)  // daftar slug papan platform itu
    for (const s of added) assert.ok(slugs.includes(s), `${platform}/${s}`)  // setiap slug tambahan harus terdaftar
    assert.equal(new Set(slugs.map((s) => s.toLowerCase())).size, slugs.length, `${platform} tanpa duplikat`)  // tanpa duplikat (tidak peka huruf)
    assert.ok(slugs.length <= DEFAULT_MAX_BOARDS, `${platform} ${slugs.length} papan`)  // tidak melebihi batas papan per sumber
  }
  for (const b of mcpRegistry.boardsFor('lever').concat(mcpRegistry.boardsFor('workable'), mcpRegistry.boardsFor('smartrecruiters'))) {  // semua papan tiga platform
    assert.match(b.slug, /^[A-Za-z0-9._-]+$/)  // slug berformat aman
    assert.ok(b.name, `${b.slug} bernama`)  // setiap papan punya nama
  }
})
