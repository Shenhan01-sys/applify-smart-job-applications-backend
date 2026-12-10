// FILE TES: mcp/__tests__/ashby-discovery.test.ts. Menguji klien Ashby (mcp/ashby/index.ts) dan agregator (services/job-aggregation.service.ts).
// Jenis: tes integrasi tanpa jaringan; responden Ashby dipalsukan dengan fixture JSON nyata di ./fixtures/ashby (fixture tidak diubah).
// Cara menjalankan: `npx tsx --test mcp/__tests__/ashby-discovery.test.ts`. Konsep node:test dan assert dijelaskan di aggregation.test.ts.
// Masalah yang dicegah: pencarian Ashby tanpa lokasi hanya menampilkan satu perusahaan besar sehingga perusahaan lain tidak pernah muncul.
import { test, beforeEach } from 'node:test'  // test = kasus uji; beforeEach = kait yang jalan sebelum SETIAP tes (padanan setUp() di PHPUnit)
import assert from 'node:assert/strict'  // assert strict (perbandingan ===)
import { readFileSync } from 'node:fs'  // readFileSync = baca file fixture dari disk secara sinkron
import { JobPosting } from '../shared/types.js'  // tipe bentuk lowongan (hilang saat dijalankan)
import { clearBoardCache, getOrFetchBoardPayload } from '../shared/board-cache.js'  // cache papan: tes membersihkan cache supaya tiap tes mulai dari nol
import { ASHBY_BOARD_TIMEOUT_MS, AshbyMCPClient, ashbyLocationText, normalizeAshbyJob, slimAshbyJob } from '../ashby/index.js'  // klien Ashby dan fungsi bantu yang diuji (normalisasi, penyusutan data, teks lokasi)
import { mcpRegistry } from '../../services/mcp-registry.js'  // registry sumber; agregator memilih klien dari sini
import { DEFAULT_MAX_BOARDS, aggregateJobs, capPerBoard, perBoardCap } from '../../services/job-aggregation.service.js'  // agregator dan pembatas jumlah lowongan per papan

/**
 * UAT-047: pencarian Ashby di /jobs ("Cari lowongan baru", lokasi kosong) memberi 7 hasil untuk "software engineer" dan 18 untuk
 * "AI engineer", semuanya dari bjakcareer; Airwallex dan Kong tidak pernah muncul. Fixture di ./fixtures/ashby adalah respons NYATA
 * api.ashbyhq.com/posting-api (diambil 2026-12-03, sumber, tanggal, dan aturan pemilihan ada di tiap berkas); tidak ada jaringan di tes ini.
 *
 * Dua penyebab yang diuji di sini:
 *  (1) lokasi bawaan "Indonesia" (UAT-040) memangkas semua papan kecuali bjakcareer, satu-satunya papan dengan banyak lowongan Indonesia;
 *  (2) tanpa filter lokasi, bjakcareer sendiri mengisi seluruh 25 slot sumber (157 judul "software engineer").
 */

// Daftar papan Ashby yang punya berkas fixture nyata.
const FIXTURE_BOARDS = ['bjakcareer', 'openai', 'airwallex', 'sierra', 'clickhouse', 'kong', 'deepgram']
// Pembaca fixture: baca berkas JSON papan lalu parse; tipe any karena bentuknya mengikuti API asli.
const fixture = (slug: string): any => JSON.parse(readFileSync(new URL(`./fixtures/ashby/${slug}-jobs.json`, import.meta.url), 'utf8'))
const boardJobs = (slug: string): any[] => fixture(slug).jobs  // ambil hanya larik lowongan dari fixture
// Daftar papan produksi dari config/job-boards.json, bagian ashby.
const config = (): Array<{ slug: string; name: string; source: string }> =>
  JSON.parse(readFileSync(new URL('../../config/job-boards.json', import.meta.url), 'utf8')).ashby

/**
 * Klien Ashby yang membaca fixture nyata alih-alih jaringan dan mencatat permintaan. Seperti respons asli, tiap lowongan
 * membawa descriptionHtml (di fixture dibuang; di sini ditambahkan sintetis supaya penyusutan cache bisa diperiksa).
 * Papan di luar fixture menjawab daftar kosong; papan 'tidak-ada' menjawab 404; papan 'lambat' kehabisan waktu.
 */
// Klien Ashby palsu: mengganti fetch jaringan dengan fixture; mencatat setiap URL yang diminta di `calls`.
class FixtureAshby extends AshbyMCPClient {
  calls: Array<{ url: string; timeoutMs?: number }> = []  // catatan permintaan untuk diperiksa tes
  protected async fetch(url: string, options?: { timeoutMs?: number }): Promise<any> {  // override fetch asli supaya tidak ada akses jaringan
    this.calls.push({ url, timeoutMs: options?.timeoutMs })  // catat URL dan batas waktu yang dipakai
    const m = url.match(/\/job-board\/([^?]+)\?/)  // ambil slug papan dari URL
    if (!m) throw new Error('HTTP 404: bukan URL papan')  // URL bukan papan: meniru 404
    const slug = decodeURIComponent(m[1])  // slug hasil decode URL
    if (slug === 'tidak-ada') throw new Error('HTTP 404: Job board not found')  // papan 'tidak-ada' meniru galat 404
    if (slug === 'lambat') throw new Error('The operation was aborted due to timeout')  // papan 'lambat' meniru kehabisan waktu
    if (!FIXTURE_BOARDS.includes(slug)) return { jobs: [], apiVersion: '1' }  // papan di luar fixture: kosong, bukan galat
    return { apiVersion: '1', jobs: boardJobs(slug).map((j) => ({ ...j, descriptionHtml: `<p>${j.descriptionPlain}</p>`.repeat(3) })) }  // papan fixture: tambahkan descriptionHtml sintetis supaya penyusutan cache bisa dites
  }
}

// Pembantu ringkas: ambil judul, hitung per papan, dan jalankan agregasi Ashby tanpa lokasi.
const titles = (jobs: Array<{ title: string }>) => jobs.map((j) => j.title)
const byBoard = (jobs: Array<{ board?: string }>) => {  // hitung jumlah lowongan per papan
  const out: Record<string, number> = {}  // kamus papan -> jumlah
  for (const j of jobs) out[j.board ?? '?'] = (out[j.board ?? '?'] ?? 0) + 1  // naikkan hitungan papan (nama '?' bila kosong)
  return out
}
const run = (keywords: string, extra: Record<string, unknown> = {}) =>  // jalankan agregasi hanya untuk Ashby dengan daftar papan fixture
  aggregateJobs({ keywords, location: '', platforms: ['ashby'], companies: { ashby: FIXTURE_BOARDS }, ...extra })

// Sebelum tiap tes: kosongkan cache dan pasang klien palsu baru ke registry.
beforeEach(() => {
  clearBoardCache()  // cache kosong
  mcpRegistry.register('ashby', new FixtureAshby())  // registry memakai FixtureAshby
})

// ---- fixture: asal-usul data ----

// TES: setiap fixture mencatat asal-usulnya (URL sumber, tanggal ambil, aturan pemilihan). Menjaga data uji tetap jujur dan bisa dilacak.
test('fixture Ashby: tiap berkas mencatat URL sumber nyata, tanggal pengambilan, dan aturan pemilihan', () => {
  for (const slug of FIXTURE_BOARDS) {
    const f = fixture(slug)  // baca fixture papan
    assert.equal(f._source, `https://api.ashbyhq.com/posting-api/job-board/${slug}?includeCompensation=true`, slug)  // URL sumber harus alamat resmi posting-api
    assert.equal(f._captured, '2026-12-03', slug)  // tanggal ambil tercatat
    assert.ok(f._totalOnBoard >= f.jobs.length && f._totalOnBoard >= 41, `${slug}: ${f._totalOnBoard} lowongan di papan`)  // jumlah di papan tidak kurang dari yang disimpan
    assert.match(f._selection, /^Dari \d+ lowongan nyata/, slug)  // aturan pemilihan tercatat
    assert.ok(f.jobs.length >= 20, `${slug}: ${f.jobs.length} lowongan`)  // minimal 20 lowongan per fixture
    for (const j of f.jobs) {
      assert.ok(j.id && j.title && j.jobUrl && j.applyUrl, `${slug}: bidang wajib`)  // field wajib ada di tiap lowongan
      assert.match(j.jobUrl, new RegExp(`^https://jobs\\.ashbyhq\\.com/${slug}/`, 'i'), `${slug}: ${j.jobUrl}`)  // URL lowongan milik domain Ashby papan itu
      assert.equal(j.descriptionHtml, undefined, 'fixture tidak membawa descriptionHtml')  // descriptionHtml sengaja dibuang dari fixture
    }
  }
  const idn = boardJobs('bjakcareer').filter((j) => /indonesia/i.test(j.location))  // hitung lowongan bjakcareer berlokasi Indonesia
  assert.equal(idn.length, 91, 'semua 91 lowongan Indonesia bjakcareer ada di fixture')  // ke-91 lowongan Indonesia utuh di fixture
})

// ---- cakupan papan ----

// TES: config/job-boards.json punya 15+ papan sah tanpa duplikat dan semuanya muat dalam batas papan per sumber.
// Bug yang dicegah: papan di urutan akhir tidak pernah dipindai karena melewati batas.
test('config/job-boards.json: 15+ papan Ashby, bentuknya sah, tanpa duplikat, semuanya muat di batas papan per sumber', () => {
  const boards = config()  // baca daftar papan produksi
  assert.ok(boards.length >= 15, `hanya ${boards.length} papan`)  // minimal 15 papan
  assert.ok(boards.length <= DEFAULT_MAX_BOARDS, `${boards.length} papan > batas ${DEFAULT_MAX_BOARDS}: sebagian tidak akan dipindai`)  // tidak lebih dari DEFAULT_MAX_BOARDS
  const slugs = boards.map((b) => b.slug.toLowerCase())  // slug huruf kecil
  assert.equal(new Set(slugs).size, slugs.length, 'slug ganda')  // tidak ada slug ganda
  for (const b of boards) {
    assert.match(b.slug, /^[a-z0-9_-]{2,60}$/i, b.slug) // aman untuk disisipkan ke URL posting-api
    assert.ok(b.name.trim().length > 0, `${b.slug}: nama kosong`)  // nama tampilan tidak kosong
    assert.equal(b.source, `https://jobs.ashbyhq.com/${b.slug}`, `${b.slug}: sumber`)  // sumber = alamat jobs.ashbyhq.com/slug
  }
  // Tiga papan lama tetap ada, dan semua papan fixture ikut dipindai.
  for (const s of ['airwallex', 'kong', 'bjakcareer', ...FIXTURE_BOARDS]) assert.ok(slugs.includes(s), s)  // papan lama dan semua papan fixture ada di daftar
  assert.deepEqual(mcpRegistry.boardsFor('ashby').map((b) => b.slug), boards.map((b) => b.slug))  // registry mengembalikan papan yang sama dan berurutan sama dengan config
})

// TES: agregator memindai SEMUA papan dalam daftar, bukan hanya beberapa yang pertama.
test('aggregateJobs memindai SEMUA papan Ashby dalam daftar, bukan hanya beberapa pertama', async () => {
  const fake = new FixtureAshby()  // klien palsu untuk mencatat permintaan
  mcpRegistry.register('ashby', fake)  // pasang ke registry
  const r = await aggregateJobs({ keywords: 'Software Engineer', location: '', platforms: ['ashby'] })  // pencarian tanpa daftar papan eksplisit: pakai daftar config
  const boards = config().map((b) => b.slug)  // daftar papan dari config
  assert.deepEqual(r.stats[0].boards, boards)  // statistik mencatat semua papan
  assert.equal(fake.calls.length, boards.length, 'satu permintaan per papan')  // tepat satu permintaan per papan
  assert.deepEqual(r.stats[0].errors, [])  // tidak ada galat
  assert.ok(fake.calls.every((c) => c.timeoutMs === ASHBY_BOARD_TIMEOUT_MS), 'batas waktu papan dipakai di tiap permintaan')  // batas waktu per papan dipakai di setiap permintaan
})

// ---- penyebab (1): lokasi bawaan Indonesia ----

// TES: lokasi bawaan "Indonesia" hanya meloloskan bjakcareer sehingga Airwallex dan Kong kosong (gejala asli yang dilaporkan penguji).
test('gejala 3 Des: lokasi bawaan "Indonesia" hanya meloloskan bjakcareer (7 dan 18 hasil), Airwallex dan Kong kosong', async () => {
  const swe = await run('software engineer', { location: 'Indonesia' })  // cari "software engineer" di Indonesia
  assert.equal(swe.total, 7)  // tepat 7 hasil
  assert.deepEqual(byBoard(swe.jobs), { bjakcareer: 7 })  // semuanya dari bjakcareer
  const ai = await run('AI engineer', { location: 'Indonesia' })  // cari "AI engineer" di Indonesia
  assert.equal(ai.total, 18)  // tepat 18 hasil
  assert.deepEqual(byBoard(ai.jobs), { bjakcareer: 18 })  // semuanya dari bjakcareer
  // Airwallex dan Kong tidak punya lowongan teknik di Indonesia: bukan galat, memang tidak ada yang cocok.
  assert.deepEqual(swe.stats[0].errors, [])  // tidak ada galat jaringan; memang tak ada yang cocok
  for (const board of ['airwallex', 'kong']) {  // untuk Airwallex dan Kong:
    const eng = boardJobs(board).filter((j) => /engineer|developer|software/i.test(j.title))  // saring lowongan teknik di fixture
    assert.ok(eng.length >= 20, `${board}: ${eng.length} lowongan teknik di dunia`)  // ada banyak lowongan teknik di papan ini secara global
    assert.ok(!eng.some((j) => /indonesia|jakarta/i.test(ashbyLocationText(j))), `${board}: tidak ada yang di Indonesia`)  // tetapi tak satu pun di Indonesia/Jakarta
  }
})

// ---- penyebab (2): satu papan besar menutup yang lain ----

// TES: tanpa lokasi, satu papan besar tidak boleh memakai semua slot; dengan batas per papan, perusahaan lain ikut muncul.
test('lokasi kosong: tanpa batas per papan bjakcareer mengisi 25 dari 25 slot (perilaku lama); dengan batas, perusahaan lain muncul', async () => {
  const three = ['airwallex', 'kong', 'bjakcareer']  // tiga papan uji
  const r = await run('software engineer', { companies: { ashby: three } })  // pencarian tanpa lokasi
  assert.equal(r.total, 25)  // 25 slot terisi penuh
  const per = byBoard(r.jobs)  // hitung per papan
  for (const b of three) assert.ok(per[b] >= perBoardCap(25), `${b}: ${per[b] ?? 0}`)  // tiap papan mendapat jatah minimal sesuai perBoardCap
  assert.ok(per.airwallex > 0 && per.kong > 0 && per.bjakcareer > 0, JSON.stringify(per))  // ketiga papan punya hasil

  // Perilaku lama: peringkat mentah tanpa batas per papan. Bukti bahwa batas itulah yang memperbaiki gejalanya.
  const raw = (await run('software engineer', { companies: { ashby: three }, limitPerSource: 1000 })).jobs  // pembanding perilaku lama: tanpa batas per papan
  assert.ok(raw.length > 100)  // banyak lowongan mentah
  assert.deepEqual(byBoard(raw.slice(0, 25)), { bjakcareer: 25 }, 'tanpa batas, 25 teratas semuanya bjakcareer')  // tanpa batas, 25 teratas semuanya milik bjakcareer
  assert.ok(raw.some((j) => j.board === 'airwallex') && raw.some((j) => j.board === 'kong'))  // Airwallex dan Kong ada di daftar mentah tapi tertutup di peringkat
})

// TES: pada semua papan fixture, pencarian umum memberi lowongan dari banyak perusahaan.
test('lokasi kosong, semua papan fixture: "software engineer" dan "AI engineer" memberi lowongan dari banyak perusahaan', async () => {
  for (const [q, titleRe] of [  // dua kueri: nama dan pola judul yang diharapkan
    ['software engineer', /software|developer|engineer/i],
    ['AI engineer', /\bAI\b/i],
  ] as const) {
    const r = await run(q)  // jalankan pencarian
    assert.equal(r.total, 25, q)  // slot terisi 25
    const per = byBoard(r.jobs)  // hitung per papan
    assert.ok(Object.keys(per).length >= 5, `${q}: hanya ${Object.keys(per).join(',')}`)  // minimal lima perusahaan berbeda
    // Tujuh papan x 5 > 25 slot, jadi batas per papan tidak pernah dilonggarkan oleh pengisian sisa slot.
    for (const [b, n] of Object.entries(per)) assert.ok(n <= perBoardCap(25), `${q}: ${b} ${n}`)  // tiap papan tak melebihi batas per papan
    for (const j of r.jobs) {
      assert.match(j.title, titleRe, j.title)  // judul cocok pola kueri
      assert.equal(j.keyword_all_matched, true, j.title)  // semua kata kunci cocok
      assert.equal(j.platform, 'ashby')  // sumber tercatat 'ashby'
    }
  }
})

// TES: capPerBoard membatasi lowongan per papan, sisa slot diisi dari kelebihan, dan urutan peringkat tetap.
test('capPerBoard: batas per papan, sisa slot diisi dari kelebihan, urutan peringkat dipertahankan', () => {
  const mk = (board: string, n: number) => ({ board, id: `${board}${n}` })  // pembuat lowongan sederhana
  // Peringkat: papan a menguasai urutan atas.
  const ranked = [...[1, 2, 3, 4, 5, 6].map((n) => mk('a', n)), mk('b', 1), mk('b', 2), mk('c', 1)]  // papan a menguasai peringkat atas
  const picked = capPerBoard(ranked, 6, 2)  // ambil 6 dengan batas 2 per papan
  assert.deepEqual(picked.map((j) => j.id), ['a1', 'a2', 'a3', 'b1', 'b2', 'c1'])  // urutan hasil: a1,a2,a3 (sisa slot), b1,b2,c1
  assert.equal(picked.length, 6)  // tepat 6
  // Satu papan saja: tetap mendapat seluruh limit.
  assert.equal(capPerBoard(ranked.filter((j) => j.board === 'a'), 5, 2).length, 5)  // satu papan: dapat seluruh limit
  // Kurang dari limit: semuanya.
  assert.equal(capPerBoard(ranked, 100, 2).length, ranked.length)  // kurang dari limit: semua dikembalikan
  assert.deepEqual(capPerBoard([], 25, 5), [])  // daftar kosong tetap kosong
  assert.equal(perBoardCap(25), 5)  // batas per papan untuk limit 25 = 5
  assert.equal(perBoardCap(5), 3, 'minimal 3')  // minimal 3
  assert.equal(perBoardCap(50), 10)  // limit 50 = 10
})

// ---- klien Ashby ----

// TES: searchJobs Ashby menyaring lokasi dan judul sebelum normalisasi; lokasi kosong berarti semua lokasi.
test('Ashby searchJobs: lokasi dan judul disaring sebelum normalisasi; lokasi kosong berarti semua lokasi', async () => {
  const ash = new FixtureAshby()  // klien palsu
  const all = await ash.searchJobs({ company: 'airwallex', keywords: 'software engineer', location: '' })  // pencarian tanpa lokasi
  assert.equal(all.success, true)  // berhasil
  const sg = await ash.searchJobs({ company: 'airwallex', keywords: 'software engineer', location: 'Singapore' })  // pencarian lokasi Singapore
  const id = await ash.searchJobs({ company: 'airwallex', keywords: 'software engineer', location: 'Indonesia' })  // pencarian lokasi Indonesia
  assert.ok(all.data.jobs.length > sg.data.jobs.length && sg.data.jobs.length >= 10, `${all.data.jobs.length} / ${sg.data.jobs.length}`)  // tanpa lokasi lebih banyak hasil dari Singapore
  assert.ok(sg.data.jobs.every((j: JobPosting) => /singapore/i.test(j.location)))  // semua hasil Singapore memang berlokasi Singapore
  assert.equal(id.data.jobs.length, 0)  // Indonesia: nol hasil
  // REQ-071: lowongan yang cocok judul tetapi dibuang lokasi dilaporkan, jadi 0 hasil di Indonesia bisa dijelaskan kepada pengguna.
  assert.equal(id.data.droppedByLocation, all.data.jobs.length, 'semua lowongan "software engineer" Airwallex berlokasi di luar Indonesia')  // jumlah yang dibuang lokasi dilaporkan, supaya "0 hasil" bisa dijelaskan ke pengguna
  assert.ok(id.data.droppedLocationSamples.length > 0 && id.data.droppedLocationSamples.length <= 4)  // contoh yang dibuang tercatat maksimal 4
  assert.equal(all.data.droppedByLocation, 0)  // tanpa filter lokasi: tak ada yang dibuang
  assert.equal(all.data.totalOnBoard, boardJobs('airwallex').length)  // total lowongan di papan tercatat
  for (const j of all.data.jobs as JobPosting[]) {
    assert.match(j.title, /software|engineer|developer/i)  // judul cocok kueri
    assert.equal(j.platform, 'ashby')  // platform 'ashby'
    assert.equal(j.board, 'airwallex')  // papan 'airwallex'
    assert.equal(j.company, 'airwallex', 'nama tampilan diisi agregator dari config')  // nama tampilan diisi agregator dari config
  }
})

// TES: mode relevance meloloskan lowongan yang cocok lewat deskripsi, tidak hanya judul.
test('Ashby searchJobs: mode relevance tetap meloloskan lowongan yang hanya cocok lewat deskripsi (deskripsi sudah ada)', async () => {
  const ash = new FixtureAshby()  // klien palsu
  const strict = await ash.searchJobs({ company: 'kong', keywords: 'Territory Account Manager Kubernetes', location: '' })  // kata kunci dengan mode ketat (default: judul)
  const loose = await ash.searchJobs({ company: 'kong', keywords: 'Territory Account Manager Kubernetes', keywordMode: 'relevance', location: '' })  // kata kunci yang sama dengan mode relevance
  assert.ok(loose.data.jobs.length >= strict.data.jobs.length)  // mode longgar tidak pernah lebih sedikit dari mode ketat
  assert.ok(loose.data.jobs.some((j: JobPosting) => /territory account manager/i.test(j.title)))  // ada hasil yang judulnya cocok
})

// TES: cache menyimpan papan yang sudah disusutkan (tanpa descriptionHtml) dan papan diunduh sekali saja.
test('Ashby searchJobs: cache menyimpan papan yang disusutkan (tanpa descriptionHtml) dan papan diunduh sekali', async () => {
  const ash = new FixtureAshby()  // klien palsu
  await ash.searchJobs({ company: 'kong', keywords: 'engineer', location: '' })  // pencarian pertama mengunduh papan
  await ash.searchJobs({ company: 'kong', keywords: 'manager', location: 'Indonesia' })  // pencarian kedua dengan kata kunci/lokasi lain
  assert.equal(ash.calls.length, 1, 'pencarian kedua dibaca dari cache')  // hanya satu permintaan jaringan; kedua dibaca dari cache
  const cached = await getOrFetchBoardPayload<any[]>('ashby:kong', async () => assert.fail('harus dari cache'))  // baca isi cache; fetch cadangan memanggil assert.fail bila cache kosong
  assert.equal(cached.length, boardJobs('kong').length)  // jumlah isi cache = jumlah lowongan papan
  assert.ok(cached.every((j) => j.descriptionHtml === undefined && typeof j.descriptionPlain === 'string'))  // cache tak menyimpan HTML besar, hanya teks polos
})

// TES: penyusutan (slim) tidak mengubah hasil normalisasi lowongan.
test('slimAshbyJob: normalizeAshbyJob menghasilkan lowongan yang sama sebelum dan sesudah penyusutan', () => {
  const real = boardJobs('airwallex').find((j) => j.compensation?.summaryComponents?.length)!  // ambil fixture yang punya kompensasi
  assert.ok(real, 'ada fixture berkompensasi')  // pastikan ada
  const raw = { ...real, descriptionHtml: '<h2>About</h2><p>html</p>', isListed: true, team: 'X', shouldDisplayCompensationOnJobPostings: 'True',  // bentuk mentah dengan banyak bidang berat (HTML, tim, alamat, kompensasi)
    address: { postalAddress: { addressRegion: 'R', addressCountry: 'Singapore', addressLocality: 'L' } },
    compensation: { ...real.compensation, compensationTierSummary: 's', compensationTiers: [{ id: 't', components: real.compensation.summaryComponents }] } }
  const slim = slimAshbyJob(raw)  // susutkan
  assert.equal(slim.descriptionHtml, undefined)  // HTML dibuang
  assert.equal(slim.team, undefined)  // bidang tim dibuang
  assert.deepEqual(normalizeAshbyJob(slim, 'airwallex'), normalizeAshbyJob(raw, 'airwallex'))  // normalisasi sebelum dan sesudah penyusutan sama persis
  assert.ok(normalizeAshbyJob(slim, 'airwallex')!.salary_min! > 0, 'gaji nyata terbaca')  // gaji nyata tetap terbaca
  // Tanpa descriptionPlain, HTML tetap dipertahankan sebagai cadangan.
  const htmlOnly = slimAshbyJob({ id: '1', title: 'T', descriptionHtml: '<p>Isi deskripsi</p>' })  // tanpa teks polos, HTML dipertahankan sebagai cadangan
  assert.equal(normalizeAshbyJob(htmlOnly, 'x')!.description, 'Isi deskripsi')  // deskripsi diturunkan dari HTML
})

// TES: lowongan yang ditandai tidak terdaftar (isListed=false) tidak ikut hasil.
test('Ashby: lowongan isListed=false tidak ikut', async () => {
  class Unlisted extends AshbyMCPClient {  // klien lokal yang selalu memberi dua lowongan
    protected async fetch(): Promise<any> {  // override fetch
      return { jobs: [  // dua lowongan Singapore
        { id: 'a', title: 'Software Engineer', location: 'Singapore', isListed: true, jobUrl: 'https://jobs.ashbyhq.com/x/a', applyUrl: 'https://jobs.ashbyhq.com/x/a/application' },
        { id: 'b', title: 'Software Engineer II', location: 'Singapore', isListed: false, jobUrl: 'https://jobs.ashbyhq.com/x/b', applyUrl: 'https://jobs.ashbyhq.com/x/b/application' },
      ] }
    }
  }
  const res = await new Unlisted().searchJobs({ company: 'x', keywords: 'Software Engineer' })  // cari "Software Engineer"
  assert.deepEqual(res.data.jobs.map((j: JobPosting) => j.id), ['a'])  // hanya lowongan 'a' yang tampil
})

// ---- papan yang lambat atau gagal tidak menjatuhkan papan lain ----

// TES: papan 404 atau kehabisan waktu dilaporkan sebagai galat papan itu saja.
test('Ashby searchJobs: papan 404 atau kehabisan waktu dilaporkan sebagai galat papan itu saja', async () => {
  const ash = new FixtureAshby()  // klien palsu
  const nf = await ash.searchJobs({ company: 'tidak-ada', keywords: 'engineer' })  // papan 'tidak-ada'
  assert.equal(nf.success, false)  // gagal
  assert.match(nf.error!, /^ashby\(tidak-ada\): HTTP 404/)  // pesan memuat nama papan dan 404
  const slow = await ash.searchJobs({ company: 'lambat', keywords: 'engineer' })  // papan 'lambat'
  assert.equal(slow.success, false)  // gagal
  assert.match(slow.error!, /^ashby\(lambat\): .*timeout/)  // pesan memuat nama papan dan timeout
})

// TES: satu papan 404 dan satu lambat tidak membuang hasil papan lain.
test('aggregateJobs (Ashby): satu papan 404 dan satu lambat tidak membuang hasil papan lain', async () => {
  const r = await run('software engineer', { companies: { ashby: ['tidak-ada', 'airwallex', 'lambat', 'kong', 'bjakcareer'] } })  // lima papan, dua bermasalah
  assert.ok(r.total >= 15, `hanya ${r.total}`)  // masih banyak hasil
  const per = byBoard(r.jobs)  // hitung per papan
  assert.ok(per.airwallex > 0 && per.kong > 0 && per.bjakcareer > 0, JSON.stringify(per))  // tiga papan sehat tetap muncul
  const errors = r.stats[0].errors  // daftar galat sumber
  assert.equal(errors.length, 2)  // tepat dua galat
  assert.ok(errors.some((e) => /^ashby\(tidak-ada\): HTTP 404/.test(e)))  // galat 404 tercatat
  assert.ok(errors.some((e) => /^ashby\(lambat\): .*timeout/.test(e)))  // galat timeout tercatat
})

// TES: batas waktu sumber melewati papan yang belum mulai; hasil papan yang selesai tetap dipakai.
test('aggregateJobs (Ashby): batas waktu sumber melewati papan yang belum mulai, hasil papan yang selesai tetap dipakai', async () => {
  class Slowish extends FixtureAshby {  // klien yang menunda 30 ms per permintaan agar batas 5 ms terlampaui
    protected async fetch(url: string, options?: { timeoutMs?: number }): Promise<any> {  // override fetch
      await new Promise((r) => setTimeout(r, 30))  // tunggu 30 ms
      return super.fetch(url, options)  // lalu jalankan fetch fixture
    }
  }
  const fake = new Slowish()  // klien lambat
  mcpRegistry.register('ashby', fake)  // daftarkan ke registry
  const boards = ['airwallex', 'kong', 'bjakcareer', 'openai', 'sierra', 'clickhouse', 'deepgram', 'harvey', 'snowflake', 'temporal', 'cognition', 'linear']  // dua belas papan (konkurensi enam per gelombang)
  const r = await run('software engineer', { companies: { ashby: boards }, sourceDeadlineMs: 5 })  // batas waktu sumber hanya 5 ms
  assert.equal(fake.calls.length, 6, 'gelombang pertama (konkurensi 6) jalan, gelombang kedua dilewati')  // gelombang pertama (6 papan) jalan, gelombang kedua dilewati
  assert.equal(r.stats[0].errors.length, 6)  // enam papan dilewati dilaporkan sebagai galat
  assert.ok(r.stats[0].errors.every((e) => /dilewati, batas waktu pemindaian/.test(e)))  // pesan galat memuat alasan batas waktu
  assert.ok(r.total > 0 && Object.keys(byBoard(r.jobs)).length >= 3)  // masih ada hasil dari beberapa papan
  assert.deepEqual(titles(r.jobs).filter((t) => !/software|engineer|developer/i.test(t)), [])  // semua judul hasil tetap cocok kata kunci
})
