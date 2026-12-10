// Tes unit + integrasi ringan untuk tipe kerja dan level pengalaman: membedakan "tertulis di sumber" dari "bawaan" (tebakan).
// Konsep: filter hanya membuang lowongan bila nilainya DIKETAHUI; bawaan on-site/mid ditandai work_type_known=false agar lowongan tidak salah dibuang. Jalankan: npx tsx --test tests/work-type-known.test.ts
// Padanan Laravel: unit test accessor/mutator model dan feature test pencarian dengan repository palsu (mock).
import { test } from 'node:test'
// Yang diuji: mcp/shared/utils.ts, normalizer tiap portal di folder mcp, rankJobC1 (job-ranking.service.ts), dan AutomationService.searchJobs dengan MCP palsu serta FakeDb.
import assert from 'node:assert/strict'  // assert versi ketat
import { FakeDb } from './helpers/fakeDb.ts'  // database palsu di memori
import { AutomationService } from '../services/automation.service.ts'  // service pencarian otomasi
import { mcpRegistry } from '../services/mcp-registry.ts'  // daftar klien MCP (portal lowongan)
import { rankJobC1 } from '../services/job-ranking.service.ts'  // penilai kecocokan lowongan
import { BaseMCPClient, type JobPosting, type MCPResponse, type SearchParams } from '../mcp/shared/types.ts'  // kelas dasar klien MCP palsu dan tipenya
// Pendeteksi dan penormal tipe kerja serta level pengalaman:
import {
  detectExperienceLevel,  // deteksi level pengalaman dari teks
  detectWorkType,  // deteksi tipe kerja (null bila tidak jelas)
  experienceFields,  // gabungan field pengalaman + penanda known
  guessExperienceLevel,  // tebakan level dengan bawaan
  normalizeWorkType,  // penormal tipe kerja (bawaan on-site)
  workTypeFields,  // gabungan field tipe kerja + penanda known
} from '../mcp/shared/utils.ts'
import { normalizeGreenhouseJob } from '../mcp/greenhouse/index.ts'  // normalizer Greenhouse
import { normalizeLeverPosting } from '../mcp/lever/index.ts'  // normalizer Lever
import { normalizeAshbyJob } from '../mcp/ashby/index.ts'  // normalizer Ashby
import { normalizeDeallsJob } from '../mcp/dealls/index.ts'  // normalizer Dealls
import { normalizeGlintsJob } from '../mcp/glints/index.ts'  // normalizer Glints
import { normalizeWorkableJob } from '../mcp/workable/index.ts'  // normalizer Workable
import { normalizeSmartRecruitersPosting } from '../mcp/smartrecruiters/index.ts'  // normalizer SmartRecruiters

/**
 * Tipe kerja dan level pengalaman: bedakan "tertulis di sumber" dari "bawaan" ('on-site', 'mid'). Filter pengguna
 * hanya membuang lowongan bila nilainya diketahui; kolom enum basis data tetap menyimpan nilai bawaan. Data sintetis.
 */

// Perilaku: detectWorkType dan normalizeWorkType mempertahankan nilai lama; tanpa petunjuk hasilnya null (detect) atau on-site (normalize).
test('detectWorkType / normalizeWorkType: nilai lama tidak berubah; tanpa petunjuk null di detect, "on-site" di normalize', () => {
  assert.equal(detectWorkType('Remote - United States'), 'remote')  // teks remote
  assert.equal(detectWorkType('', true), 'remote')  // bendera remote dari sumber
  assert.equal(detectWorkType('Work From Home'), 'remote')  // Work From Home
  assert.equal(detectWorkType('wfh'), 'remote')
  assert.equal(detectWorkType('Hybrid', 'remote'), 'hybrid') // hybrid menang atas remote, seperti sebelumnya
  for (const hint of ['OnSite', 'On-site', 'on site', 'In-office', 'WFO', 'Di kantor']) {  // berbagai penulisan on-site
    assert.equal(detectWorkType(hint), 'on-site', hint)  // semuanya on-site
  }
  for (const hint of ['Jakarta, Indonesia', 'unspecified', '', undefined, null, false]) {  // teks tanpa petunjuk
    assert.equal(detectWorkType(hint as any), null, String(hint))  // hasilnya null
  }
  assert.equal(detectWorkType(), null)  // tanpa argumen null
  assert.equal(normalizeWorkType(), 'on-site')  // normalisasi tanpa argumen: bawaan on-site
  assert.equal(normalizeWorkType('Jakarta'), 'on-site')  // kota saja: bawaan on-site
  assert.equal(normalizeWorkType('Remote'), 'remote')
  assert.equal(normalizeWorkType('Hybrid'), 'hybrid')
})

// Perilaku: workTypeFields menandai bawaan on-site sebagai tidak diketahui; petunjuk eksplisit ditandai diketahui.
test('workTypeFields: bawaan "on-site" ditandai tidak diketahui, petunjuk eksplisit ditandai diketahui', () => {
  assert.deepEqual(workTypeFields('Jakarta, Indonesia'), { work_type: 'on-site', work_type_known: false })  // kota saja: on-site tidak diketahui
  assert.deepEqual(workTypeFields('On-site'), { work_type: 'on-site', work_type_known: true })  // tertulis On-site: diketahui
  assert.deepEqual(workTypeFields('', 'remote'), { work_type: 'remote', work_type_known: true })  // petunjuk remote dari bendera
  assert.deepEqual(workTypeFields('hybrid'), { work_type: 'hybrid', work_type_known: true })  // hybrid diketahui
})

// Perilaku: level pengalaman memakai bawaan mid bila tidak tertulis; kata kunci judul menentukan level dan penandanya.
test('detectExperienceLevel / guessExperienceLevel / experienceFields: bawaan "mid" ditandai tidak diketahui', () => {
  assert.equal(detectExperienceLevel('Data Analyst'), null)  // detect tanpa petunjuk: null
  assert.equal(guessExperienceLevel('Data Analyst'), 'mid')  // tebakan bawaan: mid
  assert.deepEqual(experienceFields('Data Analyst'), { experience_level: 'mid', experience_level_known: false })  // bawaan ditandai tidak diketahui
  assert.deepEqual(experienceFields('Senior Data Analyst'), { experience_level: 'senior', experience_level_known: true })  // Senior terbaca
  assert.deepEqual(experienceFields('Marketing Intern'), { experience_level: 'intern', experience_level_known: true })  // Intern terbaca
  assert.deepEqual(experienceFields('Junior QA'), { experience_level: 'junior', experience_level_known: true })  // Junior terbaca
  assert.deepEqual(experienceFields('Engineering Manager'), { experience_level: 'lead', experience_level_known: true })  // Manager terbaca
  assert.deepEqual(experienceFields('Analyst', 'Posisi mid-level di tim data'), { experience_level: 'mid', experience_level_known: true })  // petunjuk dari deskripsi
  // Hasil guessExperienceLevel identik dengan versi lama untuk semua cabang.
  for (const [t, c, want] of [  // tabel judul, deskripsi, hasil
    ['Magang Data', '', 'intern'], ['Fresh Graduate Program', '', 'junior'], ['Head of Data', '', 'lead'],  // bahasa Indonesia: magang, fresh graduate
    ['Sr. Engineer', '', 'senior'], ['Engineer', 'butuh 3 tahun', 'mid'],  // Sr dan jumlah tahun
  ] as const) {
    assert.equal(guessExperienceLevel(t, c), want, t)  // satu assert per baris tabel
  }
})

// Perilaku: normalizer portal mempertahankan nilai enum bawaan, penanda known mengikuti ada tidaknya petunjuk di sumber.
test('normalizer sumber: nilai enum tetap bawaan, penanda known mengikuti ada tidaknya petunjuk', () => {
  const gh = normalizeGreenhouseJob({ id: 1, title: 'Data Analyst', location: { name: 'Jakarta, Indonesia' }, absolute_url: 'https://job-boards.greenhouse.io/a/jobs/1', content: '' }, 'a')!  // Greenhouse tanpa petunjuk
  assert.equal(gh.work_type, 'on-site')  // tipe kerja bawaan on-site
  assert.equal(gh.work_type_known, false)  // tidak diketahui
  assert.equal(gh.experience_level, 'mid')  // level bawaan mid
  assert.equal(gh.experience_level_known, false)  // tidak diketahui
  const ghRemote = normalizeGreenhouseJob({ id: 2, title: 'Senior Data Analyst', location: { name: 'Remote - Indonesia' }, absolute_url: 'https://job-boards.greenhouse.io/a/jobs/2', content: '' }, 'a')!  // Greenhouse dengan petunjuk remote dan senior
  assert.deepEqual([ghRemote.work_type, ghRemote.work_type_known, ghRemote.experience_level, ghRemote.experience_level_known], ['remote', true, 'senior', true])  // semua diketahui

  const lever = (workplaceType: string) => normalizeLeverPosting({ id: 'l1', text: 'Analyst', categories: { location: 'Jakarta' }, descriptionPlain: 'x', hostedUrl: 'https://jobs.lever.co/a/l1', workplaceType }, 'a')!  // pembantu Lever dengan workplaceType
  assert.equal(lever('unspecified').work_type_known, false)  // unspecified: tidak diketahui
  assert.equal(lever('remote').work_type_known, true)  // remote: diketahui
  assert.equal(lever('on-site').work_type, 'on-site')  // on-site tertulis
  assert.equal(lever('on-site').work_type_known, true)  // diketahui

  const ashby = normalizeAshbyJob({ id: 'a1', title: 'Analyst', location: 'Jakarta', workplaceType: 'OnSite', jobUrl: 'https://jobs.ashbyhq.com/a/a1', descriptionPlain: 'x' }, 'a')!  // Ashby tertulis on-site
  assert.deepEqual([ashby.work_type, ashby.work_type_known], ['on-site', true])  // on-site diketahui
  const ashbyNone = normalizeAshbyJob({ id: 'a2', title: 'Analyst', location: 'Jakarta', jobUrl: 'https://jobs.ashbyhq.com/a/a2', descriptionPlain: 'x' }, 'a')!  // Ashby tanpa petunjuk
  assert.deepEqual([ashbyNone.work_type, ashbyNone.work_type_known], ['on-site', false])  // on-site tidak diketahui

  const dealls = (workplaceType: string) => normalizeDeallsJob({ id: '1', slug: 's', role: 'Data Analyst', status: 'active', workplaceType, city: { name: 'Jakarta' }, country: { name: 'Indonesia' }, company: { name: 'PT', slug: 'pt' } })!  // pembantu Dealls
  assert.deepEqual([dealls('remote').work_type, dealls('remote').work_type_known], ['remote', true])  // remote diketahui
  assert.deepEqual([dealls('').work_type, dealls('').work_type_known], ['on-site', false])  // kosong tidak diketahui

  const glints = normalizeGlintsJob({ id: 'g1', title: 'Data Analyst', company: { name: 'PT' }, city: { name: 'Jakarta' }, country: { name: 'Indonesia' } })!  // Glints
  assert.deepEqual([glints.work_type, glints.work_type_known, glints.experience_level, glints.experience_level_known], ['on-site', false, 'mid', false])  // hasil tipe dan level

  const workable = normalizeWorkableJob({ title: 'Analyst', shortcode: 'W1', shortlink: 'https://apply.workable.com/j/W1', city: 'Jakarta', country: 'Indonesia', telecommuting: true, description: '<p>x</p>' }, 'a')!  // Workable
  assert.deepEqual([workable.work_type, workable.work_type_known], ['remote', true])  // remote diketahui

  const sr = normalizeSmartRecruitersPosting({ id: '1', name: 'Analyst', company: { identifier: 'a', name: 'A' }, location: { city: 'Jakarta', country: 'id', remote: false } }, 'a')!  // SmartRecruiters
  assert.deepEqual([sr.work_type, sr.work_type_known], ['on-site', false])  // on-site tidak diketahui
})

// Perilaku: rankJobC1 tidak menilai "kurang sesuai tipe kerja" untuk tipe bawaan yang tidak diketahui.
test('rankJobC1: tipe kerja bawaan (tidak diketahui) tidak dinilai "kurang sesuai preferensi"; yang diketahui tetap dinilai', () => {
  const base = { id: 'w1', title: 'Data Analyst', company: 'Acme', location: 'Jakarta', description: 'SQL', url: 'https://example.test/w1' }  // lowongan dasar
  const ctx = { keywords: 'data analyst', workTypes: ['remote'], nowMs: Date.parse('2026-11-24T12:00:00Z') }  // konteks: pengguna mau remote
  const unknown = rankJobC1({ ...base, work_type: 'on-site', work_type_known: false }, ctx)  // on-site tidak diketahui
  assert.equal(unknown.breakdown.workType, null)  // tidak dinilai
  assert.ok(!unknown.reasons.some((r) => /Tipe kerja/.test(r)))  // tanpa alasan tipe kerja
  const known = rankJobC1({ ...base, work_type: 'on-site', work_type_known: true }, ctx)  // on-site diketahui
  assert.equal(known.breakdown.workType, 15)  // dinilai 15
  const legacy = rankJobC1({ ...base, work_type: 'on-site' }, ctx) // klien lama tanpa penanda = diketahui
  assert.equal(legacy.breakdown.workType, 15)  // perilaku lama tetap 15
})

// ---- AutomationService: filter pengguna dan kueri dari profil ----

// Pembantu: bangun lowongan MCP palsu dengan id, judul, dan properti tambahan.
const post = (id: string, title: string, extra: Partial<JobPosting> = {}): JobPosting => ({
  id,  // id
  title,
  company: `PT ${id}`,  // perusahaan turunan id
  location: 'Jakarta, Indonesia',
  description: `${title} — PT ${id}`,
  url: `https://example.test/flag/${id}`,  // URL unik per id
  ...extra,  // timpa dengan properti tambahan
})

// Klien MCP palsu "flagboard": mengembalikan lima lowongan dengan kombinasi tipe kerja diketahui/bawaan.
class FlagBoard extends BaseMCPClient {
  name = 'flagboard'  // nama klien
  baseUrl = 'https://flag.board'  // alamat dasar palsu
  displayName = 'Flag Board'  // nama tampilan
  kind = 'board' as const  // jenis: papan lowongan
  async searchJobs(_p: SearchParams): Promise<MCPResponse> {  // pencarian palsu
    return {  // selalu sukses
      success: true,
      data: {
        keywordMode: 'tokens',  // mode kata kunci token
        jobs: [  // lima lowongan uji
          // tipe kerja dan level hanya bawaan: lolos filter remote/hybrid + junior
          post('k1', 'Data Analyst', { work_type: 'on-site', work_type_known: false, experience_level: 'mid', experience_level_known: false }),  // k1: on-site diketahui
          // remote diketahui, junior diketahui: lolos
          post('k2', 'Data Analyst Remote', { work_type: 'remote', work_type_known: true, experience_level: 'junior', experience_level_known: true }),  // k2: remote diketahui
          // on-site DIKETAHUI: dibuang oleh filter remote/hybrid
          post('k3', 'Data Analyst Onsite', { work_type: 'on-site', work_type_known: true, experience_level: 'mid', experience_level_known: false }),  // k3: on-site diketahui
          // senior DIKETAHUI: dibuang oleh filter junior
          post('k4', 'Senior Data Analyst', { work_type: 'remote', work_type_known: true, experience_level: 'senior', experience_level_known: true }),  // k4: senior remote
          // klien lama tanpa penanda: nilai dianggap diketahui, perilaku lama dipertahankan (dibuang)
          post('k5', 'Data Analyst Legacy', { work_type: 'on-site', experience_level: 'junior' }),  // k5: warisan tanpa penanda
        ],
      },
    }
  }
  async getJobDetails(): Promise<MCPResponse> {  // detail tidak dipakai
    return { success: false, error: 'n/a' }  // gagal palsu
  }
}
mcpRegistry.register('flagboard', new FlagBoard())  // daftarkan ke registri

// Pembantu: jalankan AutomationService.searchJobs dengan database palsu dan klien flagboard.
const search = (db: FakeDb, over: Record<string, any> = {}) =>
  new AutomationService(db as any).searchJobs({ userId: 'u1', platforms: ['flagboard'], location: 'any', ...over })

// Perilaku: filter remote/hybrid + level hanya membuang lowongan yang pasti tidak cocok; yang tidak diketahui lolos.
test('searchJobs: filter remote/hybrid + level hanya membuang lowongan yang tipenya DIKETAHUI dan tidak cocok', async () => {
  const db = new FakeDb({  // pengaturan pengguna: filter remote dan hybrid
    user_automation_settings: [{ user_id: 'u1', work_type_filter: ['remote', 'hybrid'], experience_level_filter: ['junior'] }],
  })
  const res = await search(db, { keywords: 'data analyst' })  // cari kata kunci
  assert.deepEqual(res.jobs.map((j) => j.id).sort(), ['k1', 'k2'])  // hanya k1 dan k2 lolos
  assert.equal(res.total, 2)  // total 2

  // Kolom enum basis data tidak berubah: lowongan tak diketahui tetap tersimpan dengan nilai bawaannya.
  const rows = Object.fromEntries(db.rows('jobs').map((r) => [r.external_url.split('/').pop(), r]))  // baris lowongan yang tersimpan menurut id
  assert.deepEqual(Object.keys(rows).sort(), ['k1', 'k2'])  // hanya k1 dan k2 tersimpan
  assert.equal(rows.k1.workplace_type, 'on-site')  // k1 tipe on-site
  assert.equal(rows.k2.workplace_type, 'remote')  // k2 tipe remote
  assert.ok(!('work_type_known' in rows.k1) && !('experience_level_known' in rows.k1), 'penanda tidak ikut ditulis ke DB')  // penanda known tidak ikut tersimpan ke tabel
})

// Perilaku: tanpa filter semua lowongan lolos; filter on-site membuang yang pasti remote.
test('searchJobs: tanpa filter semua lowongan lolos; filter on-site membuang yang remote diketahui, mempertahankan yang tak diketahui', async () => {
  const none = await search(new FakeDb({}), { keywords: 'data analyst' })  // tanpa pengaturan
  assert.equal(none.total, 5)  // lima lolos

  const db = new FakeDb({ user_automation_settings: [{ user_id: 'u1', work_type_filter: ['on-site'] }] })  // filter on-site
  const res = await search(db, { keywords: 'data analyst' })  // cari
  assert.deepEqual(res.jobs.map((j) => j.id).sort(), ['k1', 'k3', 'k5']) // k2 dan k4 remote diketahui -> dibuang
})

// Perilaku: log "scan" mempertahankan bentuk stats dan menambah mode kata kunci serta daftar token_fallback.
test('searchJobs: log "scan" mempertahankan bentuk stats dan menambah keyword_mode serta token_fallback', async () => {
  const db = new FakeDb({})  // database kosong
  await search(db, { keywords: 'data analyst' })  // cari
  const log = db.rows('application_logs').find((r) => r.action === 'scan')!  // ambil log scan
  assert.equal(log.details.keyword_mode, 'title') // kata kunci ketikan; kueri profil memakai 'relevance' (UAT-038)
  assert.deepEqual(log.details.token_fallback, ['flagboard'])  // platform yang jatuh ke token
  assert.equal(log.details.results_count, 5)  // jumlah hasil
  assert.equal(log.details.stats.length, 1)  // satu platform dalam stats
  assert.deepEqual(Object.keys(log.details.stats[0]).sort(), ['errors', 'fetched', 'kept', 'platform'])  // kunci stats
  assert.deepEqual(log.details.stats[0], { platform: 'flagboard', fetched: 5, kept: 5, errors: 0 })  // isi stats
})

// Klien MCP palsu "profileats": ATS yang butuh perusahaan, mengembalikan empat lowongan dengan deskripsi berbeda.
class ProfileAts extends BaseMCPClient {
  name = 'profileats'  // nama klien
  baseUrl = 'https://profile.ats'  // alamat palsu
  displayName = 'Profile ATS'  // nama tampilan
  kind = 'ats' as const  // jenis ATS
  requiresCompany = true  // butuh nama perusahaan
  async searchJobs(_p: SearchParams): Promise<MCPResponse> {  // pencarian palsu
    return {
      success: true,  // sukses
      data: {
        jobs: [  // empat lowongan
          post('p1', 'Backend Developer', { description: 'Kami memakai SQL untuk laporan' }),  // p1 menyebut SQL
          post('p2', 'Data Analyst', { description: 'Analisis penjualan' }),  // p2 analis
          post('p3', 'Senior Data Analyst', { description: 'SQL Python Tableau dashboard' }),  // p3 senior dengan keahlian lengkap
          post('p4', 'Receptionist', { description: 'Front office' }),  // p4 tidak relevan
        ],
      },
    }
  }
  async getJobDetails(): Promise<MCPResponse> {  // detail tidak dipakai
    return { success: false, error: 'n/a' }  // gagal palsu
  }
}
mcpRegistry.register('profileats', new ProfileAts())  // daftarkan ke registri

// Perilaku: kueri dari profil (judul + keahlian teratas) tidak membuang lowongan relevan; hasil urut menurut relevansi.
test('searchJobs: kueri dari profil ("Data Analyst SQL Python Tableau") tidak lagi menghasilkan 0, urut cocok-semua dulu', async () => {
  const db = new FakeDb({  // profil pengguna
    profiles: [{ id: 'u1', current_title: 'Data Analyst' }],  // judul pekerjaan sekarang
    user_skills: [  // keahlian pengguna
      { user_id: 'u1', name: 'SQL', proficiency_level: 5 },
      { user_id: 'u1', name: 'Python', proficiency_level: 4 },
      { user_id: 'u1', name: 'Tableau', proficiency_level: 3 },
      { user_id: 'u1', name: 'Excel', proficiency_level: 2 },
    ],
  })
  const res = await new AutomationService(db as any).searchJobs({ userId: 'u1', platforms: ['profileats'], companies: { profileats: ['acme'] }, location: 'any' })  // cari tanpa kata kunci
  assert.equal(res.query.keywords, 'Data Analyst SQL Python Tableau')  // kueri turunan dari profil
  assert.deepEqual(res.jobs.map((j) => j.id), ['p3', 'p2', 'p1']) // p4 tidak cocok satu token pun
  const log = db.rows('application_logs').find((r) => r.action === 'scan')!  // log scan
  assert.equal(log.details.keywords_source, 'profile')  // sumber kata kunci: profil
  assert.equal(log.details.keyword_mode, 'relevance') // UAT-038: kueri turunan profil tetap longgar
  assert.equal(log.details.stats[0].fetched, 4)  // empat diambil
  assert.equal(log.details.stats[0].kept, 3)  // tiga dipertahankan
  assert.deepEqual(log.details.token_fallback, [])  // tanpa token_fallback
})
