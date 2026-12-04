import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { JobPosting } from '../shared/types.js'
import { clearBoardCache, getOrFetchBoardPayload } from '../shared/board-cache.js'
import { ASHBY_BOARD_TIMEOUT_MS, AshbyMCPClient, ashbyLocationText, normalizeAshbyJob, slimAshbyJob } from '../ashby/index.js'
import { mcpRegistry } from '../../services/mcp-registry.js'
import { DEFAULT_MAX_BOARDS, aggregateJobs, capPerBoard, perBoardCap } from '../../services/job-aggregation.service.js'

/**
 * UAT-047: pencarian Ashby di /jobs ("Cari lowongan baru", lokasi kosong) memberi 7 hasil untuk "software engineer" dan 18 untuk
 * "AI engineer", semuanya dari bjakcareer; Airwallex dan Kong tidak pernah muncul. Fixture di ./fixtures/ashby adalah respons NYATA
 * api.ashbyhq.com/posting-api (diambil 2026-12-03, sumber, tanggal, dan aturan pemilihan ada di tiap berkas); tidak ada jaringan di tes ini.
 *
 * Dua penyebab yang diuji di sini:
 *  (1) lokasi bawaan "Indonesia" (UAT-040) memangkas semua papan kecuali bjakcareer, satu-satunya papan dengan banyak lowongan Indonesia;
 *  (2) tanpa filter lokasi, bjakcareer sendiri mengisi seluruh 25 slot sumber (157 judul "software engineer").
 */

const FIXTURE_BOARDS = ['bjakcareer', 'openai', 'airwallex', 'sierra', 'clickhouse', 'kong', 'deepgram']
const fixture = (slug: string): any => JSON.parse(readFileSync(new URL(`./fixtures/ashby/${slug}-jobs.json`, import.meta.url), 'utf8'))
const boardJobs = (slug: string): any[] => fixture(slug).jobs
const config = (): Array<{ slug: string; name: string; source: string }> =>
  JSON.parse(readFileSync(new URL('../../config/job-boards.json', import.meta.url), 'utf8')).ashby

/**
 * Klien Ashby yang membaca fixture nyata alih-alih jaringan dan mencatat permintaan. Seperti respons asli, tiap lowongan
 * membawa descriptionHtml (di fixture dibuang; di sini ditambahkan sintetis supaya penyusutan cache bisa diperiksa).
 * Papan di luar fixture menjawab daftar kosong; papan 'tidak-ada' menjawab 404; papan 'lambat' kehabisan waktu.
 */
class FixtureAshby extends AshbyMCPClient {
  calls: Array<{ url: string; timeoutMs?: number }> = []
  protected async fetch(url: string, options?: { timeoutMs?: number }): Promise<any> {
    this.calls.push({ url, timeoutMs: options?.timeoutMs })
    const m = url.match(/\/job-board\/([^?]+)\?/)
    if (!m) throw new Error('HTTP 404: bukan URL papan')
    const slug = decodeURIComponent(m[1])
    if (slug === 'tidak-ada') throw new Error('HTTP 404: Job board not found')
    if (slug === 'lambat') throw new Error('The operation was aborted due to timeout')
    if (!FIXTURE_BOARDS.includes(slug)) return { jobs: [], apiVersion: '1' }
    return { apiVersion: '1', jobs: boardJobs(slug).map((j) => ({ ...j, descriptionHtml: `<p>${j.descriptionPlain}</p>`.repeat(3) })) }
  }
}

const titles = (jobs: Array<{ title: string }>) => jobs.map((j) => j.title)
const byBoard = (jobs: Array<{ board?: string }>) => {
  const out: Record<string, number> = {}
  for (const j of jobs) out[j.board ?? '?'] = (out[j.board ?? '?'] ?? 0) + 1
  return out
}
const run = (keywords: string, extra: Record<string, unknown> = {}) =>
  aggregateJobs({ keywords, location: '', platforms: ['ashby'], companies: { ashby: FIXTURE_BOARDS }, ...extra })

beforeEach(() => {
  clearBoardCache()
  mcpRegistry.register('ashby', new FixtureAshby())
})

// ---- fixture: asal-usul data ----

test('fixture Ashby: tiap berkas mencatat URL sumber nyata, tanggal pengambilan, dan aturan pemilihan', () => {
  for (const slug of FIXTURE_BOARDS) {
    const f = fixture(slug)
    assert.equal(f._source, `https://api.ashbyhq.com/posting-api/job-board/${slug}?includeCompensation=true`, slug)
    assert.equal(f._captured, '2026-12-03', slug)
    assert.ok(f._totalOnBoard >= f.jobs.length && f._totalOnBoard >= 41, `${slug}: ${f._totalOnBoard} lowongan di papan`)
    assert.match(f._selection, /^Dari \d+ lowongan nyata/, slug)
    assert.ok(f.jobs.length >= 20, `${slug}: ${f.jobs.length} lowongan`)
    for (const j of f.jobs) {
      assert.ok(j.id && j.title && j.jobUrl && j.applyUrl, `${slug}: bidang wajib`)
      assert.match(j.jobUrl, new RegExp(`^https://jobs\\.ashbyhq\\.com/${slug}/`, 'i'), `${slug}: ${j.jobUrl}`)
      assert.equal(j.descriptionHtml, undefined, 'fixture tidak membawa descriptionHtml')
    }
  }
  const idn = boardJobs('bjakcareer').filter((j) => /indonesia/i.test(j.location))
  assert.equal(idn.length, 91, 'semua 91 lowongan Indonesia bjakcareer ada di fixture')
})

// ---- cakupan papan ----

test('config/job-boards.json: 15+ papan Ashby, bentuknya sah, tanpa duplikat, semuanya muat di batas papan per sumber', () => {
  const boards = config()
  assert.ok(boards.length >= 15, `hanya ${boards.length} papan`)
  assert.ok(boards.length <= DEFAULT_MAX_BOARDS, `${boards.length} papan > batas ${DEFAULT_MAX_BOARDS}: sebagian tidak akan dipindai`)
  const slugs = boards.map((b) => b.slug.toLowerCase())
  assert.equal(new Set(slugs).size, slugs.length, 'slug ganda')
  for (const b of boards) {
    assert.match(b.slug, /^[a-z0-9_-]{2,60}$/i, b.slug) // aman untuk disisipkan ke URL posting-api
    assert.ok(b.name.trim().length > 0, `${b.slug}: nama kosong`)
    assert.equal(b.source, `https://jobs.ashbyhq.com/${b.slug}`, `${b.slug}: sumber`)
  }
  // Tiga papan lama tetap ada, dan semua papan fixture ikut dipindai.
  for (const s of ['airwallex', 'kong', 'bjakcareer', ...FIXTURE_BOARDS]) assert.ok(slugs.includes(s), s)
  assert.deepEqual(mcpRegistry.boardsFor('ashby').map((b) => b.slug), boards.map((b) => b.slug))
})

test('aggregateJobs memindai SEMUA papan Ashby dalam daftar, bukan hanya beberapa pertama', async () => {
  const fake = new FixtureAshby()
  mcpRegistry.register('ashby', fake)
  const r = await aggregateJobs({ keywords: 'Software Engineer', location: '', platforms: ['ashby'] })
  const boards = config().map((b) => b.slug)
  assert.deepEqual(r.stats[0].boards, boards)
  assert.equal(fake.calls.length, boards.length, 'satu permintaan per papan')
  assert.deepEqual(r.stats[0].errors, [])
  assert.ok(fake.calls.every((c) => c.timeoutMs === ASHBY_BOARD_TIMEOUT_MS), 'batas waktu papan dipakai di tiap permintaan')
})

// ---- penyebab (1): lokasi bawaan Indonesia ----

test('gejala 3 Des: lokasi bawaan "Indonesia" hanya meloloskan bjakcareer (7 dan 18 hasil), Airwallex dan Kong kosong', async () => {
  const swe = await run('software engineer', { location: 'Indonesia' })
  assert.equal(swe.total, 7)
  assert.deepEqual(byBoard(swe.jobs), { bjakcareer: 7 })
  const ai = await run('AI engineer', { location: 'Indonesia' })
  assert.equal(ai.total, 18)
  assert.deepEqual(byBoard(ai.jobs), { bjakcareer: 18 })
  // Airwallex dan Kong tidak punya lowongan teknik di Indonesia: bukan galat, memang tidak ada yang cocok.
  assert.deepEqual(swe.stats[0].errors, [])
  for (const board of ['airwallex', 'kong']) {
    const eng = boardJobs(board).filter((j) => /engineer|developer|software/i.test(j.title))
    assert.ok(eng.length >= 20, `${board}: ${eng.length} lowongan teknik di dunia`)
    assert.ok(!eng.some((j) => /indonesia|jakarta/i.test(ashbyLocationText(j))), `${board}: tidak ada yang di Indonesia`)
  }
})

// ---- penyebab (2): satu papan besar menutup yang lain ----

test('lokasi kosong: tanpa batas per papan bjakcareer mengisi 25 dari 25 slot (perilaku lama); dengan batas, perusahaan lain muncul', async () => {
  const three = ['airwallex', 'kong', 'bjakcareer']
  const r = await run('software engineer', { companies: { ashby: three } })
  assert.equal(r.total, 25)
  const per = byBoard(r.jobs)
  for (const b of three) assert.ok(per[b] >= perBoardCap(25), `${b}: ${per[b] ?? 0}`)
  assert.ok(per.airwallex > 0 && per.kong > 0 && per.bjakcareer > 0, JSON.stringify(per))

  // Perilaku lama: peringkat mentah tanpa batas per papan. Bukti bahwa batas itulah yang memperbaiki gejalanya.
  const raw = (await run('software engineer', { companies: { ashby: three }, limitPerSource: 1000 })).jobs
  assert.ok(raw.length > 100)
  assert.deepEqual(byBoard(raw.slice(0, 25)), { bjakcareer: 25 }, 'tanpa batas, 25 teratas semuanya bjakcareer')
  assert.ok(raw.some((j) => j.board === 'airwallex') && raw.some((j) => j.board === 'kong'))
})

test('lokasi kosong, semua papan fixture: "software engineer" dan "AI engineer" memberi lowongan dari banyak perusahaan', async () => {
  for (const [q, titleRe] of [
    ['software engineer', /software|developer|engineer/i],
    ['AI engineer', /\bAI\b/i],
  ] as const) {
    const r = await run(q)
    assert.equal(r.total, 25, q)
    const per = byBoard(r.jobs)
    assert.ok(Object.keys(per).length >= 5, `${q}: hanya ${Object.keys(per).join(',')}`)
    // Tujuh papan x 5 > 25 slot, jadi batas per papan tidak pernah dilonggarkan oleh pengisian sisa slot.
    for (const [b, n] of Object.entries(per)) assert.ok(n <= perBoardCap(25), `${q}: ${b} ${n}`)
    for (const j of r.jobs) {
      assert.match(j.title, titleRe, j.title)
      assert.equal(j.keyword_all_matched, true, j.title)
      assert.equal(j.platform, 'ashby')
    }
  }
})

test('capPerBoard: batas per papan, sisa slot diisi dari kelebihan, urutan peringkat dipertahankan', () => {
  const mk = (board: string, n: number) => ({ board, id: `${board}${n}` })
  // Peringkat: papan a menguasai urutan atas.
  const ranked = [...[1, 2, 3, 4, 5, 6].map((n) => mk('a', n)), mk('b', 1), mk('b', 2), mk('c', 1)]
  const picked = capPerBoard(ranked, 6, 2)
  assert.deepEqual(picked.map((j) => j.id), ['a1', 'a2', 'a3', 'b1', 'b2', 'c1'])
  assert.equal(picked.length, 6)
  // Satu papan saja: tetap mendapat seluruh limit.
  assert.equal(capPerBoard(ranked.filter((j) => j.board === 'a'), 5, 2).length, 5)
  // Kurang dari limit: semuanya.
  assert.equal(capPerBoard(ranked, 100, 2).length, ranked.length)
  assert.deepEqual(capPerBoard([], 25, 5), [])
  assert.equal(perBoardCap(25), 5)
  assert.equal(perBoardCap(5), 3, 'minimal 3')
  assert.equal(perBoardCap(50), 10)
})

// ---- klien Ashby ----

test('Ashby searchJobs: lokasi dan judul disaring sebelum normalisasi; lokasi kosong berarti semua lokasi', async () => {
  const ash = new FixtureAshby()
  const all = await ash.searchJobs({ company: 'airwallex', keywords: 'software engineer', location: '' })
  assert.equal(all.success, true)
  const sg = await ash.searchJobs({ company: 'airwallex', keywords: 'software engineer', location: 'Singapore' })
  const id = await ash.searchJobs({ company: 'airwallex', keywords: 'software engineer', location: 'Indonesia' })
  assert.ok(all.data.jobs.length > sg.data.jobs.length && sg.data.jobs.length >= 10, `${all.data.jobs.length} / ${sg.data.jobs.length}`)
  assert.ok(sg.data.jobs.every((j: JobPosting) => /singapore/i.test(j.location)))
  assert.equal(id.data.jobs.length, 0)
  // REQ-071: lowongan yang cocok judul tetapi dibuang lokasi dilaporkan, jadi 0 hasil di Indonesia bisa dijelaskan kepada pengguna.
  assert.equal(id.data.droppedByLocation, all.data.jobs.length, 'semua lowongan "software engineer" Airwallex berlokasi di luar Indonesia')
  assert.ok(id.data.droppedLocationSamples.length > 0 && id.data.droppedLocationSamples.length <= 4)
  assert.equal(all.data.droppedByLocation, 0)
  assert.equal(all.data.totalOnBoard, boardJobs('airwallex').length)
  for (const j of all.data.jobs as JobPosting[]) {
    assert.match(j.title, /software|engineer|developer/i)
    assert.equal(j.platform, 'ashby')
    assert.equal(j.board, 'airwallex')
    assert.equal(j.company, 'airwallex', 'nama tampilan diisi agregator dari config')
  }
})

test('Ashby searchJobs: mode relevance tetap meloloskan lowongan yang hanya cocok lewat deskripsi (deskripsi sudah ada)', async () => {
  const ash = new FixtureAshby()
  const strict = await ash.searchJobs({ company: 'kong', keywords: 'Territory Account Manager Kubernetes', location: '' })
  const loose = await ash.searchJobs({ company: 'kong', keywords: 'Territory Account Manager Kubernetes', keywordMode: 'relevance', location: '' })
  assert.ok(loose.data.jobs.length >= strict.data.jobs.length)
  assert.ok(loose.data.jobs.some((j: JobPosting) => /territory account manager/i.test(j.title)))
})

test('Ashby searchJobs: cache menyimpan papan yang disusutkan (tanpa descriptionHtml) dan papan diunduh sekali', async () => {
  const ash = new FixtureAshby()
  await ash.searchJobs({ company: 'kong', keywords: 'engineer', location: '' })
  await ash.searchJobs({ company: 'kong', keywords: 'manager', location: 'Indonesia' })
  assert.equal(ash.calls.length, 1, 'pencarian kedua dibaca dari cache')
  const cached = await getOrFetchBoardPayload<any[]>('ashby:kong', async () => assert.fail('harus dari cache'))
  assert.equal(cached.length, boardJobs('kong').length)
  assert.ok(cached.every((j) => j.descriptionHtml === undefined && typeof j.descriptionPlain === 'string'))
})

test('slimAshbyJob: normalizeAshbyJob menghasilkan lowongan yang sama sebelum dan sesudah penyusutan', () => {
  const real = boardJobs('airwallex').find((j) => j.compensation?.summaryComponents?.length)!
  assert.ok(real, 'ada fixture berkompensasi')
  const raw = { ...real, descriptionHtml: '<h2>About</h2><p>html</p>', isListed: true, team: 'X', shouldDisplayCompensationOnJobPostings: 'True',
    address: { postalAddress: { addressRegion: 'R', addressCountry: 'Singapore', addressLocality: 'L' } },
    compensation: { ...real.compensation, compensationTierSummary: 's', compensationTiers: [{ id: 't', components: real.compensation.summaryComponents }] } }
  const slim = slimAshbyJob(raw)
  assert.equal(slim.descriptionHtml, undefined)
  assert.equal(slim.team, undefined)
  assert.deepEqual(normalizeAshbyJob(slim, 'airwallex'), normalizeAshbyJob(raw, 'airwallex'))
  assert.ok(normalizeAshbyJob(slim, 'airwallex')!.salary_min! > 0, 'gaji nyata terbaca')
  // Tanpa descriptionPlain, HTML tetap dipertahankan sebagai cadangan.
  const htmlOnly = slimAshbyJob({ id: '1', title: 'T', descriptionHtml: '<p>Isi deskripsi</p>' })
  assert.equal(normalizeAshbyJob(htmlOnly, 'x')!.description, 'Isi deskripsi')
})

test('Ashby: lowongan isListed=false tidak ikut', async () => {
  class Unlisted extends AshbyMCPClient {
    protected async fetch(): Promise<any> {
      return { jobs: [
        { id: 'a', title: 'Software Engineer', location: 'Singapore', isListed: true, jobUrl: 'https://jobs.ashbyhq.com/x/a', applyUrl: 'https://jobs.ashbyhq.com/x/a/application' },
        { id: 'b', title: 'Software Engineer II', location: 'Singapore', isListed: false, jobUrl: 'https://jobs.ashbyhq.com/x/b', applyUrl: 'https://jobs.ashbyhq.com/x/b/application' },
      ] }
    }
  }
  const res = await new Unlisted().searchJobs({ company: 'x', keywords: 'Software Engineer' })
  assert.deepEqual(res.data.jobs.map((j: JobPosting) => j.id), ['a'])
})

// ---- papan yang lambat atau gagal tidak menjatuhkan papan lain ----

test('Ashby searchJobs: papan 404 atau kehabisan waktu dilaporkan sebagai galat papan itu saja', async () => {
  const ash = new FixtureAshby()
  const nf = await ash.searchJobs({ company: 'tidak-ada', keywords: 'engineer' })
  assert.equal(nf.success, false)
  assert.match(nf.error!, /^ashby\(tidak-ada\): HTTP 404/)
  const slow = await ash.searchJobs({ company: 'lambat', keywords: 'engineer' })
  assert.equal(slow.success, false)
  assert.match(slow.error!, /^ashby\(lambat\): .*timeout/)
})

test('aggregateJobs (Ashby): satu papan 404 dan satu lambat tidak membuang hasil papan lain', async () => {
  const r = await run('software engineer', { companies: { ashby: ['tidak-ada', 'airwallex', 'lambat', 'kong', 'bjakcareer'] } })
  assert.ok(r.total >= 15, `hanya ${r.total}`)
  const per = byBoard(r.jobs)
  assert.ok(per.airwallex > 0 && per.kong > 0 && per.bjakcareer > 0, JSON.stringify(per))
  const errors = r.stats[0].errors
  assert.equal(errors.length, 2)
  assert.ok(errors.some((e) => /^ashby\(tidak-ada\): HTTP 404/.test(e)))
  assert.ok(errors.some((e) => /^ashby\(lambat\): .*timeout/.test(e)))
})

test('aggregateJobs (Ashby): batas waktu sumber melewati papan yang belum mulai, hasil papan yang selesai tetap dipakai', async () => {
  class Slowish extends FixtureAshby {
    protected async fetch(url: string, options?: { timeoutMs?: number }): Promise<any> {
      await new Promise((r) => setTimeout(r, 30))
      return super.fetch(url, options)
    }
  }
  const fake = new Slowish()
  mcpRegistry.register('ashby', fake)
  const boards = ['airwallex', 'kong', 'bjakcareer', 'openai', 'sierra', 'clickhouse', 'deepgram', 'harvey', 'snowflake', 'temporal', 'cognition', 'linear']
  const r = await run('software engineer', { companies: { ashby: boards }, sourceDeadlineMs: 5 })
  assert.equal(fake.calls.length, 6, 'gelombang pertama (konkurensi 6) jalan, gelombang kedua dilewati')
  assert.equal(r.stats[0].errors.length, 6)
  assert.ok(r.stats[0].errors.every((e) => /dilewati, batas waktu pemindaian/.test(e)))
  assert.ok(r.total > 0 && Object.keys(byBoard(r.jobs)).length >= 3)
  assert.deepEqual(titles(r.jobs).filter((t) => !/software|engineer|developer/i.test(t)), [])
})
