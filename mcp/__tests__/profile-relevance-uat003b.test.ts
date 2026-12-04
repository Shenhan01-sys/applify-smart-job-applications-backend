import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BaseMCPClient, MCPResponse, SearchParams, JobPosting } from '../shared/types.js'
import { searchWithTokenFallback } from '../shared/token-fallback.js'
import { DeallsMCPClient } from '../dealls/index.js'
import { mcpRegistry } from '../../services/mcp-registry.js'
import { aggregateJobs, buildSearchHints, searchPortalPage, type SourceStat } from '../../services/job-aggregation.service.js'
import { deriveKeywordsFromProfile, deriveProfileSearchTerms } from '../../services/automation.service.js'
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

const here = dirname(fileURLToPath(import.meta.url))
type Doc = { t: string; c: string; l: string; u: string; s: string[] }
const fx = JSON.parse(readFileSync(join(here, 'fixtures', 'search-relevance', 'real-profile-search-2026-12-04.json'), 'utf8')) as {
  profile: { current_title: string; skills: Array<{ n: string; l: number }> }
  dealls: Record<string, Doc[]>
}
const byQuery = new Map(Object.entries(fx.dealls).map(([q, docs]) => [q.trim().toLowerCase(), docs]))
const skillRows = fx.profile.skills.map((s) => ({ name: s.n, proficiency_level: s.l }))
const profile = { current_title: fx.profile.current_title }

const toJob = (d: Doc): JobPosting => ({
  id: d.u,
  title: d.t,
  company: d.c,
  location: d.l,
  description: `${d.t} — ${d.c}`,
  url: d.u,
  skills: d.s,
})

/** Portal berbentuk Dealls: jawabannya dari data nyata, dan pencarian ulang per kata memakai fungsi asli klien. */
class RealShapeDealls extends BaseMCPClient {
  baseUrl = 'https://fixture.dealls'
  kind = 'board' as const
  calls: Array<{ query: string | undefined; tokenFallback: boolean | undefined; http: boolean }> = []
  constructor(public name: string) {
    super()
    this.displayName = name
  }
  /** Permintaan HTTP ke portal (termasuk pencarian ulang per kata di dalam klien). */
  get httpQueries(): string[] {
    return this.calls.filter((c) => c.http).map((c) => c.query ?? '')
  }
  async searchJobs(p: SearchParams): Promise<MCPResponse> {
    this.calls.push({ query: p.keywords, tokenFallback: p.tokenFallback, http: false })
    const { jobs, mode } = await searchWithTokenFallback(
      p.keywords,
      async (q) => {
        this.calls.push({ query: q, tokenFallback: p.tokenFallback, http: true })
        return (byQuery.get((q ?? '').trim().toLowerCase()) ?? []).map(toJob)
      },
      () => p.tokenFallback !== false,
    )
    return { success: true, data: { jobs, total: jobs.length, keywordMode: mode } }
  }
  async getJobDetails(): Promise<MCPResponse> {
    return { success: false, error: 'n/a' }
  }
}

const KEYWORDS = 'Web 3 Developer LLM pipelines Playwright JavaScript'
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

test('kata kunci profil nyata tetap sama, dan tanpa profileQuery hasilnya persis 7 lowongan E2E 4 Des (Footwear Developer ikut)', async () => {
  assert.equal(deriveKeywordsFromProfile(profile, skillRows), KEYWORDS)
  const portal = new RealShapeDealls('uat003b-lama')
  mcpRegistry.register('uat003b-lama', portal)
  const r = await aggregateJobs({ keywords: KEYWORDS, keywordMode: 'relevance', location: 'Indonesia, Remote', platforms: ['uat003b-lama'], skills: skillRows.map((s) => s.name) })
  assert.deepEqual(r.jobs.map((j) => j.title).sort(), [...PRODUCTION_SEVEN].sort())
  // Frasa utuh kosong, lalu tiga kata terdepan: "web", "developer", "llm" (4 permintaan, satu di antaranya kata "developer" sendirian).
  assert.deepEqual(portal.httpQueries, [KEYWORDS, 'web', 'developer', 'llm'])
  assert.equal(r.stats[0].tokenFallback, true)
  assert.equal(r.stats[0].fetched, 32)
})

// ---------------------------------------------------------------------------------------------------------------------
// Perbaikan: kueri per jabatan dan skill, saringan bidang, urutan menurut skill
// ---------------------------------------------------------------------------------------------------------------------

test('pencarian turunan profil (Dealls nyata): hanya lowongan perangkat lunak, Footwear dan E-Learning Developer dibuang, Golang/PHP/Full Stack/Software Engineer (Web) tetap', async () => {
  const portal = new RealShapeDealls('uat003b-baru')
  mcpRegistry.register('uat003b-baru', portal)
  const terms = deriveProfileSearchTerms(profile, skillRows)
  const r = await aggregateJobs({
    keywords: KEYWORDS,
    keywordMode: 'relevance',
    location: 'Indonesia, Remote',
    platforms: ['uat003b-baru'],
    skills: skillRows.map((s) => s.name),
    profileQuery: terms,
  })
  const titles = r.jobs.map((j) => j.title)

  for (const keep of ['Software Engineer (Web) - Surabaya', 'Golang Developer', 'Full Stack Developer (Java - React JS)', 'Fullstack Software Engineer', 'PHP Developer', 'Java Developer', 'Backend Developer - Golang']) {
    assert.ok(titles.includes(keep), `harus tetap: ${keep}`)
  }
  for (const drop of [
    'E-Learning Developer/Designer (Instructional Design) Intern',
    'Footwear Developer (Mandarin Speaker) - Pekalongan Factory',
    'Footwear Developer (Japanese Speaker) - Pekalongan Factory',
    'Head of Shipment & Webstore',
  ]) {
    assert.ok(!titles.includes(drop), `harus dibuang: ${drop}`)
  }
  assert.equal(r.total, 17)
  assert.ok(titles.every((t) => hasTechTitleWord(t)), `semua judul keluarga teknologi: ${titles.join(' | ')}`)
  assert.ok(titles.every((t) => !/\bbusiness development\b/i.test(t)))

  // Satu permintaan per kueri, tanpa pencarian ulang per kata ("developer" tidak pernah dikirim sendirian).
  assert.deepEqual(portal.httpQueries, ['Web 3 Developer', 'Software Engineer', 'web', 'java', 'php', 'golang'])
  assert.ok(portal.calls.every((c) => c.tokenFallback === false))
  assert.ok(!portal.httpQueries.map((q) => q.toLowerCase()).includes('developer'))
  const stat = r.stats[0]
  assert.equal(stat.queries, 6)
  assert.equal(stat.tokenFallback, undefined)
  assert.equal(stat.fetched, 18)
  assert.equal(stat.droppedByProfile, 1)
  assert.deepEqual(stat.droppedProfileSamples, ['Head of Shipment & Webstore'])
  assert.deepEqual(r.hints, [], 'hasil cukup banyak: tanpa petunjuk')
})

test('urutan hasil mengikuti kecocokan dengan skill profil: judul yang memuat skill (Java, PHP, Golang) di atas Software Engineer tanpa skill', async () => {
  const portal = new RealShapeDealls('uat003b-urut')
  mcpRegistry.register('uat003b-urut', portal)
  const r = await aggregateJobs({
    keywords: KEYWORDS,
    keywordMode: 'relevance',
    location: 'Indonesia, Remote',
    platforms: ['uat003b-urut'],
    skills: skillRows.map((s) => s.name),
    profileQuery: deriveProfileSearchTerms(profile, skillRows),
  })
  const fits = r.jobs.map((j) => j.profile_fit ?? 0)
  assert.deepEqual(fits, [...fits].sort((a, b) => b - a), 'profile_fit menurun')
  const rank = (t: string) => r.jobs.findIndex((j) => j.title === t)
  assert.equal(r.jobs[0].title, 'Full Stack Developer (Java - React JS)', 'memuat Java dan React dan Full Stack')
  assert.ok(rank('Golang Developer') < rank('Software Engineer'), 'skill Go di judul mengalahkan Software Engineer biasa')
  assert.ok(rank('PHP Developer') < rank('Software Engineer Intern'))
  assert.ok(rank('Software Engineer (Web) - Surabaya') < rank('Software Engineer'), 'kata web dari jabatan profil menambah skor')
})

test('kata kunci yang diketik pengguna tidak berubah: tanpa profileQuery, tanpa saringan bidang dan tanpa kueri tambahan', async () => {
  const portal = new RealShapeDealls('uat003b-ketik')
  mcpRegistry.register('uat003b-ketik', portal)
  const r = await aggregateJobs({ keywords: 'software engineer', location: 'Indonesia, Remote', platforms: ['uat003b-ketik'] })
  assert.equal(r.total, 12)
  assert.deepEqual(portal.httpQueries, ['software engineer'])
  assert.equal(r.stats[0].queries, undefined)
  assert.equal(r.stats[0].droppedByProfile, undefined)
  assert.ok(r.jobs.every((j) => j.profile_fit === undefined))
})

class FixtureAts extends BaseMCPClient {
  name = 'uat003b-ats'
  baseUrl = 'https://fixture.ats'
  displayName = 'ATS uji'
  kind = 'ats' as const
  requiresCompany = true
  async searchJobs(): Promise<MCPResponse> {
    const mk = (id: string, title: string, description: string): JobPosting => ({ id, title, company: 'Uji Co', location: 'Remote', description, url: `https://ats.test/${id}` })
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
mcpRegistry.register('uat003b-ats', new FixtureAts())

test('sumber ATS pada kueri profil: kata "developer" saja tidak cukup, tetapi skill profil di deskripsi atau kata keluarga teknologi di judul cukup', async () => {
  const r = await aggregateJobs({
    keywords: KEYWORDS,
    keywordMode: 'relevance',
    location: 'any',
    platforms: ['uat003b-ats'],
    companies: { 'uat003b-ats': ['uji'] },
    profileQuery: deriveProfileSearchTerms(profile, skillRows),
  })
  assert.deepEqual(r.jobs.map((j) => j.title).sort(), ['Backend Developer', 'Operations Specialist'])
  assert.equal(r.stats[0].droppedByProfile, 3)
  assert.equal(r.stats[0].queries, undefined, 'ATS memindai papan, bukan kueri per skill')
})

// ---------------------------------------------------------------------------------------------------------------------
// Penanda bidang
// ---------------------------------------------------------------------------------------------------------------------

test('hasTechTitleWord pada judul nyata: lowongan perangkat lunak ya, "developer" bidang lain tidak', () => {
  for (const yes of [
    'Software Engineer (Web) - Surabaya', 'Golang Developer', 'Full Stack Developer', 'PHP Developer', 'Fullstack Developer (6 Months Contract)',
    'Software Engineer (Backend) . NET', 'Frontend Engineer Intern', 'QA Automation Playwright (Surabaya)', 'Data Engineer', 'Mobile Developer',
    'Android Developer', 'Security Engineer', 'Cloud Engineer', 'Machine Learning Engineer', 'AI/ML Engineer', 'IT Support Staff', 'Web Designer',
    'DevOps Engineer', 'Back-end Developer', 'Front End Developer', 'Node.js Developer', 'Smart Contract Developer', 'Web 3 Developer',
  ]) {
    assert.ok(hasTechTitleWord(yes), `teknologi: ${yes}`)
  }
  for (const no of [
    'Footwear Developer (Mandarin Speaker) - Pekalongan Factory', 'E-Learning Developer/Designer (Instructional Design) Intern', 'Business Developer',
    'Product Developer', 'Real Estate Developer', 'Data Entry Staff', 'Security Guard', 'Mobile Sales Executive', 'Cloud Kitchen Staff', 'Developer',
    'Head of Shipment & Webstore', 'Business Development Executive', 'Senior Engineer', 'Sales Engineer', 'Staff Specialist Analyst Intern', '',
  ]) {
    assert.ok(!hasTechTitleWord(no), `bukan teknologi: ${no}`)
  }
})

test('buildProfileFilter profil teknologi: kata umum sendirian gagal, skill di judul atau deskripsi lolos, Excel dan API hanya di judul', () => {
  const f = buildProfileFilter(deriveProfileSearchTerms(profile, skillRows))
  assert.equal(f.active, true)
  assert.equal(f.tech, true)
  assert.deepEqual(f.domainTokens, ['web'])

  for (const generic of ['Developer', 'Engineer', 'Staff', 'Intern', 'Specialist', 'Analyst', 'Senior Staff Specialist', 'Developer Intern', 'Analyst Staff']) {
    assert.equal(f.fit({ title: generic, description: `${generic} — PT Uji` }).pass, false, `kata umum saja: ${generic}`)
  }
  assert.equal(f.fit({ title: 'Marketing Specialist', description: 'Kami memakai Playwright dan JavaScript untuk otomasi laporan.' }).pass, true, 'skill teknologi profil di deskripsi')
  assert.equal(f.fit({ title: 'Marketing Specialist', description: 'Mahir Excel dan API.' }).pass, false, 'Excel dan API terlalu umum di deskripsi')
  assert.equal(f.fit({ title: 'Footwear Developer', description: 'Footwear Developer — Pou Chen', skills: ['English (Conversational)', 'Excel & Google Sheets'] }).pass, false)
  assert.equal(f.fit({ title: 'Staff Gudang', description: 'Gudang. Pindah barang (move) antar rak.' }).pass, false, 'skill "Move" tidak dihitung di deskripsi')
  assert.equal(f.fit({ title: 'Go-to-Market Manager', description: 'Lead go to market' }).pass, false, '"Go" biasa bukan Golang')
  assert.equal(f.fit({ title: 'Solidity Auditor' }).pass, true, 'skill di judul')
  assert.equal(f.fit({ title: 'PHP Developer', skills: ['Communication', 'Programming'] }).pass, true)
  assert.equal(f.fit({ title: 'Web 3 Product Owner' }).pass, true, 'jabatan profil Web 3 di judul')
  assert.equal(f.fit({ title: '', description: '' }).pass, true, 'tanpa judul dan deskripsi: tidak ada dasar menilai, dibiarkan lewat')
  assert.ok(f.fit({ title: 'Full Stack Developer (Java - React JS)' }).score > f.fit({ title: 'Software Engineer' }).score)
})

test('buildProfileFilter profil non-teknologi (responden nyata "Staf Admin", Canva, Figma, HTML5): bidang dari jabatan dan skill, bukan keluarga teknologi', () => {
  const f = buildProfileFilter({ title: 'Staf Admin', skills: ['Canva', 'Figma', 'HTML5', 'CSS3', 'React'] })
  assert.equal(f.tech, false, 'hanya satu dari tiga skill teratas yang teknologi')
  assert.deepEqual(f.domainTokens, ['admin'])
  assert.equal(f.fit({ title: 'Admin Staff' }).pass, true)
  assert.equal(f.fit({ title: 'Staf Admin Gudang' }).pass, true)
  assert.equal(f.fit({ title: 'Canva Content Designer' }).pass, true, 'skill di judul')
  assert.equal(f.fit({ title: 'Software Engineer' }).pass, false, 'profil admin tidak dibanjiri lowongan teknologi')
  assert.equal(f.fit({ title: 'Legal Intern' }).pass, false)
  assert.equal(f.fit({ title: 'Staff Marketing', description: 'Kami memakai Canva.' }).pass, false, 'Canva umum: hanya di judul')
})

test('buildProfileFilter: profil tanpa penanda bidang tidak menyaring', () => {
  for (const terms of [{ title: '', skills: [] }, { title: 'Developer', skills: [] }, { title: 'Staff', skills: [] }]) {
    const f = buildProfileFilter(terms)
    assert.equal(f.active, false, JSON.stringify(terms))
    assert.equal(f.fit({ title: 'Footwear Developer', description: 'x' }).pass, true)
  }
  // Jabatan hanya "Developer" tetapi ada skill teknologi: profil dianggap teknologi.
  const dev = buildProfileFilter({ title: 'Developer', skills: ['Python', 'SQL'] })
  assert.equal(dev.tech, true)
  assert.equal(dev.fit({ title: 'Python Developer' }).pass, true)
  assert.equal(dev.fit({ title: 'Footwear Developer', description: 'Footwear Developer — Pou Chen' }).pass, false)
})

test('profileDomainTokens: kata umum dan angka dibuang', () => {
  assert.deepEqual(profileDomainTokens('Web 3 Developer'), ['web'])
  assert.deepEqual(profileDomainTokens('Senior Data Analyst Intern'), ['data'])
  assert.deepEqual(profileDomainTokens('Staf Admin'), ['admin'])
  assert.deepEqual(profileDomainTokens('Developer'), [])
  assert.deepEqual(profileDomainTokens('Full Stack Developer'), ['fullstack'])
})

// ---------------------------------------------------------------------------------------------------------------------
// Rencana kueri portal
// ---------------------------------------------------------------------------------------------------------------------

test('buildProfileQueryPlan profil nyata: jabatan, padanannya, kata bidang, lalu skill yang lazim di judul; tidak ada kata umum sendirian', () => {
  const terms = deriveProfileSearchTerms(profile, skillRows)
  assert.equal(terms.title, 'Web 3 Developer')
  assert.deepEqual(terms.skills.slice(0, 4), ['Java', 'PHP', 'Go', 'Python'], 'sesama tingkat 3: skill yang lazim di judul lebih dulu')
  const plan = buildProfileQueryPlan(terms)
  assert.deepEqual(plan, ['Web 3 Developer', 'Software Engineer', 'web', 'java', 'php', 'golang'])
  assert.equal(plan.length, MAX_PROFILE_QUERIES)
  assert.deepEqual(buildProfileQueryPlan(terms, 1), ['Web 3 Developer'])
  assert.deepEqual(buildProfileQueryPlan(terms, 0), ['Web 3 Developer'], 'paling sedikit satu kueri')
  assert.ok(!plan.some((q) => ['developer', 'engineer', 'staff', 'intern'].includes(q.toLowerCase())))
})

test('buildProfileQueryPlan: profil lain, tanpa duplikat, "React 19" dicari "react", "LLM pipelines" dicari "llm"', () => {
  assert.deepEqual(buildProfileQueryPlan({ title: 'Data Analyst', skills: ['SQL', 'Python', 'Tableau', 'Excel', 'Power BI'] }), ['Data Analyst', 'data', 'sql', 'python', 'tableau', 'excel'])
  assert.deepEqual(buildProfileQueryPlan({ title: '', skills: ['React 19', 'LLM pipelines', 'react', 'Next.js'] }), ['react', 'llm', 'nextjs'])
  assert.deepEqual(buildProfileQueryPlan({ title: 'Fullstack Developer', skills: ['PostgreSQL', 'Supabase', 'JavaScript'] }), ['Fullstack Developer', 'Software Engineer', 'fullstack', 'postgresql', 'supabase', 'javascript'])
  assert.deepEqual(buildProfileQueryPlan({ title: 'Staf Admin', skills: ['Canva'] }), ['Staf Admin', 'admin', 'canva'])
  assert.deepEqual(buildProfileQueryPlan({ title: 'Software Engineer', skills: [] }), ['Software Engineer'])
  assert.deepEqual(buildProfileQueryPlan({ title: '', skills: [] }), [])
})

test('titleSkillPriority: skill yang lazim di judul lebih kecil nilainya', () => {
  assert.ok(titleSkillPriority('Java') < titleSkillPriority('Python'))
  assert.ok(titleSkillPriority('Go') < titleSkillPriority('JavaScript'))
  assert.equal(titleSkillPriority('React 19'), titleSkillPriority('React'))
  assert.ok(titleSkillPriority('Playwright') > titleSkillPriority('Typescript'))
})

test('deriveProfileSearchTerms: tingkat kemahiran tetap yang utama, kata kunci cadangan tidak berubah', () => {
  const rows = [
    { name: 'Python', proficiency_level: 5 },
    { name: 'Java', proficiency_level: 2 },
    { name: 'PHP', proficiency_level: 2 },
    { name: 'Playwright', proficiency_level: 4 },
    { name: 'SQL Dasar', proficiency_level: 4 },
    { name: 'sql', proficiency_level: 1 },
    { name: 'Public speaking', proficiency_level: 5 },
  ]
  const t = deriveProfileSearchTerms({ current_title: 'QA Engineer (Magang) - PT Uji' }, rows)
  assert.equal(t.title, 'QA Engineer')
  assert.deepEqual(t.skills, ['Python', 'SQL', 'Playwright', 'Java', 'PHP'])
  assert.equal(deriveKeywordsFromProfile({ current_title: 'QA Engineer (Magang) - PT Uji' }, rows), 'QA Engineer Python Playwright SQL')
  assert.deepEqual(deriveProfileSearchTerms(null, null), { title: '', skills: [] })
})

// ---------------------------------------------------------------------------------------------------------------------
// searchPortalPage, klien Dealls, petunjuk
// ---------------------------------------------------------------------------------------------------------------------

const j = (id: string, url = `https://x.test/${id}`): JobPosting => ({ id, title: id, company: 'C', location: 'Indonesia', description: '', url })

test('searchPortalPage: tanpa rencana atau satu kueri memanggil klien apa adanya; beberapa kueri digabung tanpa duplikat dan tanpa pencarian ulang per kata', async () => {
  const seen: SearchParams[] = []
  const client = {
    async searchJobs(p: SearchParams): Promise<MCPResponse> {
      seen.push(p)
      if (p.keywords === 'gagal') return { success: false, error: 'dealls: HTTP 429' }
      return { success: true, data: { jobs: p.keywords === 'a' ? [j('1'), j('2')] : [j('2', 'https://X.test/2'), j('3')], keywordMode: 'full' } }
    },
  }
  const base = { keywords: 'asli', location: 'Indonesia', limit: 30, page: 2 }
  await searchPortalPage(client, base, [])
  assert.deepEqual(seen.map((p) => [p.keywords, p.tokenFallback]), [['asli', undefined]])
  seen.length = 0
  await searchPortalPage(client, base, ['satu'])
  assert.deepEqual(seen.map((p) => [p.keywords, p.tokenFallback, p.page]), [['satu', undefined, 2]], 'satu kueri: pencarian ulang per kata klien tetap hidup')

  seen.length = 0
  const res = await searchPortalPage(client, base, ['a', 'gagal', 'b'])
  assert.deepEqual(seen.map((p) => [p.keywords, p.tokenFallback]), [['a', false], ['gagal', false], ['b', false]])
  assert.equal(res.success, true)
  assert.deepEqual(res.data.jobs.map((x: JobPosting) => x.id), ['1', '2', '3'], 'duplikat menurut URL (tanpa membedakan huruf besar) dibuang')
  assert.equal(res.data.queries, 3)

  const allFail = await searchPortalPage({ searchJobs: async () => ({ success: false, error: 'dealls: HTTP 500' }) }, base, ['a', 'b'])
  assert.deepEqual(allFail, { success: false, error: 'dealls: HTTP 500' })
})

test('klien Dealls: tokenFallback=false mematikan pencarian ulang per kata (1 permintaan), bawaan tetap 4', async () => {
  const run = async (tokenFallback: boolean | undefined) => {
    const client = new DeallsMCPClient()
    const calls: string[] = []
    ;(client as any).fetch = async (u: string) => {
      calls.push(new URL(u).searchParams.get('search') ?? '')
      return { data: { docs: [], totalDocs: 0, totalPages: 1, page: 1 } }
    }
    await client.searchJobs({ keywords: 'Web 3 Developer LLM pipelines', limit: 30, ...(tokenFallback === undefined ? {} : { tokenFallback }) })
    return calls
  }
  assert.deepEqual(await run(undefined), ['Web 3 Developer LLM pipelines', 'web', 'developer', 'llm'])
  assert.deepEqual(await run(true), ['Web 3 Developer LLM pipelines', 'web', 'developer', 'llm'])
  assert.deepEqual(await run(false), ['Web 3 Developer LLM pipelines'])
})

const stat = (over: Partial<SourceStat>): SourceStat => ({ platform: 'dealls', displayName: 'Dealls', kind: 'board', boards: [], fetched: 32, afterFilter: 0, errors: [], ms: 1, ...over })

test('buildSearchHints profile_no_fit: hasil sedikit dan ada yang dibuang saringan profil -> petunjuk Indonesia yang menyarankan mengetik nama jabatan', () => {
  const stats = [stat({ afterFilter: 2, droppedByProfile: 9, droppedProfileSamples: ['Footwear Developer', 'E-Learning Developer'] })]
  const hints = buildSearchHints({ keywords: KEYWORDS, locFilter: 'Indonesia, Remote', jobsKept: 2, stats, profileTitle: 'Web 3 Developer' })
  assert.equal(hints.length, 1)
  assert.equal(hints[0].code, 'profile_no_fit')
  assert.equal(hints[0].count, 9)
  assert.deepEqual(hints[0].samples, ['Footwear Developer', 'E-Learning Developer'])
  assert.match(hints[0].message, /9 lowongan/)
  assert.match(hints[0].message, /Footwear Developer \/ E-Learning Developer/)
  assert.match(hints[0].message, /Ketik nama jabatan/)
  assert.match(hints[0].message, /"Web 3 Developer"/)

  const noTitle = buildSearchHints({ keywords: KEYWORDS, locFilter: '', jobsKept: 0, stats })
  assert.doesNotMatch(noTitle[0].message, /misalnya/)
  // Hasil sudah cukup: tidak ada petunjuk. Tanpa penyaringan profil: perilaku lama.
  assert.deepEqual(buildSearchHints({ keywords: KEYWORDS, locFilter: '', jobsKept: 5, stats }), [])
  assert.deepEqual(buildSearchHints({ keywords: KEYWORDS, locFilter: '', jobsKept: 1, stats: [stat({ afterFilter: 1 })] }), [])
})

test('buildSearchHints: petunjuk "kata jabatan tidak ada di judul" tidak ikut muncul saat penyebab nol hasil adalah saringan profil', () => {
  const base = { fetched: 20, droppedByKeywords: 20, afterFilter: 0 }
  const lama = buildSearchHints({ keywords: 'Web Developer', locFilter: '', jobsKept: 0, stats: [stat(base)] })
  assert.deepEqual(lama.map((h) => h.code), ['keywords_no_title_match'])
  const baru = buildSearchHints({ keywords: 'Web Developer', locFilter: '', jobsKept: 0, stats: [stat({ ...base, droppedByProfile: 3, droppedProfileSamples: ['Footwear Developer'] })] })
  assert.deepEqual(baru.map((h) => h.code), ['profile_no_fit'])
})

test('aggregateJobs: profil dengan semua lowongan tanpa penanda bidang -> 0 hasil dan petunjuk profile_no_fit berisi contoh judul', async () => {
  class OnlyFootwear extends BaseMCPClient {
    name = 'uat003b-footwear'
    baseUrl = 'https://fixture.footwear'
    displayName = 'Footwear'
    kind = 'board' as const
    async searchJobs(): Promise<MCPResponse> {
      return { success: true, data: { jobs: (byQuery.get('developer') ?? []).filter((d) => /footwear|e-learning/i.test(d.t)).map(toJob), keywordMode: 'full' } }
    }
    async getJobDetails(): Promise<MCPResponse> {
      return { success: false, error: 'n/a' }
    }
  }
  mcpRegistry.register('uat003b-footwear', new OnlyFootwear())
  const r = await aggregateJobs({ keywords: KEYWORDS, keywordMode: 'relevance', location: 'Indonesia, Remote', platforms: ['uat003b-footwear'], profileQuery: deriveProfileSearchTerms(profile, skillRows) })
  assert.equal(r.total, 0)
  assert.equal(r.stats[0].droppedByProfile, 3)
  assert.deepEqual(r.hints.map((h) => h.code), ['profile_no_fit'])
  assert.match(r.hints[0].message, /Footwear Developer/)
  assert.match(r.hints[0].message, /"Web 3 Developer"/)
})
