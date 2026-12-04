import { test } from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import { automationRoutes } from '../api/routes/automation.js'
import { makeExtensionTestDb, USER_ID } from './extension-test-db.js'
import { FakeDb } from './helpers/fakeDb.ts'
import { AutomationService } from '../services/automation.service.ts'
import { mcpRegistry } from '../services/mcp-registry.ts'
import { BaseMCPClient, type JobPosting, type MCPResponse } from '../mcp/shared/types.ts'

/**
 * REQ-071 gelombang 2 pada lapisan layanan: petunjuk pelonggaran (hints) ikut hasil dan dicatat di log scan, dan kata kunci
 * cadangan dari profil dibersihkan (UAT-003). Judul dan lokasi di bawah adalah teks nyata dari tabel jobs (4 Des 2026).
 */

const post = (id: string, title: string, location: string): JobPosting => ({
  id,
  title,
  company: `PT ${id}`,
  location,
  description: '',
  url: `https://example.test/g6svc/${id}`,
})

class QaBoard extends BaseMCPClient {
  name = 'g6svc'
  baseUrl = 'https://g6svc.board'
  displayName = 'G6 Service Board'
  kind = 'board' as const
  seenKeywords: Array<string | undefined> = []
  async searchJobs(p: { keywords?: string }): Promise<MCPResponse> {
    this.seenKeywords.push(p.keywords)
    return {
      success: true,
      data: {
        jobs: [
          post('stripe', 'Software Quality Assurance Engineer', 'Taipei,Taiwan'),
          post('bybit', 'Test Engineer', 'Hong Kong SAR; Kuala Lumpur, Malaysia'),
          post('coinbase', 'Senior Software Engineer, Mobile QA', 'Remote - USA'),
          post('kredivo', 'QA Engineer (SDE 2) - Merchant', 'Jakarta, ID, Indonesia'),
          post('retail', 'Retail Specialist', 'Jakarta, Indonesia'),
        ],
      },
    }
  }
  async getJobDetails(): Promise<MCPResponse> {
    return { success: false, error: 'n/a' }
  }
}
const board = new QaBoard()
mcpRegistry.register('g6svc', board)

const search = (db: FakeDb, over: Record<string, unknown> = {}) =>
  new AutomationService(db as any).searchJobs({ userId: 'u1', platforms: ['g6svc'], persist: false, ...over })
const scanLog = (db: FakeDb) => db.rows('application_logs').find((r) => r.action === 'scan')!

test('kata kunci ketikan "QA Engineer" dengan kota Jakarta: lowongan QA asing menjadi petunjuk, bukan hilang tanpa penjelasan', async () => {
  const db = new FakeDb({})
  const res = await search(db, { keywords: 'QA Engineer', location: 'Jakarta' })
  assert.deepEqual(res.jobs.map((j) => j.id), ['kredivo'], 'Retail Specialist tidak ikut: judulnya tidak memuat QA')
  assert.equal(res.hints.length, 1)
  assert.equal(res.hints[0].code, 'location_filtered')
  assert.equal(res.hints[0].count, 3)
  assert.match(res.hints[0].message, /3 lowongan cocok dengan kata kunci/)
  assert.match(res.hints[0].message, /Tambahkan Remote \(mis\. "Jakarta, Remote"\)/)
  assert.deepEqual(scanLog(db).details.hints, ['location_filtered'])
})

test('hasil nol karena lokasi: petunjuk dihitung ulang sesudah blacklist, dan "any" tidak menghasilkan petunjuk', async () => {
  const db = new FakeDb({ user_automation_settings: [{ user_id: 'u1', blacklist_companies: ['pt kredivo'] }] })
  const res = await search(db, { keywords: 'QA Engineer', location: 'Jakarta' })
  assert.equal(res.total, 0)
  assert.equal(res.hints[0].code, 'location_filtered')

  const any = await search(new FakeDb({}), { keywords: 'QA Engineer', location: 'any' })
  assert.deepEqual(any.hints, [])
  assert.equal(any.jobs[0].id, 'kredivo', 'yang bisa diambil dari Indonesia di atas lowongan asing walau semuanya cocok kata kunci')
  assert.equal(any.jobs[0].location_eligible, true)
})

test('kata kunci kosong: kueri cadangan dari profil memakai jabatan dan teknologi, tanpa kemampuan umum atau hiasan tingkat', async () => {
  const db = new FakeDb({
    profiles: [{ id: 'u1', current_title: 'Data Analyst' }],
    user_skills: [
      { user_id: 'u1', name: 'Pivot Table)', proficiency_level: 3 },
      { user_id: 'u1', name: 'SQL Dasar', proficiency_level: 3 },
      { user_id: 'u1', name: 'Public speaking', proficiency_level: 5 },
      { user_id: 'u1', name: 'Microsoft Excel (Chart', proficiency_level: 3 },
    ],
  })
  await search(db, { location: 'any' })
  const log = scanLog(db)
  assert.equal(log.details.keywords, 'Data Analyst SQL Microsoft Excel Pivot Table')
  assert.equal(log.details.keywords_source, 'profile')
})

test('POST /api/automation/search meneruskan hints ke klien (daftar kosong bila layanan lama tidak menyertakannya)', async () => {
  const hint = { code: 'location_filtered', count: 9, samples: ['Hong Kong'], message: '9 lowongan cocok dengan kata kunci ditemukan, tetapi tidak di lokasi "Indonesia".' }
  const run = async (extra: Record<string, unknown>) => {
    const app = Fastify()
    app.addHook('preHandler', async (req) => {
      ;(req as any).user = { id: USER_ID }
    })
    const service = {
      searchJobs: async () => ({ jobs: [], total: 0, stats: [], ingest: null, query: { keywords: 'QA', location: 'Indonesia', platforms: [] }, durationMs: 1, ...extra }),
    }
    await app.register(automationRoutes, { prefix: '/api/automation', db: makeExtensionTestDb().db, service })
    return (await app.inject({ method: 'POST', url: '/api/automation/search', payload: { keywords: 'QA' } })).json()
  }
  assert.deepEqual((await run({ hints: [hint] })).hints, [hint])
  assert.deepEqual((await run({})).hints, [])
})
