import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { clearBoardCache } from '../shared/board-cache.js'
import {
  BREEZY_DETAILS_PER_BOARD,
  BreezyMCPClient,
  breezyJobUrl,
  breezyLocationText,
  extractBreezyDescription,
  normalizeBreezyJob,
} from '../breezy/index.js'
import { mcpRegistry } from '../../services/mcp-registry.js'
import { classifyJobChannel } from '../../services/apply-channel.js'

/**
 * REQ-059: sumber lowongan Breezy HR. Fixture di ./fixtures/breezy adalah respons NYATA kredivo-group.breezy.hr dan
 * inallmedia-llc.breezy.hr (diambil 2026-12-03; URL sumber ada di tiap berkas). Tes ini tidak memakai jaringan.
 */

const dir = new URL('./fixtures/breezy/', import.meta.url)
const board = (slug: string): any => JSON.parse(readFileSync(new URL(`${slug}.json`, dir), 'utf8'))
const page = (id: string): string => readFileSync(new URL(`${id}.html`, dir), 'utf8')
const job = (slug: string, id: string): any => board(slug).jobs.find((j: any) => j.id === id)

class FixtureBreezy extends BreezyMCPClient {
  calls: string[] = []
  protected async fetch(url: string): Promise<any> {
    this.calls.push(url)
    const m = url.match(/^https:\/\/([a-z0-9-]+)\.breezy\.hr\/json$/)
    if (!m) throw new Error('HTTP 404')
    return board(m[1]).jobs
  }
  protected async fetchText(url: string): Promise<string> {
    this.calls.push(url)
    const m = url.match(/\/p\/([a-f0-9]+)-/)
    if (!m) throw new Error('HTTP 404')
    return page(m[1])
  }
  get detailCalls() {
    return this.calls.filter((u) => u.includes('/p/'))
  }
}

beforeEach(() => clearBoardCache())

test('fixture Breezy: tiap berkas mencatat URL sumber nyata dan tanggal pengambilan', () => {
  for (const slug of ['kredivo-group', 'inallmedia-llc']) {
    const f = board(slug)
    assert.equal(f._source, `https://${slug}.breezy.hr/json`)
    assert.equal(f._captured, '2026-12-03')
    assert.ok(f.jobs.length >= 15)
  }
})

test('lokasi: nama negara dan penanda Remote/Hybrid ikut ditulis', () => {
  assert.equal(breezyLocationText(job('kredivo-group', '4a02278239ee')), 'Jakarta, ID, Indonesia')
  assert.equal(breezyLocationText(job('kredivo-group', 'be82904855c2')), 'Jakarta, ID, Indonesia, Hybrid')
  const remote = breezyLocationText(job('inallmedia-llc', '956be2e68fdd'))
  assert.match(remote, /Brazil/)
  assert.match(remote, /Remote$/)
})

test('normalisasi: URL lowongan, URL formulir, tipe kerja dan tipe pekerjaan dari data asli', () => {
  const j = normalizeBreezyJob(job('inallmedia-llc', 'b82fc4582510'), 'inallmedia-llc', 'x')!
  assert.equal(j.platform, 'breezy')
  assert.equal(j.apply_url, `${j.url}/apply`)
  assert.equal(j.work_type, 'remote')
  assert.equal(j.job_type, 'full-time') // name papan ini berbahasa Spanyol
  assert.equal(normalizeBreezyJob(job('kredivo-group', 'be82904855c2'), 'kredivo-group')!.work_type, 'hybrid')
  assert.equal(normalizeBreezyJob(job('kredivo-group', '4a02278239ee'), 'kredivo-group')!.work_type_known, false)
})

test('kanal lamaran: lowongan Breezy hasil adapter masuk public_ats dan bisa dibuka ekstensi', () => {
  const j = normalizeBreezyJob(job('kredivo-group', '4a02278239ee'), 'kredivo-group')!
  const c = classifyJobChannel({ platform: j.platform, external_url: j.url, apply_url: j.apply_url })
  assert.equal(c.channel, 'public_ats')
  assert.equal(c.autoWorkerSupported, true)
  assert.equal(c.extensionSupported, true)
})

test('deskripsi: halaman tanpa ld+json (div.description) dan halaman dengan ld+json sama-sama terbaca', () => {
  assert.ok(!page('4a02278239ee').includes('application/ld+json'))
  assert.match(extractBreezyDescription(page('4a02278239ee')), /About the job/)
  assert.ok(extractBreezyDescription(page('956be2e68fdd')).length > 500)
  const onlyLd = page('956be2e68fdd').replace(/<div class="description">[\s\S]*<\/body>/, '</body>')
  assert.ok(extractBreezyDescription(onlyLd).length > 500)
  assert.equal(extractBreezyDescription('<html><body>Not found</body></html>'), '')
})

test('pencarian: judul dan lokasi disaring, deskripsi hanya diunduh untuk kandidat', async () => {
  const c = new FixtureBreezy()
  const r = await c.searchJobs({ company: 'kredivo-group', keywords: 'android engineer', location: 'Indonesia' })
  assert.equal(r.success, true)
  assert.deepEqual(r.data.jobs.map((j: any) => j.id), ['4a02278239ee']) // yang di Bangalore tersaring lokasi
  assert.equal(r.data.totalOnBoard, board('kredivo-group').jobs.length - 1) // minus lowongan percobaan
  assert.equal(c.detailCalls.length, 1)
  assert.match(r.data.jobs[0].description, /About the job/)
})

test('pencarian: paling banyak BREEZY_DETAILS_PER_BOARD halaman, dan detail yang gagal tidak membuang lowongan', async () => {
  const c = new FixtureBreezy()
  const r = await c.searchJobs({ company: 'kredivo-group', keywords: 'engineer', location: 'Indonesia' })
  assert.equal(r.success, true)
  assert.equal(c.detailCalls.length, BREEZY_DETAILS_PER_BOARD)
  assert.equal(r.data.jobs.length, BREEZY_DETAILS_PER_BOARD) // sebagian besar halaman tidak ada di fixture (404)
})

test('keamanan: slug tidak sah ditolak dan URL di luar papan tidak diikuti', async () => {
  const c = new FixtureBreezy()
  for (const bad of ['evil.com/x', 'a.b', 'x@evil.com', '-a', 'a#b']) {
    assert.equal((await c.searchJobs({ company: bad })).success, false, bad)
  }
  assert.equal(c.calls.length, 0)
  assert.equal(breezyJobUrl('kredivo-group', 'https://evil.example/p/1'), null)
  assert.equal(breezyJobUrl('kredivo-group', 'http://kredivo-group.breezy.hr/p/1'), null)
  assert.equal(breezyJobUrl('kredivo-group', 'https://other.breezy.hr/p/1'), null)
  assert.equal(breezyJobUrl('kredivo-group', 'https://kredivo-group.breezy.hr/p/1'), 'https://kredivo-group.breezy.hr/p/1')
})

test('detail: satu lowongan lewat id', async () => {
  const c = new FixtureBreezy()
  const r = await c.getJobDetails('956be2e68fdd', 'inallmedia-llc')
  assert.equal(r.success, true)
  assert.ok(r.data.description.length > 500)
  assert.equal((await c.getJobDetails('tidakada', 'inallmedia-llc')).success, false)
})

test('registry: breezy terdaftar sebagai ATS dengan papan dari config', () => {
  const d = mcpRegistry.describe().find((s) => s.name === 'breezy')!
  assert.equal(d.kind, 'ats')
  assert.equal(d.requiresCompany, true)
  assert.ok(mcpRegistry.boardsFor('breezy').some((b) => b.slug === 'kredivo-group'))
})

test('pencarian: lowongan percobaan "[DO NOT APPLY]" milik perusahaan tidak pernah ditampilkan', async () => {
  assert.ok(board('kredivo-group').jobs.some((j: any) => /DO NOT APPLY/.test(j.name)), 'fixture memuat lowongan percobaan asli')
  const r = await new FixtureBreezy().searchJobs({ company: 'kredivo-group', keywords: 'test', location: 'Indonesia' })
  assert.equal(r.success, true)
  assert.equal(r.data.jobs.filter((j: any) => /do not apply/i.test(j.title)).length, 0)
})
