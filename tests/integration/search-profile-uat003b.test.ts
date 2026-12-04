import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

/**
 * Integrasi UAT-003 (dibuka lagi 4 Des 2026): POST /api/automation/search pada server backend sungguhan (authMiddleware, rute,
 * AutomationService, klien supabase-js) terhadap Supabase tiruan strik, dengan kolom kata kunci KOSONG sehingga kata kunci diturunkan
 * dari profil. Data = profil responden uji nyata (Web 3 Developer, 50 skill) dan jawaban langsung API Dealls tanggal 4 Des 2026
 * (mcp/__tests__/fixtures/search-relevance/real-profile-search-2026-12-04.json). Portal diganti klien berbentuk Dealls yang
 * menjawab dari data itu; tidak ada permintaan keluar.
 */
const h = await import('../helpers/backendHarness.ts')
const { api, fake, USER_A, uuid } = h
const { mcpRegistry } = await import('../../services/mcp-registry.ts')
const { BaseMCPClient } = await import('../../mcp/shared/types.ts')
const { searchWithTokenFallback } = await import('../../mcp/shared/token-fallback.ts')
import type { JobPosting, MCPResponse, SearchParams } from '../../mcp/shared/types.ts'

type Doc = { t: string; c: string; l: string; u: string; s: string[] }
const fx = JSON.parse(readFileSync(new URL('../../mcp/__tests__/fixtures/search-relevance/real-profile-search-2026-12-04.json', import.meta.url), 'utf8')) as {
  profile: { current_title: string; skills: Array<{ n: string; l: number }> }
  dealls: Record<string, Doc[]>
}
const byQuery = new Map(Object.entries(fx.dealls).map(([q, docs]) => [q.trim().toLowerCase(), docs]))
const toJob = (d: Doc): JobPosting => ({ id: d.u, title: d.t, company: d.c, location: d.l, description: `${d.t} — ${d.c}`, url: d.u, skills: d.s })

class RealShapeDealls extends BaseMCPClient {
  name = 'uat003b-int-dealls'
  baseUrl = 'https://fixture.dealls'
  displayName = 'Dealls (data nyata)'
  kind = 'board' as const
  http: string[] = []
  /** True: portal longgar yang menjawab kueri apa pun dengan 30 lowongan semua bidang (jawaban nyata untuk kata "developer"). */
  broad = false
  async searchJobs(p: SearchParams): Promise<MCPResponse> {
    const { jobs, mode } = await searchWithTokenFallback(
      p.keywords,
      async (q) => {
        this.http.push(q ?? '')
        return (byQuery.get(this.broad ? 'developer' : (q ?? '').trim().toLowerCase()) ?? []).map(toJob)
      },
      () => p.tokenFallback !== false,
    )
    return { success: true, data: { jobs, total: jobs.length, keywordMode: mode } }
  }
  async getJobDetails(): Promise<MCPResponse> {
    return { success: false, error: 'n/a' }
  }
}
const portal = new RealShapeDealls()
mcpRegistry.register('uat003b-int-dealls', portal)

const KEYWORDS = 'Web 3 Developer LLM pipelines Playwright JavaScript'

beforeEach(() => {
  fake.reset()
  portal.http = []
  portal.broad = false
  fake.seed('profiles', { id: USER_A.id, current_title: fx.profile.current_title })
  fake.seed(
    'user_skills',
    fx.profile.skills.map((s) => ({ id: uuid('5c11'), user_id: USER_A.id, name: s.n, proficiency_level: s.l })),
  )
})
after(async () => {
  await fake.close()
  setTimeout(() => process.exit(process.exitCode ?? 0), 50).unref()
})

const search = (body: Record<string, unknown> = {}) => api('POST', '/api/automation/search', { body: { platforms: ['uat003b-int-dealls'], persist: false, ...body } })

test('kolom kata kunci kosong: kata kunci dari profil, portal dicari per jabatan dan skill, hanya lowongan perangkat lunak yang tampil', async () => {
  const r = await search()
  assert.equal(r.status, 200, r.text)
  assert.equal(r.body.query.keywords, KEYWORDS)
  const titles = (r.body.jobs as Array<{ title: string }>).map((j) => j.title)

  for (const keep of ['Software Engineer (Web) - Surabaya', 'Golang Developer', 'PHP Developer', 'Java Developer', 'Full Stack Developer (Java - React JS)']) {
    assert.ok(titles.includes(keep), `harus tampil: ${keep}`)
  }
  for (const drop of [
    'Footwear Developer (Mandarin Speaker) - Pekalongan Factory',
    'Footwear Developer (Japanese Speaker) - Pekalongan Factory',
    'E-Learning Developer/Designer (Instructional Design) Intern',
  ]) {
    assert.ok(!titles.includes(drop), `harus dibuang: ${drop}`)
  }
  assert.equal(r.body.total, 17)
  assert.deepEqual(portal.http, ['Web 3 Developer', 'Software Engineer', 'web', 'java', 'php', 'golang'], 'tanpa kata "developer" sendirian')
  assert.equal(r.body.stats[0].queries, 6)
  assert.equal(r.body.stats[0].droppedByProfile, 1)
  assert.deepEqual(r.body.hints, [])

  // Urutan: kecocokan skill profil lebih dulu.
  const fits = (r.body.jobs as Array<{ profile_fit: number }>).map((j) => j.profile_fit)
  assert.deepEqual(fits, [...fits].sort((a, b) => b - a))
  assert.equal(titles[0], 'Full Stack Developer (Java - React JS)')

  const scan = fake.rows('application_logs').find((x) => x.action === 'scan')!
  assert.equal(scan.details.keywords_source, 'profile')
  assert.equal(scan.details.keyword_mode, 'relevance')
  assert.deepEqual(scan.details.token_fallback, [])
  assert.equal(scan.details.stats[0].queries, 6)
  assert.equal(scan.details.stats[0].dropped_profile, 1)
})

test('kata kunci yang diketik pengguna tidak memakai saringan profil: aturan judul lama dan pencarian ulang per kata tetap', async () => {
  const r = await search({ keywords: 'Web Developer' })
  assert.equal(r.status, 200, r.text)
  assert.equal(r.body.query.keywords, 'Web Developer')
  assert.deepEqual(portal.http, ['Web Developer', 'web', 'developer'])
  const titles = (r.body.jobs as Array<{ title: string }>).map((j) => j.title)
  assert.ok(!titles.some((t) => /footwear|e-learning/i.test(t)), titles.join(' | '))
  assert.ok((r.body.jobs as Array<{ profile_fit?: number }>).every((j) => j.profile_fit === undefined))
  assert.equal(r.body.stats[0].queries, undefined)
  const scan = fake.rows('application_logs').find((x) => x.action === 'scan')!
  assert.equal(scan.details.keywords_source, 'request')
})

test('profil admin non-teknologi di portal longgar: hanya lowongan ber-"admin" yang tampil, 29 lainnya dibuang dengan petunjuk', async () => {
  fake.reset()
  portal.broad = true
  fake.seed('profiles', { id: USER_A.id, current_title: 'Staf Admin' })
  fake.seed('user_skills', [
    { id: uuid('5c11'), user_id: USER_A.id, name: 'Canva', proficiency_level: 3 },
    { id: uuid('5c11'), user_id: USER_A.id, name: 'Figma', proficiency_level: 3 },
  ])
  const r = await search()
  assert.equal(r.status, 200, r.text)
  assert.equal(r.body.query.keywords, 'Staf Admin Canva Figma')
  assert.deepEqual(portal.http, ['Staf Admin', 'admin', 'canva', 'figma'])
  assert.deepEqual((r.body.jobs as Array<{ title: string }>).map((j) => j.title), ['Business Development Admin [DIPAY]'])
  assert.equal(r.body.stats[0].droppedByProfile, 29)
  assert.deepEqual((r.body.hints as Array<{ code: string }>).map((x) => x.code), ['profile_no_fit'])
  assert.match(r.body.hints[0].message, /29 lowongan/)
  assert.match(r.body.hints[0].message, /"Staf Admin"/)
  assert.match(r.body.hints[0].message, /Ketik nama jabatan/)
})
