import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { clearBoardCache } from '../shared/board-cache.js'
import { DEFAULT_SEARCH_LOCATION, isRemoteFriendlyLocation, matchesLocation, splitLocations } from '../shared/utils.js'
import { AshbyMCPClient } from '../ashby/index.js'
import { GreenhouseMCPClient } from '../greenhouse/index.js'
import { normalizeLeverPosting } from '../lever/index.js'
import { normalizeWorkableJob } from '../workable/index.js'
import { normalizeSmartRecruitersPosting } from '../smartrecruiters/index.js'
import { normalizeDeallsJob } from '../dealls/index.js'
import { mcpRegistry } from '../../services/mcp-registry.js'
import { aggregateJobs } from '../../services/job-aggregation.service.js'

/**
 * UAT-040: kolom kota di /jobs "Cari lowongan baru" bertanda "(opsional)", tetapi bila dikosongkan backend memakai "Indonesia" saja.
 * Pencarian Ashby "software engineer" hanya memberi 7 lowongan dari satu perusahaan (bjakcareer), dan Greenhouse praktis kosong.
 * Keputusan: kolom kosong berarti Indonesia ATAU remote yang tidak dibatasi ke negara lain ("Indonesia, Remote"), dan UI menyebutnya.
 * Lowongan remote khusus negara lain ("Remote - US", "United States (Remote)") tidak boleh disajikan sebagai cocok untuk pelamar Indonesia.
 *
 * Teks lokasi di bawah berasal dari data nyata: fixture Ashby dan Greenhouse di ./fixtures (respons asli 3 Des 2026) dan uji
 * production 3 Des 2026 di /jobs dengan lokasi "Remote". Tidak ada jaringan di tes ini.
 */

// ---- teks lokasi nyata ----

// Dilihat di UI production 3 Des 2026 (kolom lokasi "Remote"): semuanya dibatasi ke negara atau wilayah lain.
const RESTRICTED_REMOTE_FROM_PRODUCTION = [
  'United States (Remote)',
  'US - Remote',
  'Remote - US East Coast',
  'Remote-NAMER',
  'Remote - EU countries',
  'SF/NY/Remote - Europe, US',
  'USA - Remote',
  'Ontario - Remote',
  'Delhi/Mumbai/Bangalore - Remote',
  'San Mateo / NY / US, Remote',
  'Remote, US',
]
// Dari fixture nyata: Datadog (Greenhouse), Deepgram dan OpenAI (Ashby).
const RESTRICTED_REMOTE_FROM_FIXTURES = [
  'California, USA, Remote',
  'Germany, Remote',
  'France, Remote; Spain, Remote; The Netherlands, Remote',
  'Illinois, USA, Remote; Texas, USA, Remote',
  'USA - Remote, San Francisco, CA, New York City, NY',
  'EMEA - Remote, London, UK, Remote- Ireland, EU - Remote, Switzerland, The Netherlands',
  'Delhi, India, Mumbai, India, Bangalore - Remote',
]
const FRIENDLY_REMOTE = [
  'Remote',
  'remote',
  'Fully Remote',
  'Remote - Worldwide',
  'Remote - Anywhere',
  'Remote - Global',
  'Work from home',
  'WFH',
  'APAC - Remote', // Deepgram, fixture nyata
  'Remote - APAC',
  'Remote, Southeast Asia',
  'Remote - Asia Pacific',
  'Remote - SEA',
  'Remote, Indonesia',
  'Remote - Indonesia',
  'Indonesia (Remote)',
  'Jakarta, Remote',
]

test('isRemoteFriendlyLocation: remote tanpa batas negara atau dengan wilayah yang mencakup Indonesia lolos', () => {
  for (const loc of FRIENDLY_REMOTE) assert.equal(isRemoteFriendlyLocation(loc), true, loc)
})

test('isRemoteFriendlyLocation: remote yang dibatasi ke negara atau wilayah lain ditolak (teks dari UI production dan fixture nyata)', () => {
  for (const loc of [...RESTRICTED_REMOTE_FROM_PRODUCTION, ...RESTRICTED_REMOTE_FROM_FIXTURES]) {
    assert.equal(isRemoteFriendlyLocation(loc), false, loc)
  }
})

test('isRemoteFriendlyLocation: tanpa penanda remote, hybrid, negara tetangga, dan pengecualian ditolak', () => {
  for (const loc of ['', undefined, 'Unknown', 'Jakarta', 'Hybrid', 'Remote - Singapore', 'Remote (Singapore)', 'Singapore', 'Remote - Not US', 'Anywhere except the US', 'Remote - Latin America']) {
    assert.equal(isRemoteFriendlyLocation(loc), false, String(loc))
  }
})

// ---- matchesLocation ----

test('lokasi bawaan: Indonesia atau remote yang bisa diambil dari Indonesia, bukan remote khusus negara lain', () => {
  assert.equal(DEFAULT_SEARCH_LOCATION, 'Indonesia, Remote')
  for (const loc of ['Indonesia', 'Jakarta, Indonesia', 'Yogyakarta', 'ID - Jakarta', 'Indonesia; Malaysia; Philippines; Singapore; Taiwan', 'Remote', ...FRIENDLY_REMOTE]) {
    assert.equal(matchesLocation(loc, DEFAULT_SEARCH_LOCATION), true, loc)
  }
  for (const loc of [
    ...RESTRICTED_REMOTE_FROM_PRODUCTION,
    ...RESTRICTED_REMOTE_FROM_FIXTURES,
    'Singapore',
    'Bangkok, Thailand',
    'Hong Kong; Singapore; Taiwan',
    'United States',
    'New York, New York, USA',
    'Unknown',
    '',
  ]) {
    assert.equal(matchesLocation(loc, DEFAULT_SEARCH_LOCATION), false, loc)
  }
})

test('kota yang diketik tetap menyaring, "Indonesia" saja tetap tanpa remote, "any" tetap tanpa filter', () => {
  assert.equal(matchesLocation('Jakarta, Indonesia', 'Jakarta'), true)
  assert.equal(matchesLocation('Bandung', 'Jakarta'), false)
  assert.equal(matchesLocation('Remote', 'Jakarta'), false)
  assert.equal(matchesLocation('APAC - Remote', 'Jakarta'), false)
  assert.equal(matchesLocation('Remote', 'Indonesia'), false)
  assert.equal(matchesLocation('Jakarta, Indonesia', 'Indonesia'), true)
  for (const loc of ['Remote - US', 'San Francisco', 'Bangkok', '', 'Unknown']) {
    assert.equal(matchesLocation(loc, ''), true, `any: ${loc}`) // filter kosong = tanpa filter
  }
})

test('"Remote" yang diketik berarti remote yang bisa diambil dari Indonesia, bukan semua teks yang memuat kata remote', () => {
  for (const loc of FRIENDLY_REMOTE) assert.equal(matchesLocation(loc, 'Remote'), true, loc)
  for (const loc of [...RESTRICTED_REMOTE_FROM_PRODUCTION, ...RESTRICTED_REMOTE_FROM_FIXTURES]) assert.equal(matchesLocation(loc, 'Remote'), false, loc)
  assert.equal(matchesLocation('Remote - US', 'Jakarta, Remote'), false)
  assert.equal(matchesLocation('Remote', 'Jakarta, Remote'), true)
  assert.equal(matchesLocation('Bandung', 'Jakarta, Remote'), false)
})

test('penghubung "atau"/"dan" dibaca seperti koma (contoh isian Pengaturan Agen: "Jakarta, Indonesia atau Remote")', () => {
  assert.deepEqual(splitLocations('Jakarta atau Remote'), ['jakarta', 'remote'])
  assert.deepEqual(splitLocations('Indonesia dan remote'), ['indonesia', 'remote'])
  assert.deepEqual(splitLocations('Jakarta, Indonesia atau Remote'), ['jakarta', 'remote'])
  assert.equal(matchesLocation('APAC - Remote', 'Jakarta, Indonesia atau Remote'), true)
  assert.equal(matchesLocation('Bandung', 'Jakarta, Indonesia atau Remote'), false)
  // nama tempat yang memuat "dan"/"atau" sebagai bagian kata tidak terpecah
  assert.deepEqual(splitLocations('Sidoarjo'), ['sidoarjo'])
  assert.deepEqual(splitLocations('Jakarta + Bandung'), ['jakarta', 'bandung'])
})

// ---- tujuh sumber: teks lokasi hasil normalisasi tiap sumber diperlakukan sama ----

test('lokasi hasil normalisasi Lever, Workable, SmartRecruiters, Dealls, dan Ashby: filter bawaan seragam', () => {
  const lever = (location: string) => normalizeLeverPosting({ id: 'l1', text: 'Engineer', categories: { location }, descriptionPlain: 'x', hostedUrl: 'https://jobs.lever.co/a/l1' }, 'a')!.location
  assert.equal(matchesLocation(lever('Remote - US'), DEFAULT_SEARCH_LOCATION), false)
  assert.equal(matchesLocation(lever('Remote'), DEFAULT_SEARCH_LOCATION), true)
  assert.equal(matchesLocation(lever('Jakarta, Indonesia'), DEFAULT_SEARCH_LOCATION), true)
  assert.equal(matchesLocation(lever('London'), DEFAULT_SEARCH_LOCATION), false)

  // Workable menambahkan ", Remote" bila telecommuting; tanpa lokasi sama sekali hasilnya "Remote".
  const wk = (extra: Record<string, unknown>) => normalizeWorkableJob({ title: 'Engineer', shortcode: 'W1', shortlink: 'https://apply.workable.com/j/W1', description: '<p>x</p>', telecommuting: true, ...extra }, 'a')!.location
  assert.equal(matchesLocation(wk({ city: 'Austin', state: 'TX', country: 'United States' }), DEFAULT_SEARCH_LOCATION), false)
  assert.equal(matchesLocation(wk({}), DEFAULT_SEARCH_LOCATION), true)
  assert.equal(matchesLocation(wk({ city: 'Jakarta', country: 'Indonesia' }), DEFAULT_SEARCH_LOCATION), true)
  assert.equal(matchesLocation(wk({ city: 'Berlin', country: 'Germany', telecommuting: false }), DEFAULT_SEARCH_LOCATION), false)

  // SmartRecruiters menambahkan ", Remote" bila location.remote.
  const sr = (location: Record<string, unknown>) => normalizeSmartRecruitersPosting({ id: '1', name: 'Engineer', company: { identifier: 'a', name: 'A' }, location }, 'a')!.location
  assert.equal(matchesLocation(sr({ city: 'Chicago', region: 'IL', country: 'United States', remote: true }), DEFAULT_SEARCH_LOCATION), false)
  assert.equal(matchesLocation(sr({ remote: true }), DEFAULT_SEARCH_LOCATION), true)
  assert.equal(matchesLocation(sr({ city: 'Jakarta', country: 'Indonesia', remote: false }), DEFAULT_SEARCH_LOCATION), true)

  // Dealls selalu memuat kota dan negara Indonesia, atau "Indonesia" bila kosong.
  const dl = (city: string, country: string, workplaceType: string) =>
    normalizeDeallsJob({ id: '1', slug: 's', role: 'Engineer', status: 'active', workplaceType, city: { name: city }, country: { name: country }, company: { name: 'PT', slug: 'pt' } })!.location
  assert.equal(matchesLocation(dl('Sleman', 'Indonesia', 'remote'), DEFAULT_SEARCH_LOCATION), true)
  assert.equal(matchesLocation(dl('', '', ''), DEFAULT_SEARCH_LOCATION), true)
})

// ---- Ashby: fixture nyata, lewat aggregateJobs ----

const ASHBY_BOARDS = ['bjakcareer', 'openai', 'airwallex', 'sierra', 'clickhouse', 'kong', 'deepgram']
const fixture = (rel: string): any => JSON.parse(readFileSync(new URL(`./fixtures/${rel}`, import.meta.url), 'utf8'))

class FixtureAshby extends AshbyMCPClient {
  protected async fetch(url: string): Promise<any> {
    const m = url.match(/\/job-board\/([^?]+)\?/)
    if (!m) throw new Error('HTTP 404: bukan URL papan')
    return { apiVersion: '1', jobs: fixture(`ashby/${decodeURIComponent(m[1])}-jobs.json`).jobs }
  }
}
class FixtureGreenhouse extends GreenhouseMCPClient {
  protected async fetch(url: string): Promise<any> {
    const m = url.match(/\/boards\/([^/]+)\/jobs(?:\/(\d+))?(\?.*)?$/)
    if (!m) throw new Error('HTTP 404: bukan URL papan')
    const [, board, id] = m
    if (id) throw new Error('HTTP 404: detail tidak ada di fixture')
    const jobs = fixture(`greenhouse/${board}-jobs.json`).jobs
    return { jobs, meta: { total: jobs.length } }
  }
}

beforeEach(() => {
  clearBoardCache()
  mcpRegistry.register('ashby', new FixtureAshby())
  mcpRegistry.register('greenhouse', new FixtureGreenhouse())
})

const ashby = (keywords: string, location?: string) =>
  aggregateJobs({ keywords, location, platforms: ['ashby'], companies: { ashby: ASHBY_BOARDS }, limitPerSource: 100 })
const greenhouse = (keywords: string, location?: string) =>
  aggregateJobs({ keywords, location, platforms: ['greenhouse'], companies: { greenhouse: ['acommerce', 'binance', 'xendit', 'datadog'] }, limitPerSource: 100 })
const boards = (jobs: Array<{ board?: string }>) => [...new Set(jobs.map((j) => j.board))].sort()

test('Ashby, lokasi kosong: Indonesia dan remote yang bisa diambil dari Indonesia, dari lebih dari satu perusahaan', async () => {
  const res = await ashby('engineer')
  assert.equal(res.query.location, DEFAULT_SEARCH_LOCATION, 'UI dan log bisa menampilkan lokasi yang sebenarnya dipakai')
  assert.deepEqual(boards(res.jobs), ['bjakcareer', 'deepgram'])
  assert.ok(res.jobs.some((j) => j.board === 'bjakcareer' && j.location === 'Indonesia'))
  assert.ok(res.jobs.some((j) => j.board === 'deepgram' && j.location === 'APAC - Remote'), 'remote APAC Deepgram tampil')
  for (const j of res.jobs) assert.equal(matchesLocation(j.location, DEFAULT_SEARCH_LOCATION), true, `${j.board}: ${j.location}`)
  // Tidak satu pun remote khusus negara lain: OpenAI "Delhi, India, Mumbai, India, Bangalore - Remote", Deepgram "USA - Remote".
  assert.ok(!res.jobs.some((j) => j.board === 'openai'), 'OpenAI tidak punya lowongan Indonesia atau remote terbuka di fixture')
  assert.ok(!res.jobs.some((j) => /USA - Remote|Bangalore - Remote/.test(j.location)))
})

test('Ashby: lokasi kosong tidak lagi sama dengan "Indonesia" saja (remote APAC ikut), "any" tetap mengembalikan semua papan', async () => {
  const bawaan = await ashby('engineer')
  const indonesiaSaja = await ashby('engineer', 'Indonesia')
  assert.ok(bawaan.total > indonesiaSaja.total, `${bawaan.total} vs ${indonesiaSaja.total}`)
  assert.deepEqual(boards(indonesiaSaja.jobs), ['bjakcareer'])
  const any = await ashby('engineer', 'any')
  assert.equal(any.query.location, 'any')
  assert.ok(boards(any.jobs).length >= 5, boards(any.jobs).join(','))
  assert.ok(any.jobs.some((j) => j.board === 'openai'))
})

test('Ashby: "software engineer" dengan lokasi kosong jujur apa adanya (Airwallex dan Kong tidak punya lowongan Indonesia atau remote terbuka)', async () => {
  const bawaan = await ashby('software engineer')
  assert.deepEqual(boards(bawaan.jobs), ['bjakcareer'])
  assert.equal(bawaan.total, 7)
  // Di lokasi mana pun mereka punya puluhan lowongan; bawaan tidak membuangnya diam-diam, hanya menyaring menurut lokasi yang disebut UI.
  const any = await ashby('software engineer', 'any')
  assert.ok(boards(any.jobs).includes('airwallex') && boards(any.jobs).includes('kong'))
})

test('Ashby: kota yang diketik tetap menyaring, dan "Remote" yang diketik hanya meloloskan remote terbuka', async () => {
  const jakarta = await ashby('engineer', 'Jakarta')
  assert.ok(jakarta.jobs.every((j) => /jakarta/i.test(j.location)), jakarta.jobs.map((j) => j.location).join(' | '))
  const remote = await ashby('engineer', 'Remote')
  assert.deepEqual(remote.jobs.map((j) => `${j.board}: ${j.location}`), ['deepgram: APAC - Remote'])
  const ai = await ashby('AI engineer', 'Remote')
  assert.equal(ai.total, 0, 'semua remote "AI engineer" di fixture dibatasi ke negara lain')
})

// ---- Greenhouse: fixture nyata ----

test('Greenhouse, lokasi kosong: lowongan Indonesia tampil, remote khusus negara lain (Datadog) tidak', async () => {
  const res = await greenhouse('')
  assert.ok(boards(res.jobs).includes('acommerce') && boards(res.jobs).includes('binance'), boards(res.jobs).join(','))
  assert.ok(res.jobs.some((j) => j.board === 'acommerce' && /Jakarta, Indonesia/.test(j.location)))
  assert.ok(res.jobs.some((j) => j.board === 'binance' && /Indonesia/.test(j.location)))
  for (const j of res.jobs) assert.equal(matchesLocation(j.location, DEFAULT_SEARCH_LOCATION), true, `${j.board}: ${j.location}`)
  assert.ok(!res.jobs.some((j) => j.board === 'datadog'), 'Datadog: semua lowongan remote dibatasi ke AS atau Eropa')
  assert.equal(res.query.location, DEFAULT_SEARCH_LOCATION)
})

test('Greenhouse: "any" tetap membawa Datadog, kota yang diketik tetap menyaring', async () => {
  const any = await greenhouse('', 'any')
  assert.ok(boards(any.jobs).includes('datadog'))
  const jakarta = await greenhouse('', 'Jakarta')
  assert.ok(jakarta.total > 0 && jakarta.jobs.every((j) => /jakarta/i.test(j.location)), jakarta.jobs.map((j) => j.location).join(' | '))
})
