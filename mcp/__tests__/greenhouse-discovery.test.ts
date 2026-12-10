// FILE TES: mcp/__tests__/greenhouse-discovery.test.ts. Menguji klien Greenhouse (mcp/greenhouse/index.ts), aturan pencocokan kata kunci (mcp/shared/utils.ts)
// dan agregator (services/job-aggregation.service.ts). Jenis: tes unit/integrasi tanpa jaringan; respons Greenhouse dipalsukan dengan fixture JSON asli
// di ./fixtures/greenhouse (tidak diubah). Cara menjalankan: `npx tsx --test mcp/__tests__/greenhouse-discovery.test.ts`.
// Bug yang dicegah: pencarian "Software Engineer" meloloskan lowongan non-teknik (mis. Category Manager) hanya karena deskripsinya menyebut kata itu,
// dan hanya tiga papan perusahaan yang pernah muncul di hasil.
import { test, beforeEach } from 'node:test'  // test/beforeEach dari node:test (lihat aggregation.test.ts untuk penjelasan konsep)
import assert from 'node:assert/strict'  // assert strict
import { readFileSync } from 'node:fs'  // baca fixture dari disk
import { BaseMCPClient, JobPosting, MCPResponse, SearchParams } from '../shared/types.js'  // kelas dasar klien dan tipe data lowongan/respons/parameter
import { clearBoardCache } from '../shared/board-cache.js'  // pengosong cache papan
import { hasTerm, keywordScore, keywordTokens, matchesKeywords, matchesTitleKeywords, normalizeText, tokenize } from '../shared/utils.js'  // fungsi pencocok kata kunci yang diuji (token, sinonim, skor, judul)
import { GREENHOUSE_DETAILS_PER_BOARD, GreenhouseMCPClient, normalizeGreenhouseJob } from '../greenhouse/index.js'  // klien Greenhouse, batas detail per papan, dan normalisasi lowongan
import { LeverMCPClient } from '../lever/index.js'  // klien Lever, dipakai untuk membuktikan saringan yang sama berlaku di ATS lain
import { mcpRegistry } from '../../services/mcp-registry.js'  // registry sumber lowongan
import { ATS_BOARD_CONCURRENCY, DEFAULT_MAX_BOARDS, aggregateJobs } from '../../services/job-aggregation.service.js'  // batas konkurensi papan, batas jumlah papan, dan agregator

/**
 * UAT-038: pencarian Greenhouse di /jobs mengembalikan lowongan yang kata kuncinya tidak ada di judul, dan hanya tiga papan
 * (aCommerce, Binance, Datadog) yang pernah muncul. Fixture di ./fixtures/greenhouse adalah respons NYATA boards-api.greenhouse.io
 * (diambil 2026-12-03, sumber dan tanggal ada di tiap berkas); tidak ada jaringan di tes ini.
 */

// Pembaca fixture: baca satu berkas JSON dari ./fixtures/greenhouse.
const fixture = (name: string): any => JSON.parse(readFileSync(new URL(`./fixtures/greenhouse/${name}`, import.meta.url), 'utf8'))
const boardJobs = (board: string): any[] => fixture(`${board}-jobs.json`).jobs  // daftar lowongan satu papan
const titles = (jobs: Array<{ title: string }>) => jobs.map((j) => j.title.trim()) // judul nyata kadang berakhir spasi

// Aturan lama sebagai pembanding: meloloskan lowongan bila SATU token ada di judul atau deskripsi. Dipakai untuk membuktikan bug lama masih terjadi di aturan itu.
/** Aturan lama (384c531, 1 Des 2026): satu token di judul ATAU deskripsi, dengan awalan bebas untuk token >= 4 huruf. */
const legacyMatch = (job: { title: string; description?: string }, query: string): boolean => {
  const tokens = [...new Set(tokenize(query))]  // token unik dari kueri
  return tokens.length === 0 || tokens.some((t) => hasTerm(normalizeText(job.title), t) || hasTerm(normalizeText(job.description), t))  // kosong = lolos; atau ada token yang cocok di judul/deskripsi
}

// Klien Greenhouse palsu: membaca fixture, bukan jaringan, dan mencatat semua URL yang diminta.
/** Klien Greenhouse yang membaca fixture nyata alih-alih jaringan, dan mencatat semua permintaan. */
class FixtureGreenhouse extends GreenhouseMCPClient {
  calls: string[] = []  // catatan URL permintaan
  protected async fetch(url: string): Promise<any> {  // override fetch jaringan
    this.calls.push(url)  // catat URL
    const m = url.match(/\/boards\/([^/]+)\/jobs(?:\/(\d+))?(\?.*)?$/)  // pola URL daftar (/boards/<papan>/jobs) atau detail (/jobs/<id>)
    if (!m) throw new Error('HTTP 404: bukan URL papan')  // bukan URL papan: 404
    const [, board, id] = m  // ambil papan dan id
    try {  // coba baca fixture
      return id ? fixture(`${board}-job-${id}.json`) : { jobs: boardJobs(board), meta: { total: boardJobs(board).length } }  // id ada: detail satu lowongan; tanpa id: daftar papan
    } catch {  // berkas fixture tidak ada: meniru HTTP 404
      throw new Error(`HTTP 404: ${board}${id ? `/${id}` : ''} tidak ada di fixture`)  // pesan 404 menyebut papan/id
    }
  }
  // Pembantu: hitung hanya permintaan daftar (URL berakhir /jobs).
  get listCalls() {
    return this.calls.filter((u) => /\/jobs$/.test(u))
  }
  // Pembantu: hitung hanya permintaan detail (URL /jobs/<angka>).
  get detailCalls() {
    return this.calls.filter((u) => /\/jobs\/\d+$/.test(u))
  }
}

// Sebelum setiap tes: kosongkan cache papan.
beforeEach(() => clearBoardCache())

// ---- fixture: asal-usul data ----

// TES: fixture mencatat asal-usulnya (URL sumber nyata dan tanggal ambil).
test('fixture Greenhouse: tiap berkas mencatat URL sumber nyata dan tanggal pengambilan', () => {
  for (const name of ['acommerce-jobs.json', 'binance-jobs.json', 'xendit-jobs.json', 'datadog-jobs.json']) {
    const f = fixture(name)  // baca fixture
    assert.match(f._source, /^https:\/\/boards-api\.greenhouse\.io\/v1\/boards\/[a-z]+\/jobs$/, name)  // URL sumber sesuai pola boards-api
    assert.equal(f._captured, '2026-12-03', name)  // tanggal ambil tercatat
    assert.ok(f.jobs.length >= 18, `${name}: ${f.jobs.length} lowongan`)  // minimal 18 lowongan
    for (const j of f.jobs) assert.ok(j.id && j.title && j.absolute_url, `${name}: bidang wajib`)  // setiap lowongan punya id, judul, URL
  }
  const detail = fixture('acommerce-job-7068267.json')  // fixture detail satu lowongan
  assert.match(detail._source, /boards\/acommerce\/jobs\/7068267$/)  // URL sumber detail benar
  assert.ok(detail.content.length > 1000, 'deskripsi nyata utuh, bukan potongan')  // deskripsi lengkap, bukan potongan
})

// ---- (a) cakupan papan ----

// TES: config/job-boards.json punya 20+ papan Greenhouse yang sah, tanpa duplikat, semuanya muat dalam batas per sumber.
test('config/job-boards.json: 20+ papan Greenhouse, bentuknya sah, tanpa duplikat, semuanya muat di batas papan per sumber', () => {
  const cfg = JSON.parse(readFileSync(new URL('../../config/job-boards.json', import.meta.url), 'utf8'))  // baca config papan
  const gh: Array<{ slug: string; name: string; source: string }> = cfg.greenhouse  // ambil daftar Greenhouse
  assert.ok(gh.length >= 20, `hanya ${gh.length} papan`)  // minimal 20 papan
  assert.ok(gh.length <= DEFAULT_MAX_BOARDS, `${gh.length} papan > batas ${DEFAULT_MAX_BOARDS}: sebagian tidak akan dipindai`)  // tidak melebihi batas papan yang dipindai
  const slugs = gh.map((b) => b.slug.toLowerCase())  // slug huruf kecil
  assert.equal(new Set(slugs).size, slugs.length, 'slug ganda')  // tidak ada slug ganda
  for (const b of gh) {
    assert.match(b.slug, /^[a-z0-9_-]{2,60}$/, b.slug) // aman untuk disisipkan ke URL boards-api
    assert.ok(b.name.trim().length > 0, `${b.slug}: nama kosong`)  // nama tidak kosong
    assert.match(b.source, /^https:\/\/(job-boards(\.eu)?\.greenhouse\.io|boards-api\.greenhouse\.io)\//, `${b.slug}: sumber`)  // sumber berasal dari domain Greenhouse resmi
  }
  // Tiga papan lama dan papan Indonesia/Asia Tenggara tetap ada.
  for (const s of ['acommerce', 'binance', 'datadog', 'xendit', 'okx', 'bybit', 'agoda']) assert.ok(slugs.includes(s), s)  // tujuh papan wajib (lama dan Asia Tenggara) ada
  // Registry membaca daftar yang sama.
  assert.deepEqual(mcpRegistry.boardsFor('greenhouse').map((b) => b.slug), gh.map((b) => b.slug))  // registry membaca daftar yang sama dengan config
})

// TES: batas papan per sumber (30) tidak memotong daftar Greenhouse seperti batas lama (8).
test('batas papan per sumber (30) tidak lagi memotong daftar Greenhouse seperti batas lama 8', async () => {
  const fake = new FixtureGreenhouse()  // klien palsu
  mcpRegistry.register('greenhouse', fake)  // pasang ke registry
  const r = await aggregateJobs({ keywords: 'Software Engineer', location: 'any', platforms: ['greenhouse'] })  // jalankan agregasi tanpa daftar papan eksplisit
  const stat = r.stats[0]  // statistik sumber pertama
  assert.equal(stat.boards.length, mcpRegistry.boardsFor('greenhouse').length)  // semua papan config dipindai
  assert.ok(stat.boards.length > 8)  // lebih dari delapan papan
  assert.ok(fake.listCalls.length > 8, 'lebih dari delapan papan benar-benar diminta')  // lebih dari delapan permintaan daftar benar-benar terkirim
})

// ---- (b) kata kunci harus cocok ----

// TES: data nyata aCommerce: aturan lama meloloskan lowongan non-teknik, aturan baru tidak.
test('data nyata aCommerce: aturan lama meloloskan lowongan non-teknik, aturan baru tidak', () => {
  // Tiga lowongan nyata non-teknik dengan kueri yang dulu salah meloloskannya.
  const nonTech = [
    { file: 'acommerce-job-7068267.json', query: 'Software Engineer' }, // Category Manager
    { file: 'acommerce-job-7569922.json', query: 'Developer' }, // Graphic Designer (6 Months Contract)
    { file: 'binance-job-5002599101.json', query: 'Intern' }, // Binance Accelerator Program - Affiliate BD
  ]
  for (const { file, query } of nonTech) {  // ulangi untuk tiap lowongan
    const d = fixture(file)  // baca detail fixture
    const job = normalizeGreenhouseJob(d, 'x')!  // normalisasi ke JobPosting
    assert.ok(job.description.length > 500, `${file}: deskripsi terbaca`)  // deskripsi terbaca
    assert.ok(legacyMatch(job, query), `${job.title} + "${query}": harus meniru bug lama`)  // aturan lama memang meloloskan (membuktikan bug lama)
    assert.ok(!matchesKeywords(job, query), `${job.title} + "${query}": tidak boleh lolos`)  // aturan baru menolak
    assert.ok(!matchesKeywords(job, query, 'title'), `${job.title}: mode title`)  // mode title juga menolak
  }
  const swe = normalizeGreenhouseJob(fixture('acommerce-job-7869685.json'), 'acommerce')!  // lowongan teknik asli
  assert.equal(swe.title, 'Software Engineer (Full stack)')  // judul sesuai fixture
  for (const q of ['Software Engineer', 'Developer', 'Engineer', 'Software Developer']) assert.ok(matchesKeywords(swe, q), q)  // keempat kueri meloloskan lowongan teknik
  assert.ok(!matchesKeywords(swe, 'Backend'), 'Full stack bukan Backend')  // "Full stack" bukan "Backend"
})

// TES: daftar nyata aCommerce: kata kunci hanya meloloskan judul yang benar-benar memuatnya.
test('daftar nyata aCommerce: "Software Engineer" hanya dua judul teknik, "Intern" hanya dua magang, "Backend" tidak ada', () => {
  const jobs = boardJobs('acommerce')  // lowongan papan aCommerce
  const pick = (q: string) => titles(jobs.filter((j) => matchesTitleKeywords(j.title, q))).sort()  // pembantu: judul yang lolos untuk kueri tertentu, diurutkan
  assert.deepEqual(pick('Software Engineer'), ['Senior Software Engineer', 'Software Engineer (Full stack)'])  // "Software Engineer": dua judul teknik
  assert.deepEqual(pick('Intern'), ['Intern - Channel & Partner Operations', 'Intern - Live Streaming (Content & Creative)'])  // "Intern": dua magang
  assert.deepEqual(pick('Developer'), ['Senior Software Engineer', 'Software Engineer (Full stack)'])  // "Developer" sepadan dengan "Software Engineer"
  assert.deepEqual(pick('AI Engineer'), ['AI Solutions Engineer'])  // "AI Engineer": satu judul
  assert.deepEqual(pick('Backend'), [])  // "Backend": tidak ada
  // Pengamatan 3 Des: lowongan ini lolos pada "Software Engineer" lewat deskripsi. Judulnya tidak memuat kata kunci.
  for (const t of ['Category Manager', 'Key Account Manager', 'aCommerceTheNextGen [2027]', 'Graphic Designer (6 Months Contract)']) {  // judul non-teknik tidak boleh lolos pada kueri teknik
    for (const q of ['Software Engineer', 'Intern', 'Developer', 'AI Engineer']) assert.ok(!pick(q).includes(t), `${t} / ${q}`)  // tidak boleh ada judul non-teknik di hasil
  }
})

// TES: daftar nyata Binance dan Datadog: kata kunci menentukan judul, bukan deskripsi.
test('daftar nyata Binance dan Datadog: kata kunci menentukan judul, bukan deskripsi', () => {
  const bn = boardJobs('binance')  // lowongan Binance
  const kept = (q: string) => bn.filter((j) => matchesTitleKeywords(j.title, q))  // pembantu: lowongan lolos untuk kueri
  const ai = kept('AI Engineer')  // kueri "AI Engineer"
  assert.ok(ai.length >= 5 && ai.some((j) => j.title === 'AI Security Engineer (APAC Remote)'))  // minimal lima hasil dan judul khas ada
  for (const j of ai) {  // tiap hasil:
    assert.match(j.title, /\bAI\b/i, j.title)  // memuat kata AI
    assert.match(j.title, /engineer|developer|programmer/i, j.title)  // memuat engineer/developer/programmer
  }
  assert.ok(!titles(ai).some((t) => /KYC|Product Manager/i.test(t)), 'KYC Analyst dan Product Manager tidak ikut')  // judul non-teknik tidak ikut
  assert.ok(kept('Backend').length >= 5 && kept('Backend').every((j) => /back-?end/i.test(j.title)))  // "Backend" minimal lima dan semuanya berjudul back-end
  assert.equal(kept('Intern').length, 0, 'tidak ada judul Binance yang memuat "intern"; Accelerator Program bukan hasil')  // tidak ada judul Binance memuat "intern"

  const dd = boardJobs('datadog')  // lowongan Datadog
  const ddKept = (q: string) => titles(dd.filter((j) => matchesTitleKeywords(j.title, q)))  // pembantu judul lolos
  assert.ok(ddKept('Intern').includes('Software Engineering Intern'))  // "Intern" memuat Software Engineering Intern
  assert.ok(ddKept('Software Engineer Intern').includes('Software Engineering Intern'), '"Engineer" ~ "Engineering"')  // "Engineer" dan "Engineering" dianggap sama
  assert.ok(!ddKept('AI Engineer').some((t) => /Account Executive/i.test(t)), 'Strategic Account Executive tidak boleh lolos')  // Account Executive tidak boleh lolos
  assert.ok(ddKept('Intern').every((t) => /\bintern(s|ship)?\b/i.test(t)), 'tidak ada "international"/"internal"')  // tidak ada "international"/"internal" yang lolos sebagai "intern"
})

// TES: aturan token dan sinonim pada mode title (judul harus memuat semua token, maksimal 3 token).
test('matchesKeywords mode title: aturan token dan sinonim', () => {
  const m = (title: string, q: string, description = '') => matchesKeywords({ title, description }, q)  // pembantu: cocokkan judul dengan kueri
  // Judul harus memuat semua token (sampai 3 token); deskripsi saja tidak cukup.
  assert.ok(m('Software Engineering Intern', 'Software Engineer'))  // "Engineering" cocok dengan "Engineer"
  assert.ok(m('Senior Software Engineer, Payments', 'Software Engineer'))  // judul lebih panjang tetap cocok
  assert.ok(m('Software Developer', 'Software Engineer'), 'developer ~ engineer')  // developer ~ engineer
  assert.ok(!m('Software Account Executive', 'Software Engineer', 'Work with engineers and software teams'))  // deskripsi saja tidak cukup
  assert.ok(!m('Key Account Manager', 'Software Engineer', 'software engineer engineering software'))  // pengulangan di deskripsi tidak menolong
  // Awalan bebas dihentikan: intern != international/internal/internet.
  assert.ok(m('Marketing Intern', 'Intern'))  // "Intern" cocok judul biasa
  assert.ok(m('Internship Program', 'Intern'))  // "Internship"
  assert.ok(m('Summer Interns', 'Intern'))  // jamak "Interns"
  assert.ok(m('Magang Data Analyst', 'Intern'))  // padanan bahasa Indonesia "Magang"
  assert.ok(!m('International Sales Manager', 'Intern', 'Join our internal intern-friendly team'))  // "International" bukan intern
  assert.ok(!m('Internal Tools Engineer', 'Intern'))  // "Internal" bukan intern
  // Penulisan majemuk dan singkatan.
  assert.ok(m('Back-end Engineer', 'Backend'))  // "Back-end" = "Backend"
  assert.ok(m('Back End Developer', 'Backend Engineer'))  // "Back End" juga
  assert.ok(m('Full Stack Engineer', 'fullstack'))  // "Full Stack" = "fullstack"
  assert.ok(m('Quality Assurance Intern', 'QA intern'))  // "Quality Assurance" = "QA"
  assert.ok(m('QA Engineer', 'QA'))  // "QA Engineer" untuk "QA"
  // Developer mencakup Software Engineer, tetapi bukan semua "Engineer".
  assert.ok(m('Software Engineer', 'Developer'))  // "Developer" mencakup "Software Engineer"
  assert.ok(!m('Commercial Sales Engineer', 'Developer'))  // tetapi bukan semua "Engineer"
  // Tanpa sinonim AI ~ Machine Learning (kelompok terpisah di job-ranking).
  assert.ok(m('Applied AI Engineer', 'AI Engineer'))  // AI cocok dengan AI
  assert.ok(!m('Machine Learning Engineer', 'AI Engineer'))  // AI tidak disamakan dengan Machine Learning
  // Kueri kosong atau hanya stopword selalu lolos.
  assert.ok(m('Apa saja', ''))  // kueri kosong selalu lolos
  assert.ok(m('Apa saja', 'the of and'))  // hanya stopword juga lolos
})

// TES: kueri lebih dari 3 token butuh satu token di judul dan setengah token di judul atau deskripsi.
test('matchesKeywords: kueri lebih dari 3 token butuh satu token di judul dan setengah token di judul atau deskripsi', () => {
  const q = 'Data Analyst SQL Python Tableau' // 5 token -> butuh 3
  assert.ok(matchesKeywords({ title: 'Senior Data Analyst', description: 'SQL dan Tableau' }, q))  // judul + deskripsi memenuhi 3 token
  assert.ok(!matchesKeywords({ title: 'Senior Data Analyst', description: '' }, q), 'hanya 2 dari 5')  // hanya 2 token cocok: ditolak
  assert.ok(!matchesKeywords({ title: 'Receptionist', description: 'SQL Python Tableau Data Analyst' }, q), 'tanpa token di judul')  // tanpa token di judul: ditolak
  assert.equal(keywordTokens('Back-end Engineer').join(','), 'backend,engineer')  // pembentukan token: "Back-end" jadi "backend"
})

// TES: keywordScore memakai pencocokan yang sama dengan saringan.
test('keywordScore memakai pencocokan yang sama dengan saringan (tanpa awalan bebas)', () => {
  const k = keywordScore({ title: 'International Sales Manager', description: 'internal international' }, 'Intern')  // kata "intern" hanya ada di "International"/"internal"
  assert.deepEqual(k, { score: 0, matched: 0, total: 1, all: false })  // skor nol (tidak ada kecocokan)
  assert.equal(keywordScore({ title: 'Software Engineering Intern' }, 'Software Engineer Intern').all, true)  // judul lengkap: semua token cocok
})

// TES: mode relevance (kueri dari profil) tetap lolos lewat satu token.
test("matchesKeywords mode relevance: kueri turunan profil tetap lolos lewat satu token (perilaku 1 Des dipertahankan)", () => {
  const job = { title: 'Backend Developer', description: 'Kami memakai SQL' }  // lowongan contoh
  assert.ok(!matchesKeywords(job, 'Data Analyst SQL Python Tableau'))  // mode ketat menolak
  assert.ok(matchesKeywords(job, 'Data Analyst SQL Python Tableau', 'relevance'))  // mode relevance meloloskan
  // Prasaring judul Greenhouse butuh minimal satu token di judul pada kedua mode.
  assert.ok(matchesTitleKeywords('Backend Developer', 'Data Analyst SQL Python Tableau', 'relevance') === false)  // prasaring judul butuh minimal satu token di judul
  assert.ok(matchesTitleKeywords('Data Entry', 'Data Analyst SQL Python Tableau', 'relevance'))  // judul dengan satu token cocok lolos
})

// ---- klien Greenhouse: dua tahap, tanpa content=true ----

// TES: Greenhouse hanya mengunduh daftar ringan, deskripsi hanya untuk kandidat, tidak memakai ?content=true (hemat bandwidth).
test('Greenhouse searchJobs: satu daftar ringan, deskripsi hanya untuk kandidat, tidak pernah ?content=true', async () => {
  const gh = new FixtureGreenhouse()  // klien palsu
  const res = await gh.searchJobs({ company: 'acommerce', keywords: 'Software Engineer', location: '' })  // cari "Software Engineer"
  assert.equal(res.success, true)  // sukses
  const jobs = res.data.jobs as JobPosting[]  // daftar lowongan hasil
  assert.deepEqual(titles(jobs).sort(), ['Senior Software Engineer', 'Software Engineer (Full stack)'])  // dua judul teknik
  assert.equal(gh.listCalls.length, 1)  // satu permintaan daftar
  assert.equal(gh.detailCalls.length, 2, 'detail hanya untuk dua kandidat, bukan 84 lowongan')  // detail hanya untuk dua kandidat
  assert.ok(gh.calls.every((u) => !/content=true/.test(u)))  // tak ada ?content=true
  assert.equal(res.data.totalOnBoard, 84)  // total lowongan di papan 84

  const full = jobs.find((j) => j.id === '7869685')!  // ambil lowongan lengkap
  assert.ok(full.description.length > 500, 'deskripsi dari detail nyata')  // deskripsi dari detail
  assert.equal(full.company, 'aCommerce', 'nama perusahaan dari company_name API')  // nama perusahaan dari API
  assert.equal(full.platform, 'greenhouse')  // platform
  assert.equal(full.board, 'acommerce')  // papan
  assert.equal(full.apply_url, 'https://job-boards.greenhouse.io/acommerce/jobs/7869685')  // URL formulir lamaran

  // Detail 6127899 tidak ada di fixture (404): lowongan tetap dikembalikan dari daftar, tanpa deskripsi.
  const noDetail = jobs.find((j) => j.id === '6127899')!  // lowongan yang detailnya 404
  assert.equal(noDetail.title, 'Senior Software Engineer')  // tetap ada judulnya
  assert.equal(noDetail.description, '')  // tanpa deskripsi
})

// TES: pencarian tanpa hasil adalah sukses kosong dengan satu permintaan saja.
test('Greenhouse searchJobs: tanpa hasil adalah sukses kosong yang hanya memakai satu permintaan', async () => {
  const gh = new FixtureGreenhouse()  // klien palsu
  const res = await gh.searchJobs({ company: 'acommerce', keywords: 'Backend', location: '' })  // kata kunci yang tidak ada
  assert.deepEqual(res, { success: true, data: { jobs: [], total: 0, totalOnBoard: 84, droppedByLocation: 0, droppedLocationSamples: [] } })  // hasil kosong tetapi total papan tercatat
  assert.equal(gh.calls.length, 1, 'tidak ada permintaan detail')  // tak ada permintaan detail
})

// TES: filter lokasi dijalankan SEBELUM mengunduh detail (hemat permintaan).
test('Greenhouse searchJobs: filter lokasi dijalankan sebelum mengunduh detail', async () => {
  const gh = new FixtureGreenhouse()  // klien palsu
  const none = await gh.searchJobs({ company: 'acommerce', keywords: 'Intern', location: 'Singapore' })  // lokasi Singapore
  assert.equal(none.data.jobs.length, 0)  // tidak ada hasil
  assert.equal(gh.detailCalls.length, 0)  // tak ada detail diunduh
  // REQ-071: dua magang cocok kata kunci tetapi di luar lokasi dilaporkan, supaya pencarian kosong bisa dijelaskan (buildSearchHints).
  assert.equal(none.data.droppedByLocation, 2)  // dua lowongan dibuang karena lokasi
  assert.ok(none.data.droppedLocationSamples.length > 0)  // contoh lowongan tersaring tercatat
  const jkt = await gh.searchJobs({ company: 'acommerce', keywords: 'Intern', location: 'Indonesia' })  // lokasi Indonesia
  assert.deepEqual(titles(jkt.data.jobs).sort(), ['Intern - Channel & Partner Operations', 'Intern - Live Streaming (Content & Creative)'])  // dua magang
  assert.ok(jkt.data.jobs.every((j: JobPosting) => j.job_type === 'internship'))  // jenis pekerjaan magang
})

// TES: kandidat per papan dibatasi dan daftar papan di-cache.
test('Greenhouse searchJobs: kandidat per papan dibatasi, dan daftar papan di-cache', async () => {
  const gh = new FixtureGreenhouse()  // klien palsu
  const res = await gh.searchJobs({ company: 'binance', keywords: 'Engineer', location: '' })  // papan besar
  assert.equal(res.success, true)  // sukses
  assert.ok(res.data.jobs.length <= GREENHOUSE_DETAILS_PER_BOARD)  // hasil tak melebihi batas
  assert.equal(gh.detailCalls.length, GREENHOUSE_DETAILS_PER_BOARD)  // detail sesuai batas
  await gh.searchJobs({ company: 'binance', keywords: 'Engineer', location: '' })  // pencarian kedua
  assert.equal(gh.listCalls.length, 1, 'daftar papan dibaca dari cache pada pencarian kedua')  // daftar dibaca dari cache
})

// TES: papan yang gagal dilaporkan sebagai galat, bukan hasil kosong.
test('Greenhouse searchJobs: papan yang gagal dilaporkan sebagai galat, bukan hasil kosong', async () => {
  const gh = new FixtureGreenhouse()  // klien palsu
  const res = await gh.searchJobs({ company: 'tidak-ada', keywords: 'Engineer' })  // papan tak ada
  assert.equal(res.success, false)  // gagal
  assert.match(res.error!, /^greenhouse\(tidak-ada\): HTTP 404/)  // pesan galat memuat nama papan
})

// ---- agregasi ----

// TES: agregasi Greenhouse: hanya judul yang cocok, mode relevance melebar, tanpa hasil = total 0.
test('aggregateJobs (Greenhouse): hanya lowongan yang judulnya cocok; mode relevance melebar; tanpa hasil = total 0', async () => {
  mcpRegistry.register('greenhouse', new FixtureGreenhouse())  // pasang klien palsu
  // Pembantu: jalankan agregasi untuk empat papan.
  const run = (keywords: string, extra: Record<string, unknown> = {}) =>
    aggregateJobs({ keywords, location: 'any', platforms: ['greenhouse'], companies: { greenhouse: ['acommerce', 'binance', 'datadog', 'xendit'] }, ...extra })

  const swe = await run('Software Engineer')  // "Software Engineer"
  assert.ok(swe.total >= 4, `hanya ${swe.total}`)  // minimal empat hasil
  for (const j of swe.jobs) {  // tiap hasil:
    assert.match(j.title, /software/i, j.title)  // judul memuat software
    assert.match(j.title, /engineer|developer/i, j.title)  // judul memuat engineer/developer
    assert.equal(j.keyword_all_matched, true)  // semua kata kunci cocok
  }
  assert.ok(swe.jobs.some((j) => j.board === 'acommerce') && swe.jobs.some((j) => j.board === 'datadog') && swe.jobs.some((j) => j.board === 'binance'))  // tiga papan berbeda muncul

  const intern = await run('Intern', { location: 'Indonesia' })  // "Intern" di Indonesia
  assert.deepEqual(titles(intern.jobs).sort(), ['Intern - Channel & Partner Operations', 'Intern - Live Streaming (Content & Creative)'])  // dua magang

  const rel = await run('Software Engineer', { keywordMode: 'relevance' })  // mode relevance
  assert.ok(rel.total > swe.total, 'relevance (kueri profil) lebih lebar: cukup satu token di judul')  // lebih lebar dari mode ketat
  assert.ok(rel.jobs.every((j) => /software|engineer|developer/i.test(j.title)))  // tetap berjudul teknik

  const none = await run('Backend', { companies: { greenhouse: ['acommerce', 'xendit'] } })  // "Backend" di dua papan tanpa lowongan itu
  assert.equal(none.total, 0)  // total nol
  assert.deepEqual(none.jobs, [])  // daftar kosong
  assert.deepEqual(none.stats[0].errors, [], 'tidak ada hasil bukan galat')  // tidak ada galat
})

// Sumber ATS palsu yang lambat (40 ms), mencatat papan yang mulai dipindai.
class SlowAts extends BaseMCPClient {
  name = 'slowats'
  baseUrl = 'https://slow.ats'
  displayName = 'Slow ATS'
  kind = 'ats' as const
  requiresCompany = true
  started: string[] = []
  // searchJobs palsu: catat papan, tunggu 40 ms, kembalikan kosong.
  async searchJobs(p: SearchParams): Promise<MCPResponse> {
    this.started.push(p.company!)  // catat papan yang mulai
    await new Promise((r) => setTimeout(r, 40))  // tunda 40 ms
    return { success: true, data: { jobs: [] } }
  }
  async getJobDetails(): Promise<MCPResponse> {
    return { success: false, error: 'n/a' }
  }
}

// TES: papan yang belum mulai sesudah batas waktu sumber dilewati dan dicatat.
test('aggregateJobs: papan yang belum mulai sesudah batas waktu sumber dilewati dan dicatat', async () => {
  const slow = new SlowAts()  // sumber lambat
  mcpRegistry.register('slowats', slow)  // daftarkan
  const boards = Array.from({ length: ATS_BOARD_CONCURRENCY * 2 }, (_, i) => `b${i}`)  // papan dua kali lipat konkurensi
  const r = await aggregateJobs({ keywords: 'x', location: 'any', platforms: ['slowats'], companies: { slowats: boards }, sourceDeadlineMs: 10 })  // batas waktu sumber 10 ms
  assert.equal(slow.started.length, ATS_BOARD_CONCURRENCY, 'gelombang pertama jalan, gelombang kedua dilewati')  // hanya gelombang pertama jalan
  const errors = r.stats[0].errors  // galat sumber
  assert.equal(errors.length, ATS_BOARD_CONCURRENCY)  // satu galat per papan yang dilewati
  assert.ok(errors.every((e) => /dilewati, batas waktu pemindaian/.test(e)))  // pesan galat memuat alasan batas waktu
})

// ---- penyebab bersama: klien ATS lain memakai saringan yang sama ----

// TES: klien Lever memakai saringan yang sama: deskripsi nyata tak lagi meloloskan "Software Engineer"; mode relevance masih bisa.
test('Lever (klien ATS lain): deskripsi nyata aCommerce tidak lagi meloloskan "Software Engineer", mode relevance tetap bisa', async () => {
  const real = normalizeGreenhouseJob(fixture('acommerce-job-7068267.json'), 'acommerce')! // Category Manager
  assert.ok(legacyMatch(real, 'Software Engineer'))  // aturan lama meloloskannya
  // Klien Lever palsu: fetch mengembalikan satu lowongan yang diambil dari data nyata di atas.
  class FakeLever extends LeverMCPClient {
    protected async fetch(): Promise<any> {
      // Amplop Lever sintetis; judul dan deskripsi dari lowongan Greenhouse nyata di atas.
      return [{ id: 'abc', text: real.title, categories: { location: 'Jakarta' }, descriptionPlain: real.description, hostedUrl: 'https://jobs.lever.co/x/abc', applyUrl: 'https://jobs.lever.co/x/abc/apply', createdAt: 1790000000000 }]
    }
  }
  const lever = new FakeLever()  // klien palsu
  assert.equal((await lever.searchJobs({ company: 'x', keywords: 'Software Engineer' })).data.jobs.length, 0)  // mode ketat: nol hasil
  clearBoardCache()  // kosongkan cache
  assert.equal((await lever.searchJobs({ company: 'x', keywords: 'Software Engineer', keywordMode: 'relevance' })).data.jobs.length, 1)  // mode relevance: satu hasil
})
