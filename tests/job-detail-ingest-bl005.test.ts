// STATUS BL-005: SELESAI | unit+integrasi LOLOS (tests/job-detail-ingest-bl005.test.ts, tests/integration/detail-ingest-bl005.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Dealls Dexa QA 0%->80% (4/5), SEVIMA -> 57% (4/7), detail-enrich 11/11 dilengkapi, bukti vault 51) | BEKU: jangan ubah
// Tes unit: pelengkapan detail lowongan di latar sesudah pencarian (services/job-detail-ingest.service.ts): pemilihan lowongan ringkas, antrean ber-batas, dan pintu masuk dari AutomationService.
// Jenis: unit + integrasi ringan (FakeDb, antrean dengan sleep/enrich palsu, portal Dealls dari fixture asli). Tanpa jaringan sungguhan. Jalan: `npx tsx --test` pada file ini.
// Konsep: antrean latar (background queue) = pekerjaan berat dijalankan sesudah jawaban dikirim, supaya pencarian tidak menunggu puluhan halaman portal (padanan dispatch Job di Laravel).
import { test, after } from 'node:test'  // test dan after
import assert from 'node:assert/strict'  // assert strict
import { createClient } from '@supabase/supabase-js'  // createClient: klien Supabase sungguhan, dipakai satu tes untuk uji batas waktu
import { FakeDb } from './helpers/fakeDb.ts'  // FakeDb
import { AutomationService } from '../services/automation.service.ts'  // AutomationService: layanan pencarian lowongan
import {
  createDetailEnrichQueue,
  detailEnrichMaxPerScan,
  detailEnrichPlatforms,
  detailEnrichSettings,
  enqueueDetailEnrichment,
  isDetailEnrichEnabled,
  selectThinJobIds,
  DETAIL_ENRICH_MAX_PER_SCAN,
} from '../services/job-detail-ingest.service.ts'  // fungsi dan konstanta antrean pelengkapan detail
import { requirementsList } from '../services/job-detail.service.ts'  // requirementsList: ubah kolom syarat menjadi daftar
import { BITHEALTH_ANALYST_KEY, DEXA_KEY, fakePortalFetch, pageUrl, prodRows, searchDocs, withState } from './helpers/deallsBl005.ts'  // fixture Dealls dan fetch portal palsu

/**
 * BL-005 dan BL-022: lowongan ringkasan Dealls dilengkapi di latar sesudah pencarian, dengan batas. Data: jawaban API pencarian Dealls
 * asli, tiga halaman lowongan asli, dan baris jobs production asli (4 Des 2026). Tanpa jaringan.
 */

const [DEXA, ANALYST, SENIOR_AI] = prodRows  // tiga baris production sebagai contoh
const silent = () => {}  // logger kosong agar keluaran tes bersih
const noSleep = async () => {}  // sleep palsu: tidak menunggu
const flush = () => new Promise<void>((r) => setImmediate(r))  // flush: beri giliran ke tugas lain
const okResult = { job: null, enriched: true, reason: 'x', status: 'ok' as const }  // hasil enrich palsu yang sukses

const settings = (over: Partial<typeof detailEnrichSettings> = {}) => ({ ...detailEnrichSettings, ...over })  // settings(): salin pengaturan antrean dengan ubahan per tes

// ---- pemilihan lowongan ringkasan -------------------------------------------------------------------------------------------------------------

const job = (row: Record<string, any>, platform = 'dealls') => ({ platform, url: row.external_url })  // job(): bentuk minimal lowongan hasil pencarian (platform dan URL)

// Perilaku: hanya baris publik, belum ditutup, masih ringkas, dan belum dibaca yang dipilih; urutan mengikuti hasil pencarian; duplikat sekali.
// Dicegah: membuka ulang halaman lowongan yang sudah lengkap, ditutup, atau milik pengguna lain (privat).
test('selectThinJobIds: hanya baris publik, belum ditutup, masih ringkasan, belum dibaca; urutan mengikuti hasil pencarian', async () => {
  const complete = {  // baris lengkap
    ...DEXA, id: 'c1', external_url: 'https://dealls.com/loker/lengkap~x', description: 'Kualifikasi lengkap. '.repeat(40),
    requirements: ['Menguasai SQL dan Python untuk analisis data', 'Pengalaman minimal 2 tahun sebagai analis data'],
  }
  const rows = [  // baris di database: pending, penanda null, unavailable, privat, ditutup, complete, lengkap, ATS
    withState(DEXA, 'pending'),
    withState(ANALYST, null),
    withState(SENIOR_AI, 'unavailable'),
    { ...DEXA, id: 'p1', external_url: 'https://dealls.com/loker/privat~x', visibility: 'private' },
    { ...DEXA, id: 'x1', external_url: 'https://dealls.com/loker/tutup~x', status: 'closed' },
    { ...DEXA, id: 'r1', external_url: 'https://dealls.com/loker/sudah-dibaca~x', detail_state: 'complete' },
    complete,
    { ...DEXA, id: 'g1', external_url: 'https://boards.greenhouse.io/x/jobs/1', platform_source: 'greenhouse' },
  ]
  const db = new FakeDb({ jobs: rows })  // FakeDb
  const search = [  // hasil pencarian dengan urutan tertentu
    job(ANALYST), job(DEXA), job(SENIOR_AI), job(rows[3]), job(rows[4]), job(rows[5]), job(complete), job(rows[7], 'greenhouse'),
    job(DEXA), // ganda dalam hasil: satu kali
    job({ external_url: 'https://dealls.com/loker/tidak-ada~x' }),  // URL yang tidak ada di database
  ]
  assert.deepEqual(await selectThinJobIds(db as any, search), [ANALYST.id, DEXA.id])  // harapan: hanya analis lalu Dexa
})

// Perilaku: bila kolom detail_state belum ada (skema lama), pemilihan turun satu tingkat dan tetap memilih.
// Dicegah: pelengkapan detail mati total karena migrasi belum dijalankan.
test('selectThinJobIds: skema sebelum migrasi (kolom detail_state belum ada) turun satu tingkat dan tetap memilih', async () => {
  const inner = new FakeDb({ jobs: [DEXA, ANALYST] })  // DB dasar
  const seen: string[] = []  // catatan kolom yang diminta
  const db = {  // DB tiruan yang menolak kolom detail_state
    from(t: string) {
      return {
        select(cols: string) {  // select(cols)
          seen.push(cols)  // catat kolom
          if (/detail_state/.test(cols)) return { in: async () => ({ data: null, error: { code: '42703', message: 'column jobs.detail_state does not exist' } }) }  // kolom detail_state ditolak dengan error 42703
          return inner.from(t).select(cols)  // kolom tanpa detail_state diteruskan ke DB asli
        },
      }
    },
  }
  assert.deepEqual(await selectThinJobIds(db as any, [job(DEXA), job(ANALYST)]), [DEXA.id, ANALYST.id])  // harapan: tetap terpilih dua lowongan
  assert.equal(seen.length, 2)  // harapan: dua kali query
  assert.ok(/detail_state/.test(seen[0]) && !/detail_state/.test(seen[1]))  // harapan: query kedua tanpa detail_state
})

// ---- antrean ----------------------------------------------------------------------------------------------------------------------------------

// Perilaku: antrean paling banyak 2 halaman serentak, jeda 700 ms pada satu jalur, semua dikerjakan, idle() menunggu selesai.
// Dicegah: membanjiri portal dengan permintaan serentak sehingga IP diblokir.
test('antrean: paling banyak 2 halaman serentak, jeda 700 ms antarhalaman pada satu jalur, semua dikerjakan, idle() menunggu selesai', async () => {
  let active = 0  // jumlah yang sedang jalan
  let maxActive = 0  // puncak jumlah serentak
  const done: string[] = []  // id yang selesai
  const sleeps: number[] = []  // jeda yang diminta
  const q = createDetailEnrichQueue(settings({ concurrency: 2, spacingMs: 700 }), {  // antrean dengan konkurensi 2
    sleep: async (ms) => void sleeps.push(ms),  // sleep palsu: catat jeda
    log: silent,
    enrich: async (_db, id) => {  // enrich palsu
      active++  // naik saat mulai
      maxActive = Math.max(maxActive, active)  // catat puncak
      await flush()  // beri giliran
      active--  // turun saat selesai
      done.push(id)  // catat
      return okResult
    },
  })
  const r = q.enqueue({} as any, ['a', 'b', 'c', 'd', 'e', 'f'])  // masukkan enam id
  assert.deepEqual(r, { queued: 6, duplicate: 0, overflow: 0, recent: 0 })  // harapan: 6 antre, tanpa duplikat
  await q.idle()  // tunggu selesai
  assert.equal(maxActive, 2)  // harapan: puncak serentak 2
  assert.deepEqual([...done].sort(), ['a', 'b', 'c', 'd', 'e', 'f'])  // harapan: semua enam dikerjakan
  assert.ok(sleeps.length >= 2 && sleeps.every((ms) => ms === 700), sleeps.join(','))  // harapan: jeda selalu 700 ms
  assert.equal(q.size(), 0)  // harapan: antrean kosong
  assert.equal(q.stats().enriched, 6)  // harapan: 6 diperkaya
})

// Perilaku: id yang sama tidak masuk dua kali selagi antre atau dikerjakan; antrean penuh membuang kelebihan.
test('antrean: id yang sama tidak masuk dua kali selagi antre atau dikerjakan; antrean penuh membuang kelebihan', async () => {
  const q = createDetailEnrichQueue(settings({ concurrency: 1, maxQueue: 3 }), { sleep: noSleep, log: silent, enrich: async () => (await flush(), okResult) })  // antrean kapasitas 3, satu pekerja
  const first = q.enqueue({} as any, ['a', 'b', 'c', 'd', 'e'])  // masukkan 5 id
  assert.deepEqual(first, { queued: 3, duplicate: 0, overflow: 2, recent: 0 })  // harapan: 3 antre, 2 melebihi kapasitas
  // 'a' sedang dikerjakan, 'b' dan 'c' antre.
  assert.deepEqual(q.enqueue({} as any, ['a', 'b']), { queued: 0, duplicate: 2, overflow: 0, recent: 0 })  // harapan: id a dan b dianggap duplikat
  await q.idle()  // tunggu selesai
})

// Perilaku: gelombang yang melewati batas waktu tidak dikerjakan (tetap pending), dan galat satu lowongan tidak menghentikan lainnya.
test('antrean: gelombang yang melewati batas waktu tidak dikerjakan (tetap pending), dan galat satu lowongan tidak menghentikan yang lain', async () => {
  let clock = 1_000  // jam palsu
  const ran: string[] = []  // id yang dikerjakan
  const q = createDetailEnrichQueue(settings({ concurrency: 1, batchDeadlineMs: 120_000 }), {  // antrean dengan batas gelombang 120 detik
    sleep: noSleep,
    log: silent,
    now: () => clock,  // jam palsu yang bisa dimajukan
    enrich: async (_db, id) => {  // enrich palsu
      ran.push(id)  // catat id
      clock += 50_000  // majukan jam 50 detik per item
      if (id === 'b') throw new Error('halaman rusak')  // b melempar error
      return okResult  // lainnya sukses
    },
  })
  q.enqueue({} as any, ['a', 'b', 'c', 'd', 'e'])  // masukkan lima id
  await q.idle()  // tunggu selesai
  // a: 1.000 -> 51.000, b: 51.000 -> 101.000 (galat), c: 101.000 <= 121.000 dikerjakan -> 151.000, d dan e melewati batas.
  assert.deepEqual(ran, ['a', 'b', 'c'])  // harapan: hanya a, b, c yang jalan
  assert.deepEqual(q.stats(), { enriched: 2, unchanged: 0, failed: 1, expired: 2 })  // harapan: 2 diperkaya, 1 gagal, 2 kedaluwarsa
  assert.equal(q.size(), 0)  // harapan: antrean kosong
})

// Perilaku: lowongan yang baru dicoba tidak dicoba lagi sebelum jeda 6 jam, lalu boleh lagi.
// Dicegah: portal yang bermasalah dipukul terus-menerus pada setiap pemindaian.
test('antrean: lowongan yang baru dicoba tidak dicoba lagi sebelum jeda 6 jam, lalu boleh lagi', async () => {
  let clock = 0  // jam palsu mulai 0
  const q = createDetailEnrichQueue(settings({ concurrency: 1, retryAfterMs: 6 * 3600_000 }), { sleep: noSleep, log: silent, now: () => clock, enrich: async () => okResult })  // antrean dengan jeda coba ulang 6 jam
  assert.equal(q.enqueue({} as any, ['a']).queued, 1)  // pertama: 1 antre
  await q.idle()  // tunggu selesai
  clock += 3600_000  // majukan satu jam
  assert.deepEqual(q.enqueue({} as any, ['a']), { queued: 0, duplicate: 0, overflow: 0, recent: 1 })  // harapan: ditolak sebagai baru dicoba
  clock += 6 * 3600_000  // majukan enam jam lagi
  assert.equal(q.enqueue({} as any, ['a']).queued, 1)  // harapan: boleh lagi
  await q.idle()
})

// ---- pintu masuk dari pemindaian ----------------------------------------------------------------------------------------------------------------

// Perilaku: dari 40 lowongan ringkas, hanya 30 teratas dijadwalkan; 10 sisanya dilaporkan deferred dan tidak disentuh.
// Dicegah: satu pemindaian memicu ratusan permintaan ke portal.
test('enqueueDetailEnrichment: 40 lowongan ringkasan, hanya 30 teratas dijadwalkan; 10 sisanya dilaporkan deferred dan tidak disentuh', async () => {
  const rows = Array.from({ length: 40 }, (_, i) => withState({ ...DEXA, id: `id-${i}`, external_url: `https://dealls.com/loker/lowongan-${i}~x` }, 'pending'))  // 40 baris pending
  const db = new FakeDb({ jobs: rows })  // FakeDb
  const started: string[] = []  // id yang mulai dikerjakan
  const q = createDetailEnrichQueue(settings({ concurrency: 2 }), { sleep: noSleep, log: silent, enrich: async (_d, id) => (started.push(id), okResult) })  // antrean dengan enrich palsu
  const sum = await enqueueDetailEnrichment(db as any, rows.map((r) => job(r)), { queue: q, env: {} })  // jadwalkan
  assert.deepEqual(sum, { enabled: true, thin: 40, queued: 30, deferred: 10 })  // harapan: 40 tipis, 30 antre, 10 ditunda
  await q.idle()  // tunggu selesai
  assert.deepEqual(started.slice().sort(), rows.slice(0, 30).map((r) => r.id).sort())  // harapan: yang dikerjakan adalah 30 teratas
  assert.equal(DETAIL_ENRICH_MAX_PER_SCAN, 30)  // harapan: batas bawaan 30
})

// Perilaku: pemindaian ulang melewati kandidat yang baru dicoba dan menjadwalkan kandidat berikutnya.
test('pemindaian ulang melewati kandidat yang baru dicoba dan menjadwalkan kandidat berikutnya', async () => {
  const db = new FakeDb({ jobs: [DEXA, ANALYST] })  // FakeDb dua lowongan
  const attempted: string[] = []  // id yang dicoba
  const queue = createDetailEnrichQueue(settings(), {  // antrean yang selalu gagal
    log: silent,
    enrich: async (_db, id) => {  // enrich palsu
      attempted.push(id)  // catat
      throw new Error('portal gagal sementara')  // gagal sementara
    },
  })
  const scan = () => enqueueDetailEnrichment(db as any, [job(DEXA), job(ANALYST)], { queue, max: 1, env: {} })  // fungsi pindai: jadwalkan satu per pemindaian

  assert.equal((await scan()).queued, 1)  // pemindaian pertama: 1 antre
  await queue.idle()  // tunggu
  assert.equal((await scan()).queued, 1)  // pemindaian kedua: kandidat berikutnya
  await queue.idle()  // tunggu
  assert.deepEqual(attempted, [DEXA.id, ANALYST.id])  // harapan: kedua lowongan dicoba berurutan
})

// Perilaku: batas waktu pemilihan membatalkan permintaan Supabase yang lambat dan pemindaian tetap kembali cepat.
// Dicegah: pencarian menggantung karena database lambat.
test('batas waktu pemilihan membatalkan permintaan Supabase yang lambat', async () => {
  let aborted = false  // penanda abort
  const db = createClient('http://localhost:12345', 'test-key', {  // klien Supabase sungguhan dengan fetch palsu yang lambat
    auth: { persistSession: false },
    global: {
      fetch: (_url, init) => new Promise<Response>((resolve, reject) => {  // fetch palsu
        const backup = setTimeout(() => resolve(new Response('[]')), 3_000)  // jawaban cadangan setelah 3 detik
        init?.signal?.addEventListener('abort', () => {  // dengar sinyal pembatalan
          clearTimeout(backup)  // hapus cadangan
          aborted = true  // tandai dibatalkan
          // Bahkan bila klien lambat menyelesaikan pembatalan, pemindaian harus bisa kembali.
          setTimeout(() => reject(init.signal?.reason), 2_000).unref()  // klien lambat menolak setelah 2 detik
        }, { once: true })
      }),
    },
  })
  const start = performance.now()  // catat waktu mulai
  const summary = await enqueueDetailEnrichment(db, [job(DEXA)], { env: {}, lookupTimeoutMs: 150 })  // jadwalkan dengan batas 150 ms
  assert.equal(aborted, true)  // harapan: permintaan dibatalkan
  assert.equal(summary.queued, 0)  // harapan: tidak ada yang diantre
  assert.equal(summary.error, 'batas waktu pemilihan lowongan ringkasan terlewati')  // harapan: error batas waktu dilaporkan
  assert.ok(performance.now() - start < 2_000, 'tidak menunggu klien Supabase menyelesaikan pembatalan')  // harapan: kembali tanpa menunggu klien
})

// Perilaku: saklar DETAIL_ENRICH_ON_INGEST=false mematikan fitur tanpa membaca database; env lain mengatur batas per pemindaian.
test('enqueueDetailEnrichment: saklar DETAIL_ENRICH_ON_INGEST=false mematikan semuanya tanpa membaca database', async () => {
  const db = { from: () => assert.fail('database tidak boleh dibaca') }  // database yang gagal bila disentuh
  const q = createDetailEnrichQueue(settings(), { sleep: noSleep, log: silent, enrich: async () => assert.fail('tidak boleh dikerjakan') })  // antrean yang gagal bila dipakai
  assert.deepEqual(await enqueueDetailEnrichment(db as any, [job(DEXA)], { queue: q, env: { DETAIL_ENRICH_ON_INGEST: 'false' } }), { enabled: false, thin: 0, queued: 0, deferred: 0 })  // harapan: fitur mati
  assert.equal(isDetailEnrichEnabled({}), true)  // tanpa env: aktif
  assert.equal(isDetailEnrichEnabled({ DETAIL_ENRICH_ON_INGEST: '0' }), false)  // '0': mati
  assert.equal(isDetailEnrichEnabled({ DETAIL_ENRICH_ON_INGEST: 'true' }), true)  // 'true': aktif
  assert.equal(detailEnrichMaxPerScan({ DETAIL_ENRICH_MAX_PER_SCAN: '5' }), 5)  // batas 5
  assert.equal(detailEnrichMaxPerScan({ DETAIL_ENRICH_MAX_PER_SCAN: '0' }), 0)  // batas 0
  assert.equal(detailEnrichMaxPerScan({ DETAIL_ENRICH_MAX_PER_SCAN: 'banyak' }), 30)  // nilai tak valid: 30
  assert.equal(detailEnrichMaxPerScan({ DETAIL_ENRICH_MAX_PER_SCAN: '500' }), 30)  // di atas batas: 30
})

// Perilaku: DETAIL_ENRICH_PLATFORMS membatasi sumber; nilai asing diabaikan.
test('DETAIL_ENRICH_PLATFORMS membatasi sumber: "dealls" saja berarti JobStreet tidak disentuh; nilai asing diabaikan', async () => {
  const jobstreet = { ...DEXA, id: 'js1', external_url: 'https://id.jobstreet.com/id/job/92996157', platform_source: 'jobstreet' }  // lowongan JobStreet
  const db = new FakeDb({ jobs: [DEXA, jobstreet] })  // FakeDb
  const search = [job(DEXA), job(jobstreet, 'jobstreet')]  // hasil pencarian dua platform
  const started: string[] = []  // id yang dikerjakan
  const run = async (env: Record<string, string>) => {  // fungsi uji per env
    started.length = 0  // reset catatan
    const q = createDetailEnrichQueue(settings({ concurrency: 1 }), { sleep: noSleep, log: silent, enrich: async (_d, id) => (started.push(id), okResult) })  // antrean
    const sum = await enqueueDetailEnrichment(db as any, search, { queue: q, env })  // jadwalkan
    await q.idle()  // tunggu
    return sum  // kembalikan ringkasan
  }
  assert.deepEqual(await run({}), { enabled: true, thin: 2, queued: 2, deferred: 0 })  // tanpa env: dua platform
  assert.deepEqual(await run({ DETAIL_ENRICH_PLATFORMS: 'dealls' }), { enabled: true, thin: 1, queued: 1, deferred: 0 })  // 'dealls' saja: satu
  assert.deepEqual(started, [DEXA.id])  // hanya Dexa yang dikerjakan
  assert.deepEqual(await run({ DETAIL_ENRICH_PLATFORMS: ' Dealls , jobstreet ' }), { enabled: true, thin: 2, queued: 2, deferred: 0 })  // spasi dan huruf besar diterima
  assert.deepEqual(await run({ DETAIL_ENRICH_PLATFORMS: 'glints' }), { enabled: true, thin: 0, queued: 0, deferred: 0 })  // platform asing: tidak ada
  assert.deepEqual(detailEnrichPlatforms({}), ['jobstreet', 'dealls'])  // bawaan: jobstreet dan dealls
})

// Perilaku: error database tidak melempar (pencarian tetap berhasil) tetapi dilaporkan.
test('enqueueDetailEnrichment: galat database tidak melempar (pencarian tetap berhasil), galatnya dilaporkan', async () => {
  const db = new FakeDb({ jobs: [DEXA] })  // FakeDb
  db.failOn('jobs', 'select', 'koneksi putus')  // paksa select gagal
  const warn = console.warn  // simpan console.warn
  console.warn = silent  // bungkam log
  try {  // try/finally
    const sum = await enqueueDetailEnrichment(db as any, [job(DEXA)], { env: {} })  // jadwalkan
    assert.deepEqual(sum, { enabled: true, thin: 0, queued: 0, deferred: 0, error: 'koneksi putus' })  // harapan: ringkasan membawa pesan error
  } finally {
    console.warn = warn  // pulihkan console.warn
  }
})

// ---- AutomationService: pencarian Dealls nyata -> simpan -> lengkapi di latar ------------------------------------------------------------------------

const realFetch = globalThis.fetch  // simpan fetch asli
after(() => {  // setelah semua tes pulihkan fetch
  globalThis.fetch = realFetch  // pulihkan
})
// stubDeallsApi: ganti fetch global supaya API pencarian Dealls dijawab fixture dan host lain diblokir.
function stubDeallsApi() {
  const calls: string[] = []  // catatan panggilan
  globalThis.fetch = (async (input: any) => {  // fetch palsu
    const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)  // baca URL
    if (u.hostname !== 'api.sejutacita.id') throw new Error(`jaringan diblokir di tes: ${u.hostname}`)  // host selain API Dealls: error
    calls.push(u.href)  // catat panggilan
    const body = { code: 200, data: { docs: searchDocs, totalDocs: searchDocs.length, totalPages: 1, page: 1 } }  // jawaban fixture
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })  // kembalikan Response
  }) as typeof fetch
  return calls  // kembalikan catatan panggilan
}

// Perilaku: pencarian Dealls menyimpan tiga lowongan ringkas, jawaban TIDAK menunggu portal, lalu syarat terisi di latar.
// Dicegah: pencarian lambat puluhan detik karena menunggu halaman detail.
test('BL-005: pencarian Dealls menyimpan tiga lowongan ringkasan, jawaban TIDAK menunggu halaman portal, lalu syarat terisi di latar', async () => {
  const apiCalls = stubDeallsApi()  // stub API
  const db = new FakeDb({  // FakeDb dengan kata kunci dan skill user
    user_automation_settings: [{ user_id: 'u1', search_keywords: ['software quality assurance data analyst ai engineer'] }],
    user_skills: [{ user_id: 'u1', name: 'Python' }],
  })
  let release!: () => void  // pelepas gerbang
  const gate = new Promise<void>((r) => (release = r))  // gerbang menahan semua halaman portal
  const portal = fakePortalFetch({ gate })  // portal palsu bergerbang
  const queue = createDetailEnrichQueue(settings({ spacingMs: 0, fetchImpl: portal.impl }), { sleep: noSleep, log: silent })  // antrean memakai portal itu
  const svc = new AutomationService(db as any, { detailEnrich: (d, jobs) => enqueueDetailEnrichment(d, jobs, { queue, env: {} }) })  // service dengan penjadwal detail disuntik

  const t0 = Date.now()  // catat waktu
  const res = await svc.searchJobs({ userId: 'u1', platforms: ['dealls'], location: 'any' })  // cari Dealls
  const took = Date.now() - t0  // lama jawaban
  assert.ok(apiCalls.length >= 1)  // harapan: API dipanggil
  assert.equal(res.ingest?.inserted, 3)  // harapan: 3 tersimpan
  assert.deepEqual(res.ingest?.detail, { enabled: true, thin: 3, queued: 3, deferred: 0 })  // harapan: 3 tipis, 3 diantre

  // Jawaban sudah kembali padahal semua halaman portal masih tertahan: pencarian tidak menunggu.
  assert.ok(took < 3_000, `jawaban ${took} ms`)  // harapan: jawaban cepat walau portal tertahan
  assert.equal(queue.size(), 3)  // harapan: tiga pekerjaan menunggu
  const byUrl = (key: string) => db.rows('jobs').find((r) => r.external_url === pageUrl(key))!  // helper cari baris
  assert.equal(byUrl(DEXA_KEY).description, 'Software Quality Assurance Engineer — Dexa Group (Tangerang Selatan)')  // deskripsi ringkas dari judul dan perusahaan
  assert.deepEqual(byUrl(DEXA_KEY).requirements, ['QA Automation'])  // syarat hanya tag skill
  assert.equal(byUrl(DEXA_KEY).detail_state, 'pending')  // penanda pending
  assert.ok(!('requirements' in byUrl(BITHEALTH_ANALYST_KEY)), 'BL-022: tanpa tag skill, belum ada syarat sama sekali')  // tanpa tag: kolom requirements tidak ada
  assert.equal(byUrl(BITHEALTH_ANALYST_KEY).detail_state, 'pending')  // penanda pending

  // Halaman portal menjawab: syarat dan deskripsi terisi dari halaman asli.
  release()  // lepas gerbang
  await queue.idle()  // tunggu selesai
  assert.equal(portal.calls.length, 3, 'satu permintaan per lowongan, tidak lebih')  // harapan: satu permintaan per lowongan
  assert.ok(portal.calls.every((u) => u.startsWith('https://dealls.com/loker/')))  // harapan: semua ke Dealls
  const dexa = byUrl(DEXA_KEY)  // Dexa
  assert.equal(requirementsList(dexa.requirements).length, 7)  // harapan: 7 syarat
  assert.ok(dexa.description.length >= 600)  // harapan: deskripsi panjang
  assert.equal(dexa.detail_state, 'complete')  // harapan: complete
  const analyst = byUrl(BITHEALTH_ANALYST_KEY)  // analis
  assert.equal(requirementsList(analyst.requirements).length, 5)  // harapan: 5 syarat
  assert.match(analyst.requirements.join(' '), /SQL/)  // harapan: memuat SQL
  assert.equal(analyst.detail_state, 'complete')  // harapan: complete
  assert.ok(db.rows('jobs').every((r) => r.detail_state === 'complete'))  // harapan: semua complete

  // Pemindaian kedua dengan hasil yang sama: tidak ada lowongan ringkasan lagi, tidak ada permintaan ke portal.
  const again = await svc.searchJobs({ userId: 'u1', platforms: ['dealls'], location: 'any' })  // pemindaian kedua
  assert.deepEqual(again.ingest?.detail, { enabled: true, thin: 0, queued: 0, deferred: 0 })  // harapan: tidak ada yang tipis
  assert.equal(portal.calls.length, 3)  // harapan: tidak ada permintaan baru
  const scanLog = db.rows('application_logs').filter((l) => l.action === 'scan').pop()!  // log pemindaian terakhir
  assert.deepEqual(scanLog.details.ingest.detail, { enabled: true, thin: 0, queued: 0, deferred: 0 })  // harapan: log memuat ringkasan sama
})

// Perilaku: AutomationService yang dibuat tanpa penjadwal tidak membuka portal; persist:false juga tidak; galat penjadwal tidak menggagalkan pencarian.
test('BL-005: AutomationService dengan klien tes tidak membuka halaman portal kecuali tes memintanya; persist:false juga tidak', async () => {
  stubDeallsApi()  // stub API
  const base = { user_automation_settings: [{ user_id: 'u1', search_keywords: ['software quality assurance'] }], user_skills: [] }  // pengaturan dasar
  const asked: unknown[] = []  // penampung panggilan
  const spy = async (d: any, jobs: any) => (asked.push(jobs.length), { enabled: true, thin: 0, queued: 0, deferred: 0 })  // spy penjadwal

  const plain = await new AutomationService(new FakeDb(base) as any).searchJobs({ userId: 'u1', platforms: ['dealls'], location: 'any' })  // service tanpa penjadwal
  assert.equal(plain.ingest?.detail, undefined)  // harapan: tidak ada detail

  const noPersist = await new AutomationService(new FakeDb(base) as any, { detailEnrich: spy }).searchJobs({ userId: 'u1', platforms: ['dealls'], location: 'any', persist: false })  // service dengan persist:false
  assert.equal(noPersist.ingest, null)  // harapan: tidak ada ingest
  assert.deepEqual(asked, [])  // harapan: penjadwal tidak dipanggil

  const failing = new AutomationService(new FakeDb(base) as any, { detailEnrich: async () => { throw new Error('antrean rusak') } })  // penjadwal yang melempar
  const warn = console.warn  // simpan console.warn
  console.warn = silent  // bungkam
  try {  // try/finally
    const r = await failing.searchJobs({ userId: 'u1', platforms: ['dealls'], location: 'any' })  // cari
    assert.ok((r.ingest?.inserted ?? 0) > 0, 'pencarian tetap berhasil walau penjadwalan detail gagal')  // harapan: pencarian tetap berhasil
    assert.equal(r.ingest?.detail, undefined)  // harapan: detail tidak ada
  } finally {
    console.warn = warn  // pulihkan console.warn
  }
})
