// FILE TES: mcp/__tests__/profile-relevance-uat003b.test.ts. Menguji pencarian lowongan berbasis profil: services/profile-relevance.ts (buildProfileFilter, buildProfileQueryPlan,
// hasTechTitleWord, titleSkillPriority), services/job-aggregation.service.ts (aggregateJobs, searchPortalPage, buildSearchHints), automation.service.ts (deriveProfileSearchTerms).
// Jenis: tes integrasi tanpa jaringan; jawaban Dealls dibaca dari fixture JSON nyata (fixtures/search-relevance). Cara menjalankan: `npx tsx --test mcp/__tests__/profile-relevance-uat003b.test.ts`.
// Bug yang dicegah: kata "developer" saja meloloskan lowongan bidang lain (Footwear Developer) untuk profil Web 3 Developer. Padanan Laravel: feature test dengan seeder data nyata dan Http::fake.
import { test } from 'node:test'  // test: pendaftar kasus uji bawaan Node
import assert from 'node:assert/strict'  // assert strict: equal (===), deepEqual (isi sama), ok (benar), match (regex)
import { readFileSync } from 'node:fs'  // baca fixture JSON dari disk
import { dirname, join } from 'node:path'  // dirname/join: menyusun path file fixture
import { fileURLToPath } from 'node:url'  // fileURLToPath: mengubah import.meta.url menjadi path biasa (ESM tidak punya __dirname)
import { BaseMCPClient, MCPResponse, SearchParams, JobPosting } from '../shared/types.js'  // kelas dasar klien MCP dan tipe respons/lowongan, untuk membuat portal palsu
import { searchWithTokenFallback } from '../shared/token-fallback.js'  // fungsi asli pencarian ulang per kata, dipakai ulang oleh portal palsu
import { DeallsMCPClient } from '../dealls/index.js'  // klien Dealls asli (fetch dipalsukan di tes tertentu)
import { mcpRegistry } from '../../services/mcp-registry.js'  // registry sumber: tempat mendaftarkan portal palsu agar aggregateJobs memakainya
import { aggregateJobs, buildSearchHints, searchPortalPage, type SourceStat } from '../../services/job-aggregation.service.js'  // agregator pencarian yang diuji, pembuat petunjuk, pencarian satu halaman portal
import { deriveKeywordsFromProfile, deriveProfileSearchTerms } from '../../services/automation.service.js'  // turunan kata kunci dan istilah pencarian dari profil pengguna
import {
  MAX_PROFILE_QUERIES,
  buildProfileFilter,
  buildProfileQueryPlan,
  hasTechTitleWord,
  profileDomainTokens,
  titleSkillPriority,
} from '../../services/profile-relevance.js'

/**
 * UAT-003 dibuka lagi (E2E 4 Des 2026 04:17 UTC): "Cari lowongan baru" dengan kata kunci kosong dan hanya Dealls memakai kata kunci
 * profil "Web 3 Developer LLM pipelines Playwright JavaScript". Dealls menjawab 0 untuk frasa utuh, klien jatuh ke pencarian per
 * kata ("web", "developer", "llm"), dan kata "developer" saja meloloskan Footwear Developer dan E-Learning Developer/Designer Intern.
 *
 * Data uji nyata (fixtures/search-relevance/real-profile-search-2026-12-04.json): profil responden uji dan jawaban langsung API
 * Dealls, diambil 4 Des 2026 untuk tiap kueri. Tanpa jaringan saat tes berjalan.
 */

const here = dirname(fileURLToPath(import.meta.url))  // folder file tes ini (dasar path fixture)
type Doc = { t: string; c: string; l: string; u: string; s: string[] }  // bentuk ringkas dokumen Dealls di fixture: t=judul, c=perusahaan, l=lokasi, u=url, s=skill
const fx = JSON.parse(readFileSync(join(here, 'fixtures', 'search-relevance', 'real-profile-search-2026-12-04.json'), 'utf8')) as {  // fixture nyata: profil responden uji dan jawaban API Dealls per kueri (diambil 4 Des 2026)
  profile: { current_title: string; skills: Array<{ n: string; l: number }> }
  dealls: Record<string, Doc[]>
}
const byQuery = new Map(Object.entries(fx.dealls).map(([q, docs]) => [q.trim().toLowerCase(), docs]))  // peta kueri (huruf kecil, tanpa spasi tepi) ke daftar dokumen
const skillRows = fx.profile.skills.map((s) => ({ name: s.n, proficiency_level: s.l }))  // baris skill seperti yang dibaca dari tabel skill DB (nama dan tingkat kemahiran)
const profile = { current_title: fx.profile.current_title }  // profil minimal: hanya jabatan sekarang

const toJob = (d: Doc): JobPosting => ({  // ubah dokumen fixture menjadi JobPosting standar agregator
  id: d.u,
  title: d.t,
  company: d.c,
  location: d.l,
  description: `${d.t} — ${d.c}`,
  url: d.u,
  skills: d.s,
})

// Portal palsu berbentuk Dealls: jawaban dari data nyata, pencarian ulang per kata memakai fungsi asli (searchWithTokenFallback).
/** Portal berbentuk Dealls: jawabannya dari data nyata, dan pencarian ulang per kata memakai fungsi asli klien. */
class RealShapeDealls extends BaseMCPClient {  // turunan BaseMCPClient = klien portal tiruan
  baseUrl = 'https://fixture.dealls'
  kind = 'board' as const
  calls: Array<{ query: string | undefined; tokenFallback: boolean | undefined; http: boolean }> = []  // rekaman setiap panggilan (kueri, flag tokenFallback, apakah permintaan HTTP)
  constructor(public name: string) {  // nama dipakai sebagai kunci registry
    super()
    this.displayName = name
  }
  /** Permintaan HTTP ke portal (termasuk pencarian ulang per kata di dalam klien). */
  get httpQueries(): string[] {  // daftar kueri yang benar-benar dikirim ke portal
    return this.calls.filter((c) => c.http).map((c) => c.query ?? '')  // hanya yang bertanda http
  }
  async searchJobs(p: SearchParams): Promise<MCPResponse> {
    this.calls.push({ query: p.keywords, tokenFallback: p.tokenFallback, http: false })  // catat panggilan tingkat atas
    const { jobs, mode } = await searchWithTokenFallback(  // pencarian dengan cadangan per kata
      p.keywords,
      async (q) => {
        this.calls.push({ query: q, tokenFallback: p.tokenFallback, http: true })
        return (byQuery.get((q ?? '').trim().toLowerCase()) ?? []).map(toJob)  // kembalikan dokumen fixture bagi kueri itu
      },
      () => p.tokenFallback !== false,  // cadangan per kata dimatikan bila tokenFallback=false
    )
    return { success: true, data: { jobs, total: jobs.length, keywordMode: mode } }  // bentuk respons sukses standar MCP
  }
  async getJobDetails(): Promise<MCPResponse> {
    return { success: false, error: 'n/a' }  // tidak dipakai di tes ini
  }
}

const KEYWORDS = 'Web 3 Developer LLM pipelines Playwright JavaScript'  // kata kunci hasil turunan profil nyata
// Tujuh lowongan yang muncul di production pada E2E 4 Des 2026 (termasuk dua Footwear Developer yang salah).
const PRODUCTION_SEVEN = [
  'Software Engineer (Web) - Surabaya',
  'Golang Developer',
  'E-Learning Developer/Designer (Instructional Design) Intern',
  'Footwear Developer (Mandarin Speaker) - Pekalongan Factory',
  'Footwear Developer (Japanese Speaker) - Pekalongan Factory',
  'Full Stack Developer',
  'PHP Developer',
]

// ---------------------------------------------------------------------------------------------------------------------
// Penyebab: kata jabatan umum meloloskan lowongan semua bidang
// ---------------------------------------------------------------------------------------------------------------------

// Kasus: tanpa profileQuery, hasil persis 7 lowongan production (bukti bug: Footwear Developer ikut) dan 4 permintaan ke portal.
test('kata kunci profil nyata tetap sama, dan tanpa profileQuery hasilnya persis 7 lowongan E2E 4 Des (Footwear Developer ikut)', async () => {
  assert.equal(deriveKeywordsFromProfile(profile, skillRows), KEYWORDS)  // kata kunci turunan profil harus tetap sama
  const portal = new RealShapeDealls('uat003b-lama')  // portal palsu baru
  mcpRegistry.register('uat003b-lama', portal)  // daftarkan ke registry
  const r = await aggregateJobs({ keywords: KEYWORDS, keywordMode: 'relevance', location: 'Indonesia, Remote', platforms: ['uat003b-lama'], skills: skillRows.map((s) => s.name) })  // jalankan agregator tanpa profileQuery
  assert.deepEqual(r.jobs.map((j) => j.title).sort(), [...PRODUCTION_SEVEN].sort())  // judul hasil sama dengan 7 judul production
  // Frasa utuh kosong, lalu tiga kata terdepan: "web", "developer", "llm" (4 permintaan, satu di antaranya kata "developer" sendirian).
  assert.deepEqual(portal.httpQueries, [KEYWORDS, 'web', 'developer', 'llm'])  // permintaan: frasa utuh lalu 3 kata (web, developer, llm)
  assert.equal(r.stats[0].tokenFallback, true)  // statistik: pencarian ulang per kata aktif
  assert.equal(r.stats[0].fetched, 32)  // 32 lowongan mentah diambil dari portal
})

// ---------------------------------------------------------------------------------------------------------------------
// Perbaikan: kueri per jabatan dan skill, saringan bidang, urutan menurut skill
// ---------------------------------------------------------------------------------------------------------------------

// Kasus perbaikan: dengan profileQuery, hanya lowongan perangkat lunak yang lolos; Footwear dan E-Learning Developer dibuang, lainnya tetap.
test('pencarian turunan profil (Dealls nyata): hanya lowongan perangkat lunak, Footwear dan E-Learning Developer dibuang, Golang/PHP/Full Stack/Software Engineer (Web) tetap', async () => {
  const portal = new RealShapeDealls('uat003b-baru')  // portal palsu baru
  mcpRegistry.register('uat003b-baru', portal)
  const terms = deriveProfileSearchTerms(profile, skillRows)  // istilah pencarian turunan profil (jabatan dan skill)
  const r = await aggregateJobs({  // jalankan agregator dengan profileQuery
    keywords: KEYWORDS,
    keywordMode: 'relevance',
    location: 'Indonesia, Remote',
    platforms: ['uat003b-baru'],
    skills: skillRows.map((s) => s.name),
    profileQuery: terms,  // rencana kueri per jabatan dan skill
  })
  const titles = r.jobs.map((j) => j.title)  // judul hasil

  for (const keep of ['Software Engineer (Web) - Surabaya', 'Golang Developer', 'Full Stack Developer (Java - React JS)', 'Fullstack Software Engineer', 'PHP Developer', 'Java Developer', 'Backend Developer - Golang']) {  // daftar judul nyata yang HARUS tetap ada
    assert.ok(titles.includes(keep), `harus tetap: ${keep}`)  // pesan gagal menyebut judul yang hilang
  }
  for (const drop of [  // daftar judul nyata yang HARUS dibuang
    'E-Learning Developer/Designer (Instructional Design) Intern',
    'Footwear Developer (Mandarin Speaker) - Pekalongan Factory',
    'Footwear Developer (Japanese Speaker) - Pekalongan Factory',
    'Head of Shipment & Webstore',
  ]) {
    assert.ok(!titles.includes(drop), `harus dibuang: ${drop}`)  // judul bidang lain tidak boleh ada
  }
  assert.equal(r.total, 17)  // total hasil setelah saringan profil
  assert.ok(titles.every((t) => hasTechTitleWord(t)), `semua judul keluarga teknologi: ${titles.join(' | ')}`)  // semua judul harus punya kata keluarga teknologi
  assert.ok(titles.every((t) => !/\bbusiness development\b/i.test(t)))  // tidak ada Business Development

  // Satu permintaan per kueri, tanpa pencarian ulang per kata ("developer" tidak pernah dikirim sendirian).
  assert.deepEqual(portal.httpQueries, ['Web 3 Developer', 'Software Engineer', 'web', 'java', 'php', 'golang'])  // satu permintaan per kueri rencana; "developer" tidak dikirim sendirian
  assert.ok(portal.calls.every((c) => c.tokenFallback === false))  // pencarian ulang per kata dimatikan di semua panggilan
  assert.ok(!portal.httpQueries.map((q) => q.toLowerCase()).includes('developer'))  // kata "developer" tidak pernah dikirim sendiri
  const stat = r.stats[0]  // statistik sumber pertama
  assert.equal(stat.queries, 6)  // 6 kueri dikirim
  assert.equal(stat.tokenFallback, undefined)  // tanda cadangan per kata tidak aktif
  assert.equal(stat.fetched, 18)  // 18 lowongan mentah
  assert.equal(stat.droppedByProfile, 1)  // 1 dibuang saringan profil
  assert.deepEqual(stat.droppedProfileSamples, ['Head of Shipment & Webstore'])  // contoh yang dibuang
  assert.deepEqual(r.hints, [], 'hasil cukup banyak: tanpa petunjuk')  // hasil cukup banyak: tidak ada petunjuk
})

// Kasus: urutan hasil mengikuti kecocokan skill profil (profile_fit menurun); judul memuat skill di atas Software Engineer tanpa skill.
test('urutan hasil mengikuti kecocokan dengan skill profil: judul yang memuat skill (Java, PHP, Golang) di atas Software Engineer tanpa skill', async () => {
  const portal = new RealShapeDealls('uat003b-urut')  // portal palsu baru
  mcpRegistry.register('uat003b-urut', portal)
  const r = await aggregateJobs({  // jalankan agregator dengan profileQuery
    keywords: KEYWORDS,
    keywordMode: 'relevance',
    location: 'Indonesia, Remote',
    platforms: ['uat003b-urut'],
    skills: skillRows.map((s) => s.name),
    profileQuery: deriveProfileSearchTerms(profile, skillRows),
  })
  const fits = r.jobs.map((j) => j.profile_fit ?? 0)  // nilai kecocokan tiap hasil
  assert.deepEqual(fits, [...fits].sort((a, b) => b - a), 'profile_fit menurun')  // harus terurut menurun
  const rank = (t: string) => r.jobs.findIndex((j) => j.title === t)  // posisi judul dalam hasil (-1 bila tidak ada)
  assert.equal(r.jobs[0].title, 'Full Stack Developer (Java - React JS)', 'memuat Java dan React dan Full Stack')  // judul terbaik memuat Java, React, dan Full Stack
  assert.ok(rank('Golang Developer') < rank('Software Engineer'), 'skill Go di judul mengalahkan Software Engineer biasa')  // skill Go di judul mengalahkan Software Engineer biasa
  assert.ok(rank('PHP Developer') < rank('Software Engineer Intern'))  // PHP Developer di atas Software Engineer Intern
  assert.ok(rank('Software Engineer (Web) - Surabaya') < rank('Software Engineer'), 'kata web dari jabatan profil menambah skor')  // kata "web" dari jabatan profil menambah skor
})

// Kasus: kata kunci yang diketik pengguna tidak berubah: tanpa profileQuery tidak ada saringan bidang dan tidak ada kueri tambahan.
test('kata kunci yang diketik pengguna tidak berubah: tanpa profileQuery, tanpa saringan bidang dan tanpa kueri tambahan', async () => {
  const portal = new RealShapeDealls('uat003b-ketik')  // portal palsu baru
  mcpRegistry.register('uat003b-ketik', portal)
  const r = await aggregateJobs({ keywords: 'software engineer', location: 'Indonesia, Remote', platforms: ['uat003b-ketik'] })  // pencarian manual 'software engineer'
  assert.equal(r.total, 12)  // total 12
  assert.deepEqual(portal.httpQueries, ['software engineer'])  // hanya satu permintaan
  assert.equal(r.stats[0].queries, undefined)  // tidak ada kueri tambahan
  assert.equal(r.stats[0].droppedByProfile, undefined)  // tidak ada saringan profil
  assert.ok(r.jobs.every((j) => j.profile_fit === undefined))  // profile_fit tidak diisi
})

// Sumber ATS palsu (papan perusahaan) dengan 5 lowongan: dua bergelar developer bidang lain, satu backend PHP, satu operasi dengan Playwright, satu hanya "Developer".
class FixtureAts extends BaseMCPClient {
  name = 'uat003b-ats'
  baseUrl = 'https://fixture.ats'
  displayName = 'ATS uji'
  kind = 'ats' as const
  requiresCompany = true
  async searchJobs(): Promise<MCPResponse> {
    const mk = (id: string, title: string, description: string): JobPosting => ({ id, title, company: 'Uji Co', location: 'Remote', description, url: `https://ats.test/${id}` })  // pembuat lowongan sintetis (id, judul, deskripsi)
    return {
      success: true,
      data: {
        jobs: [
          mk('1', 'Product Developer', 'Develop new footwear products with the factory team and use Excel for costing.'),
          mk('2', 'Business Developer', 'Grow partnerships. We use software and engineers daily.'),
          mk('3', 'Backend Developer', 'Build APIs with PHP and Laravel.'),
          mk('4', 'Operations Specialist', 'You will automate reports with Playwright and JavaScript scripts.'),
          mk('5', 'Developer', 'Join our team.'),
        ],
      },
    }
  }
  async getJobDetails(): Promise<MCPResponse> {
    return { success: false, error: 'n/a' }
  }
}
mcpRegistry.register('uat003b-ats', new FixtureAts())  // daftarkan portal ATS palsu

// Kasus: pada sumber ATS, kata "developer" saja tidak cukup; skill profil di deskripsi atau kata teknologi di judul sudah cukup.
test('sumber ATS pada kueri profil: kata "developer" saja tidak cukup, tetapi skill profil di deskripsi atau kata keluarga teknologi di judul cukup', async () => {
  const r = await aggregateJobs({  // jalankan agregator pada papan ATS palsu
    keywords: KEYWORDS,
    keywordMode: 'relevance',
    location: 'any',
    platforms: ['uat003b-ats'],
    companies: { 'uat003b-ats': ['uji'] },
    profileQuery: deriveProfileSearchTerms(profile, skillRows),
  })
  assert.deepEqual(r.jobs.map((j) => j.title).sort(), ['Backend Developer', 'Operations Specialist'])  // hanya Backend Developer dan Operations Specialist yang lolos
  assert.equal(r.stats[0].droppedByProfile, 3)  // tiga lowongan dibuang saringan profil
  assert.equal(r.stats[0].queries, undefined, 'ATS memindai papan, bukan kueri per skill')  // ATS memindai papan, bukan kueri per skill
})

// ---------------------------------------------------------------------------------------------------------------------
// Penanda bidang
// ---------------------------------------------------------------------------------------------------------------------

// Kasus: hasTechTitleWord: judul perangkat lunak bernilai ya; "developer" bidang lain, Security Guard, dan string kosong bernilai tidak.
test('hasTechTitleWord pada judul nyata: lowongan perangkat lunak ya, "developer" bidang lain tidak', () => {
  for (const yes of [  // daftar judul yang HARUS dianggap teknologi
    'Software Engineer (Web) - Surabaya', 'Golang Developer', 'Full Stack Developer', 'PHP Developer', 'Fullstack Developer (6 Months Contract)',
    'Software Engineer (Backend) . NET', 'Frontend Engineer Intern', 'QA Automation Playwright (Surabaya)', 'Data Engineer', 'Mobile Developer',
    'Android Developer', 'Security Engineer', 'Cloud Engineer', 'Machine Learning Engineer', 'AI/ML Engineer', 'IT Support Staff', 'Web Designer',
    'DevOps Engineer', 'Back-end Developer', 'Front End Developer', 'Node.js Developer', 'Smart Contract Developer', 'Web 3 Developer',
  ]) {
    assert.ok(hasTechTitleWord(yes), `teknologi: ${yes}`)  // harus true
  }
  for (const no of [  // daftar judul yang HARUS bukan teknologi
    'Footwear Developer (Mandarin Speaker) - Pekalongan Factory', 'E-Learning Developer/Designer (Instructional Design) Intern', 'Business Developer',
    'Product Developer', 'Real Estate Developer', 'Data Entry Staff', 'Security Guard', 'Mobile Sales Executive', 'Cloud Kitchen Staff', 'Developer',
    'Head of Shipment & Webstore', 'Business Development Executive', 'Senior Engineer', 'Sales Engineer', 'Staff Specialist Analyst Intern', '',
  ]) {
    assert.ok(!hasTechTitleWord(no), `bukan teknologi: ${no}`)  // harus false
  }
})

// Kasus: buildProfileFilter untuk profil teknologi: kata umum sendirian gagal; skill di judul atau deskripsi lolos; Excel dan API hanya bila di judul.
test('buildProfileFilter profil teknologi: kata umum sendirian gagal, skill di judul atau deskripsi lolos, Excel dan API hanya di judul', () => {
  const f = buildProfileFilter(deriveProfileSearchTerms(profile, skillRows))  // filter dari istilah profil nyata
  assert.equal(f.active, true)  // filter aktif
  assert.equal(f.tech, true)  // profil dianggap teknologi
  assert.deepEqual(f.domainTokens, ['web'])  // token bidang hanya 'web' (angka 3 dibuang)

  for (const generic of ['Developer', 'Engineer', 'Staff', 'Intern', 'Specialist', 'Analyst', 'Senior Staff Specialist', 'Developer Intern', 'Analyst Staff']) {  // judul umum tanpa penanda tidak boleh lolos
    assert.equal(f.fit({ title: generic, description: `${generic} — PT Uji` }).pass, false, `kata umum saja: ${generic}`)  // pass=false
  }
  assert.equal(f.fit({ title: 'Marketing Specialist', description: 'Kami memakai Playwright dan JavaScript untuk otomasi laporan.' }).pass, true, 'skill teknologi profil di deskripsi')  // skill teknologi di deskripsi: lolos
  assert.equal(f.fit({ title: 'Marketing Specialist', description: 'Mahir Excel dan API.' }).pass, false, 'Excel dan API terlalu umum di deskripsi')  // Excel dan API terlalu umum di deskripsi: gagal
  assert.equal(f.fit({ title: 'Footwear Developer', description: 'Footwear Developer — Pou Chen', skills: ['English (Conversational)', 'Excel & Google Sheets'] }).pass, false)  // Footwear Developer ditolak walau ada skill Excel
  assert.equal(f.fit({ title: 'Staff Gudang', description: 'Gudang. Pindah barang (move) antar rak.' }).pass, false, 'skill "Move" tidak dihitung di deskripsi')  // kata "move" bukan skill pada deskripsi
  assert.equal(f.fit({ title: 'Go-to-Market Manager', description: 'Lead go to market' }).pass, false, '"Go" biasa bukan Golang')  // "go to market" bukan Golang
  assert.equal(f.fit({ title: 'Solidity Auditor' }).pass, true, 'skill di judul')  // skill di judul: lolos
  assert.equal(f.fit({ title: 'PHP Developer', skills: ['Communication', 'Programming'] }).pass, true)  // judul PHP lolos
  assert.equal(f.fit({ title: 'Web 3 Product Owner' }).pass, true, 'jabatan profil Web 3 di judul')  // jabatan profil Web 3 di judul: lolos
  assert.equal(f.fit({ title: '', description: '' }).pass, true, 'tanpa judul dan deskripsi: tidak ada dasar menilai, dibiarkan lewat')  // tanpa judul dan deskripsi: dibiarkan lewat
  assert.ok(f.fit({ title: 'Full Stack Developer (Java - React JS)' }).score > f.fit({ title: 'Software Engineer' }).score)  // judul dengan skill lebih tinggi skornya daripada judul tanpa skill
})

// Kasus: profil non-teknologi (Staf Admin, Canva, Figma): bidang diambil dari jabatan dan skill, bukan keluarga teknologi.
test('buildProfileFilter profil non-teknologi (responden nyata "Staf Admin", Canva, Figma, HTML5): bidang dari jabatan dan skill, bukan keluarga teknologi', () => {
  const f = buildProfileFilter({ title: 'Staf Admin', skills: ['Canva', 'Figma', 'HTML5', 'CSS3', 'React'] })  // profil responden nyata
  assert.equal(f.tech, false, 'hanya satu dari tiga skill teratas yang teknologi')  // hanya satu dari tiga skill teratas yang teknologi: bukan profil teknologi
  assert.deepEqual(f.domainTokens, ['admin'])  // bidang 'admin'
  assert.equal(f.fit({ title: 'Admin Staff' }).pass, true)  // judul admin lolos
  assert.equal(f.fit({ title: 'Staf Admin Gudang' }).pass, true)  // Staf Admin Gudang lolos
  assert.equal(f.fit({ title: 'Canva Content Designer' }).pass, true, 'skill di judul')  // skill Canva di judul lolos
  assert.equal(f.fit({ title: 'Software Engineer' }).pass, false, 'profil admin tidak dibanjiri lowongan teknologi')  // Software Engineer ditolak: profil admin tidak dibanjiri lowongan teknologi
  assert.equal(f.fit({ title: 'Legal Intern' }).pass, false)  // bidang hukum ditolak
  assert.equal(f.fit({ title: 'Staff Marketing', description: 'Kami memakai Canva.' }).pass, false, 'Canva umum: hanya di judul')  // Canva hanya dihitung di judul
})

// Kasus: profil tanpa penanda bidang (jabatan kosong atau umum) tidak menyaring apa pun; jabatan umum plus skill teknologi dianggap profil teknologi.
test('buildProfileFilter: profil tanpa penanda bidang tidak menyaring', () => {
  for (const terms of [{ title: '', skills: [] }, { title: 'Developer', skills: [] }, { title: 'Staff', skills: [] }]) {  // tiga profil tanpa penanda
    const f = buildProfileFilter(terms)  // bangun filter
    assert.equal(f.active, false, JSON.stringify(terms))  // filter tidak aktif
    assert.equal(f.fit({ title: 'Footwear Developer', description: 'x' }).pass, true)  // semua lowongan dibiarkan lewat
  }
  // Jabatan hanya "Developer" tetapi ada skill teknologi: profil dianggap teknologi.
  const dev = buildProfileFilter({ title: 'Developer', skills: ['Python', 'SQL'] })  // jabatan "Developer" tetapi skill Python dan SQL
  assert.equal(dev.tech, true)  // dianggap teknologi
  assert.equal(dev.fit({ title: 'Python Developer' }).pass, true)  // judul Python lolos
  assert.equal(dev.fit({ title: 'Footwear Developer', description: 'Footwear Developer — Pou Chen' }).pass, false)  // Footwear Developer ditolak
})

// Kasus: profileDomainTokens membuang kata umum dan angka, menyisakan kata bidang.
test('profileDomainTokens: kata umum dan angka dibuang', () => {
  assert.deepEqual(profileDomainTokens('Web 3 Developer'), ['web'])  // 'Web 3 Developer' menjadi ['web']
  assert.deepEqual(profileDomainTokens('Senior Data Analyst Intern'), ['data'])  // senior/intern/analyst dibuang
  assert.deepEqual(profileDomainTokens('Staf Admin'), ['admin'])  // 'Staf Admin' menjadi ['admin']
  assert.deepEqual(profileDomainTokens('Developer'), [])  // hanya kata umum: kosong
  assert.deepEqual(profileDomainTokens('Full Stack Developer'), ['fullstack'])  // 'Full Stack' disatukan jadi 'fullstack'
})

// ---------------------------------------------------------------------------------------------------------------------
// Rencana kueri portal
// ---------------------------------------------------------------------------------------------------------------------

// Kasus: rencana kueri portal untuk profil nyata: jabatan, padanannya, kata bidang, lalu skill yang lazim di judul. Tidak ada kata umum sendirian.
test('buildProfileQueryPlan profil nyata: jabatan, padanannya, kata bidang, lalu skill yang lazim di judul; tidak ada kata umum sendirian', () => {
  const terms = deriveProfileSearchTerms(profile, skillRows)  // istilah profil nyata
  assert.equal(terms.title, 'Web 3 Developer')  // jabatan bersih
  assert.deepEqual(terms.skills.slice(0, 4), ['Java', 'PHP', 'Go', 'Python'], 'sesama tingkat 3: skill yang lazim di judul lebih dulu')  // skill diurutkan: yang lazim di judul lebih dulu
  const plan = buildProfileQueryPlan(terms)  // bangun rencana kueri
  assert.deepEqual(plan, ['Web 3 Developer', 'Software Engineer', 'web', 'java', 'php', 'golang'])  // rencana tepat 6 kueri
  assert.equal(plan.length, MAX_PROFILE_QUERIES)  // panjang rencana = batas MAX_PROFILE_QUERIES
  assert.deepEqual(buildProfileQueryPlan(terms, 1), ['Web 3 Developer'])  // batas 1: hanya jabatan
  assert.deepEqual(buildProfileQueryPlan(terms, 0), ['Web 3 Developer'], 'paling sedikit satu kueri')  // batas 0 tetap menyisakan satu kueri
  assert.ok(!plan.some((q) => ['developer', 'engineer', 'staff', 'intern'].includes(q.toLowerCase())))  // tidak ada kata umum sendirian
})

// Kasus: rencana kueri profil lain: tanpa duplikat; "React 19" dicari "react"; "LLM pipelines" dicari "llm".
test('buildProfileQueryPlan: profil lain, tanpa duplikat, "React 19" dicari "react", "LLM pipelines" dicari "llm"', () => {
  assert.deepEqual(buildProfileQueryPlan({ title: 'Data Analyst', skills: ['SQL', 'Python', 'Tableau', 'Excel', 'Power BI'] }), ['Data Analyst', 'data', 'sql', 'python', 'tableau', 'excel'])  // profil Data Analyst
  assert.deepEqual(buildProfileQueryPlan({ title: '', skills: ['React 19', 'LLM pipelines', 'react', 'Next.js'] }), ['react', 'llm', 'nextjs'])  // jabatan kosong: hanya skill, versi dibuang, duplikat react dibuang
  assert.deepEqual(buildProfileQueryPlan({ title: 'Fullstack Developer', skills: ['PostgreSQL', 'Supabase', 'JavaScript'] }), ['Fullstack Developer', 'Software Engineer', 'fullstack', 'postgresql', 'supabase', 'javascript'])  // Fullstack Developer
  assert.deepEqual(buildProfileQueryPlan({ title: 'Staf Admin', skills: ['Canva'] }), ['Staf Admin', 'admin', 'canva'])  // profil admin
  assert.deepEqual(buildProfileQueryPlan({ title: 'Software Engineer', skills: [] }), ['Software Engineer'])  // jabatan saja
  assert.deepEqual(buildProfileQueryPlan({ title: '', skills: [] }), [])  // semua kosong: rencana kosong
})

// Kasus: titleSkillPriority: skill yang lazim di judul bernilai lebih kecil (diurutkan lebih dulu).
test('titleSkillPriority: skill yang lazim di judul lebih kecil nilainya', () => {
  assert.ok(titleSkillPriority('Java') < titleSkillPriority('Python'))  // Java sebelum Python
  assert.ok(titleSkillPriority('Go') < titleSkillPriority('JavaScript'))  // Go sebelum JavaScript
  assert.equal(titleSkillPriority('React 19'), titleSkillPriority('React'))  // versi diabaikan (React 19 = React)
  assert.ok(titleSkillPriority('Playwright') > titleSkillPriority('Typescript'))  // Playwright jarang di judul: nilai lebih besar
})

// Kasus: deriveProfileSearchTerms: tingkat kemahiran tetap yang utama; kata kunci cadangan tidak berubah.
test('deriveProfileSearchTerms: tingkat kemahiran tetap yang utama, kata kunci cadangan tidak berubah', () => {
  const rows = [  // baris skill sintetis dengan tingkat berbeda
    { name: 'Python', proficiency_level: 5 },
    { name: 'Java', proficiency_level: 2 },
    { name: 'PHP', proficiency_level: 2 },
    { name: 'Playwright', proficiency_level: 4 },
    { name: 'SQL Dasar', proficiency_level: 4 },
    { name: 'sql', proficiency_level: 1 },
    { name: 'Public speaking', proficiency_level: 5 },
  ]
  const t = deriveProfileSearchTerms({ current_title: 'QA Engineer (Magang) - PT Uji' }, rows)  // jabatan dengan embel-embel magang dan nama PT
  assert.equal(t.title, 'QA Engineer')  // jabatan dibersihkan jadi 'QA Engineer'
  assert.deepEqual(t.skills, ['Python', 'SQL', 'Playwright', 'Java', 'PHP'])  // skill diurutkan menurut tingkat, duplikat sql digabung, skill non-teknis dibuang
  assert.equal(deriveKeywordsFromProfile({ current_title: 'QA Engineer (Magang) - PT Uji' }, rows), 'QA Engineer Python Playwright SQL')  // kata kunci cadangan (rumus lama) tidak berubah
  assert.deepEqual(deriveProfileSearchTerms(null, null), { title: '', skills: [] })  // profil null: hasil kosong yang aman
})

// ---------------------------------------------------------------------------------------------------------------------
// searchPortalPage, klien Dealls, petunjuk
// ---------------------------------------------------------------------------------------------------------------------

// Pembuat lowongan sintetis ringkas.
const j = (id: string, url = `https://x.test/${id}`): JobPosting => ({ id, title: id, company: 'C', location: 'Indonesia', description: '', url })

// Kasus: searchPortalPage: tanpa rencana atau satu kueri memanggil klien apa adanya; beberapa kueri digabung tanpa duplikat dan tanpa pencarian ulang per kata.
test('searchPortalPage: tanpa rencana atau satu kueri memanggil klien apa adanya; beberapa kueri digabung tanpa duplikat dan tanpa pencarian ulang per kata', async () => {
  const seen: SearchParams[] = []  // rekaman parameter yang diterima klien
  const client = {  // klien tiruan minimal (duck typing, hanya metode searchJobs)
    async searchJobs(p: SearchParams): Promise<MCPResponse> {
      seen.push(p)
      if (p.keywords === 'gagal') return { success: false, error: 'dealls: HTTP 429' }  // kueri 'gagal' mengembalikan galat portal
      return { success: true, data: { jobs: p.keywords === 'a' ? [j('1'), j('2')] : [j('2', 'https://X.test/2'), j('3')], keywordMode: 'full' } }  // kueri 'a' memberi 2 lowongan; lainnya lowongan 2 (URL huruf besar) dan 3
    },
  }
  const base = { keywords: 'asli', location: 'Indonesia', limit: 30, page: 2 }  // parameter dasar pencarian
  await searchPortalPage(client, base, [])  // rencana kosong: klien dipanggil apa adanya
  assert.deepEqual(seen.map((p) => [p.keywords, p.tokenFallback]), [['asli', undefined]])  // kata kunci asli, tokenFallback tidak diubah
  seen.length = 0
  await searchPortalPage(client, base, ['satu'])  // satu kueri
  assert.deepEqual(seen.map((p) => [p.keywords, p.tokenFallback, p.page]), [['satu', undefined, 2]], 'satu kueri: pencarian ulang per kata klien tetap hidup')  // pencarian ulang per kata klien tetap hidup, page ikut

  seen.length = 0
  const res = await searchPortalPage(client, base, ['a', 'gagal', 'b'])  // tiga kueri; satu gagal
  assert.deepEqual(seen.map((p) => [p.keywords, p.tokenFallback]), [['a', false], ['gagal', false], ['b', false]])  // tokenFallback dipaksa false di tiap kueri
  assert.equal(res.success, true)  // sukses walau satu gagal
  assert.deepEqual(res.data.jobs.map((x: JobPosting) => x.id), ['1', '2', '3'], 'duplikat menurut URL (tanpa membedakan huruf besar) dibuang')  // duplikat URL (beda huruf) dibuang
  assert.equal(res.data.queries, 3)  // jumlah kueri dilaporkan

  const allFail = await searchPortalPage({ searchJobs: async () => ({ success: false, error: 'dealls: HTTP 500' }) }, base, ['a', 'b'])  // semua kueri gagal
  assert.deepEqual(allFail, { success: false, error: 'dealls: HTTP 500' })  // galat portal diteruskan
})

// Kasus: klien Dealls: tokenFallback=false mematikan pencarian ulang per kata (1 permintaan); bawaan tetap 4 permintaan.
test('klien Dealls: tokenFallback=false mematikan pencarian ulang per kata (1 permintaan), bawaan tetap 4', async () => {
  const run = async (tokenFallback: boolean | undefined) => {  // fungsi bantu: jalankan pencarian dengan nilai tokenFallback tertentu
    const client = new DeallsMCPClient()  // klien Dealls asli
    const calls: string[] = []  // rekaman parameter search
    ;(client as any).fetch = async (u: string) => {  // fetch palsu
      calls.push(new URL(u).searchParams.get('search') ?? '')  // catat parameter search
      return { data: { docs: [], totalDocs: 0, totalPages: 1, page: 1 } }  // respons kosong, memicu pencarian ulang
    }
    await client.searchJobs({ keywords: 'Web 3 Developer LLM pipelines', limit: 30, ...(tokenFallback === undefined ? {} : { tokenFallback }) })  // cari frasa 4 kata
    return calls
  }
  assert.deepEqual(await run(undefined), ['Web 3 Developer LLM pipelines', 'web', 'developer', 'llm'])  // bawaan: frasa utuh lalu 3 kata
  assert.deepEqual(await run(true), ['Web 3 Developer LLM pipelines', 'web', 'developer', 'llm'])  // true sama dengan bawaan
  assert.deepEqual(await run(false), ['Web 3 Developer LLM pipelines'])  // false: hanya satu permintaan
})

// Pembuat statistik sumber sintetis untuk tes petunjuk.
const stat = (over: Partial<SourceStat>): SourceStat => ({ platform: 'dealls', displayName: 'Dealls', kind: 'board', boards: [], fetched: 32, afterFilter: 0, errors: [], ms: 1, ...over })

// Kasus: buildSearchHints profile_no_fit: hasil sedikit dan ada yang dibuang saringan profil -> petunjuk Indonesia yang menyarankan mengetik nama jabatan.
test('buildSearchHints profile_no_fit: hasil sedikit dan ada yang dibuang saringan profil -> petunjuk Indonesia yang menyarankan mengetik nama jabatan', () => {
  const stats = [stat({ afterFilter: 2, droppedByProfile: 9, droppedProfileSamples: ['Footwear Developer', 'E-Learning Developer'] })]  // statistik: 9 dibuang saringan profil, dua contoh
  const hints = buildSearchHints({ keywords: KEYWORDS, locFilter: 'Indonesia, Remote', jobsKept: 2, stats, profileTitle: 'Web 3 Developer' })  // bangun petunjuk dengan jabatan profil
  assert.equal(hints.length, 1)  // tepat satu petunjuk
  assert.equal(hints[0].code, 'profile_no_fit')  // kode petunjuk
  assert.equal(hints[0].count, 9)  // jumlah lowongan yang dibuang
  assert.deepEqual(hints[0].samples, ['Footwear Developer', 'E-Learning Developer'])  // contoh judul ikut
  assert.match(hints[0].message, /9 lowongan/)  // pesan menyebut jumlah
  assert.match(hints[0].message, /Footwear Developer \/ E-Learning Developer/)  // pesan menyebut contoh judul
  assert.match(hints[0].message, /Ketik nama jabatan/)  // pesan menyarankan mengetik nama jabatan
  assert.match(hints[0].message, /"Web 3 Developer"/)  // pesan menyebut jabatan profil

  const noTitle = buildSearchHints({ keywords: KEYWORDS, locFilter: '', jobsKept: 0, stats })  // tanpa jabatan profil
  assert.doesNotMatch(noTitle[0].message, /misalnya/)  // pesan tidak memuat saran 'misalnya'
  // Hasil sudah cukup: tidak ada petunjuk. Tanpa penyaringan profil: perilaku lama.
  assert.deepEqual(buildSearchHints({ keywords: KEYWORDS, locFilter: '', jobsKept: 5, stats }), [])  // hasil sudah cukup: tanpa petunjuk
  assert.deepEqual(buildSearchHints({ keywords: KEYWORDS, locFilter: '', jobsKept: 1, stats: [stat({ afterFilter: 1 })] }), [])  // tanpa penyaringan profil: perilaku lama, tanpa petunjuk
})

// Kasus: petunjuk "kata jabatan tidak ada di judul" tidak muncul bila penyebab nol hasil adalah saringan profil.
test('buildSearchHints: petunjuk "kata jabatan tidak ada di judul" tidak ikut muncul saat penyebab nol hasil adalah saringan profil', () => {
  const base = { fetched: 20, droppedByKeywords: 20, afterFilter: 0 }  // 20 diambil, 20 dibuang kata kunci
  const lama = buildSearchHints({ keywords: 'Web Developer', locFilter: '', jobsKept: 0, stats: [stat(base)] })  // tanpa saringan profil
  assert.deepEqual(lama.map((h) => h.code), ['keywords_no_title_match'])  // petunjuk lama
  const baru = buildSearchHints({ keywords: 'Web Developer', locFilter: '', jobsKept: 0, stats: [stat({ ...base, droppedByProfile: 3, droppedProfileSamples: ['Footwear Developer'] })] })  // dengan saringan profil
  assert.deepEqual(baru.map((h) => h.code), ['profile_no_fit'])  // hanya profile_no_fit
})

// Kasus: semua lowongan tanpa penanda bidang -> 0 hasil dan petunjuk profile_no_fit memuat contoh judul.
test('aggregateJobs: profil dengan semua lowongan tanpa penanda bidang -> 0 hasil dan petunjuk profile_no_fit berisi contoh judul', async () => {
  class OnlyFootwear extends BaseMCPClient {  // portal palsu: hanya lowongan Footwear/E-Learning dari fixture
    name = 'uat003b-footwear'
    baseUrl = 'https://fixture.footwear'
    displayName = 'Footwear'
    kind = 'board' as const
    async searchJobs(): Promise<MCPResponse> {
      return { success: true, data: { jobs: (byQuery.get('developer') ?? []).filter((d) => /footwear|e-learning/i.test(d.t)).map(toJob), keywordMode: 'full' } }  // lowongan dari fixture, difilter regex footwear/e-learning
    }
    async getJobDetails(): Promise<MCPResponse> {
      return { success: false, error: 'n/a' }
    }
  }
  mcpRegistry.register('uat003b-footwear', new OnlyFootwear())  // daftarkan portal
  const r = await aggregateJobs({ keywords: KEYWORDS, keywordMode: 'relevance', location: 'Indonesia, Remote', platforms: ['uat003b-footwear'], profileQuery: deriveProfileSearchTerms(profile, skillRows) })  // jalankan agregator dengan profileQuery
  assert.equal(r.total, 0)  // total 0
  assert.equal(r.stats[0].droppedByProfile, 3)  // tiga dibuang saringan profil
  assert.deepEqual(r.hints.map((h) => h.code), ['profile_no_fit'])  // petunjuk profile_no_fit
  assert.match(r.hints[0].message, /Footwear Developer/)  // pesan memuat contoh Footwear Developer
  assert.match(r.hints[0].message, /"Web 3 Developer"/)  // pesan memuat jabatan profil
})
