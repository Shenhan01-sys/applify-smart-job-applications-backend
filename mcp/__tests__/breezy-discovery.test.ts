// FILE TES: mcp/__tests__/breezy-discovery.test.ts. Menguji klien Breezy HR (mcp/breezy/index.ts): pencarian, normalisasi, keamanan URL.
// Jenis: tes unit/integrasi tanpa jaringan; respons Breezy dipalsukan dengan fixture JSON/HTML asli di ./fixtures/breezy (tidak diubah).
// Cara menjalankan: `npx tsx --test mcp/__tests__/breezy-discovery.test.ts`. Padanan Laravel: Http::fake() dengan respons rekaman.
import { test, beforeEach } from 'node:test'  // test + beforeEach (kait yang jalan sebelum setiap tes, seperti setUp PHPUnit)
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'  // baca fixture dari disk
import { clearBoardCache } from '../shared/board-cache.js'  // kosongkan cache papan supaya tes tidak saling memengaruhi
// Fungsi dan konstanta dari klien Breezy yang diuji:
import {
  BREEZY_DETAILS_PER_BOARD,  // batas halaman detail yang diunduh per papan
  BreezyMCPClient,  // klien Breezy asli yang dibungkus oleh klien palsu di bawah
  breezyJobUrl,  // pembuat URL lowongan yang aman
  breezyLocationText,  // pembuat teks lokasi
  extractBreezyDescription,  // pengambil deskripsi dari HTML halaman lowongan
  normalizeBreezyJob,  // pengubah data mentah Breezy ke bentuk JobPosting
} from '../breezy/index.js'
import { mcpRegistry } from '../../services/mcp-registry.js'  // registry sumber lowongan
import { classifyJobChannel } from '../../services/apply-channel.js'  // penentu kanal lamaran (public_ats, email, dll.)

/**
 * REQ-059: sumber lowongan Breezy HR. Fixture di ./fixtures/breezy adalah respons NYATA kredivo-group.breezy.hr dan
 * inallmedia-llc.breezy.hr (diambil 2026-12-03; URL sumber ada di tiap berkas). Tes ini tidak memakai jaringan.
 */

// Folder fixture dan tiga pembantu pembacanya.
const dir = new URL('./fixtures/breezy/', import.meta.url)
const board = (slug: string): any => JSON.parse(readFileSync(new URL(`${slug}.json`, dir), 'utf8'))  // baca daftar lowongan satu papan (JSON)
const page = (id: string): string => readFileSync(new URL(`${id}.html`, dir), 'utf8')  // baca HTML halaman satu lowongan
const job = (slug: string, id: string): any => board(slug).jobs.find((j: any) => j.id === id)  // cari satu lowongan di papan menurut id

// Klien palsu: mengganti dua fungsi jaringan (fetch JSON dan fetchText HTML) dengan pembacaan fixture, dan mencatat URL yang diminta.
class FixtureBreezy extends BreezyMCPClient {
  calls: string[] = []  // catatan URL yang diminta tes
  protected async fetch(url: string): Promise<any> {  // pengganti fetch JSON papan
    this.calls.push(url)  // catat URL
    const m = url.match(/^https:\/\/([a-z0-9-]+)\.breezy\.hr\/json$/)  // hanya URL papan sah yang dikenali
    if (!m) throw new Error('HTTP 404')  // lainnya: meniru 404
    return board(m[1]).jobs  // kembalikan daftar lowongan fixture
  }
  protected async fetchText(url: string): Promise<string> {  // pengganti fetch halaman lowongan (HTML)
    this.calls.push(url)
    const m = url.match(/\/p\/([a-f0-9]+)-/)  // ambil id lowongan dari URL /p/<id>-
    if (!m) throw new Error('HTTP 404')  // tak cocok: 404
    return page(m[1])  // kembalikan HTML fixture
  }
  get detailCalls() {  // hitung hanya permintaan detail (URL berisi /p/)
    return this.calls.filter((u) => u.includes('/p/'))
  }
}

// Sebelum tiap tes: cache papan dikosongkan.
beforeEach(() => clearBoardCache())

// TES: tiap fixture mencatat URL sumber asli dan tanggal ambil (menjaga data uji tetap jujur).
test('fixture Breezy: tiap berkas mencatat URL sumber nyata dan tanggal pengambilan', () => {
  for (const slug of ['kredivo-group', 'inallmedia-llc']) {
    const f = board(slug)  // baca fixture
    assert.equal(f._source, `https://${slug}.breezy.hr/json`)  // URL sumber sesuai pola Breezy
    assert.equal(f._captured, '2026-12-03')  // tanggal ambil tercatat
    assert.ok(f.jobs.length >= 15)  // minimal 15 lowongan
  }
})

// TES: teks lokasi memuat negara dan penanda Remote/Hybrid.
test('lokasi: nama negara dan penanda Remote/Hybrid ikut ditulis', () => {
  assert.equal(breezyLocationText(job('kredivo-group', '4a02278239ee')), 'Jakarta, ID, Indonesia')  // lokasi biasa: kota, provinsi, negara
  assert.equal(breezyLocationText(job('kredivo-group', 'be82904855c2')), 'Jakarta, ID, Indonesia, Hybrid')  // lowongan hybrid: penanda ditambahkan di akhir
  const remote = breezyLocationText(job('inallmedia-llc', '956be2e68fdd'))  // lowongan remote dari fixture lain
  assert.match(remote, /Brazil/)  // memuat nama negara
  assert.match(remote, /Remote$/)  // berakhiran Remote
})

// TES: normalisasi memberi URL lowongan, URL formulir, tipe kerja dan jenis pekerjaan dari data asli.
test('normalisasi: URL lowongan, URL formulir, tipe kerja dan tipe pekerjaan dari data asli', () => {
  const j = normalizeBreezyJob(job('inallmedia-llc', 'b82fc4582510'), 'inallmedia-llc', 'x')!  // normalisasi satu lowongan remote
  assert.equal(j.platform, 'breezy')  // platform 'breezy'
  assert.equal(j.apply_url, `${j.url}/apply`)  // URL formulir = URL lowongan + /apply
  assert.equal(j.work_type, 'remote')  // tipe kerja remote
  assert.equal(j.job_type, 'full-time') // name papan ini berbahasa Spanyol
  assert.equal(normalizeBreezyJob(job('kredivo-group', 'be82904855c2'), 'kredivo-group')!.work_type, 'hybrid')  // lowongan hybrid terbaca hybrid
  assert.equal(normalizeBreezyJob(job('kredivo-group', '4a02278239ee'), 'kredivo-group')!.work_type_known, false)  // lokasi biasa: tipe kerja belum diketahui
})

// TES: lowongan Breezy masuk kanal public_ats (bisa dilamar worker dan ekstensi).
test('kanal lamaran: lowongan Breezy hasil adapter masuk public_ats dan bisa dibuka ekstensi', () => {
  const j = normalizeBreezyJob(job('kredivo-group', '4a02278239ee'), 'kredivo-group')!  // normalisasi
  const c = classifyJobChannel({ platform: j.platform, external_url: j.url, apply_url: j.apply_url })  // klasifikasi kanal lamaran dari URL lowongan
  assert.equal(c.channel, 'public_ats')  // kanal public_ats
  assert.equal(c.autoWorkerSupported, true)  // worker otomatis mendukung
  assert.equal(c.extensionSupported, true)  // ekstensi mendukung
})

// TES: deskripsi terbaca dari halaman tanpa ld+json (div.description) maupun yang hanya memakai ld+json.
test('deskripsi: halaman tanpa ld+json (div.description) dan halaman dengan ld+json sama-sama terbaca', () => {
  assert.ok(!page('4a02278239ee').includes('application/ld+json'))  // halaman pertama tidak memuat ld+json
  assert.match(extractBreezyDescription(page('4a02278239ee')), /About the job/)  // deskripsi dari div.description
  assert.ok(extractBreezyDescription(page('956be2e68fdd')).length > 500)  // halaman kedua: deskripsi panjang
  const onlyLd = page('956be2e68fdd').replace(/<div class="description">[\s\S]*<\/body>/, '</body>')  // buang div.description sehingga hanya ld+json tersisa
  assert.ok(extractBreezyDescription(onlyLd).length > 500)  // deskripsi masih terbaca dari ld+json
  assert.equal(extractBreezyDescription('<html><body>Not found</body></html>'), '')  // halaman tanpa deskripsi: string kosong
})

// TES: judul dan lokasi disaring; deskripsi hanya diunduh untuk lowongan kandidat (hemat permintaan).
test('pencarian: judul dan lokasi disaring, deskripsi hanya diunduh untuk kandidat', async () => {
  const c = new FixtureBreezy()  // klien palsu
  const r = await c.searchJobs({ company: 'kredivo-group', keywords: 'android engineer', location: 'Indonesia' })  // cari android engineer di Indonesia
  assert.equal(r.success, true)  // sukses
  assert.deepEqual(r.data.jobs.map((j: any) => j.id), ['4a02278239ee']) // yang di Bangalore tersaring lokasi
  assert.equal(r.data.totalOnBoard, board('kredivo-group').jobs.length - 1) // minus lowongan percobaan
  assert.equal(c.detailCalls.length, 1)  // hanya satu halaman detail diunduh
  assert.match(r.data.jobs[0].description, /About the job/)  // deskripsi dari halaman detail terisi
})

// TES: halaman detail dibatasi per papan, dan detail yang gagal tidak membuang lowongannya.
test('pencarian: paling banyak BREEZY_DETAILS_PER_BOARD halaman, dan detail yang gagal tidak membuang lowongan', async () => {
  const c = new FixtureBreezy()  // klien palsu
  const r = await c.searchJobs({ company: 'kredivo-group', keywords: 'engineer', location: 'Indonesia' })  // kueri lebar sehingga kandidat banyak
  assert.equal(r.success, true)  // sukses
  assert.equal(c.detailCalls.length, BREEZY_DETAILS_PER_BOARD)  // permintaan detail tak lebih dari batas
  assert.equal(r.data.jobs.length, BREEZY_DETAILS_PER_BOARD) // sebagian besar halaman tidak ada di fixture (404)
})

// TES: slug tidak sah ditolak dan URL di luar papan tidak diikuti (mencegah permintaan ke domain lain).
test('keamanan: slug tidak sah ditolak dan URL di luar papan tidak diikuti', async () => {
  const c = new FixtureBreezy()  // klien palsu
  for (const bad of ['evil.com/x', 'a.b', 'x@evil.com', '-a', 'a#b']) {  // lima slug berbahaya
    assert.equal((await c.searchJobs({ company: bad })).success, false, bad)  // semuanya ditolak
  }
  assert.equal(c.calls.length, 0)  // tak satu pun permintaan jaringan dibuat
  assert.equal(breezyJobUrl('kredivo-group', 'https://evil.example/p/1'), null)  // domain lain ditolak
  assert.equal(breezyJobUrl('kredivo-group', 'http://kredivo-group.breezy.hr/p/1'), null)  // http (bukan https) ditolak
  assert.equal(breezyJobUrl('kredivo-group', 'https://other.breezy.hr/p/1'), null)  // subdomain papan lain ditolak
  assert.equal(breezyJobUrl('kredivo-group', 'https://kredivo-group.breezy.hr/p/1'), 'https://kredivo-group.breezy.hr/p/1')  // URL papan sendiri diterima apa adanya
})

// TES: detail satu lowongan lewat id.
test('detail: satu lowongan lewat id', async () => {
  const c = new FixtureBreezy()  // klien palsu
  const r = await c.getJobDetails('956be2e68fdd', 'inallmedia-llc')  // minta detail lowongan
  assert.equal(r.success, true)  // sukses
  assert.ok(r.data.description.length > 500)  // deskripsi panjang
  assert.equal((await c.getJobDetails('tidakada', 'inallmedia-llc')).success, false)  // id tak dikenal: gagal
})

// TES: registry mencatat breezy sebagai ATS yang butuh nama perusahaan.
test('registry: breezy terdaftar sebagai ATS dengan papan dari config', () => {
  const d = mcpRegistry.describe().find((s) => s.name === 'breezy')!  // ambil deskripsi sumber breezy
  assert.equal(d.kind, 'ats')  // jenis ATS
  assert.equal(d.requiresCompany, true)  // butuh nama perusahaan
  assert.ok(mcpRegistry.boardsFor('breezy').some((b) => b.slug === 'kredivo-group'))  // papan kredivo-group ada di config
})

// TES: lowongan percobaan "[DO NOT APPLY]" milik perusahaan tidak pernah ditampilkan.
test('pencarian: lowongan percobaan "[DO NOT APPLY]" milik perusahaan tidak pernah ditampilkan', async () => {
  assert.ok(board('kredivo-group').jobs.some((j: any) => /DO NOT APPLY/.test(j.name)), 'fixture memuat lowongan percobaan asli')  // pastikan fixture memang memuat lowongan percobaan itu
  const r = await new FixtureBreezy().searchJobs({ company: 'kredivo-group', keywords: 'test', location: 'Indonesia' })  // cari kata 'test' di Indonesia
  assert.equal(r.success, true)  // sukses
  assert.equal(r.data.jobs.filter((j: any) => /do not apply/i.test(j.title)).length, 0)  // tak ada hasil berjudul "do not apply"
})
