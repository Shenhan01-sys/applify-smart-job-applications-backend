import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { clearBoardCache } from '../shared/board-cache.js'
import {
  TeamtailorMCPClient,
  normalizeTeamtailorJob,
  teamtailorApplyUrl,
  teamtailorCountryName,
  teamtailorJobUrl,
  teamtailorLocationText,
} from '../teamtailor/index.js'
import {
  MANATAL_MAX_PAGES,
  ManatalMCPClient,
  manatalApplyUrl,
  manatalJobUrl,
  manatalLocationText,
  normalizeManatalJob,
} from '../manatal/index.js'
import { mcpRegistry } from '../../services/mcp-registry.js'
import { aggregateJobs } from '../../services/job-aggregation.service.js'

/**
 * REQ-059: sumber lowongan Teamtailor dan Manatal. Fixture di ./fixtures/teamtailor dan ./fixtures/manatal adalah respons NYATA
 * (GET 3 Des 2026; URL sumber dan keterangan pemangkasan ada di kunci _source, _captured, _trimmed tiap berkas):
 *   - https://sdg.teamtailor.com/jobs.json, https://bobobox.teamtailor.com/jobs.json
 *   - https://api.manatal.com/open/v3/career-page/{mamikos,merdekacoppergold}/jobs/, .../mamikos/, .../mamikos/jobs/277155/application-form/
 *   - halaman lowongan dan formulir: sdg.teamtailor.com/jobs/8819526-head-of-ai-hub(/applications/new), www.careers-page.com/mamikos/job/5WW994R(/apply)
 * Tes ini tidak memakai jaringan. Pemanggilan langsung ke klien memakai location '' (tanpa filter): aggregateJobs yang mengubah 'any' menjadi kosong.
 */

const TT = new URL('./fixtures/teamtailor/', import.meta.url)
const MN = new URL('./fixtures/manatal/', import.meta.url)
const json = (dir: URL, name: string): any => JSON.parse(readFileSync(new URL(name, dir), 'utf8'))
const text = (dir: URL, name: string): string => readFileSync(new URL(name, dir), 'utf8')
const ttFeed = (slug: string): any => json(TT, `${slug}.jobs.json`)
const mnFeed = (slug: string): any => json(MN, `${slug}.jobs.json`)
const ttItem = (slug: string, id: string): any => ttFeed(slug).items.find((i: any) => i.url.includes(`/jobs/${id}-`))
const mnItem = (slug: string, hash: string): any => mnFeed(slug).results.find((j: any) => j.hash === hash)

class FixtureTeamtailor extends TeamtailorMCPClient {
  calls: string[] = []
  protected async fetch(url: string): Promise<any> {
    this.calls.push(url)
    const m = url.match(/^https:\/\/([a-z0-9-]+)\.teamtailor\.com\/jobs\.json$/)
    if (!m) throw new Error('HTTP 404: bukan URL feed')
    try {
      return ttFeed(m[1])
    } catch {
      throw new Error(`HTTP 404: ${m[1]} tidak ada di fixture`)
    }
  }
}

class FixtureManatal extends ManatalMCPClient {
  calls: string[] = []
  /** Halaman tambahan (nyata dipakai ulang dari papan lain) untuk menguji penelusuran halaman; kunci = nomor halaman. */
  pages: Record<number, any> = {}
  failPage: number | null = null
  protected async fetch(url: string): Promise<any> {
    this.calls.push(url)
    const org = url.match(/^https:\/\/api\.manatal\.com\/open\/v3\/career-page\/([^/]+)\/$/)
    if (org) {
      if (org[1] !== 'mamikos') throw new Error('HTTP 404')
      return json(MN, 'mamikos.career-page.json')
    }
    const list = url.match(/^https:\/\/api\.manatal\.com\/open\/v3\/career-page\/([^/]+)\/jobs\/\?page_size=(\d+)&page=(\d+)$/)
    if (!list) throw new Error('HTTP 404: bukan URL daftar')
    const [, slug, , page] = list
    if (this.failPage === Number(page)) throw new Error('HTTP 500: galat sementara')
    if (this.pages[Number(page)]) return this.pages[Number(page)]
    try {
      const feed = mnFeed(slug)
      // Fixture hanya menyimpan halaman 1; halaman sesudahnya kosong dan tanpa `next` seperti halaman terakhir yang sebenarnya.
      return Number(page) === 1 ? feed : { ...feed, next: null, results: [] }
    } catch {
      throw new Error(`HTTP 404: ${slug} tidak ada di fixture`)
    }
  }
}

beforeEach(() => clearBoardCache())

const originalTeamtailor = mcpRegistry.get('teamtailor')
const originalManatal = mcpRegistry.get('manatal')
after(() => {
  if (originalTeamtailor) mcpRegistry.register('teamtailor', originalTeamtailor)
  if (originalManatal) mcpRegistry.register('manatal', originalManatal)
})

// ---------------------------------------------------------------- fixture

test('fixture REQ-059: tiap berkas feed mencatat URL sumber nyata dan tanggal pengambilan', () => {
  for (const slug of ['sdg', 'bobobox']) {
    const f = ttFeed(slug)
    assert.equal(f._source, `https://${slug}.teamtailor.com/jobs.json`)
    assert.equal(f._captured, '2026-12-03')
    assert.equal(f.version, 'https://jsonfeed.org/version/1.1')
    assert.equal(f.items.length, 5)
  }
  for (const slug of ['mamikos', 'merdekacoppergold']) {
    const f = mnFeed(slug)
    assert.equal(f._source, `https://api.manatal.com/open/v3/career-page/${slug}/jobs/`)
    assert.equal(f._captured, '2026-12-03')
    assert.ok(f.count > f.results.length, 'count asli lebih besar dari lowongan yang disimpan')
  }
})

// ---------------------------------------------------------------- Teamtailor

test('Teamtailor: URL lowongan hanya diikuti bila https, tepat di host papan, dan berbentuk /jobs/{id}', () => {
  assert.equal(
    teamtailorJobUrl('sdg', 'https://sdg.teamtailor.com/jobs/8791378-senior-frontend-developer'),
    'https://sdg.teamtailor.com/jobs/8791378-senior-frontend-developer',
  )
  assert.equal(teamtailorJobUrl('sdg', 'https://sdg.teamtailor.com/jobs/8791378-x/?utm=1'), 'https://sdg.teamtailor.com/jobs/8791378-x')
  assert.equal(teamtailorJobUrl('sdg', 'https://sdg.teamtailor.com/jobs/8791378'), 'https://sdg.teamtailor.com/jobs/8791378')
  for (const bad of [
    'http://sdg.teamtailor.com/jobs/8791378-x',
    'https://bobobox.teamtailor.com/jobs/8791378-x',
    'https://sdg.teamtailor.com.evil.example/jobs/8791378-x',
    'https://evil.example/jobs/8791378-x',
    'https://sdg.teamtailor.com:8443/jobs/8791378-x',
    'https://user:pw@sdg.teamtailor.com/jobs/8791378-x',
    'https://sdg.teamtailor.com/jobs/abc',
    'https://sdg.teamtailor.com/',
    'javascript:alert(1)',
    '',
    null,
    undefined,
    42,
  ]) {
    assert.equal(teamtailorJobUrl('sdg', bad), null, String(bad))
  }
  assert.equal(teamtailorJobUrl('bad slug!', 'https://sdg.teamtailor.com/jobs/8791378-x'), null)
})

test('Teamtailor: alamat formulir = atribut job-application-url-value pada halaman lowongan asli', () => {
  const main = text(TT, 'sdg-8819526.job-main-tag.html')
  const real = /job-application-url-value="([^"]+)"/.exec(main)?.[1]
  assert.equal(real, 'https://sdg.teamtailor.com/jobs/8819526-head-of-ai-hub/applications/new')
  const item = ttItem('sdg', '8819526')
  assert.equal(teamtailorApplyUrl(item.url), real)
  assert.equal(normalizeTeamtailorJob(item, 'sdg')!.apply_url, real)
})

test('Teamtailor: lokasi menulis nama negara (ID -> Indonesia), banyak tempat dipisah |, penanda Remote tidak ganda', () => {
  assert.equal(teamtailorCountryName('ID'), 'Indonesia')
  assert.equal(teamtailorCountryName('id'), 'Indonesia')
  assert.equal(teamtailorCountryName('CY'), 'Cyprus')
  assert.equal(teamtailorCountryName('Atlantis'), 'Atlantis')
  assert.equal(teamtailorCountryName(null), '')

  const loc = (slug: string, id: string) => teamtailorLocationText(ttItem(slug, id)._jobposting)
  assert.equal(loc('sdg', '8819526'), 'Paphos, Cyprus (Remote)') // TELECOMMUTE, kota Paphos
  assert.equal(loc('sdg', '8814528'), 'Remote, Serbia') // TELECOMMUTE dan kota bernama "Remote": tidak ditulis dua kali
  assert.equal(loc('sdg', '8813308'), 'Remote, Poland') // tanpa TELECOMMUTE, tetapi kotanya "Remote"
  assert.equal(loc('bobobox', '8502177'), 'Cipanas, West Java, Indonesia')
  assert.equal(loc('bobobox', '8766794'), 'Unknown') // alamat tanpa kota dan negara di feed asli
  const multi = loc('bobobox', '8053017')
  assert.ok(multi.split(' | ').length >= 2 && multi.split(' | ').length <= 6, multi)
  assert.ok(multi.split(' | ').every((p) => /Indonesia$/.test(p)), multi)
  assert.equal(teamtailorLocationText({ jobLocationType: 'TELECOMMUTE', jobLocation: [] }), 'Remote')
  assert.equal(teamtailorLocationText({}), 'Unknown')
})

test('Teamtailor: normalisasi membawa deskripsi penuh, tipe kerja, tanggal, dan URL formulir', () => {
  const fe = normalizeTeamtailorJob(ttItem('sdg', '8791378'), 'sdg', 'Social Discovery Group')!
  assert.equal(fe.id, '8791378')
  assert.equal(fe.title, 'Senior Frontend Developer')
  assert.equal(fe.company, 'Social Discovery Group')
  assert.equal(fe.url, 'https://sdg.teamtailor.com/jobs/8791378-senior-frontend-developer')
  assert.equal(fe.apply_url, 'https://sdg.teamtailor.com/jobs/8791378-senior-frontend-developer/applications/new')
  assert.equal(fe.platform, 'teamtailor')
  assert.equal(fe.board, 'sdg')
  assert.equal(fe.job_type, 'full-time')
  assert.equal(fe.work_type, 'remote')
  assert.equal(fe.work_type_known, true)
  assert.ok(fe.posted_at && !Number.isNaN(Date.parse(fe.posted_at)))
  assert.ok(fe.description.length > 200, 'deskripsi dari content_html, tanpa tahap detail')
  assert.doesNotMatch(fe.description, /<[a-z][^>]*>/i, 'HTML dibuang')

  const intern = normalizeTeamtailorJob(ttItem('bobobox', '8475609'), 'bobobox')!
  assert.equal(intern.job_type, 'internship')
  assert.equal(intern.company, 'Bobobox')
  assert.equal(intern.work_type_known, false, 'Bobobox tidak menyebut tipe kerja: bawaan on-site hanya tebakan')
  const contractor = normalizeTeamtailorJob(ttItem('bobobox', '8053017'), 'bobobox')!
  assert.equal(contractor.job_type, 'contract')

  assert.equal(normalizeTeamtailorJob({ title: 'X', url: 'https://evil.example/jobs/1-x' }, 'sdg'), null)
  assert.equal(normalizeTeamtailorJob({ url: 'https://sdg.teamtailor.com/jobs/1-x' }, 'sdg'), null)
  assert.equal(normalizeTeamtailorJob(null, 'sdg'), null)
})

test('Teamtailor: bobobox (Indonesia) lolos filter lokasi bawaan; sdg (remote terikat negara) tidak, kecuali tanpa filter lokasi', async () => {
  const client = new FixtureTeamtailor()
  const bobo = await client.searchJobs({ company: 'bobobox', location: 'Indonesia, Remote' })
  assert.equal(bobo.success, true)
  // 4 dari 5 lowongan fixture berlokasi Indonesia; satu tanpa lokasi ("Unknown") tersaring.
  assert.equal(bobo.data.total, 4)
  assert.equal(bobo.data.totalOnBoard, 5)
  assert.ok(bobo.data.jobs.every((j: any) => /Indonesia/.test(j.location)))

  const sdg = await client.searchJobs({ company: 'sdg', location: 'Indonesia, Remote' })
  assert.equal(sdg.data.total, 0, 'remote yang terikat Siprus, Serbia, atau Polandia tidak disajikan sebagai cocok untuk Indonesia')
  assert.equal(sdg.data.droppedByLocation, 5, 'REQ-071: kelima lowongan dilaporkan sebagai cocok kata kunci tetapi di luar lokasi')
  assert.equal(bobo.data.droppedByLocation, 1, 'lowongan tanpa lokasi (Unknown) ikut dilaporkan')
  const sdgAny = await client.searchJobs({ company: 'sdg', location: '' })
  assert.equal(sdgAny.data.total, 5)
})

test('Teamtailor: kata kunci mengikuti judul (mode bawaan) dan satu permintaan per papan berkat cache', async () => {
  const client = new FixtureTeamtailor()
  const hit = await client.searchJobs({ company: 'sdg', keywords: 'Frontend Developer', location: '' })
  assert.deepEqual(hit.data.jobs.map((j: any) => j.title), ['Senior Frontend Developer'])
  const miss = await client.searchJobs({ company: 'sdg', keywords: 'Barista', location: '' })
  assert.equal(miss.data.total, 0)
  assert.equal(client.calls.length, 1, 'feed papan diunduh sekali')
})

test('Teamtailor: galat papan dilaporkan sebagai galat papan itu, bukan dilempar', async () => {
  const client = new FixtureTeamtailor()
  const missing = await client.searchJobs({ company: 'tidak-ada', location: '' })
  assert.equal(missing.success, false)
  assert.match(missing.error!, /^teamtailor\(tidak-ada\): HTTP 404/)

  assert.equal((await client.searchJobs({ location: '' })).success, false)
  assert.match((await client.searchJobs({ company: 'a.evil.example/x' })).error!, /slug papan tidak sah/)

  class NotFeed extends TeamtailorMCPClient {
    protected async fetch(): Promise<any> {
      return { html: '<html>' }
    }
  }
  const notFeed = await new NotFeed().searchJobs({ company: 'sdg' })
  assert.equal(notFeed.success, false)
  assert.match(notFeed.error!, /bukan JSON Feed/)

  class CustomDomain extends TeamtailorMCPClient {
    protected async fetch(): Promise<any> {
      return { title: 'X', items: [{ title: 'Engineer', url: 'https://karir.contoh.example/jobs/1-engineer', _jobposting: {} }] }
    }
  }
  const custom = await new CustomDomain().searchJobs({ company: 'sdg' })
  assert.equal(custom.success, false)
  assert.match(custom.error!, /domain kustom/)

  class Empty extends TeamtailorMCPClient {
    protected async fetch(): Promise<any> {
      return { title: 'X', items: [] }
    }
  }
  const empty = await new Empty().searchJobs({ company: 'sdg' })
  assert.deepEqual([empty.success, empty.data.total], [true, 0], 'papan kosong bukan galat')
})

test('Teamtailor: getJobDetails mencari id di feed papan', async () => {
  const client = new FixtureTeamtailor()
  const ok = await client.getJobDetails('8627200', 'bobobox')
  assert.equal(ok.success, true)
  assert.equal(ok.data.title, 'Engineering Staff - Bobocabin Kawah Ijen, Banyuwangi')
  assert.equal(ok.data.apply_url, 'https://bobobox.teamtailor.com/jobs/8627200-engineering-staff-bobocabin-kawah-ijen-banyuwangi/applications/new')
  assert.equal((await client.getJobDetails('1', 'bobobox')).success, false)
  assert.equal((await client.getJobDetails('1')).success, false)
})

// ---------------------------------------------------------------- Manatal

test('Manatal: alamat lowongan dan formulir; hash dan slug divalidasi', () => {
  assert.equal(manatalJobUrl('mamikos', '5WW994R'), 'https://www.careers-page.com/mamikos/job/5WW994R')
  assert.equal(manatalJobUrl('pt-diksha-teknologi-indonesia', 'QX654XYR'), 'https://www.careers-page.com/pt-diksha-teknologi-indonesia/job/QX654XYR')
  assert.equal(manatalApplyUrl('https://www.careers-page.com/mamikos/job/5WW994R'), 'https://www.careers-page.com/mamikos/job/5WW994R/apply')
  for (const [slug, hash] of [
    ['mamikos', '../../etc'],
    ['mamikos', ''],
    ['mamikos', 'ab'],
    ['mamikos', undefined],
    ['mamikos', 277155],
    ['ma mikos', '5WW994R'],
    ['mamikos/../x', '5WW994R'],
    ['', '5WW994R'],
  ] as Array<[string, unknown]>) {
    assert.equal(manatalJobUrl(slug, hash), null, `${slug}|${String(hash)}`)
  }
})

test('Manatal: tautan Apply di halaman lowongan asli = alamat formulir yang dibentuk adapter', () => {
  const page = text(MN, 'mamikos-5WW994R.job-page.html')
  const hrefs = [...page.matchAll(/<a href="([^"]*\/apply)"/g)].map((m) => m[1])
  assert.deepEqual([...new Set(hrefs)], ['/mamikos/job/5WW994R/apply'])
  assert.match(page, /Apply for Position/)
  const job = normalizeManatalJob(mnItem('mamikos', '5WW994R'), 'mamikos', 'Mamikos')!
  assert.equal(new URL(job.apply_url!).pathname, hrefs[0])
  assert.equal(new URL(job.apply_url!).origin, 'https://www.careers-page.com')
})

test('Manatal: lokasi dari location_display, remote ditandai, tanpa lokasi = Unknown', () => {
  const loc = (slug: string, hash: string) => manatalLocationText(mnItem(slug, hash))
  assert.equal(loc('mamikos', 'X996893'), 'Jakarta, Jakarta, Indonesia')
  assert.equal(loc('mamikos', '5WWW645'), 'Yogyakarta, Jogja, Indonesia') // is_remote false
  assert.equal(loc('mamikos', '5WW994R'), 'Remote') // is_remote true, lokasi kosong
  assert.equal(loc('merdekacoppergold', '3WR757RW'), 'Unknown') // lokasi kosong, tidak remote (lowongan contoh riset)
  assert.equal(loc('merdekacoppergold', 'W35V375W'), 'Central Sulawesi, Indonesia')
  assert.equal(manatalLocationText({ is_remote: true, location_display: 'Jakarta, Jakarta, Indonesia' }), 'Jakarta, Jakarta, Indonesia (Remote)')
  assert.equal(manatalLocationText({ city: 'Bandung', state: 'Jawa Barat', country: 'Indonesia' }), 'Bandung, Jawa Barat, Indonesia')
})

test('Manatal: normalisasi memetakan tipe kontrak, tipe kerja, dan nama perusahaan dari halaman karier', () => {
  const org = json(MN, 'mamikos.career-page.json')
  assert.equal(org.name, 'Mamikos')
  const intern = normalizeManatalJob(mnItem('mamikos', '3WW33WV'), 'mamikos', org.name)!
  assert.equal(intern.job_type, 'internship')
  assert.equal(intern.work_type, 'remote')
  assert.equal(intern.company, 'Mamikos')
  assert.equal(intern.platform, 'manatal')
  assert.equal(intern.board, 'mamikos')
  assert.equal(intern.id, '3WW33WV')
  assert.equal(intern.posted_at, undefined, 'feed Manatal tidak memuat tanggal tayang')
  assert.equal(normalizeManatalJob(mnItem('mamikos', '8XX9933'), 'mamikos')!.job_type, 'part-time')
  const bd = normalizeManatalJob(mnItem('mamikos', 'X996893'), 'mamikos', org.name)!
  assert.equal(bd.job_type, 'full-time')
  assert.equal(bd.work_type_known, false, 'is_remote kosong dan teks lokasi tanpa penanda: tipe kerja hanya tebakan')
  assert.ok(bd.description.length > 100)
  assert.doesNotMatch(bd.description, /<[a-z][^>]*>/i)
  assert.equal(normalizeManatalJob(mnItem('merdekacoppergold', '3WR757RW'), 'merdekacoppergold')!.company, 'merdekacoppergold', 'tanpa nama: slug (pemindai menggantinya dengan nama papan di config)')
  assert.equal(normalizeManatalJob({ position_name: 'X', hash: '../' }, 'mamikos'), null)
  assert.equal(normalizeManatalJob({ hash: '5WW994R' }, 'mamikos'), null)
})

test('Manatal: definisi formulir nyata hanya meminta isian biasa dan CV; halaman formulir tanpa pihak CAPTCHA', () => {
  const form: Array<{ slug: string; is_required: boolean; field_category: string }> = json(MN, 'mamikos-277155.application-form.json')
  assert.deepEqual(
    form.filter((f) => f.is_required).map((f) => f.slug || f.field_category),
    ['full_name', 'email', 'phone_number', 'resume'],
  )
  const page = text(MN, 'mamikos-5WW994R.apply-page.html')
  assert.match(page, /<form @submit\.prevent="submitApplicationForm">/)
  assert.doesNotMatch(page, /recaptcha|hcaptcha|turnstile|g-recaptcha|cf-challenge/i)
  // Kode klien memuat penanganan tantangan AWS WAF: tantangan bisa muncul saat kirim, jadi ekstensi tetap cadangan.
  assert.match(page, /challenge-iframe/)
})

test('Manatal: semua halaman daftar dibaca, URL dibentuk sendiri di host API, galat halaman berikutnya hanya memotong daftar', async () => {
  const client = new FixtureManatal()
  const first = mnFeed('mamikos')
  const second = { ...mnFeed('merdekacoppergold'), count: first.count, next: null }
  client.pages = { 1: first, 2: second }
  const r = await client.searchJobs({ company: 'mamikos', location: '' })
  assert.equal(r.success, true)
  assert.equal(r.data.total, 8, '5 + 3 baris dari dua halaman')
  assert.equal(r.data.totalOnBoard, 24)
  const listCalls = client.calls.filter((u) => u.includes('/jobs/'))
  assert.deepEqual(listCalls, [
    'https://api.manatal.com/open/v3/career-page/mamikos/jobs/?page_size=100&page=1',
    'https://api.manatal.com/open/v3/career-page/mamikos/jobs/?page_size=100&page=2',
  ])
  assert.ok(client.calls.every((u) => u.startsWith('https://api.manatal.com/')), '`next` dari respons (core.api.manatal.com) tidak diikuti')
  assert.ok(r.data.jobs.every((j: any) => j.company === 'Mamikos'), 'nama perusahaan dari halaman karier')

  clearBoardCache()
  const partial = new FixtureManatal()
  partial.pages = { 1: first }
  partial.failPage = 2
  const p = await partial.searchJobs({ company: 'mamikos', location: '' })
  assert.equal(p.success, true)
  assert.equal(p.data.total, 5, 'halaman 2 gagal: halaman 1 tetap dipakai')

  clearBoardCache()
  const dead = new FixtureManatal()
  dead.failPage = 1
  const d = await dead.searchJobs({ company: 'mamikos', location: '' })
  assert.equal(d.success, false)
  assert.match(d.error!, /^manatal\(mamikos\): HTTP 500/)
})

test('Manatal: penelusuran halaman berhenti di batas halaman', async () => {
  const client = new FixtureManatal()
  const endless = { ...mnFeed('mamikos'), next: 'https://core.api.manatal.com/open/v3/career-page/mamikos/jobs/?page=99' }
  client.pages = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [i + 1, endless]))
  await client.searchJobs({ company: 'mamikos', location: '' })
  assert.equal(client.calls.filter((u) => u.includes('/jobs/')).length, MANATAL_MAX_PAGES)
})

test('Manatal: filter lokasi bawaan menyisakan Indonesia dan remote; tanpa filter menyisakan semuanya', async () => {
  const client = new FixtureManatal()
  const def = await client.searchJobs({ company: 'merdekacoppergold', location: 'Indonesia, Remote' })
  assert.deepEqual(def.data.jobs.map((j: any) => j.id).sort(), ['W35V375W', 'X9993W43'], 'lowongan tanpa lokasi (3WR757RW) tersaring')
  const any = await client.searchJobs({ company: 'merdekacoppergold', location: '' })
  assert.equal(any.data.total, 3)

  const mami = await client.searchJobs({ company: 'mamikos', location: 'Indonesia, Remote' })
  // 3 remote tanpa lokasi + Jakarta + Yogyakarta
  assert.equal(mami.data.total, 5)
  const titled = await client.searchJobs({ company: 'mamikos', keywords: 'Android Engineer', location: '' })
  assert.deepEqual(titled.data.jobs.map((j: any) => j.id), ['5WW994R'])
})

test('Manatal: getJobDetails mencari hash di daftar papan', async () => {
  const client = new FixtureManatal()
  const ok = await client.getJobDetails('5WW994R', 'mamikos')
  assert.equal(ok.success, true)
  assert.equal(ok.data.title, 'Android Engineer')
  assert.equal(ok.data.apply_url, 'https://www.careers-page.com/mamikos/job/5WW994R/apply')
  assert.equal((await client.getJobDetails('ZZZZZZZ', 'mamikos')).success, false)
  assert.equal((await client.getJobDetails('5WW994R')).success, false)
})

test('Manatal: slug yang tidak sah ditolak sebelum permintaan', async () => {
  const client = new FixtureManatal()
  assert.equal((await client.searchJobs({})).success, false)
  const bad = await client.searchJobs({ company: '../admin' })
  assert.equal(bad.success, false)
  assert.equal(client.calls.length, 0)
})

// ---------------------------------------------------------------- registry dan agregasi

test('registry: teamtailor dan manatal terdaftar sebagai sumber ATS dengan papan awal dari config', () => {
  const d = mcpRegistry.describe()
  for (const [name, display, seeds] of [
    ['teamtailor', 'Teamtailor', ['bobobox', 'sdg']],
    ['manatal', 'Manatal', ['pt-diksha-teknologi-indonesia', 'bukuwarung', 'merdekacoppergold', 'engio', 'mamikos', 'smartfren']],
  ] as const) {
    const s = d.find((x) => x.name === name)
    assert.ok(s, name)
    assert.equal(s!.displayName, display)
    assert.equal(s!.kind, 'ats')
    assert.equal(s!.requiresCompany, true)
    assert.deepEqual(s!.defaultBoards, seeds)
    assert.deepEqual(mcpRegistry.boardsFor(name).map((b) => b.slug), seeds)
  }
})

test('agregasi: papan Teamtailor yang gagal tidak menggagalkan papan lain dan sumber lain', async () => {
  mcpRegistry.register('teamtailor', new FixtureTeamtailor())
  mcpRegistry.register('manatal', new FixtureManatal())
  const r = await aggregateJobs({
    keywords: '',
    location: 'any',
    platforms: ['teamtailor', 'manatal'],
    companies: { teamtailor: ['bobobox', 'tidak-ada', 'sdg'], manatal: ['mamikos', 'tidak-ada'] },
    limitPerSource: 50,
  })
  const tt = r.stats.find((s) => s.platform === 'teamtailor')!
  const mn = r.stats.find((s) => s.platform === 'manatal')!
  assert.equal(tt.errors.length, 1)
  assert.match(tt.errors[0], /^teamtailor\(tidak-ada\)/)
  assert.equal(mn.errors.length, 1)
  assert.match(mn.errors[0], /^manatal\(tidak-ada\)/)
  assert.equal(tt.afterFilter, 10, '5 sdg + 5 bobobox')
  assert.equal(mn.afterFilter, 5)
  assert.ok(r.jobs.every((j) => j.platform === 'teamtailor' || j.platform === 'manatal'))
  assert.ok(r.jobs.some((j) => j.platform === 'teamtailor' && j.company === 'Bobobox'))
  assert.ok(r.jobs.some((j) => j.platform === 'manatal' && j.apply_url === 'https://www.careers-page.com/mamikos/job/5WW994R/apply'))
})
