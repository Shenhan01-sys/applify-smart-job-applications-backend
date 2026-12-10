// Jenis: integrasi penuh via backendHarness; portal Dealls diganti klien tiruan yang menjawab dari fixture jawaban nyata. Jalankan dengan `npx tsx --test` pada file ini.
// Tes integrasi: POST /api/automation/search saat kolom kata kunci kosong: kata kunci diturunkan dari profil user dan hasil disaring agar relevan.
// Konsep: subclass BaseMCPClient = adapter portal palsu yang didaftarkan ke registry, sehingga AutomationService memakainya seperti portal sungguhan.
import { test, beforeEach, after } from 'node:test'  // test, beforeEach, after
import assert from 'node:assert/strict'  // assert strict
import { readFileSync } from 'node:fs'  // readFileSync: baca fixture

/**
 * Integrasi UAT-003 (dibuka lagi 4 Des 2026): POST /api/automation/search pada server backend sungguhan (authMiddleware, rute,
 * AutomationService, klien supabase-js) terhadap Supabase tiruan strik, dengan kolom kata kunci KOSONG sehingga kata kunci diturunkan
 * dari profil. Data = profil responden uji nyata (Web 3 Developer, 50 skill) dan jawaban langsung API Dealls tanggal 4 Des 2026
 * (mcp/__tests__/fixtures/search-relevance/real-profile-search-2026-12-04.json). Portal diganti klien berbentuk Dealls yang
 * menjawab dari data itu; tidak ada permintaan keluar.
 */
const h = await import('../helpers/backendHarness.ts')
const { api, fake, USER_A, uuid } = h  // helper harness
const { mcpRegistry } = await import('../../services/mcp-registry.ts')  // registry adapter portal
const { BaseMCPClient } = await import('../../mcp/shared/types.ts')  // kelas dasar klien portal
const { searchWithTokenFallback } = await import('../../mcp/shared/token-fallback.ts')  // pencarian dengan cadangan per kata
import type { JobPosting, MCPResponse, SearchParams } from '../../mcp/shared/types.ts'  // tipe data lowongan, respons, parameter pencarian

type Doc = { t: string; c: string; l: string; u: string; s: string[] }  // bentuk dokumen fixture
const fx = JSON.parse(readFileSync(new URL('../../mcp/__tests__/fixtures/search-relevance/real-profile-search-2026-12-04.json', import.meta.url), 'utf8')) as {  // fixture: profil dan jawaban portal per kueri
  profile: { current_title: string; skills: Array<{ n: string; l: number }> }
  dealls: Record<string, Doc[]>
}
const byQuery = new Map(Object.entries(fx.dealls).map(([q, docs]) => [q.trim().toLowerCase(), docs]))  // peta kueri -> dokumen
const toJob = (d: Doc): JobPosting => ({ id: d.u, title: d.t, company: d.c, location: d.l, description: `${d.t} — ${d.c}`, url: d.u, skills: d.s })  // toJob: ubah dokumen fixture ke bentuk JobPosting

class RealShapeDealls extends BaseMCPClient {  // portal tiruan dengan bentuk data Dealls
  name = 'uat003b-int-dealls'  // nama adapter
  baseUrl = 'https://fixture.dealls'  // alamat dasar palsu
  displayName = 'Dealls (data nyata)'  // nama tampilan
  kind = 'board' as const  // jenis portal: board
  http: string[] = []  // catatan kueri yang dikirim
  /** True: portal longgar yang menjawab kueri apa pun dengan 30 lowongan semua bidang (jawaban nyata untuk kata "developer"). */
  broad = false  // true: portal longgar menjawab semua kueri dengan 30 lowongan
  async searchJobs(p: SearchParams): Promise<MCPResponse> {  // searchJobs: cari lewat cadangan per kata
    const { jobs, mode } = await searchWithTokenFallback(  // panggil pencarian dengan cadangan token
      p.keywords,
      async (q) => {
        this.http.push(q ?? '')  // catat kueri yang dikirim
        return (byQuery.get(this.broad ? 'developer' : (q ?? '').trim().toLowerCase()) ?? []).map(toJob)  // jawab dari fixture (atau jawaban longgar)
      },
      () => p.tokenFallback !== false,  // cadangan per kata aktif kecuali dimatikan
    )
    return { success: true, data: { jobs, total: jobs.length, keywordMode: mode } }  // jawaban sukses
  }
  async getJobDetails(): Promise<MCPResponse> {  // getJobDetails tidak dipakai di tes ini
    return { success: false, error: 'n/a' }
  }
}
const portal = new RealShapeDealls()  // buat portal tiruan
mcpRegistry.register('uat003b-int-dealls', portal)  // daftarkan di registry

const KEYWORDS = 'Web 3 Developer LLM pipelines Playwright JavaScript'  // kata kunci yang diharapkan dari profil

// Sebelum tiap tes: reset data, reset portal, dan tanam profil serta skill dari fixture.
beforeEach(() => {
  fake.reset()  // reset data
  portal.http = []  // reset catatan kueri
  portal.broad = false  // portal tidak longgar
  fake.seed('profiles', { id: USER_A.id, current_title: fx.profile.current_title })  // tanam profil
  fake.seed(  // tanam skill profil
    'user_skills',
    fx.profile.skills.map((s) => ({ id: uuid('5c11'), user_id: USER_A.id, name: s.n, proficiency_level: s.l })),
  )
})
after(async () => {  // tutup setelah semua tes
  await fake.close()  // tutup Supabase tiruan
  setTimeout(() => process.exit(process.exitCode ?? 0), 50).unref()  // paksa proses selesai
})

const search = (body: Record<string, unknown> = {}) => api('POST', '/api/automation/search', { body: { platforms: ['uat003b-int-dealls'], persist: false, ...body } })  // search(): panggil pencarian dengan adapter tiruan

// Perilaku: kolom kata kunci kosong -> kata kunci dari profil, portal dicari per jabatan dan skill, hanya lowongan perangkat lunak yang tampil.
// Dicegah: pencarian "developer" mengembalikan pekerjaan nonteknologi (misalnya Footwear Developer) yang tidak cocok profil.
test('kolom kata kunci kosong: kata kunci dari profil, portal dicari per jabatan dan skill, hanya lowongan perangkat lunak yang tampil', async () => {
  const r = await search()  // cari
  assert.equal(r.status, 200, r.text)  // harapan: 200
  assert.equal(r.body.query.keywords, KEYWORDS)  // harapan: kata kunci turunan profil
  const titles = (r.body.jobs as Array<{ title: string }>).map((j) => j.title)  // judul hasil

  for (const keep of ['Software Engineer (Web) - Surabaya', 'Golang Developer', 'PHP Developer', 'Java Developer', 'Full Stack Developer (Java - React JS)']) {  // lowongan yang harus tampil
    assert.ok(titles.includes(keep), `harus tampil: ${keep}`)  // harapan: judul ada
  }
  for (const drop of [  // lowongan yang harus dibuang
    'Footwear Developer (Mandarin Speaker) - Pekalongan Factory',
    'Footwear Developer (Japanese Speaker) - Pekalongan Factory',
    'E-Learning Developer/Designer (Instructional Design) Intern',
  ]) {
    assert.ok(!titles.includes(drop), `harus dibuang: ${drop}`)  // dibuang
  }
  assert.equal(r.body.total, 17)  // harapan: total 17
  assert.deepEqual(portal.http, ['Web 3 Developer', 'Software Engineer', 'web', 'java', 'php', 'golang'], 'tanpa kata "developer" sendirian')  // harapan: kueri ke portal tanpa kata "developer" sendirian
  assert.equal(r.body.stats[0].queries, 6)  // harapan: 6 kueri
  assert.equal(r.body.stats[0].droppedByProfile, 1)  // harapan: 1 dibuang karena profil
  assert.deepEqual(r.body.hints, [])  // harapan: tidak ada petunjuk

  // Urutan: kecocokan skill profil lebih dulu.
  const fits = (r.body.jobs as Array<{ profile_fit: number }>).map((j) => j.profile_fit)  // kecocokan skill diurutkan lebih dulu
  assert.deepEqual(fits, [...fits].sort((a, b) => b - a))  // nilai kecocokan
  assert.equal(titles[0], 'Full Stack Developer (Java - React JS)')  // harapan: terurut menurun

  const scan = fake.rows('application_logs').find((x) => x.action === 'scan')!
  assert.equal(scan.details.keywords_source, 'profile')  // log pemindaian
  assert.equal(scan.details.keyword_mode, 'relevance')  // harapan: sumber kata kunci profil
  assert.deepEqual(scan.details.token_fallback, [])  // harapan: mode relevansi
  assert.equal(scan.details.stats[0].queries, 6)  // harapan: tidak ada cadangan token terpakai
  assert.equal(scan.details.stats[0].dropped_profile, 1)  // harapan: statistik 6 kueri
})  // harapan: 1 dibuang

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
