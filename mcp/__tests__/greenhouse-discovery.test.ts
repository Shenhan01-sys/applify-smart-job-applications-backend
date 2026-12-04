import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { BaseMCPClient, JobPosting, MCPResponse, SearchParams } from '../shared/types.js'
import { clearBoardCache } from '../shared/board-cache.js'
import { hasTerm, keywordScore, keywordTokens, matchesKeywords, matchesTitleKeywords, normalizeText, tokenize } from '../shared/utils.js'
import { GREENHOUSE_DETAILS_PER_BOARD, GreenhouseMCPClient, normalizeGreenhouseJob } from '../greenhouse/index.js'
import { LeverMCPClient } from '../lever/index.js'
import { mcpRegistry } from '../../services/mcp-registry.js'
import { ATS_BOARD_CONCURRENCY, DEFAULT_MAX_BOARDS, aggregateJobs } from '../../services/job-aggregation.service.js'

/**
 * UAT-038: pencarian Greenhouse di /jobs mengembalikan lowongan yang kata kuncinya tidak ada di judul, dan hanya tiga papan
 * (aCommerce, Binance, Datadog) yang pernah muncul. Fixture di ./fixtures/greenhouse adalah respons NYATA boards-api.greenhouse.io
 * (diambil 2026-12-03, sumber dan tanggal ada di tiap berkas); tidak ada jaringan di tes ini.
 */

const fixture = (name: string): any => JSON.parse(readFileSync(new URL(`./fixtures/greenhouse/${name}`, import.meta.url), 'utf8'))
const boardJobs = (board: string): any[] => fixture(`${board}-jobs.json`).jobs
const titles = (jobs: Array<{ title: string }>) => jobs.map((j) => j.title.trim()) // judul nyata kadang berakhir spasi

/** Aturan lama (384c531, 1 Des 2026): satu token di judul ATAU deskripsi, dengan awalan bebas untuk token >= 4 huruf. */
const legacyMatch = (job: { title: string; description?: string }, query: string): boolean => {
  const tokens = [...new Set(tokenize(query))]
  return tokens.length === 0 || tokens.some((t) => hasTerm(normalizeText(job.title), t) || hasTerm(normalizeText(job.description), t))
}

/** Klien Greenhouse yang membaca fixture nyata alih-alih jaringan, dan mencatat semua permintaan. */
class FixtureGreenhouse extends GreenhouseMCPClient {
  calls: string[] = []
  protected async fetch(url: string): Promise<any> {
    this.calls.push(url)
    const m = url.match(/\/boards\/([^/]+)\/jobs(?:\/(\d+))?(\?.*)?$/)
    if (!m) throw new Error('HTTP 404: bukan URL papan')
    const [, board, id] = m
    try {
      return id ? fixture(`${board}-job-${id}.json`) : { jobs: boardJobs(board), meta: { total: boardJobs(board).length } }
    } catch {
      throw new Error(`HTTP 404: ${board}${id ? `/${id}` : ''} tidak ada di fixture`)
    }
  }
  get listCalls() {
    return this.calls.filter((u) => /\/jobs$/.test(u))
  }
  get detailCalls() {
    return this.calls.filter((u) => /\/jobs\/\d+$/.test(u))
  }
}

beforeEach(() => clearBoardCache())

// ---- fixture: asal-usul data ----

test('fixture Greenhouse: tiap berkas mencatat URL sumber nyata dan tanggal pengambilan', () => {
  for (const name of ['acommerce-jobs.json', 'binance-jobs.json', 'xendit-jobs.json', 'datadog-jobs.json']) {
    const f = fixture(name)
    assert.match(f._source, /^https:\/\/boards-api\.greenhouse\.io\/v1\/boards\/[a-z]+\/jobs$/, name)
    assert.equal(f._captured, '2026-12-03', name)
    assert.ok(f.jobs.length >= 18, `${name}: ${f.jobs.length} lowongan`)
    for (const j of f.jobs) assert.ok(j.id && j.title && j.absolute_url, `${name}: bidang wajib`)
  }
  const detail = fixture('acommerce-job-7068267.json')
  assert.match(detail._source, /boards\/acommerce\/jobs\/7068267$/)
  assert.ok(detail.content.length > 1000, 'deskripsi nyata utuh, bukan potongan')
})

// ---- (a) cakupan papan ----

test('config/job-boards.json: 20+ papan Greenhouse, bentuknya sah, tanpa duplikat, semuanya muat di batas papan per sumber', () => {
  const cfg = JSON.parse(readFileSync(new URL('../../config/job-boards.json', import.meta.url), 'utf8'))
  const gh: Array<{ slug: string; name: string; source: string }> = cfg.greenhouse
  assert.ok(gh.length >= 20, `hanya ${gh.length} papan`)
  assert.ok(gh.length <= DEFAULT_MAX_BOARDS, `${gh.length} papan > batas ${DEFAULT_MAX_BOARDS}: sebagian tidak akan dipindai`)
  const slugs = gh.map((b) => b.slug.toLowerCase())
  assert.equal(new Set(slugs).size, slugs.length, 'slug ganda')
  for (const b of gh) {
    assert.match(b.slug, /^[a-z0-9_-]{2,60}$/, b.slug) // aman untuk disisipkan ke URL boards-api
    assert.ok(b.name.trim().length > 0, `${b.slug}: nama kosong`)
    assert.match(b.source, /^https:\/\/(job-boards(\.eu)?\.greenhouse\.io|boards-api\.greenhouse\.io)\//, `${b.slug}: sumber`)
  }
  // Tiga papan lama dan papan Indonesia/Asia Tenggara tetap ada.
  for (const s of ['acommerce', 'binance', 'datadog', 'xendit', 'okx', 'bybit', 'agoda']) assert.ok(slugs.includes(s), s)
  // Registry membaca daftar yang sama.
  assert.deepEqual(mcpRegistry.boardsFor('greenhouse').map((b) => b.slug), gh.map((b) => b.slug))
})

test('batas papan per sumber (30) tidak lagi memotong daftar Greenhouse seperti batas lama 8', async () => {
  const fake = new FixtureGreenhouse()
  mcpRegistry.register('greenhouse', fake)
  const r = await aggregateJobs({ keywords: 'Software Engineer', location: 'any', platforms: ['greenhouse'] })
  const stat = r.stats[0]
  assert.equal(stat.boards.length, mcpRegistry.boardsFor('greenhouse').length)
  assert.ok(stat.boards.length > 8)
  assert.ok(fake.listCalls.length > 8, 'lebih dari delapan papan benar-benar diminta')
})

// ---- (b) kata kunci harus cocok ----

test('data nyata aCommerce: aturan lama meloloskan lowongan non-teknik, aturan baru tidak', () => {
  const nonTech = [
    { file: 'acommerce-job-7068267.json', query: 'Software Engineer' }, // Category Manager
    { file: 'acommerce-job-7569922.json', query: 'Developer' }, // Graphic Designer (6 Months Contract)
    { file: 'binance-job-5002599101.json', query: 'Intern' }, // Binance Accelerator Program - Affiliate BD
  ]
  for (const { file, query } of nonTech) {
    const d = fixture(file)
    const job = normalizeGreenhouseJob(d, 'x')!
    assert.ok(job.description.length > 500, `${file}: deskripsi terbaca`)
    assert.ok(legacyMatch(job, query), `${job.title} + "${query}": harus meniru bug lama`)
    assert.ok(!matchesKeywords(job, query), `${job.title} + "${query}": tidak boleh lolos`)
    assert.ok(!matchesKeywords(job, query, 'title'), `${job.title}: mode title`)
  }
  const swe = normalizeGreenhouseJob(fixture('acommerce-job-7869685.json'), 'acommerce')!
  assert.equal(swe.title, 'Software Engineer (Full stack)')
  for (const q of ['Software Engineer', 'Developer', 'Engineer', 'Software Developer']) assert.ok(matchesKeywords(swe, q), q)
  assert.ok(!matchesKeywords(swe, 'Backend'), 'Full stack bukan Backend')
})

test('daftar nyata aCommerce: "Software Engineer" hanya dua judul teknik, "Intern" hanya dua magang, "Backend" tidak ada', () => {
  const jobs = boardJobs('acommerce')
  const pick = (q: string) => titles(jobs.filter((j) => matchesTitleKeywords(j.title, q))).sort()
  assert.deepEqual(pick('Software Engineer'), ['Senior Software Engineer', 'Software Engineer (Full stack)'])
  assert.deepEqual(pick('Intern'), ['Intern - Channel & Partner Operations', 'Intern - Live Streaming (Content & Creative)'])
  assert.deepEqual(pick('Developer'), ['Senior Software Engineer', 'Software Engineer (Full stack)'])
  assert.deepEqual(pick('AI Engineer'), ['AI Solutions Engineer'])
  assert.deepEqual(pick('Backend'), [])
  // Pengamatan 3 Des: lowongan ini lolos pada "Software Engineer" lewat deskripsi. Judulnya tidak memuat kata kunci.
  for (const t of ['Category Manager', 'Key Account Manager', 'aCommerceTheNextGen [2027]', 'Graphic Designer (6 Months Contract)']) {
    for (const q of ['Software Engineer', 'Intern', 'Developer', 'AI Engineer']) assert.ok(!pick(q).includes(t), `${t} / ${q}`)
  }
})

test('daftar nyata Binance dan Datadog: kata kunci menentukan judul, bukan deskripsi', () => {
  const bn = boardJobs('binance')
  const kept = (q: string) => bn.filter((j) => matchesTitleKeywords(j.title, q))
  const ai = kept('AI Engineer')
  assert.ok(ai.length >= 5 && ai.some((j) => j.title === 'AI Security Engineer (APAC Remote)'))
  for (const j of ai) {
    assert.match(j.title, /\bAI\b/i, j.title)
    assert.match(j.title, /engineer|developer|programmer/i, j.title)
  }
  assert.ok(!titles(ai).some((t) => /KYC|Product Manager/i.test(t)), 'KYC Analyst dan Product Manager tidak ikut')
  assert.ok(kept('Backend').length >= 5 && kept('Backend').every((j) => /back-?end/i.test(j.title)))
  assert.equal(kept('Intern').length, 0, 'tidak ada judul Binance yang memuat "intern"; Accelerator Program bukan hasil')

  const dd = boardJobs('datadog')
  const ddKept = (q: string) => titles(dd.filter((j) => matchesTitleKeywords(j.title, q)))
  assert.ok(ddKept('Intern').includes('Software Engineering Intern'))
  assert.ok(ddKept('Software Engineer Intern').includes('Software Engineering Intern'), '"Engineer" ~ "Engineering"')
  assert.ok(!ddKept('AI Engineer').some((t) => /Account Executive/i.test(t)), 'Strategic Account Executive tidak boleh lolos')
  assert.ok(ddKept('Intern').every((t) => /\bintern(s|ship)?\b/i.test(t)), 'tidak ada "international"/"internal"')
})

test('matchesKeywords mode title: aturan token dan sinonim', () => {
  const m = (title: string, q: string, description = '') => matchesKeywords({ title, description }, q)
  // Judul harus memuat semua token (sampai 3 token); deskripsi saja tidak cukup.
  assert.ok(m('Software Engineering Intern', 'Software Engineer'))
  assert.ok(m('Senior Software Engineer, Payments', 'Software Engineer'))
  assert.ok(m('Software Developer', 'Software Engineer'), 'developer ~ engineer')
  assert.ok(!m('Software Account Executive', 'Software Engineer', 'Work with engineers and software teams'))
  assert.ok(!m('Key Account Manager', 'Software Engineer', 'software engineer engineering software'))
  // Awalan bebas dihentikan: intern != international/internal/internet.
  assert.ok(m('Marketing Intern', 'Intern'))
  assert.ok(m('Internship Program', 'Intern'))
  assert.ok(m('Summer Interns', 'Intern'))
  assert.ok(m('Magang Data Analyst', 'Intern'))
  assert.ok(!m('International Sales Manager', 'Intern', 'Join our internal intern-friendly team'))
  assert.ok(!m('Internal Tools Engineer', 'Intern'))
  // Penulisan majemuk dan singkatan.
  assert.ok(m('Back-end Engineer', 'Backend'))
  assert.ok(m('Back End Developer', 'Backend Engineer'))
  assert.ok(m('Full Stack Engineer', 'fullstack'))
  assert.ok(m('Quality Assurance Intern', 'QA intern'))
  assert.ok(m('QA Engineer', 'QA'))
  // Developer mencakup Software Engineer, tetapi bukan semua "Engineer".
  assert.ok(m('Software Engineer', 'Developer'))
  assert.ok(!m('Commercial Sales Engineer', 'Developer'))
  // Tanpa sinonim AI ~ Machine Learning (kelompok terpisah di job-ranking).
  assert.ok(m('Applied AI Engineer', 'AI Engineer'))
  assert.ok(!m('Machine Learning Engineer', 'AI Engineer'))
  // Kueri kosong atau hanya stopword selalu lolos.
  assert.ok(m('Apa saja', ''))
  assert.ok(m('Apa saja', 'the of and'))
})

test('matchesKeywords: kueri lebih dari 3 token butuh satu token di judul dan setengah token di judul atau deskripsi', () => {
  const q = 'Data Analyst SQL Python Tableau' // 5 token -> butuh 3
  assert.ok(matchesKeywords({ title: 'Senior Data Analyst', description: 'SQL dan Tableau' }, q))
  assert.ok(!matchesKeywords({ title: 'Senior Data Analyst', description: '' }, q), 'hanya 2 dari 5')
  assert.ok(!matchesKeywords({ title: 'Receptionist', description: 'SQL Python Tableau Data Analyst' }, q), 'tanpa token di judul')
  assert.equal(keywordTokens('Back-end Engineer').join(','), 'backend,engineer')
})

test('keywordScore memakai pencocokan yang sama dengan saringan (tanpa awalan bebas)', () => {
  const k = keywordScore({ title: 'International Sales Manager', description: 'internal international' }, 'Intern')
  assert.deepEqual(k, { score: 0, matched: 0, total: 1, all: false })
  assert.equal(keywordScore({ title: 'Software Engineering Intern' }, 'Software Engineer Intern').all, true)
})

test("matchesKeywords mode relevance: kueri turunan profil tetap lolos lewat satu token (perilaku 1 Des dipertahankan)", () => {
  const job = { title: 'Backend Developer', description: 'Kami memakai SQL' }
  assert.ok(!matchesKeywords(job, 'Data Analyst SQL Python Tableau'))
  assert.ok(matchesKeywords(job, 'Data Analyst SQL Python Tableau', 'relevance'))
  // Prasaring judul Greenhouse butuh minimal satu token di judul pada kedua mode.
  assert.ok(matchesTitleKeywords('Backend Developer', 'Data Analyst SQL Python Tableau', 'relevance') === false)
  assert.ok(matchesTitleKeywords('Data Entry', 'Data Analyst SQL Python Tableau', 'relevance'))
})

// ---- klien Greenhouse: dua tahap, tanpa content=true ----

test('Greenhouse searchJobs: satu daftar ringan, deskripsi hanya untuk kandidat, tidak pernah ?content=true', async () => {
  const gh = new FixtureGreenhouse()
  const res = await gh.searchJobs({ company: 'acommerce', keywords: 'Software Engineer', location: '' })
  assert.equal(res.success, true)
  const jobs = res.data.jobs as JobPosting[]
  assert.deepEqual(titles(jobs).sort(), ['Senior Software Engineer', 'Software Engineer (Full stack)'])
  assert.equal(gh.listCalls.length, 1)
  assert.equal(gh.detailCalls.length, 2, 'detail hanya untuk dua kandidat, bukan 84 lowongan')
  assert.ok(gh.calls.every((u) => !/content=true/.test(u)))
  assert.equal(res.data.totalOnBoard, 84)

  const full = jobs.find((j) => j.id === '7869685')!
  assert.ok(full.description.length > 500, 'deskripsi dari detail nyata')
  assert.equal(full.company, 'aCommerce', 'nama perusahaan dari company_name API')
  assert.equal(full.platform, 'greenhouse')
  assert.equal(full.board, 'acommerce')
  assert.equal(full.apply_url, 'https://job-boards.greenhouse.io/acommerce/jobs/7869685')

  // Detail 6127899 tidak ada di fixture (404): lowongan tetap dikembalikan dari daftar, tanpa deskripsi.
  const noDetail = jobs.find((j) => j.id === '6127899')!
  assert.equal(noDetail.title, 'Senior Software Engineer')
  assert.equal(noDetail.description, '')
})

test('Greenhouse searchJobs: tanpa hasil adalah sukses kosong yang hanya memakai satu permintaan', async () => {
  const gh = new FixtureGreenhouse()
  const res = await gh.searchJobs({ company: 'acommerce', keywords: 'Backend', location: '' })
  assert.deepEqual(res, { success: true, data: { jobs: [], total: 0, totalOnBoard: 84, droppedByLocation: 0, droppedLocationSamples: [] } })
  assert.equal(gh.calls.length, 1, 'tidak ada permintaan detail')
})

test('Greenhouse searchJobs: filter lokasi dijalankan sebelum mengunduh detail', async () => {
  const gh = new FixtureGreenhouse()
  const none = await gh.searchJobs({ company: 'acommerce', keywords: 'Intern', location: 'Singapore' })
  assert.equal(none.data.jobs.length, 0)
  assert.equal(gh.detailCalls.length, 0)
  // REQ-071: dua magang cocok kata kunci tetapi di luar lokasi dilaporkan, supaya pencarian kosong bisa dijelaskan (buildSearchHints).
  assert.equal(none.data.droppedByLocation, 2)
  assert.ok(none.data.droppedLocationSamples.length > 0)
  const jkt = await gh.searchJobs({ company: 'acommerce', keywords: 'Intern', location: 'Indonesia' })
  assert.deepEqual(titles(jkt.data.jobs).sort(), ['Intern - Channel & Partner Operations', 'Intern - Live Streaming (Content & Creative)'])
  assert.ok(jkt.data.jobs.every((j: JobPosting) => j.job_type === 'internship'))
})

test('Greenhouse searchJobs: kandidat per papan dibatasi, dan daftar papan di-cache', async () => {
  const gh = new FixtureGreenhouse()
  const res = await gh.searchJobs({ company: 'binance', keywords: 'Engineer', location: '' })
  assert.equal(res.success, true)
  assert.ok(res.data.jobs.length <= GREENHOUSE_DETAILS_PER_BOARD)
  assert.equal(gh.detailCalls.length, GREENHOUSE_DETAILS_PER_BOARD)
  await gh.searchJobs({ company: 'binance', keywords: 'Engineer', location: '' })
  assert.equal(gh.listCalls.length, 1, 'daftar papan dibaca dari cache pada pencarian kedua')
})

test('Greenhouse searchJobs: papan yang gagal dilaporkan sebagai galat, bukan hasil kosong', async () => {
  const gh = new FixtureGreenhouse()
  const res = await gh.searchJobs({ company: 'tidak-ada', keywords: 'Engineer' })
  assert.equal(res.success, false)
  assert.match(res.error!, /^greenhouse\(tidak-ada\): HTTP 404/)
})

// ---- agregasi ----

test('aggregateJobs (Greenhouse): hanya lowongan yang judulnya cocok; mode relevance melebar; tanpa hasil = total 0', async () => {
  mcpRegistry.register('greenhouse', new FixtureGreenhouse())
  const run = (keywords: string, extra: Record<string, unknown> = {}) =>
    aggregateJobs({ keywords, location: 'any', platforms: ['greenhouse'], companies: { greenhouse: ['acommerce', 'binance', 'datadog', 'xendit'] }, ...extra })

  const swe = await run('Software Engineer')
  assert.ok(swe.total >= 4, `hanya ${swe.total}`)
  for (const j of swe.jobs) {
    assert.match(j.title, /software/i, j.title)
    assert.match(j.title, /engineer|developer/i, j.title)
    assert.equal(j.keyword_all_matched, true)
  }
  assert.ok(swe.jobs.some((j) => j.board === 'acommerce') && swe.jobs.some((j) => j.board === 'datadog') && swe.jobs.some((j) => j.board === 'binance'))

  const intern = await run('Intern', { location: 'Indonesia' })
  assert.deepEqual(titles(intern.jobs).sort(), ['Intern - Channel & Partner Operations', 'Intern - Live Streaming (Content & Creative)'])

  const rel = await run('Software Engineer', { keywordMode: 'relevance' })
  assert.ok(rel.total > swe.total, 'relevance (kueri profil) lebih lebar: cukup satu token di judul')
  assert.ok(rel.jobs.every((j) => /software|engineer|developer/i.test(j.title)))

  const none = await run('Backend', { companies: { greenhouse: ['acommerce', 'xendit'] } })
  assert.equal(none.total, 0)
  assert.deepEqual(none.jobs, [])
  assert.deepEqual(none.stats[0].errors, [], 'tidak ada hasil bukan galat')
})

class SlowAts extends BaseMCPClient {
  name = 'slowats'
  baseUrl = 'https://slow.ats'
  displayName = 'Slow ATS'
  kind = 'ats' as const
  requiresCompany = true
  started: string[] = []
  async searchJobs(p: SearchParams): Promise<MCPResponse> {
    this.started.push(p.company!)
    await new Promise((r) => setTimeout(r, 40))
    return { success: true, data: { jobs: [] } }
  }
  async getJobDetails(): Promise<MCPResponse> {
    return { success: false, error: 'n/a' }
  }
}

test('aggregateJobs: papan yang belum mulai sesudah batas waktu sumber dilewati dan dicatat', async () => {
  const slow = new SlowAts()
  mcpRegistry.register('slowats', slow)
  const boards = Array.from({ length: ATS_BOARD_CONCURRENCY * 2 }, (_, i) => `b${i}`)
  const r = await aggregateJobs({ keywords: 'x', location: 'any', platforms: ['slowats'], companies: { slowats: boards }, sourceDeadlineMs: 10 })
  assert.equal(slow.started.length, ATS_BOARD_CONCURRENCY, 'gelombang pertama jalan, gelombang kedua dilewati')
  const errors = r.stats[0].errors
  assert.equal(errors.length, ATS_BOARD_CONCURRENCY)
  assert.ok(errors.every((e) => /dilewati, batas waktu pemindaian/.test(e)))
})

// ---- penyebab bersama: klien ATS lain memakai saringan yang sama ----

test('Lever (klien ATS lain): deskripsi nyata aCommerce tidak lagi meloloskan "Software Engineer", mode relevance tetap bisa', async () => {
  const real = normalizeGreenhouseJob(fixture('acommerce-job-7068267.json'), 'acommerce')! // Category Manager
  assert.ok(legacyMatch(real, 'Software Engineer'))
  class FakeLever extends LeverMCPClient {
    protected async fetch(): Promise<any> {
      // Amplop Lever sintetis; judul dan deskripsi dari lowongan Greenhouse nyata di atas.
      return [{ id: 'abc', text: real.title, categories: { location: 'Jakarta' }, descriptionPlain: real.description, hostedUrl: 'https://jobs.lever.co/x/abc', applyUrl: 'https://jobs.lever.co/x/abc/apply', createdAt: 1790000000000 }]
    }
  }
  const lever = new FakeLever()
  assert.equal((await lever.searchJobs({ company: 'x', keywords: 'Software Engineer' })).data.jobs.length, 0)
  clearBoardCache()
  assert.equal((await lever.searchJobs({ company: 'x', keywords: 'Software Engineer', keywordMode: 'relevance' })).data.jobs.length, 1)
})
