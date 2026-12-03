import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FakeDb } from './helpers/fakeDb.ts'
import { AutomationService } from '../services/automation.service.ts'
import { mcpRegistry } from '../services/mcp-registry.ts'
import { rankJobC1 } from '../services/job-ranking.service.ts'
import { BaseMCPClient, type JobPosting, type MCPResponse, type SearchParams } from '../mcp/shared/types.ts'
import {
  detectExperienceLevel,
  detectWorkType,
  experienceFields,
  guessExperienceLevel,
  normalizeWorkType,
  workTypeFields,
} from '../mcp/shared/utils.ts'
import { normalizeGreenhouseJob } from '../mcp/greenhouse/index.ts'
import { normalizeLeverPosting } from '../mcp/lever/index.ts'
import { normalizeAshbyJob } from '../mcp/ashby/index.ts'
import { normalizeDeallsJob } from '../mcp/dealls/index.ts'
import { normalizeGlintsJob } from '../mcp/glints/index.ts'
import { normalizeWorkableJob } from '../mcp/workable/index.ts'
import { normalizeSmartRecruitersPosting } from '../mcp/smartrecruiters/index.ts'

/**
 * Tipe kerja dan level pengalaman: bedakan "tertulis di sumber" dari "bawaan" ('on-site', 'mid'). Filter pengguna
 * hanya membuang lowongan bila nilainya diketahui; kolom enum basis data tetap menyimpan nilai bawaan. Data sintetis.
 */

test('detectWorkType / normalizeWorkType: nilai lama tidak berubah; tanpa petunjuk null di detect, "on-site" di normalize', () => {
  assert.equal(detectWorkType('Remote - United States'), 'remote')
  assert.equal(detectWorkType('', true), 'remote')
  assert.equal(detectWorkType('Work From Home'), 'remote')
  assert.equal(detectWorkType('wfh'), 'remote')
  assert.equal(detectWorkType('Hybrid', 'remote'), 'hybrid') // hybrid menang atas remote, seperti sebelumnya
  for (const hint of ['OnSite', 'On-site', 'on site', 'In-office', 'WFO', 'Di kantor']) {
    assert.equal(detectWorkType(hint), 'on-site', hint)
  }
  for (const hint of ['Jakarta, Indonesia', 'unspecified', '', undefined, null, false]) {
    assert.equal(detectWorkType(hint as any), null, String(hint))
  }
  assert.equal(detectWorkType(), null)
  assert.equal(normalizeWorkType(), 'on-site')
  assert.equal(normalizeWorkType('Jakarta'), 'on-site')
  assert.equal(normalizeWorkType('Remote'), 'remote')
  assert.equal(normalizeWorkType('Hybrid'), 'hybrid')
})

test('workTypeFields: bawaan "on-site" ditandai tidak diketahui, petunjuk eksplisit ditandai diketahui', () => {
  assert.deepEqual(workTypeFields('Jakarta, Indonesia'), { work_type: 'on-site', work_type_known: false })
  assert.deepEqual(workTypeFields('On-site'), { work_type: 'on-site', work_type_known: true })
  assert.deepEqual(workTypeFields('', 'remote'), { work_type: 'remote', work_type_known: true })
  assert.deepEqual(workTypeFields('hybrid'), { work_type: 'hybrid', work_type_known: true })
})

test('detectExperienceLevel / guessExperienceLevel / experienceFields: bawaan "mid" ditandai tidak diketahui', () => {
  assert.equal(detectExperienceLevel('Data Analyst'), null)
  assert.equal(guessExperienceLevel('Data Analyst'), 'mid')
  assert.deepEqual(experienceFields('Data Analyst'), { experience_level: 'mid', experience_level_known: false })
  assert.deepEqual(experienceFields('Senior Data Analyst'), { experience_level: 'senior', experience_level_known: true })
  assert.deepEqual(experienceFields('Marketing Intern'), { experience_level: 'intern', experience_level_known: true })
  assert.deepEqual(experienceFields('Junior QA'), { experience_level: 'junior', experience_level_known: true })
  assert.deepEqual(experienceFields('Engineering Manager'), { experience_level: 'lead', experience_level_known: true })
  assert.deepEqual(experienceFields('Analyst', 'Posisi mid-level di tim data'), { experience_level: 'mid', experience_level_known: true })
  // Hasil guessExperienceLevel identik dengan versi lama untuk semua cabang.
  for (const [t, c, want] of [
    ['Magang Data', '', 'intern'], ['Fresh Graduate Program', '', 'junior'], ['Head of Data', '', 'lead'],
    ['Sr. Engineer', '', 'senior'], ['Engineer', 'butuh 3 tahun', 'mid'],
  ] as const) {
    assert.equal(guessExperienceLevel(t, c), want, t)
  }
})

test('normalizer sumber: nilai enum tetap bawaan, penanda known mengikuti ada tidaknya petunjuk', () => {
  const gh = normalizeGreenhouseJob({ id: 1, title: 'Data Analyst', location: { name: 'Jakarta, Indonesia' }, absolute_url: 'https://job-boards.greenhouse.io/a/jobs/1', content: '' }, 'a')!
  assert.equal(gh.work_type, 'on-site')
  assert.equal(gh.work_type_known, false)
  assert.equal(gh.experience_level, 'mid')
  assert.equal(gh.experience_level_known, false)
  const ghRemote = normalizeGreenhouseJob({ id: 2, title: 'Senior Data Analyst', location: { name: 'Remote - Indonesia' }, absolute_url: 'https://job-boards.greenhouse.io/a/jobs/2', content: '' }, 'a')!
  assert.deepEqual([ghRemote.work_type, ghRemote.work_type_known, ghRemote.experience_level, ghRemote.experience_level_known], ['remote', true, 'senior', true])

  const lever = (workplaceType: string) => normalizeLeverPosting({ id: 'l1', text: 'Analyst', categories: { location: 'Jakarta' }, descriptionPlain: 'x', hostedUrl: 'https://jobs.lever.co/a/l1', workplaceType }, 'a')!
  assert.equal(lever('unspecified').work_type_known, false)
  assert.equal(lever('remote').work_type_known, true)
  assert.equal(lever('on-site').work_type, 'on-site')
  assert.equal(lever('on-site').work_type_known, true)

  const ashby = normalizeAshbyJob({ id: 'a1', title: 'Analyst', location: 'Jakarta', workplaceType: 'OnSite', jobUrl: 'https://jobs.ashbyhq.com/a/a1', descriptionPlain: 'x' }, 'a')!
  assert.deepEqual([ashby.work_type, ashby.work_type_known], ['on-site', true])
  const ashbyNone = normalizeAshbyJob({ id: 'a2', title: 'Analyst', location: 'Jakarta', jobUrl: 'https://jobs.ashbyhq.com/a/a2', descriptionPlain: 'x' }, 'a')!
  assert.deepEqual([ashbyNone.work_type, ashbyNone.work_type_known], ['on-site', false])

  const dealls = (workplaceType: string) => normalizeDeallsJob({ id: '1', slug: 's', role: 'Data Analyst', status: 'active', workplaceType, city: { name: 'Jakarta' }, country: { name: 'Indonesia' }, company: { name: 'PT', slug: 'pt' } })!
  assert.deepEqual([dealls('remote').work_type, dealls('remote').work_type_known], ['remote', true])
  assert.deepEqual([dealls('').work_type, dealls('').work_type_known], ['on-site', false])

  const glints = normalizeGlintsJob({ id: 'g1', title: 'Data Analyst', company: { name: 'PT' }, city: { name: 'Jakarta' }, country: { name: 'Indonesia' } })!
  assert.deepEqual([glints.work_type, glints.work_type_known, glints.experience_level, glints.experience_level_known], ['on-site', false, 'mid', false])

  const workable = normalizeWorkableJob({ title: 'Analyst', shortcode: 'W1', shortlink: 'https://apply.workable.com/j/W1', city: 'Jakarta', country: 'Indonesia', telecommuting: true, description: '<p>x</p>' }, 'a')!
  assert.deepEqual([workable.work_type, workable.work_type_known], ['remote', true])

  const sr = normalizeSmartRecruitersPosting({ id: '1', name: 'Analyst', company: { identifier: 'a', name: 'A' }, location: { city: 'Jakarta', country: 'id', remote: false } }, 'a')!
  assert.deepEqual([sr.work_type, sr.work_type_known], ['on-site', false])
})

test('rankJobC1: tipe kerja bawaan (tidak diketahui) tidak dinilai "kurang sesuai preferensi"; yang diketahui tetap dinilai', () => {
  const base = { id: 'w1', title: 'Data Analyst', company: 'Acme', location: 'Jakarta', description: 'SQL', url: 'https://example.test/w1' }
  const ctx = { keywords: 'data analyst', workTypes: ['remote'], nowMs: Date.parse('2026-11-24T12:00:00Z') }
  const unknown = rankJobC1({ ...base, work_type: 'on-site', work_type_known: false }, ctx)
  assert.equal(unknown.breakdown.workType, null)
  assert.ok(!unknown.reasons.some((r) => /Tipe kerja/.test(r)))
  const known = rankJobC1({ ...base, work_type: 'on-site', work_type_known: true }, ctx)
  assert.equal(known.breakdown.workType, 15)
  const legacy = rankJobC1({ ...base, work_type: 'on-site' }, ctx) // klien lama tanpa penanda = diketahui
  assert.equal(legacy.breakdown.workType, 15)
})

// ---- AutomationService: filter pengguna dan kueri dari profil ----

const post = (id: string, title: string, extra: Partial<JobPosting> = {}): JobPosting => ({
  id,
  title,
  company: `PT ${id}`,
  location: 'Jakarta, Indonesia',
  description: `${title} — PT ${id}`,
  url: `https://example.test/flag/${id}`,
  ...extra,
})

class FlagBoard extends BaseMCPClient {
  name = 'flagboard'
  baseUrl = 'https://flag.board'
  displayName = 'Flag Board'
  kind = 'board' as const
  async searchJobs(_p: SearchParams): Promise<MCPResponse> {
    return {
      success: true,
      data: {
        keywordMode: 'tokens',
        jobs: [
          // tipe kerja dan level hanya bawaan: lolos filter remote/hybrid + junior
          post('k1', 'Data Analyst', { work_type: 'on-site', work_type_known: false, experience_level: 'mid', experience_level_known: false }),
          // remote diketahui, junior diketahui: lolos
          post('k2', 'Data Analyst Remote', { work_type: 'remote', work_type_known: true, experience_level: 'junior', experience_level_known: true }),
          // on-site DIKETAHUI: dibuang oleh filter remote/hybrid
          post('k3', 'Data Analyst Onsite', { work_type: 'on-site', work_type_known: true, experience_level: 'mid', experience_level_known: false }),
          // senior DIKETAHUI: dibuang oleh filter junior
          post('k4', 'Senior Data Analyst', { work_type: 'remote', work_type_known: true, experience_level: 'senior', experience_level_known: true }),
          // klien lama tanpa penanda: nilai dianggap diketahui, perilaku lama dipertahankan (dibuang)
          post('k5', 'Data Analyst Legacy', { work_type: 'on-site', experience_level: 'junior' }),
        ],
      },
    }
  }
  async getJobDetails(): Promise<MCPResponse> {
    return { success: false, error: 'n/a' }
  }
}
mcpRegistry.register('flagboard', new FlagBoard())

const search = (db: FakeDb, over: Record<string, any> = {}) =>
  new AutomationService(db as any).searchJobs({ userId: 'u1', platforms: ['flagboard'], location: 'any', ...over })

test('searchJobs: filter remote/hybrid + level hanya membuang lowongan yang tipenya DIKETAHUI dan tidak cocok', async () => {
  const db = new FakeDb({
    user_automation_settings: [{ user_id: 'u1', work_type_filter: ['remote', 'hybrid'], experience_level_filter: ['junior'] }],
  })
  const res = await search(db, { keywords: 'data analyst' })
  assert.deepEqual(res.jobs.map((j) => j.id).sort(), ['k1', 'k2'])
  assert.equal(res.total, 2)

  // Kolom enum basis data tidak berubah: lowongan tak diketahui tetap tersimpan dengan nilai bawaannya.
  const rows = Object.fromEntries(db.rows('jobs').map((r) => [r.external_url.split('/').pop(), r]))
  assert.deepEqual(Object.keys(rows).sort(), ['k1', 'k2'])
  assert.equal(rows.k1.workplace_type, 'on-site')
  assert.equal(rows.k2.workplace_type, 'remote')
  assert.ok(!('work_type_known' in rows.k1) && !('experience_level_known' in rows.k1), 'penanda tidak ikut ditulis ke DB')
})

test('searchJobs: tanpa filter semua lowongan lolos; filter on-site membuang yang remote diketahui, mempertahankan yang tak diketahui', async () => {
  const none = await search(new FakeDb({}), { keywords: 'data analyst' })
  assert.equal(none.total, 5)

  const db = new FakeDb({ user_automation_settings: [{ user_id: 'u1', work_type_filter: ['on-site'] }] })
  const res = await search(db, { keywords: 'data analyst' })
  assert.deepEqual(res.jobs.map((j) => j.id).sort(), ['k1', 'k3', 'k5']) // k2 dan k4 remote diketahui -> dibuang
})

test('searchJobs: log "scan" mempertahankan bentuk stats dan menambah keyword_mode serta token_fallback', async () => {
  const db = new FakeDb({})
  await search(db, { keywords: 'data analyst' })
  const log = db.rows('application_logs').find((r) => r.action === 'scan')!
  assert.equal(log.details.keyword_mode, 'title') // kata kunci ketikan; kueri profil memakai 'relevance' (UAT-038)
  assert.deepEqual(log.details.token_fallback, ['flagboard'])
  assert.equal(log.details.results_count, 5)
  assert.equal(log.details.stats.length, 1)
  assert.deepEqual(Object.keys(log.details.stats[0]).sort(), ['errors', 'fetched', 'kept', 'platform'])
  assert.deepEqual(log.details.stats[0], { platform: 'flagboard', fetched: 5, kept: 5, errors: 0 })
})

class ProfileAts extends BaseMCPClient {
  name = 'profileats'
  baseUrl = 'https://profile.ats'
  displayName = 'Profile ATS'
  kind = 'ats' as const
  requiresCompany = true
  async searchJobs(_p: SearchParams): Promise<MCPResponse> {
    return {
      success: true,
      data: {
        jobs: [
          post('p1', 'Backend Developer', { description: 'Kami memakai SQL untuk laporan' }),
          post('p2', 'Data Analyst', { description: 'Analisis penjualan' }),
          post('p3', 'Senior Data Analyst', { description: 'SQL Python Tableau dashboard' }),
          post('p4', 'Receptionist', { description: 'Front office' }),
        ],
      },
    }
  }
  async getJobDetails(): Promise<MCPResponse> {
    return { success: false, error: 'n/a' }
  }
}
mcpRegistry.register('profileats', new ProfileAts())

test('searchJobs: kueri dari profil ("Data Analyst SQL Python Tableau") tidak lagi menghasilkan 0, urut cocok-semua dulu', async () => {
  const db = new FakeDb({
    profiles: [{ id: 'u1', current_title: 'Data Analyst' }],
    user_skills: [
      { user_id: 'u1', name: 'SQL', proficiency_level: 5 },
      { user_id: 'u1', name: 'Python', proficiency_level: 4 },
      { user_id: 'u1', name: 'Tableau', proficiency_level: 3 },
      { user_id: 'u1', name: 'Excel', proficiency_level: 2 },
    ],
  })
  const res = await new AutomationService(db as any).searchJobs({ userId: 'u1', platforms: ['profileats'], companies: { profileats: ['acme'] }, location: 'any' })
  assert.equal(res.query.keywords, 'Data Analyst SQL Python Tableau')
  assert.deepEqual(res.jobs.map((j) => j.id), ['p3', 'p2', 'p1']) // p4 tidak cocok satu token pun
  const log = db.rows('application_logs').find((r) => r.action === 'scan')!
  assert.equal(log.details.keywords_source, 'profile')
  assert.equal(log.details.keyword_mode, 'relevance') // UAT-038: kueri turunan profil tetap longgar
  assert.equal(log.details.stats[0].fetched, 4)
  assert.equal(log.details.stats[0].kept, 3)
  assert.deepEqual(log.details.token_fallback, [])
})
