// Tes integrasi tingkat HTTP untuk api/routes/jobs.ts: `POST /api/jobs/:id/enrich` dan `GET /api/jobs/:id/salary-benchmark`.
// Rute asli dipasang di Fastify, lalu dipanggil dengan `app.inject()` (tanpa membuka port). Database diganti FakeDb dan fetch diganti tiruan.
// Ada juga dua tes yang membaca source sebagai teks (regex) untuk memastikan rute terpasang di balik authMiddleware.
// Jalankan: `npx tsx --test tests/jobs-route.test.ts` dari folder backend.
// Padanan Laravel: feature test `$this->postJson('/api/jobs/1/enrich')->assertStatus(200)` dengan `Http::fake()` dan `actingAs($user)`.
import { test, beforeEach, afterEach } from 'node:test'  // Runner tes dan hook siklus hidup: beforeEach jalan sebelum tiap tes, afterEach sesudahnya
import assert from 'node:assert/strict'  // Assertion strict
import { readFileSync } from 'node:fs'  // Membaca file source sebagai teks untuk tes regex
import Fastify, { type FastifyInstance } from 'fastify'  // Fastify dan tipe instance-nya
import { FakeDb } from './helpers/fakeDb.ts'  // Database tiruan
import { jobRoutes, ENRICH_LIMIT_PER_MINUTE, ENRICH_WINDOW_MS } from '../api/routes/jobs.ts'  // Plugin rute yang diuji dan konstanta batas laju

/**
 * HTTP-level: POST /api/jobs/:id/enrich dan GET /api/jobs/:id/salary-benchmark dengan FakeDb dan fetch tiruan.
 * Tidak ada jaringan; yang diuji adalah rute asli, bukan tiruannya.
 */

const JS_URL = 'https://id.jobstreet.com/id/job/92996157'  // URL JobStreet contoh
// Halaman JobStreet tiruan dengan deskripsi, syarat, dan gaji dalam `SEEK_REDUX_DATA`.
const PAGE =
  '<html><script>window.SEEK_REDUX_DATA = ' +
  JSON.stringify({
    jobdetails: { result: { job: {
      content: '<p>Deskripsi lengkap lowongan analis data.</p><h2>Requirements</h2><ul><li>Minimal S1 Statistik atau Teknik Informatika</li><li>Menguasai SQL</li></ul>',
      salary: { label: 'Rp 9.000.000 – Rp 13.000.000 per month' },
    } } },
  }) +
  ';</script></html>'

let app: FastifyInstance  // Aplikasi Fastify untuk tiap tes
let db: FakeDb  // Database tiruan untuk tiap tes
let user: { id: string } | undefined  // Pengguna yang "login"; undefined berarti belum login
let clock: number  // Jam tiruan (milidetik) agar jendela batas laju bisa digeser
let fetchCalls: string[]  // Catatan URL yang diambil fetch

// Fetch tiruan: selalu menjawab halaman contoh dan mencatat URL yang diminta.
const fakeFetch = (async (input: any) => {
  fetchCalls.push(String(input))  // Catat URL
  return new Response(PAGE, { status: 200 })  // Jawab 200 dengan halaman contoh
}) as unknown as typeof fetch

// Sebelum tiap tes: siapkan pengguna, jam, dan database dengan dua lowongan, lalu pasang rute di Fastify.
beforeEach(async () => {
  user = { id: 'u1' }  // Pengguna u1 login
  clock = 1_000_000  // Jam awal tetap
  fetchCalls = []  // Kosongkan catatan fetch
  db = new FakeDb({  // Dua lowongan: j1 (JobStreet, minim data) dan j2 (pembanding gaji)
    jobs: [
      { id: 'j1', title: 'Data Analyst', company: 'PT Uji', location: 'Jakarta, Indonesia', status: 'active', platform_source: 'jobstreet', external_url: JS_URL, description: 'teaser', requirements: [], salary_min: null, salary_max: null },
      { id: 'j2', title: 'Data Analyst', company: 'PT Lain', location: 'Jakarta, Indonesia', status: 'active', salary_min: 8_000_000, salary_max: 10_000_000, salary_currency: 'IDR', salary_period: 'month', external_url: 'https://id.jobstreet.com/id/job/2', platform_source: 'jobstreet' },
    ],
  })
  app = Fastify()  // Instance Fastify baru tanpa server sungguhan
  app.addHook('preHandler', async (req) => {  // Hook preHandler menggantikan authMiddleware: menempelkan `req.user` bila ada
    if (user) (req as any).user = user  // Tanpa user, request tidak punya `user` sehingga rute membalas 401
  })
  await app.register(jobRoutes, { prefix: '/api/jobs', db: db as any, fetchImpl: fakeFetch, now: () => clock })  // Pasang rute dengan DB tiruan, fetch tiruan, dan jam tiruan
})

// Setelah tiap tes: tutup aplikasi supaya tidak ada sumber daya menggantung.
afterEach(async () => {
  await app.close()  // Tutup Fastify
})

// Pembantu: panggil rute enrich dan rute salary-benchmark dengan `app.inject` (HTTP simulasi tanpa jaringan).
const enrich = (id = 'j1') => app.inject({ method: 'POST', url: `/api/jobs/${id}/enrich` })
const bench = (id = 'j1') => app.inject({ method: 'GET', url: `/api/jobs/${id}/salary-benchmark` })

// Perilaku: enrich membalas 200 dengan bentuk `{ job, enriched, reason }` dan baris `jobs` terisi.
// Kenapa penting: frontend bergantung pada tiga kunci ini; mengubahnya merusak tombol "lengkapi detail".
test('POST /:id/enrich: 200 { job, enriched, reason } dan baris jobs terisi', async () => {
  const res = await enrich()  // Panggil rute
  assert.equal(res.statusCode, 200)  // Status 200
  const body = res.json()  // Ambil isi JSON
  assert.deepEqual(Object.keys(body).sort(), ['enriched', 'job', 'reason'])  // Hanya tiga kunci: enriched, job, reason
  assert.equal(body.enriched, true)  // Berhasil diperkaya
  assert.equal(body.reason, 'detail lowongan diperbarui')  // Alasan dalam bahasa Indonesia
  assert.equal(body.job.id, 'j1')  // Baris yang kembali adalah j1
  assert.match(body.job.description, /Deskripsi lengkap lowongan analis data/)  // Deskripsi diganti halaman
  assert.deepEqual(body.job.requirements, ['Minimal S1 Statistik atau Teknik Informatika', 'Menguasai SQL'])  // Dua syarat tersimpan
  assert.equal(body.job.salary_min, 9_000_000)  // Gaji minimum
  assert.equal(body.job.salary_max, 13_000_000)  // Gaji maksimum
  assert.equal(body.job.salary_currency, 'IDR')  // Mata uang
  assert.equal(body.job.salary_period, 'month')  // Periode bulan
  assert.deepEqual(fetchCalls, [JS_URL])  // Hanya satu fetch ke URL JobStreet
  assert.equal(db.rows('jobs')[0].salary_min, 9_000_000)  // Database tiruan benar-benar terisi
})

// Perilaku: situs tidak didukung membalas 200 dengan enriched false dan alasan, bukan galat HTTP.
test('POST /:id/enrich: situs tidak didukung -> 200 enriched false dengan alasan (bukan galat)', async () => {
  db.rows('jobs')[0].external_url = 'https://glints.com/id/opportunities/jobs/abc'  // Ubah URL baris menjadi Glints
  db.rows('jobs')[0].platform_source = 'glints'  // Ubah platform menjadi glints
  const res = await enrich()  // Panggil rute
  assert.equal(res.statusCode, 200)  // Tetap 200
  assert.deepEqual({ enriched: res.json().enriched, reason: res.json().reason }, { enriched: false, reason: 'situs tidak didukung' })  // enriched false dengan alasan "situs tidak didukung"
  assert.equal(res.json().job.id, 'j1')  // Baris tetap dikembalikan
  assert.equal(fetchCalls.length, 0)  // Tidak ada fetch
})

// Perilaku: tanpa pengguna login, kedua rute membalas 401 tanpa menyentuh DB atau situs.
// Kenapa penting: rute ini memicu fetch keluar dan tulis DB; tidak boleh bisa dipicu orang anonim.
test('tanpa pengguna: 401 di kedua rute, tanpa menyentuh DB atau situs', async () => {
  user = undefined  // Hapus pengguna
  assert.equal((await enrich()).statusCode, 401)  // Rute enrich 401
  assert.equal((await bench()).statusCode, 401)  // Rute benchmark 401
  assert.equal(fetchCalls.length, 0)  // Tidak ada fetch
  assert.equal(db.writes.length, 0)  // Tidak ada tulis
})

// Perilaku: id lowongan tidak ada atau tidak sah (karakter aneh, terlalu panjang) membalas 404 di kedua rute.
test('lowongan tidak ada atau id tidak sah: 404 di kedua rute', async () => {
  for (const id of ['tidak-ada', 'a%20b', 'x'.repeat(100)]) {  // Tiga id: tak ada, ter-encode, dan 100 karakter
    assert.equal((await enrich(id)).statusCode, 404, id)  // Enrich 404
    assert.equal((await bench(id)).statusCode, 404, id)  // Benchmark 404
  }
  assert.deepEqual((await enrich('tidak-ada')).json(), { error: 'Job not found' })  // Isi galat baku
  assert.equal(fetchCalls.length, 0)  // Tidak ada fetch
})

// Perilaku: batas 30 permintaan per menit per pengguna; ke-31 mendapat 429 + header Retry-After; jendela bergeser;
// pengguna lain tidak terkena. Kenapa penting: tiap enrich memicu fetch keluar, jadi satu pengguna tidak boleh membanjiri situs sumber.
test('POST /:id/enrich: batas 30 per menit per pengguna -> 429 dengan Retry-After; jendela bergeser; pengguna lain tidak terkena', async () => {
  for (let i = 0; i < ENRICH_LIMIT_PER_MINUTE; i++) assert.equal((await enrich()).statusCode, 200, `permintaan ${i + 1}`)  // Habiskan jatah 30 permintaan, semuanya 200
  const blocked = await enrich()  // Permintaan berikutnya
  assert.equal(blocked.statusCode, 429)  // Ditolak 429
  assert.equal(blocked.headers['retry-after'], '60')  // Header Retry-After 60 detik
  assert.equal(blocked.json().retry_after_seconds, 60)  // Isi JSON memuat sisa detik

  user = { id: 'u2' }  // Ganti pengguna menjadi u2
  assert.equal((await enrich()).statusCode, 200)  // u2 masih boleh

  user = { id: 'u1' }  // Kembali ke u1
  clock += ENRICH_WINDOW_MS + 1  // Majukan jam melewati jendela satu menit
  assert.equal((await enrich()).statusCode, 200)  // u1 boleh lagi
})

// Perilaku: salary-benchmark membalas 200 dengan bentuk JSON lengkap (jumlah, persentil, median, kota).
test('GET /:id/salary-benchmark: 200 dengan bentuk JSON lengkap', async () => {
  const res = await bench('j1')  // Panggil rute
  assert.equal(res.statusCode, 200)  // Status 200
  assert.deepEqual(res.json(), {  // Isi harus persis seperti ini
    n: 1, p25: 9_000_000, median: 9_000_000, p75: 9_000_000,
    currency: 'IDR', period: 'month', keywords: ['data', 'analyst'], sufficient: false,
    city: 'jakarta', same_city_n: 1, same_city_median: 9_000_000,
  })
})

// Perilaku: galat database membalas 500 dengan pesan teks, tanpa membocorkan stack trace.
test('galat DB: 500 dengan pesan; tidak membocorkan stack', async () => {
  db.failOn('jobs', 'select')  // Paksa select tabel jobs gagal
  const e = await enrich()  // Panggil enrich
  assert.equal(e.statusCode, 500)  // Status 500
  assert.equal(typeof e.json().error, 'string')  // Pesan galat berupa string
  const b = await bench()  // Panggil benchmark
  assert.equal(b.statusCode, 500)  // Status 500
})

// Dua tes terakhir membaca source sebagai teks (regex), bukan menjalankan server.
// ---- pemasangan di api/index.ts (tanpa menyalakan server) -----------------------------------------------

// Perilaku: api/index.ts memasang jobRoutes di /api/jobs di dalam blok yang memakai authMiddleware.
// Kenapa penting: bila rute dipindah ke bagian publik, siapa pun bisa memicu fetch keluar tanpa login.
test('api/index.ts memasang jobRoutes di /api/jobs di dalam blok yang memakai authMiddleware', () => {
  const src = readFileSync(new URL('../api/index.ts', import.meta.url), 'utf8')  // Baca isi api/index.ts sebagai teks
  assert.match(src, /import \{ jobRoutes \} from '\.\/routes\/jobs\.js'/)  // Ada import jobRoutes
  const authBlock = src.slice(src.indexOf("addHook('preHandler', authMiddleware)"), src.indexOf('// Public routes'))  // Potong teks dari hook authMiddleware sampai penanda bagian publik
  assert.match(authBlock, /register\(jobRoutes, \{ prefix: '\/api\/jobs' \}\)/)  // jobRoutes terdaftar di dalam blok auth
  const publicPart = src.slice(src.indexOf('// Public routes'))  // Ambil bagian publik
  assert.doesNotMatch(publicPart, /jobRoutes/)  // jobRoutes tidak boleh muncul di bagian publik
})

// Perilaku: api/routes/jobs.ts mendaftarkan delapan rute dan setiap rute memeriksa `request.user.id` dengan jawaban 401.
test('api/routes/jobs.ts: delapan rute (enrich, pembanding, channel, backfill, status backfill, off-portal/parse, off-portal/save, applied-status), semuanya menolak tanpa user.id dan memakai klien service-role lewat import dinamis', () => {
  const src = readFileSync(new URL('../api/routes/jobs.ts', import.meta.url), 'utf8')  // Baca isi jobs.ts sebagai teks
  assert.match(src, /app\.post\('\/:id\/enrich'/)  // Rute enrich
  assert.match(src, /app\.get\('\/:id\/salary-benchmark'/)  // Rute salary-benchmark
  assert.match(src, /app\.get\('\/:id\/channel'/)  // Rute channel
  assert.match(src, /app\.post\('\/backfill'/)  // Rute backfill
  assert.match(src, /app\.get\('\/backfill\/status'/)  // Rute status backfill
  assert.match(src, /app\.post\('\/off-portal\/parse'/)  // Rute off-portal parse
  assert.match(src, /app\.post\('\/off-portal\/save'/)  // Rute off-portal save
  assert.match(src, /app\.post\('\/applied-status'/)  // Rute applied-status
  assert.equal((src.match(/\(request as any\)\.user\?\.id/g) ?? []).length, 8)  // Delapan pemeriksaan user di handler
  assert.equal((src.match(/status\(401\)/g) ?? []).length, 8)  // Delapan jawaban 401
  assert.match(src, /await import\('\.\.\/index\.js'\)/)  // Import dinamis ke index.js (menghindari impor melingkar)
  assert.doesNotMatch(src.split('\n').filter((l) => /^import /.test(l)).join('\n'), /\.\.\/index\.js/)  // Import statis tidak boleh mengarah ke index.js
})
