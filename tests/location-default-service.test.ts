import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FakeDb } from './helpers/fakeDb.ts'
import { AutomationService } from '../services/automation.service.ts'
import { mcpRegistry } from '../services/mcp-registry.ts'
import { BaseMCPClient, type JobPosting, type MCPResponse, type SearchParams } from '../mcp/shared/types.ts'
import { DEFAULT_SEARCH_LOCATION } from '../mcp/shared/utils.ts'

/**
 * UAT-040: kolom kota "(opsional)" yang dikosongkan tidak boleh diam-diam berarti "Indonesia saja". Urutan lokasi:
 * isian permintaan, lalu Pengaturan Agen (search_location), lalu bawaan "Indonesia, Remote". Isian kosong atau spasi dianggap
 * tidak diisi. "any" berarti tanpa filter. Alasan keputusan ada di mcp/__tests__/location-default-remote.test.ts.
 */

const post = (id: string, location: string): JobPosting => ({
  id,
  title: 'Software Engineer',
  company: `PT ${id}`,
  location,
  description: `Software Engineer ${id}`,
  url: `https://example.test/loc/${id}`,
})

class LocBoard extends BaseMCPClient {
  name = 'locboard'
  baseUrl = 'https://loc.board'
  displayName = 'Loc Board'
  kind = 'board' as const
  seenLocations: Array<string | undefined> = []
  async searchJobs(p: SearchParams): Promise<MCPResponse> {
    this.seenLocations.push(p.location)
    return {
      success: true,
      data: {
        jobs: [
          post('jkt', 'Jakarta, Indonesia'),
          post('bdg', 'Bandung, Indonesia'),
          post('rem', 'Remote'),
          post('apac', 'APAC - Remote'),
          post('us', 'Remote - US East Coast'),
          post('us2', 'United States (Remote)'),
          post('sg', 'Singapore'),
        ],
      },
    }
  }
  async getJobDetails(): Promise<MCPResponse> {
    return { success: false, error: 'n/a' }
  }
}
const board = new LocBoard()
mcpRegistry.register('locboard', board)

const search = (db: FakeDb, over: Record<string, unknown> = {}) =>
  new AutomationService(db as any).searchJobs({ userId: 'u1', platforms: ['locboard'], keywords: 'software engineer', persist: false, ...over })
const ids = (res: { jobs: Array<{ id: string }> }) => res.jobs.map((j) => j.id).sort()
const scanLog = (db: FakeDb) => db.rows('application_logs').find((r) => r.action === 'scan')!

test('lokasi kosong dan Pengaturan Agen kosong: Indonesia dan remote terbuka, bukan "Indonesia" saja dan bukan semua', async () => {
  const db = new FakeDb({})
  const res = await search(db)
  assert.deepEqual(ids(res), ['apac', 'bdg', 'jkt', 'rem'])
  assert.equal(res.query.location, DEFAULT_SEARCH_LOCATION)
  assert.equal(scanLog(db).details.location, DEFAULT_SEARCH_LOCATION)
  assert.equal(scanLog(db).details.location_source, 'default')
  // Sumber portal menerima "Indonesia" sebagai parameter pencarian, bukan daftar "Indonesia, Remote".
  assert.equal(board.seenLocations.at(-1), 'Indonesia')
})

test('isian kosong atau spasi dianggap tidak diisi (dulu string kosong berarti tanpa filter di satu jalur)', async () => {
  for (const blank of ['', '   ']) {
    const db = new FakeDb({})
    const res = await search(db, { location: blank })
    assert.deepEqual(ids(res), ['apac', 'bdg', 'jkt', 'rem'], JSON.stringify(blank))
    assert.equal(scanLog(db).details.location_source, 'default')
  }
})

test('Pengaturan Agen dipakai bila isian kosong, dan isian permintaan menang atas Pengaturan Agen', async () => {
  const settings = [{ user_id: 'u1', search_location: 'Bandung' }]
  const fromSettings = new FakeDb({ user_automation_settings: settings })
  const a = await search(fromSettings)
  assert.deepEqual(ids(a), ['bdg'])
  assert.equal(scanLog(fromSettings).details.location, 'Bandung')
  assert.equal(scanLog(fromSettings).details.location_source, 'settings')

  const blankRequest = new FakeDb({ user_automation_settings: settings })
  assert.deepEqual(ids(await search(blankRequest, { location: '  ' })), ['bdg'])

  const request = new FakeDb({ user_automation_settings: settings })
  const b = await search(request, { location: 'Jakarta' })
  assert.deepEqual(ids(b), ['jkt'])
  assert.equal(scanLog(request).details.location_source, 'request')

  const blankSetting = new FakeDb({ user_automation_settings: [{ user_id: 'u1', search_location: '   ' }] })
  assert.deepEqual(ids(await search(blankSetting)), ['apac', 'bdg', 'jkt', 'rem'])
})

test('"any" tanpa filter, "Remote" hanya remote terbuka, daftar dengan penghubung "atau" bekerja', async () => {
  const any = await search(new FakeDb({}), { location: 'any' })
  assert.equal(any.total, 7)
  assert.equal(any.query.location, 'any')
  assert.deepEqual(ids(await search(new FakeDb({}), { location: 'Remote' })), ['apac', 'rem'])
  assert.deepEqual(ids(await search(new FakeDb({}), { location: 'Singapore atau Remote' })), ['apac', 'rem', 'sg'])
  // "any" dari Pengaturan Agen juga berarti tanpa filter
  assert.equal((await search(new FakeDb({ user_automation_settings: [{ user_id: 'u1', search_location: 'any' }] }))).total, 7)
})
