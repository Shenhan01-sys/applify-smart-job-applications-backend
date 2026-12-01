import test from 'node:test'
import assert from 'node:assert/strict'
import { matchesLocation, splitLocations } from '../mcp/shared/utils.ts'
import { rankJobC1 } from '../services/job-ranking.service.ts'
import { mcpRegistry } from '../services/mcp-registry.ts'
import { aggregateJobs } from '../services/job-aggregation.service.ts'
import { BaseMCPClient, type JobPosting, type MCPResponse } from '../mcp/shared/types.ts'

/**
 * Lokasi pengguna berisi beberapa tempat ("Yogyakarta, Jakarta, Medan, Siantar, Bagan Siapi api") sebelumnya
 * diperlakukan sebagai SATU string sehingga tidak ada lowongan yang cocok. Data uji sintetis.
 */

const USER_LOCATION = 'Yogyakarta, Jakarta, Medan, Siantar, Bagan Siapi api'

test('splitLocations: pisah koma, titik koma, garis miring, garis tegak, baris baru; normalisasi dan tanpa duplikat', () => {
  assert.deepEqual(splitLocations(USER_LOCATION), ['yogyakarta', 'jakarta', 'medan', 'siantar', 'bagan siapi api'])
  assert.deepEqual(splitLocations('Jakarta; Bandung / Surabaya | Medan\nBali'), ['jakarta', 'bandung', 'surabaya', 'medan', 'bali'])
  assert.deepEqual(splitLocations('Jakarta, jakarta,  JAKARTA '), ['jakarta'])
  assert.deepEqual(splitLocations(' , ; '), [])
  assert.deepEqual(splitLocations(undefined), [])
  assert.deepEqual(splitLocations('Jakarta Selatan'), ['jakarta selatan']) // satu tempat tetap satu
})

test('splitLocations: "Jakarta, Indonesia" berarti Jakarta di Indonesia (negara dibuang), tetapi negara tetap bila tanpa kota Indonesia', () => {
  assert.deepEqual(splitLocations('Jakarta, Indonesia'), ['jakarta'])
  assert.deepEqual(splitLocations('Yogyakarta, Jakarta, Indonesia'), ['yogyakarta', 'jakarta'])
  assert.deepEqual(splitLocations('Indonesia, Singapore'), ['indonesia', 'singapore'])
  assert.deepEqual(splitLocations('Indonesia'), ['indonesia'])
})

test('matchesLocation: lowongan lolos bila cocok SALAH SATU kota pengguna', () => {
  const ok: string[] = [
    'Yogyakarta, DI Yogyakarta',
    'Sleman, DIY', // alias Yogyakarta
    'Jakarta Selatan, DKI Jakarta',
    'Medan, Sumatera Utara',
    'Siantar, Sumatera Utara', // tidak ada di alias: cocok sebagai kata
    'Bagan Siapi api, Riau',
    'Jakarta, Indonesia, Remote',
  ]
  for (const loc of ok) assert.equal(matchesLocation(loc, USER_LOCATION), true, loc)

  const no: string[] = ['Surabaya, Jawa Timur', 'Bandung', 'Singapore', 'Kuala Lumpur, Malaysia', 'Remote', 'United States', 'Singapore, Indonesia Office']
  for (const loc of no) assert.equal(matchesLocation(loc, USER_LOCATION), false, loc)
})

test('matchesLocation: lokasi tingkat negara ("Indonesia", "Remote, Indonesia") lolos bila pengguna menyebut beberapa tempat dan ada kota Indonesia', () => {
  for (const loc of ['Indonesia', 'Remote, Indonesia', 'Indonesia (Remote)', 'Indonesia - Hybrid', 'Indonesia, Remote']) {
    assert.equal(matchesLocation(loc, USER_LOCATION), true, loc)
  }
  // Hanya negara: lowongan "Singapore" atau "Indonesia" + kota lain bukan tingkat negara.
  assert.equal(matchesLocation('Singapore', USER_LOCATION), false)
  assert.equal(matchesLocation('Surabaya, Indonesia', USER_LOCATION), false)
  // Pengguna yang daftar tempatnya bukan kota Indonesia tidak ikut menerima lowongan "Indonesia".
  assert.equal(matchesLocation('Indonesia', 'Singapore, Kuala Lumpur'), false)
  assert.equal(matchesLocation('Singapore', 'Singapore, Kuala Lumpur'), true)
})

test('matchesLocation: satu tempat dan "Indonesia" berperilaku seperti sebelumnya', () => {
  assert.equal(matchesLocation('Jakarta Selatan, DKI Jakarta', 'Jakarta'), true)
  assert.equal(matchesLocation('Bandung', 'Jakarta'), false)
  // Satu kota: lowongan tingkat negara tetap tidak lolos (perilaku lama dipertahankan).
  assert.equal(matchesLocation('Indonesia', 'Jakarta'), false)
  assert.equal(matchesLocation('Remote, Indonesia', 'Jakarta'), false)
  // Dan tidak melebar: "Jakarta, Indonesia" berarti satu kota.
  assert.equal(matchesLocation('Jakarta Selatan', 'Jakarta, Indonesia'), true)
  assert.equal(matchesLocation('Bandung', 'Jakarta, Indonesia'), false)
  assert.equal(matchesLocation('Indonesia', 'Jakarta, Indonesia'), false)
  // "Indonesia" sendiri mencakup kota-kota Indonesia dan lowongan tingkat negara.
  assert.equal(matchesLocation('Indonesia', 'Indonesia'), true)
  assert.equal(matchesLocation('Medan', 'Indonesia'), true)
  assert.equal(matchesLocation('Singapore', 'Indonesia'), false)
  // Kosong atau hanya tanda baca = tanpa filter.
  assert.equal(matchesLocation('Singapore', ' , ; '), true)
  assert.equal(matchesLocation('Singapore', undefined), true)
})

test('matchesLocation: "Remote" lolos hanya bila salah satu tempat menyebut remote; singkatan kota dalam daftar tetap bekerja', () => {
  assert.equal(matchesLocation('Remote', 'Jakarta, Medan'), false)
  assert.equal(matchesLocation('Remote', 'Jakarta, Remote'), true)
  assert.equal(matchesLocation('Jakarta Selatan', 'Bandung, jaksel'), true)
  assert.equal(matchesLocation('Surabaya', 'jaksel, jakpus'), false)
  for (const q of ['constructor', 'toString', '__proto__']) assert.equal(matchesLocation('Jakarta', `${q}, hasOwnProperty`), false, q)
})

test('rankJobC1: daftar kota pengguna tidak dihitung "di luar target" untuk lowongan di salah satu kotanya', () => {
  const job = { id: 'm1', title: 'Backend Engineer', company: 'Acme', location: 'Medan, Sumatera Utara', description: 'Node.js', url: 'https://example.test/m1' }
  const r = rankJobC1(job, { keywords: 'backend engineer', location: USER_LOCATION, nowMs: Date.parse('2026-11-24T12:00:00Z') })
  assert.equal(r.breakdown.locationFactor, 1)
  const out = rankJobC1({ ...job, location: 'Singapore' }, { keywords: 'backend engineer', location: USER_LOCATION, nowMs: Date.parse('2026-11-24T12:00:00Z') })
  assert.equal(out.breakdown.locationFactor, 0.55)
})

class CityBoard extends BaseMCPClient {
  name = 'cityboard'
  baseUrl = 'https://city.board'
  displayName = 'City Board'
  kind = 'board' as const
  async searchJobs(): Promise<MCPResponse> {
    const mk = (id: string, location: string): JobPosting => ({
      id,
      title: 'Data Analyst',
      company: 'PT Uji',
      location,
      description: 'Data Analyst — PT Uji',
      url: `https://example.test/city/${id}`,
    })
    return {
      success: true,
      data: {
        jobs: [
          mk('sleman', 'Sleman, DIY'),
          mk('jkt', 'Jakarta Selatan, Indonesia'),
          mk('country', 'Indonesia'),
          mk('sg', 'Singapore'),
          mk('sby', 'Surabaya, Jawa Timur'),
          mk('medan', 'Medan'),
        ],
      },
    }
  }
  async getJobDetails(): Promise<MCPResponse> {
    return { success: false, error: 'n/a' }
  }
}
mcpRegistry.register('cityboard', new CityBoard())

test('aggregateJobs: lokasi beberapa kota menyaring per kota, bukan sebagai satu string', async () => {
  const r = await aggregateJobs({ keywords: 'data analyst', location: USER_LOCATION, platforms: ['cityboard'] })
  assert.deepEqual(r.jobs.map((j) => j.id).sort(), ['country', 'jkt', 'medan', 'sleman'])
  assert.equal(r.stats[0].fetched, 6)
  assert.equal(r.stats[0].afterFilter, 4)
})
