// Tes unit: backfill detail lowongan (services/job-backfill.service.ts): pemilihan target, eksekusi berurutan, dan penjaga rute admin.
// Jenis: unit (FakeDb, sleep dan enrich palsu) + satu tes pembaca teks yang memeriksa api/routes/jobs.ts. Jalan: `npx tsx --test tests/job-backfill.test.ts`.
// Konsep: backfill = pekerjaan massal sekali jalan untuk melengkapi baris lama (padanan artisan command di Laravel). Fungsi sleep/enrich disuntik agar tes tidak menunggu dan tidak membuka portal.
import { test } from 'node:test'  // test
import assert from 'node:assert/strict'  // assert strict
import { readFileSync } from 'node:fs'  // readFileSync: baca file rute sebagai teks
import { FakeDb } from './helpers/fakeDb.ts'  // FakeDb: tabel di memori
import {
  backfillState, isBackfillAdmin, resetBackfillState, runBackfill, selectBackfillTargets,  // fungsi backfill: status, cek admin, reset, jalankan, dan pilih target
} from '../services/job-backfill.service.ts'

const long = 'x'.repeat(700)  // deskripsi panjang (700 karakter) tanda lowongan sudah lengkap

// Perilaku: hanya id di BACKFILL_ADMIN_IDS yang admin; env kosong berarti tidak ada admin.
// Dicegah: pengguna biasa memicu pekerjaan massal yang membuka ratusan halaman portal.
test('isBackfillAdmin: hanya id di BACKFILL_ADMIN_IDS; env kosong berarti tidak ada', () => {
  assert.equal(isBackfillAdmin('u1', 'u1, u2'), true)  // u1 ada di daftar
  assert.equal(isBackfillAdmin('u2', 'u1, u2'), true)  // u2 ada di daftar
  assert.equal(isBackfillAdmin('u3', 'u1, u2'), false)  // u3 tidak
  assert.equal(isBackfillAdmin('u1', ''), false)  // env kosong: bukan admin
  assert.equal(isBackfillAdmin('u1', undefined), false)  // env tidak ada: bukan admin
  assert.equal(isBackfillAdmin('', 'u1'), false)  // id kosong: bukan admin
  assert.equal(isBackfillAdmin(null, 'u1'), false)  // id null: bukan admin
})

// Perilaku: target backfill = lowongan aktif, JobStreet/Dealls, URL https, terbaru dulu, dan hanya yang masih ringkas atau tanpa gaji.
// Dicegah: membuang kuota pada lowongan yang sudah lengkap, sudah tutup, atau portal yang tidak didukung.
test('selectBackfillTargets: aktif, JobStreet/Dealls, URL https, terbaru dulu, hanya yang masih ringkas atau tanpa gaji', async () => {
  const base = { status: 'active', requirements: ['a'], salary_min: 5, description: long }  // dasar baris: aktif, punya syarat dan gaji, deskripsi panjang
  const db = new FakeDb({  // FakeDb berisi tujuh lowongan dengan keadaan berbeda
    jobs: [
      { ...base, id: 'thin-old', platform_source: 'jobstreet', external_url: 'https://id.jobstreet.com/id/job/1', description: 'pendek', created_at: '2026-11-01' },
      { ...base, id: 'thin-new', platform_source: 'dealls', external_url: 'https://dealls.com/loker/a', description: 'pendek', created_at: '2026-11-20' },
      { ...base, id: 'nosalary', platform_source: 'jobstreet', external_url: 'https://id.jobstreet.com/id/job/2', salary_min: null, created_at: '2026-11-10' },
      { ...base, id: 'complete', platform_source: 'jobstreet', external_url: 'https://id.jobstreet.com/id/job/3', created_at: '2026-11-19' },
      { ...base, id: 'glints', platform_source: 'glints', external_url: 'https://glints.com/x', description: 'pendek', created_at: '2026-11-20' },
      { ...base, id: 'seed', platform_source: 'jobstreet', external_url: null, description: 'pendek', created_at: '2026-11-20' },
      { ...base, id: 'closed', platform_source: 'jobstreet', external_url: 'https://id.jobstreet.com/id/job/4', status: 'closed', description: 'pendek', created_at: '2026-11-20' },
    ],
  })
  assert.deepEqual(await selectBackfillTargets(db as any, 10), ['thin-new', 'nosalary', 'thin-old'])  // harapan: tiga target berurutan terbaru dulu (batas 10)
  assert.deepEqual(await selectBackfillTargets(db as any, 1), ['thin-new'])  // harapan: batas 1 hanya yang terbaru
})

// Perilaku: backfill berjalan berurutan dengan jeda, menghitung hasil, dan galat satu lowongan tidak menghentikan sisanya.
test('runBackfill: berurutan dengan jeda, menghitung hasil, galat satu lowongan tidak menghentikan sisanya', async () => {
  resetBackfillState()  // reset status global backfill
  const db = new FakeDb({ jobs: [{ id: 'a', salary_min: null }, { id: 'b', salary_min: null }, { id: 'c', salary_min: 1 }, { id: 'd' }] })  // FakeDb empat lowongan
  const sleeps: number[] = []  // catatan jeda yang diminta
  const seen: string[] = []  // catatan id yang diproses
  const ok = await runBackfill(db as any, ['a', 'b', 'c', 'd'], {  // jalankan dengan sleep dan enrich palsu
    startedBy: 'u1',
    delayMs: 5,
    sleep: async (ms) => { sleeps.push(ms) },  // sleep palsu: hanya mencatat
    enrich: async (_db, id) => {  // enrich palsu: mengembalikan hasil berbeda per id
      seen.push(id)  // catat id
      if (id === 'a') return { job: { salary_min: 7 }, enriched: true, reason: 'detail lowongan diperbarui', status: 'ok' } as any  // a: diperkaya, gaji bertambah
      if (id === 'b') return { job: null, enriched: false, reason: 'gagal mengambil detail', status: 'ok' } as any  // b: gagal mengambil detail
      if (id === 'c') return { job: { salary_min: 1 }, enriched: true, reason: 'detail lowongan diperbarui', status: 'ok' } as any  // c: diperkaya tanpa gaji baru
      throw new Error('boom')  // d: melempar error
    },
  })
  assert.equal(ok, true)  // harapan: backfill berjalan
  assert.deepEqual(seen, ['a', 'b', 'c', 'd'])  // harapan: urutan diproses sesuai daftar
  assert.deepEqual(sleeps, [5, 5, 5])  // harapan: jeda antar item (3 jeda untuk 4 item)
  const s = backfillState()  // status akhir
  assert.equal(s.running, false)  // harapan: tidak sedang berjalan
  assert.equal(s.total, 4)  // harapan: total 4
  assert.equal(s.done, 4)  // harapan: selesai 4
  assert.equal(s.enriched, 2)  // harapan: 2 diperkaya
  assert.equal(s.salaryAdded, 1)  // harapan: 1 gaji ditambahkan
  assert.equal(s.failed, 2)  // harapan: 2 gagal (satu tanpa hasil, satu error)
  assert.equal(s.reasons['detail lowongan diperbarui'], 2)  // harapan: alasan dihitung per jenis
  assert.ok(s.finishedAt)  // harapan: ada waktu selesai
})

// Perilaku: hanya satu backfill berjalan sekaligus; yang kedua ditolak (false).
// Dicegah: dua admin menjalankan backfill bersamaan sehingga portal kebanjiran request.
test('runBackfill: hanya satu berjalan sekaligus', async () => {
  resetBackfillState()  // reset status
  let release!: () => void  // fungsi pelepas gerbang
  const gate = new Promise<void>((r) => { release = r })  // gerbang yang menahan enrich pertama
  const db = new FakeDb({ jobs: [{ id: 'a' }] })  // FakeDb satu lowongan
  const first = runBackfill(db as any, ['a'], { startedBy: 'u1', enrich: async () => { await gate; return { job: null, enriched: false, reason: 'x', status: 'ok' } as any } })  // backfill pertama (tertahan di gerbang)
  assert.equal(await runBackfill(db as any, ['a'], { startedBy: 'u1', enrich: async () => ({}) as any }), false)  // backfill kedua ditolak selama yang pertama jalan
  release()  // lepas gerbang
  assert.equal(await first, true)  // harapan: backfill pertama selesai
})

// Perilaku: rute backfill mewajibkan login, hanya admin, mengembalikan 409 bila berjalan, dan menjalankan di latar (202).
// Jenis: tes pembaca teks: source rute dibaca sebagai string lalu dicocokkan dengan regex.
test('rute backfill: login wajib, hanya admin, 409 saat berjalan, berjalan di latar', () => {
  const src = readFileSync(new URL('../api/routes/jobs.ts', import.meta.url), 'utf8')  // baca source rute lowongan
  const post = src.slice(src.indexOf("app.post('/backfill'"), src.indexOf("app.get('/backfill/status'"))  // ambil potongan kode POST /backfill
  assert.match(post, /if \(!userId\) return reply\.status\(401\)/)  // harapan: tanpa user -> 401
  assert.match(post, /if \(!isBackfillAdmin\(userId\)\) return reply\.status\(403\)/)  // harapan: bukan admin -> 403
  assert.match(post, /reply\.status\(409\)/)  // harapan: sedang berjalan -> 409
  assert.match(post, /void runBackfill\(/)  // harapan: dijalankan tanpa menunggu (void)
  assert.match(post, /reply\.status\(202\)/)  // harapan: balasan 202
  const status = src.slice(src.indexOf("app.get('/backfill/status'"))  // potongan GET status
  assert.match(status, /isBackfillAdmin\(userId\)/)  // harapan: status hanya untuk admin
})
