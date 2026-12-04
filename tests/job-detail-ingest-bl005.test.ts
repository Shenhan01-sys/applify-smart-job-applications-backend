// STATUS BL-005: SELESAI | unit+integrasi LOLOS (tests/job-detail-ingest-bl005.test.ts, tests/integration/detail-ingest-bl005.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Dealls Dexa QA 0%->80% (4/5), SEVIMA -> 57% (4/7), detail-enrich 11/11 dilengkapi, bukti vault 51) | BEKU: jangan ubah
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createClient } from '@supabase/supabase-js'
import { FakeDb } from './helpers/fakeDb.ts'
import { AutomationService } from '../services/automation.service.ts'
import {
  createDetailEnrichQueue,
  detailEnrichMaxPerScan,
  detailEnrichPlatforms,
  detailEnrichSettings,
  enqueueDetailEnrichment,
  isDetailEnrichEnabled,
  selectThinJobIds,
  DETAIL_ENRICH_MAX_PER_SCAN,
} from '../services/job-detail-ingest.service.ts'
import { requirementsList } from '../services/job-detail.service.ts'
import { BITHEALTH_ANALYST_KEY, DEXA_KEY, fakePortalFetch, pageUrl, prodRows, searchDocs, withState } from './helpers/deallsBl005.ts'

/**
 * BL-005 dan BL-022: lowongan ringkasan Dealls dilengkapi di latar sesudah pencarian, dengan batas. Data: jawaban API pencarian Dealls
 * asli, tiga halaman lowongan asli, dan baris jobs production asli (4 Des 2026). Tanpa jaringan.
 */

const [DEXA, ANALYST, SENIOR_AI] = prodRows
const silent = () => {}
const noSleep = async () => {}
const flush = () => new Promise<void>((r) => setImmediate(r))
const okResult = { job: null, enriched: true, reason: 'x', status: 'ok' as const }

const settings = (over: Partial<typeof detailEnrichSettings> = {}) => ({ ...detailEnrichSettings, ...over })

// ---- pemilihan lowongan ringkasan -------------------------------------------------------------------------------------------------------------

const job = (row: Record<string, any>, platform = 'dealls') => ({ platform, url: row.external_url })

test('selectThinJobIds: hanya baris publik, belum ditutup, masih ringkasan, belum dibaca; urutan mengikuti hasil pencarian', async () => {
  const complete = {
    ...DEXA, id: 'c1', external_url: 'https://dealls.com/loker/lengkap~x', description: 'Kualifikasi lengkap. '.repeat(40),
    requirements: ['Menguasai SQL dan Python untuk analisis data', 'Pengalaman minimal 2 tahun sebagai analis data'],
  }
  const rows = [
    withState(DEXA, 'pending'),
    withState(ANALYST, null),
    withState(SENIOR_AI, 'unavailable'),
    { ...DEXA, id: 'p1', external_url: 'https://dealls.com/loker/privat~x', visibility: 'private' },
    { ...DEXA, id: 'x1', external_url: 'https://dealls.com/loker/tutup~x', status: 'closed' },
    { ...DEXA, id: 'r1', external_url: 'https://dealls.com/loker/sudah-dibaca~x', detail_state: 'complete' },
    complete,
    { ...DEXA, id: 'g1', external_url: 'https://boards.greenhouse.io/x/jobs/1', platform_source: 'greenhouse' },
  ]
  const db = new FakeDb({ jobs: rows })
  const search = [
    job(ANALYST), job(DEXA), job(SENIOR_AI), job(rows[3]), job(rows[4]), job(rows[5]), job(complete), job(rows[7], 'greenhouse'),
    job(DEXA), // ganda dalam hasil: satu kali
    job({ external_url: 'https://dealls.com/loker/tidak-ada~x' }),
  ]
  assert.deepEqual(await selectThinJobIds(db as any, search), [ANALYST.id, DEXA.id])
})

test('selectThinJobIds: skema sebelum migrasi (kolom detail_state belum ada) turun satu tingkat dan tetap memilih', async () => {
  const inner = new FakeDb({ jobs: [DEXA, ANALYST] })
  const seen: string[] = []
  const db = {
    from(t: string) {
      return {
        select(cols: string) {
          seen.push(cols)
          if (/detail_state/.test(cols)) return { in: async () => ({ data: null, error: { code: '42703', message: 'column jobs.detail_state does not exist' } }) }
          return inner.from(t).select(cols)
        },
      }
    },
  }
  assert.deepEqual(await selectThinJobIds(db as any, [job(DEXA), job(ANALYST)]), [DEXA.id, ANALYST.id])
  assert.equal(seen.length, 2)
  assert.ok(/detail_state/.test(seen[0]) && !/detail_state/.test(seen[1]))
})

// ---- antrean ----------------------------------------------------------------------------------------------------------------------------------

test('antrean: paling banyak 2 halaman serentak, jeda 700 ms antarhalaman pada satu jalur, semua dikerjakan, idle() menunggu selesai', async () => {
  let active = 0
  let maxActive = 0
  const done: string[] = []
  const sleeps: number[] = []
  const q = createDetailEnrichQueue(settings({ concurrency: 2, spacingMs: 700 }), {
    sleep: async (ms) => void sleeps.push(ms),
    log: silent,
    enrich: async (_db, id) => {
      active++
      maxActive = Math.max(maxActive, active)
      await flush()
      active--
      done.push(id)
      return okResult
    },
  })
  const r = q.enqueue({} as any, ['a', 'b', 'c', 'd', 'e', 'f'])
  assert.deepEqual(r, { queued: 6, duplicate: 0, overflow: 0, recent: 0 })
  await q.idle()
  assert.equal(maxActive, 2)
  assert.deepEqual([...done].sort(), ['a', 'b', 'c', 'd', 'e', 'f'])
  assert.ok(sleeps.length >= 2 && sleeps.every((ms) => ms === 700), sleeps.join(','))
  assert.equal(q.size(), 0)
  assert.equal(q.stats().enriched, 6)
})

test('antrean: id yang sama tidak masuk dua kali selagi antre atau dikerjakan; antrean penuh membuang kelebihan', async () => {
  const q = createDetailEnrichQueue(settings({ concurrency: 1, maxQueue: 3 }), { sleep: noSleep, log: silent, enrich: async () => (await flush(), okResult) })
  const first = q.enqueue({} as any, ['a', 'b', 'c', 'd', 'e'])
  assert.deepEqual(first, { queued: 3, duplicate: 0, overflow: 2, recent: 0 })
  // 'a' sedang dikerjakan, 'b' dan 'c' antre.
  assert.deepEqual(q.enqueue({} as any, ['a', 'b']), { queued: 0, duplicate: 2, overflow: 0, recent: 0 })
  await q.idle()
})

test('antrean: gelombang yang melewati batas waktu tidak dikerjakan (tetap pending), dan galat satu lowongan tidak menghentikan yang lain', async () => {
  let clock = 1_000
  const ran: string[] = []
  const q = createDetailEnrichQueue(settings({ concurrency: 1, batchDeadlineMs: 120_000 }), {
    sleep: noSleep,
    log: silent,
    now: () => clock,
    enrich: async (_db, id) => {
      ran.push(id)
      clock += 50_000
      if (id === 'b') throw new Error('halaman rusak')
      return okResult
    },
  })
  q.enqueue({} as any, ['a', 'b', 'c', 'd', 'e'])
  await q.idle()
  // a: 1.000 -> 51.000, b: 51.000 -> 101.000 (galat), c: 101.000 <= 121.000 dikerjakan -> 151.000, d dan e melewati batas.
  assert.deepEqual(ran, ['a', 'b', 'c'])
  assert.deepEqual(q.stats(), { enriched: 2, unchanged: 0, failed: 1, expired: 2 })
  assert.equal(q.size(), 0)
})

test('antrean: lowongan yang baru dicoba tidak dicoba lagi sebelum jeda 6 jam, lalu boleh lagi', async () => {
  let clock = 0
  const q = createDetailEnrichQueue(settings({ concurrency: 1, retryAfterMs: 6 * 3600_000 }), { sleep: noSleep, log: silent, now: () => clock, enrich: async () => okResult })
  assert.equal(q.enqueue({} as any, ['a']).queued, 1)
  await q.idle()
  clock += 3600_000
  assert.deepEqual(q.enqueue({} as any, ['a']), { queued: 0, duplicate: 0, overflow: 0, recent: 1 })
  clock += 6 * 3600_000
  assert.equal(q.enqueue({} as any, ['a']).queued, 1)
  await q.idle()
})

// ---- pintu masuk dari pemindaian ----------------------------------------------------------------------------------------------------------------

test('enqueueDetailEnrichment: 40 lowongan ringkasan, hanya 30 teratas dijadwalkan; 10 sisanya dilaporkan deferred dan tidak disentuh', async () => {
  const rows = Array.from({ length: 40 }, (_, i) => withState({ ...DEXA, id: `id-${i}`, external_url: `https://dealls.com/loker/lowongan-${i}~x` }, 'pending'))
  const db = new FakeDb({ jobs: rows })
  const started: string[] = []
  const q = createDetailEnrichQueue(settings({ concurrency: 2 }), { sleep: noSleep, log: silent, enrich: async (_d, id) => (started.push(id), okResult) })
  const sum = await enqueueDetailEnrichment(db as any, rows.map((r) => job(r)), { queue: q, env: {} })
  assert.deepEqual(sum, { enabled: true, thin: 40, queued: 30, deferred: 10 })
  await q.idle()
  assert.deepEqual(started.slice().sort(), rows.slice(0, 30).map((r) => r.id).sort())
  assert.equal(DETAIL_ENRICH_MAX_PER_SCAN, 30)
})

test('pemindaian ulang melewati kandidat yang baru dicoba dan menjadwalkan kandidat berikutnya', async () => {
  const db = new FakeDb({ jobs: [DEXA, ANALYST] })
  const attempted: string[] = []
  const queue = createDetailEnrichQueue(settings(), {
    log: silent,
    enrich: async (_db, id) => {
      attempted.push(id)
      throw new Error('portal gagal sementara')
    },
  })
  const scan = () => enqueueDetailEnrichment(db as any, [job(DEXA), job(ANALYST)], { queue, max: 1, env: {} })

  assert.equal((await scan()).queued, 1)
  await queue.idle()
  assert.equal((await scan()).queued, 1)
  await queue.idle()
  assert.deepEqual(attempted, [DEXA.id, ANALYST.id])
})

test('batas waktu pemilihan membatalkan permintaan Supabase yang lambat', async () => {
  let aborted = false
  const db = createClient('http://localhost:12345', 'test-key', {
    auth: { persistSession: false },
    global: {
      fetch: (_url, init) => new Promise<Response>((resolve, reject) => {
        const backup = setTimeout(() => resolve(new Response('[]')), 3_000)
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(backup)
          aborted = true
          // Bahkan bila klien lambat menyelesaikan pembatalan, pemindaian harus bisa kembali.
          setTimeout(() => reject(init.signal?.reason), 2_000).unref()
        }, { once: true })
      }),
    },
  })
  const start = performance.now()
  const summary = await enqueueDetailEnrichment(db, [job(DEXA)], { env: {}, lookupTimeoutMs: 150 })
  assert.equal(aborted, true)
  assert.equal(summary.queued, 0)
  assert.equal(summary.error, 'batas waktu pemilihan lowongan ringkasan terlewati')
  assert.ok(performance.now() - start < 2_000, 'tidak menunggu klien Supabase menyelesaikan pembatalan')
})

test('enqueueDetailEnrichment: saklar DETAIL_ENRICH_ON_INGEST=false mematikan semuanya tanpa membaca database', async () => {
  const db = { from: () => assert.fail('database tidak boleh dibaca') }
  const q = createDetailEnrichQueue(settings(), { sleep: noSleep, log: silent, enrich: async () => assert.fail('tidak boleh dikerjakan') })
  assert.deepEqual(await enqueueDetailEnrichment(db as any, [job(DEXA)], { queue: q, env: { DETAIL_ENRICH_ON_INGEST: 'false' } }), { enabled: false, thin: 0, queued: 0, deferred: 0 })
  assert.equal(isDetailEnrichEnabled({}), true)
  assert.equal(isDetailEnrichEnabled({ DETAIL_ENRICH_ON_INGEST: '0' }), false)
  assert.equal(isDetailEnrichEnabled({ DETAIL_ENRICH_ON_INGEST: 'true' }), true)
  assert.equal(detailEnrichMaxPerScan({ DETAIL_ENRICH_MAX_PER_SCAN: '5' }), 5)
  assert.equal(detailEnrichMaxPerScan({ DETAIL_ENRICH_MAX_PER_SCAN: '0' }), 0)
  assert.equal(detailEnrichMaxPerScan({ DETAIL_ENRICH_MAX_PER_SCAN: 'banyak' }), 30)
  assert.equal(detailEnrichMaxPerScan({ DETAIL_ENRICH_MAX_PER_SCAN: '500' }), 30)
})

test('DETAIL_ENRICH_PLATFORMS membatasi sumber: "dealls" saja berarti JobStreet tidak disentuh; nilai asing diabaikan', async () => {
  const jobstreet = { ...DEXA, id: 'js1', external_url: 'https://id.jobstreet.com/id/job/92996157', platform_source: 'jobstreet' }
  const db = new FakeDb({ jobs: [DEXA, jobstreet] })
  const search = [job(DEXA), job(jobstreet, 'jobstreet')]
  const started: string[] = []
  const run = async (env: Record<string, string>) => {
    started.length = 0
    const q = createDetailEnrichQueue(settings({ concurrency: 1 }), { sleep: noSleep, log: silent, enrich: async (_d, id) => (started.push(id), okResult) })
    const sum = await enqueueDetailEnrichment(db as any, search, { queue: q, env })
    await q.idle()
    return sum
  }
  assert.deepEqual(await run({}), { enabled: true, thin: 2, queued: 2, deferred: 0 })
  assert.deepEqual(await run({ DETAIL_ENRICH_PLATFORMS: 'dealls' }), { enabled: true, thin: 1, queued: 1, deferred: 0 })
  assert.deepEqual(started, [DEXA.id])
  assert.deepEqual(await run({ DETAIL_ENRICH_PLATFORMS: ' Dealls , jobstreet ' }), { enabled: true, thin: 2, queued: 2, deferred: 0 })
  assert.deepEqual(await run({ DETAIL_ENRICH_PLATFORMS: 'glints' }), { enabled: true, thin: 0, queued: 0, deferred: 0 })
  assert.deepEqual(detailEnrichPlatforms({}), ['jobstreet', 'dealls'])
})

test('enqueueDetailEnrichment: galat database tidak melempar (pencarian tetap berhasil), galatnya dilaporkan', async () => {
  const db = new FakeDb({ jobs: [DEXA] })
  db.failOn('jobs', 'select', 'koneksi putus')
  const warn = console.warn
  console.warn = silent
  try {
    const sum = await enqueueDetailEnrichment(db as any, [job(DEXA)], { env: {} })
    assert.deepEqual(sum, { enabled: true, thin: 0, queued: 0, deferred: 0, error: 'koneksi putus' })
  } finally {
    console.warn = warn
  }
})

// ---- AutomationService: pencarian Dealls nyata -> simpan -> lengkapi di latar ------------------------------------------------------------------------

const realFetch = globalThis.fetch
after(() => {
  globalThis.fetch = realFetch
})
function stubDeallsApi() {
  const calls: string[] = []
  globalThis.fetch = (async (input: any) => {
    const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    if (u.hostname !== 'api.sejutacita.id') throw new Error(`jaringan diblokir di tes: ${u.hostname}`)
    calls.push(u.href)
    const body = { code: 200, data: { docs: searchDocs, totalDocs: searchDocs.length, totalPages: 1, page: 1 } }
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  return calls
}

test('BL-005: pencarian Dealls menyimpan tiga lowongan ringkasan, jawaban TIDAK menunggu halaman portal, lalu syarat terisi di latar', async () => {
  const apiCalls = stubDeallsApi()
  const db = new FakeDb({
    user_automation_settings: [{ user_id: 'u1', search_keywords: ['software quality assurance data analyst ai engineer'] }],
    user_skills: [{ user_id: 'u1', name: 'Python' }],
  })
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  const portal = fakePortalFetch({ gate })
  const queue = createDetailEnrichQueue(settings({ spacingMs: 0, fetchImpl: portal.impl }), { sleep: noSleep, log: silent })
  const svc = new AutomationService(db as any, { detailEnrich: (d, jobs) => enqueueDetailEnrichment(d, jobs, { queue, env: {} }) })

  const t0 = Date.now()
  const res = await svc.searchJobs({ userId: 'u1', platforms: ['dealls'], location: 'any' })
  const took = Date.now() - t0
  assert.ok(apiCalls.length >= 1)
  assert.equal(res.ingest?.inserted, 3)
  assert.deepEqual(res.ingest?.detail, { enabled: true, thin: 3, queued: 3, deferred: 0 })

  // Jawaban sudah kembali padahal semua halaman portal masih tertahan: pencarian tidak menunggu.
  assert.ok(took < 3_000, `jawaban ${took} ms`)
  assert.equal(queue.size(), 3)
  const byUrl = (key: string) => db.rows('jobs').find((r) => r.external_url === pageUrl(key))!
  assert.equal(byUrl(DEXA_KEY).description, 'Software Quality Assurance Engineer — Dexa Group (Tangerang Selatan)')
  assert.deepEqual(byUrl(DEXA_KEY).requirements, ['QA Automation'])
  assert.equal(byUrl(DEXA_KEY).detail_state, 'pending')
  assert.ok(!('requirements' in byUrl(BITHEALTH_ANALYST_KEY)), 'BL-022: tanpa tag skill, belum ada syarat sama sekali')
  assert.equal(byUrl(BITHEALTH_ANALYST_KEY).detail_state, 'pending')

  // Halaman portal menjawab: syarat dan deskripsi terisi dari halaman asli.
  release()
  await queue.idle()
  assert.equal(portal.calls.length, 3, 'satu permintaan per lowongan, tidak lebih')
  assert.ok(portal.calls.every((u) => u.startsWith('https://dealls.com/loker/')))
  const dexa = byUrl(DEXA_KEY)
  assert.equal(requirementsList(dexa.requirements).length, 7)
  assert.ok(dexa.description.length >= 600)
  assert.equal(dexa.detail_state, 'complete')
  const analyst = byUrl(BITHEALTH_ANALYST_KEY)
  assert.equal(requirementsList(analyst.requirements).length, 5)
  assert.match(analyst.requirements.join(' '), /SQL/)
  assert.equal(analyst.detail_state, 'complete')
  assert.ok(db.rows('jobs').every((r) => r.detail_state === 'complete'))

  // Pemindaian kedua dengan hasil yang sama: tidak ada lowongan ringkasan lagi, tidak ada permintaan ke portal.
  const again = await svc.searchJobs({ userId: 'u1', platforms: ['dealls'], location: 'any' })
  assert.deepEqual(again.ingest?.detail, { enabled: true, thin: 0, queued: 0, deferred: 0 })
  assert.equal(portal.calls.length, 3)
  const scanLog = db.rows('application_logs').filter((l) => l.action === 'scan').pop()!
  assert.deepEqual(scanLog.details.ingest.detail, { enabled: true, thin: 0, queued: 0, deferred: 0 })
})

test('BL-005: AutomationService dengan klien tes tidak membuka halaman portal kecuali tes memintanya; persist:false juga tidak', async () => {
  stubDeallsApi()
  const base = { user_automation_settings: [{ user_id: 'u1', search_keywords: ['software quality assurance'] }], user_skills: [] }
  const asked: unknown[] = []
  const spy = async (d: any, jobs: any) => (asked.push(jobs.length), { enabled: true, thin: 0, queued: 0, deferred: 0 })

  const plain = await new AutomationService(new FakeDb(base) as any).searchJobs({ userId: 'u1', platforms: ['dealls'], location: 'any' })
  assert.equal(plain.ingest?.detail, undefined)

  const noPersist = await new AutomationService(new FakeDb(base) as any, { detailEnrich: spy }).searchJobs({ userId: 'u1', platforms: ['dealls'], location: 'any', persist: false })
  assert.equal(noPersist.ingest, null)
  assert.deepEqual(asked, [])

  const failing = new AutomationService(new FakeDb(base) as any, { detailEnrich: async () => { throw new Error('antrean rusak') } })
  const warn = console.warn
  console.warn = silent
  try {
    const r = await failing.searchJobs({ userId: 'u1', platforms: ['dealls'], location: 'any' })
    assert.ok((r.ingest?.inserted ?? 0) > 0, 'pencarian tetap berhasil walau penjadwalan detail gagal')
    assert.equal(r.ingest?.detail, undefined)
  } finally {
    console.warn = warn
  }
})
