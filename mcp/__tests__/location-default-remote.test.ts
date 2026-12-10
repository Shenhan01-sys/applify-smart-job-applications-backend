// FILE TES: mcp/__tests__/location-default-remote.test.ts. Menguji aturan lokasi di mcp/shared/utils.ts (matchesLocation, isRemoteFriendlyLocation,
// splitLocations, DEFAULT_SEARCH_LOCATION) dan efeknya lewat klien Ashby/Greenhouse/Lever/Workable/SmartRecruiters/Dealls serta agregator.
// Jenis: tes unit/integrasi tanpa jaringan; teks lokasi dan fixture berasal dari data nyata. Cara menjalankan: `npx tsx --test mcp/__tests__/location-default-remote.test.ts`.
// Bug yang dicegah: lokasi kosong dulu berarti "Indonesia" saja sehingga hampir semua perusahaan asing hilang; atau sebaliknya lowongan "Remote - US"
// disajikan sebagai cocok untuk pelamar Indonesia. Aturan: kosong = Indonesia ATAU remote yang tidak dibatasi ke negara lain.
import { test, beforeEach } from 'node:test'  // test/beforeEach dari node:test (konsep: lihat aggregation.test.ts)
import assert from 'node:assert/strict'  // assert strict
import { readFileSync } from 'node:fs'  // baca fixture JSON
import { clearBoardCache } from '../shared/board-cache.js'  // pengosong cache papan
import { DEFAULT_SEARCH_LOCATION, isRemoteFriendlyLocation, matchesLocation, splitLocations } from '../shared/utils.js'  // lokasi bawaan, penentu "remote ramah Indonesia", pencocok lokasi, dan pemecah daftar lokasi
import { AshbyMCPClient } from '../ashby/index.js'  // klien Ashby asli (dibungkus fixture di bawah)
import { GreenhouseMCPClient } from '../greenhouse/index.js'  // klien Greenhouse asli (dibungkus fixture)
import { normalizeLeverPosting } from '../lever/index.js'  // normalisasi lowongan Lever
import { normalizeWorkableJob } from '../workable/index.js'  // normalisasi lowongan Workable
import { normalizeSmartRecruitersPosting } from '../smartrecruiters/index.js'  // normalisasi lowongan SmartRecruiters
import { normalizeDeallsJob } from '../dealls/index.js'  // normalisasi lowongan Dealls
import { mcpRegistry } from '../../services/mcp-registry.js'  // registry sumber
import { aggregateJobs } from '../../services/job-aggregation.service.js'  // agregator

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

// Daftar teks lokasi remote yang DIBATASI ke negara/wilayah lain (dilihat di UI production). Semuanya harus ditolak oleh aturan lokasi.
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
// Teks lokasi remote terbatas yang sama dari fixture nyata Datadog, Deepgram, dan OpenAI.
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
// Teks lokasi remote yang tidak dibatasi atau mencakup Indonesia/Asia Pasifik; semuanya harus diterima.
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

// TES: remote tanpa batas negara atau dengan wilayah yang mencakup Indonesia lolos.
test('isRemoteFriendlyLocation: remote tanpa batas negara atau dengan wilayah yang mencakup Indonesia lolos', () => {
  for (const loc of FRIENDLY_REMOTE) assert.equal(isRemoteFriendlyLocation(loc), true, loc)  // tiap teks diterima (pesan = teks, supaya gagalnya mudah dilacak)
})

// TES: remote yang dibatasi ke negara/wilayah lain ditolak (teks dari UI production dan fixture nyata).
test('isRemoteFriendlyLocation: remote yang dibatasi ke negara atau wilayah lain ditolak (teks dari UI production dan fixture nyata)', () => {
  for (const loc of [...RESTRICTED_REMOTE_FROM_PRODUCTION, ...RESTRICTED_REMOTE_FROM_FIXTURES]) {  // gabung dua daftar teks terbatas
    assert.equal(isRemoteFriendlyLocation(loc), false, loc)  // semuanya ditolak
  }
})

// TES: tanpa penanda remote, hybrid, negara tetangga, dan pengecualian ("Not US") ditolak.
test('isRemoteFriendlyLocation: tanpa penanda remote, hybrid, negara tetangga, dan pengecualian ditolak', () => {
  for (const loc of ['', undefined, 'Unknown', 'Jakarta', 'Hybrid', 'Remote - Singapore', 'Remote (Singapore)', 'Singapore', 'Remote - Not US', 'Anywhere except the US', 'Remote - Latin America']) {  // kasus kosong, undefined, kota biasa, hybrid, negara tetangga, pengecualian
    assert.equal(isRemoteFriendlyLocation(loc), false, String(loc))  // semuanya ditolak
  }
})

// ---- matchesLocation ----

// TES: lokasi bawaan menerima Indonesia dan remote yang bisa diambil dari Indonesia, bukan remote khusus negara lain.
test('lokasi bawaan: Indonesia atau remote yang bisa diambil dari Indonesia, bukan remote khusus negara lain', () => {
  assert.equal(DEFAULT_SEARCH_LOCATION, 'Indonesia, Remote')  // nilai bawaan tepat "Indonesia, Remote"
  for (const loc of ['Indonesia', 'Jakarta, Indonesia', 'Yogyakarta', 'ID - Jakarta', 'Indonesia; Malaysia; Philippines; Singapore; Taiwan', 'Remote', ...FRIENDLY_REMOTE]) {  // lokasi Indonesia dan remote ramah harus diterima
    assert.equal(matchesLocation(loc, DEFAULT_SEARCH_LOCATION), true, loc)  // diterima oleh filter bawaan
  }
  for (const loc of [  // daftar lokasi yang harus ditolak: remote terbatas, negara tetangga, AS, kosong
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
    assert.equal(matchesLocation(loc, DEFAULT_SEARCH_LOCATION), false, loc)  // ditolak oleh filter bawaan
  }
})

// TES: kota yang diketik tetap menyaring, "Indonesia" saja tetap tanpa remote, "any"/kosong tanpa filter.
test('kota yang diketik tetap menyaring, "Indonesia" saja tetap tanpa remote, "any" tetap tanpa filter', () => {
  assert.equal(matchesLocation('Jakarta, Indonesia', 'Jakarta'), true)  // kota cocok
  assert.equal(matchesLocation('Bandung', 'Jakarta'), false)  // kota lain ditolak
  assert.equal(matchesLocation('Remote', 'Jakarta'), false)  // remote tidak masuk saat kota diketik
  assert.equal(matchesLocation('APAC - Remote', 'Jakarta'), false)  // remote APAC juga tidak
  assert.equal(matchesLocation('Remote', 'Indonesia'), false)  // "Indonesia" saja tidak meloloskan remote
  assert.equal(matchesLocation('Jakarta, Indonesia', 'Indonesia'), true)  // kota di Indonesia lolos
  for (const loc of ['Remote - US', 'San Francisco', 'Bangkok', '', 'Unknown']) {  // lokasi apa pun
    assert.equal(matchesLocation(loc, ''), true, `any: ${loc}`) // filter kosong = tanpa filter
  }
})

// TES: "Remote" yang diketik berarti remote yang bisa diambil dari Indonesia, bukan teks apa pun yang memuat kata remote.
test('"Remote" yang diketik berarti remote yang bisa diambil dari Indonesia, bukan semua teks yang memuat kata remote', () => {
  for (const loc of FRIENDLY_REMOTE) assert.equal(matchesLocation(loc, 'Remote'), true, loc)  // remote ramah diterima
  for (const loc of [...RESTRICTED_REMOTE_FROM_PRODUCTION, ...RESTRICTED_REMOTE_FROM_FIXTURES]) assert.equal(matchesLocation(loc, 'Remote'), false, loc)  // remote terbatas ditolak
  assert.equal(matchesLocation('Remote - US', 'Jakarta, Remote'), false)  // campuran kota+remote: remote AS ditolak
  assert.equal(matchesLocation('Remote', 'Jakarta, Remote'), true)  // remote terbuka diterima
  assert.equal(matchesLocation('Bandung', 'Jakarta, Remote'), false)  // kota lain ditolak
})

// TES: penghubung "atau"/"dan"/"+" dibaca seperti koma di isian lokasi Pengaturan Agen.
test('penghubung "atau"/"dan" dibaca seperti koma (contoh isian Pengaturan Agen: "Jakarta, Indonesia atau Remote")', () => {
  assert.deepEqual(splitLocations('Jakarta atau Remote'), ['jakarta', 'remote'])  // "atau" memecah dua lokasi
  assert.deepEqual(splitLocations('Indonesia dan remote'), ['indonesia', 'remote'])  // "dan" memecah dua lokasi
  assert.deepEqual(splitLocations('Jakarta, Indonesia atau Remote'), ['jakarta', 'remote'])  // "Indonesia" di kota Jakarta, lalu "atau Remote"
  assert.equal(matchesLocation('APAC - Remote', 'Jakarta, Indonesia atau Remote'), true)  // remote APAC cocok daftar itu
  assert.equal(matchesLocation('Bandung', 'Jakarta, Indonesia atau Remote'), false)  // Bandung tidak cocok
  // nama tempat yang memuat "dan"/"atau" sebagai bagian kata tidak terpecah
  assert.deepEqual(splitLocations('Sidoarjo'), ['sidoarjo'])  // kata "Sidoarjo" memuat "dan"? tidak terpecah
  assert.deepEqual(splitLocations('Jakarta + Bandung'), ['jakarta', 'bandung'])  // tanda + juga pemisah
})

// ---- tujuh sumber: teks lokasi hasil normalisasi tiap sumber diperlakukan sama ----

// TES: lokasi hasil normalisasi 5 sumber (Lever, Workable, SmartRecruiters, Dealls, Ashby) diperlakukan seragam oleh filter bawaan.
test('lokasi hasil normalisasi Lever, Workable, SmartRecruiters, Dealls, dan Ashby: filter bawaan seragam', () => {
  // Pembantu Lever: normalisasi satu lowongan dengan lokasi tertentu, ambil teks lokasinya.
  const lever = (location: string) => normalizeLeverPosting({ id: 'l1', text: 'Engineer', categories: { location }, descriptionPlain: 'x', hostedUrl: 'https://jobs.lever.co/a/l1' }, 'a')!.location
  assert.equal(matchesLocation(lever('Remote - US'), DEFAULT_SEARCH_LOCATION), false)  // Remote - US ditolak
  assert.equal(matchesLocation(lever('Remote'), DEFAULT_SEARCH_LOCATION), true)  // Remote diterima
  assert.equal(matchesLocation(lever('Jakarta, Indonesia'), DEFAULT_SEARCH_LOCATION), true)  // Jakarta diterima
  assert.equal(matchesLocation(lever('London'), DEFAULT_SEARCH_LOCATION), false)  // London ditolak

  // Workable menambahkan ", Remote" bila telecommuting; tanpa lokasi sama sekali hasilnya "Remote".
  // Pembantu Workable: normalisasi dengan parameter tambahan (telecommuting menambah ", Remote").
  const wk = (extra: Record<string, unknown>) => normalizeWorkableJob({ title: 'Engineer', shortcode: 'W1', shortlink: 'https://apply.workable.com/j/W1', description: '<p>x</p>', telecommuting: true, ...extra }, 'a')!.location
  assert.equal(matchesLocation(wk({ city: 'Austin', state: 'TX', country: 'United States' }), DEFAULT_SEARCH_LOCATION), false)  // Austin, AS: ditolak
  assert.equal(matchesLocation(wk({}), DEFAULT_SEARCH_LOCATION), true)  // tanpa lokasi: "Remote" diterima
  assert.equal(matchesLocation(wk({ city: 'Jakarta', country: 'Indonesia' }), DEFAULT_SEARCH_LOCATION), true)  // Jakarta diterima
  assert.equal(matchesLocation(wk({ city: 'Berlin', country: 'Germany', telecommuting: false }), DEFAULT_SEARCH_LOCATION), false)  // Berlin tanpa telecommuting ditolak

  // SmartRecruiters menambahkan ", Remote" bila location.remote.
  // Pembantu SmartRecruiters: normalisasi dengan objek lokasi (remote:true menambah ", Remote").
  const sr = (location: Record<string, unknown>) => normalizeSmartRecruitersPosting({ id: '1', name: 'Engineer', company: { identifier: 'a', name: 'A' }, location }, 'a')!.location
  assert.equal(matchesLocation(sr({ city: 'Chicago', region: 'IL', country: 'United States', remote: true }), DEFAULT_SEARCH_LOCATION), false)  // Chicago remote ditolak
  assert.equal(matchesLocation(sr({ remote: true }), DEFAULT_SEARCH_LOCATION), true)  // remote saja diterima
  assert.equal(matchesLocation(sr({ city: 'Jakarta', country: 'Indonesia', remote: false }), DEFAULT_SEARCH_LOCATION), true)  // Jakarta diterima

  // Dealls selalu memuat kota dan negara Indonesia, atau "Indonesia" bila kosong.
  // Pembantu Dealls: selalu memuat kota dan negara Indonesia, atau "Indonesia" bila kosong.
  const dl = (city: string, country: string, workplaceType: string) =>
    normalizeDeallsJob({ id: '1', slug: 's', role: 'Engineer', status: 'active', workplaceType, city: { name: city }, country: { name: country }, company: { name: 'PT', slug: 'pt' } })!.location
  assert.equal(matchesLocation(dl('Sleman', 'Indonesia', 'remote'), DEFAULT_SEARCH_LOCATION), true)  // Sleman diterima
  assert.equal(matchesLocation(dl('', '', ''), DEFAULT_SEARCH_LOCATION), true)  // kosong jadi "Indonesia": diterima
})

// ---- Ashby: fixture nyata, lewat aggregateJobs ----

// Daftar papan Ashby fixture dan pembaca fixture umum.
const ASHBY_BOARDS = ['bjakcareer', 'openai', 'airwallex', 'sierra', 'clickhouse', 'kong', 'deepgram']
const fixture = (rel: string): any => JSON.parse(readFileSync(new URL(`./fixtures/${rel}`, import.meta.url), 'utf8'))

// Klien Ashby palsu: membaca fixture dari disk, bukan jaringan.
class FixtureAshby extends AshbyMCPClient {
  protected async fetch(url: string): Promise<any> {
    const m = url.match(/\/job-board\/([^?]+)\?/)  // ambil slug papan dari URL
    if (!m) throw new Error('HTTP 404: bukan URL papan')  // bukan URL papan: 404
    return { apiVersion: '1', jobs: fixture(`ashby/${decodeURIComponent(m[1])}-jobs.json`).jobs }  // kembalikan lowongan fixture papan itu
  }
}
// Klien Greenhouse palsu: daftar papan dari fixture; detail per lowongan selalu 404.
class FixtureGreenhouse extends GreenhouseMCPClient {
  protected async fetch(url: string): Promise<any> {
    const m = url.match(/\/boards\/([^/]+)\/jobs(?:\/(\d+))?(\?.*)?$/)  // pola URL papan
    if (!m) throw new Error('HTTP 404: bukan URL papan')  // bukan URL papan: 404
    const [, board, id] = m
    if (id) throw new Error('HTTP 404: detail tidak ada di fixture')  // detail tak ada di fixture
    const jobs = fixture(`greenhouse/${board}-jobs.json`).jobs  // daftar lowongan papan
    return { jobs, meta: { total: jobs.length } }  // bentuk balasan Greenhouse
  }
}

// Sebelum tiap tes: kosongkan cache dan pasang kedua klien palsu.
beforeEach(() => {
  clearBoardCache()
  mcpRegistry.register('ashby', new FixtureAshby())
  mcpRegistry.register('greenhouse', new FixtureGreenhouse())
})

// Pembantu: jalankan agregasi Ashby (lokasi bisa dikosongkan atau diberi nilai).
const ashby = (keywords: string, location?: string) =>
  aggregateJobs({ keywords, location, platforms: ['ashby'], companies: { ashby: ASHBY_BOARDS }, limitPerSource: 100 })
// Pembantu: jalankan agregasi Greenhouse untuk empat papan.
const greenhouse = (keywords: string, location?: string) =>
  aggregateJobs({ keywords, location, platforms: ['greenhouse'], companies: { greenhouse: ['acommerce', 'binance', 'xendit', 'datadog'] }, limitPerSource: 100 })
// Pembantu: daftar papan unik dari hasil, diurutkan.
const boards = (jobs: Array<{ board?: string }>) => [...new Set(jobs.map((j) => j.board))].sort()

// TES: Ashby tanpa lokasi: Indonesia + remote yang bisa diambil dari Indonesia, dari lebih dari satu perusahaan.
test('Ashby, lokasi kosong: Indonesia dan remote yang bisa diambil dari Indonesia, dari lebih dari satu perusahaan', async () => {
  const res = await ashby('engineer')  // cari "engineer" tanpa lokasi
  assert.equal(res.query.location, DEFAULT_SEARCH_LOCATION, 'UI dan log bisa menampilkan lokasi yang sebenarnya dipakai')  // lokasi yang dipakai tercatat sebagai bawaan (UI/log menampilkannya)
  assert.deepEqual(boards(res.jobs), ['bjakcareer', 'deepgram'])  // papan yang muncul: bjakcareer dan deepgram
  assert.ok(res.jobs.some((j) => j.board === 'bjakcareer' && j.location === 'Indonesia'))  // ada lowongan Indonesia dari bjakcareer
  assert.ok(res.jobs.some((j) => j.board === 'deepgram' && j.location === 'APAC - Remote'), 'remote APAC Deepgram tampil')  // ada remote APAC dari Deepgram
  for (const j of res.jobs) assert.equal(matchesLocation(j.location, DEFAULT_SEARCH_LOCATION), true, `${j.board}: ${j.location}`)  // semua hasil lolos filter lokasi bawaan
  // Tidak satu pun remote khusus negara lain: OpenAI "Delhi, India, Mumbai, India, Bangalore - Remote", Deepgram "USA - Remote".
  assert.ok(!res.jobs.some((j) => j.board === 'openai'), 'OpenAI tidak punya lowongan Indonesia atau remote terbuka di fixture')  // OpenAI tidak punya lowongan terbuka untuk Indonesia
  assert.ok(!res.jobs.some((j) => /USA - Remote|Bangalore - Remote/.test(j.location)))  // tak ada remote khusus negara lain di hasil
})

// TES: lokasi kosong tidak sama dengan "Indonesia" saja (remote APAC ikut); "any" mengembalikan semua papan.
test('Ashby: lokasi kosong tidak lagi sama dengan "Indonesia" saja (remote APAC ikut), "any" tetap mengembalikan semua papan', async () => {
  const bawaan = await ashby('engineer')  // lokasi kosong
  const indonesiaSaja = await ashby('engineer', 'Indonesia')  // "Indonesia" saja
  assert.ok(bawaan.total > indonesiaSaja.total, `${bawaan.total} vs ${indonesiaSaja.total}`)  // bawaan lebih banyak
  assert.deepEqual(boards(indonesiaSaja.jobs), ['bjakcareer'])  // "Indonesia" saja hanya bjakcareer
  const any = await ashby('engineer', 'any')  // "any" tanpa filter
  assert.equal(any.query.location, 'any')  // lokasi 'any' tercatat
  assert.ok(boards(any.jobs).length >= 5, boards(any.jobs).join(','))  // banyak papan muncul
  assert.ok(any.jobs.some((j) => j.board === 'openai'))  // OpenAI muncul
})

// TES: "software engineer" tanpa lokasi jujur apa adanya: Airwallex dan Kong tak punya lowongan Indonesia/remote terbuka.
test('Ashby: "software engineer" dengan lokasi kosong jujur apa adanya (Airwallex dan Kong tidak punya lowongan Indonesia atau remote terbuka)', async () => {
  const bawaan = await ashby('software engineer')  // cari tanpa lokasi
  assert.deepEqual(boards(bawaan.jobs), ['bjakcareer'])  // hanya bjakcareer
  assert.equal(bawaan.total, 7)  // tepat tujuh hasil
  // Di lokasi mana pun mereka punya puluhan lowongan; bawaan tidak membuangnya diam-diam, hanya menyaring menurut lokasi yang disebut UI.
  const any = await ashby('software engineer', 'any')  // dengan "any" Airwallex dan Kong muncul (bukti ada, hanya disaring lokasi)
  assert.ok(boards(any.jobs).includes('airwallex') && boards(any.jobs).includes('kong'))  // kedua papan ada
})

// TES: kota yang diketik tetap menyaring, dan "Remote" yang diketik hanya meloloskan remote terbuka.
test('Ashby: kota yang diketik tetap menyaring, dan "Remote" yang diketik hanya meloloskan remote terbuka', async () => {
  const jakarta = await ashby('engineer', 'Jakarta')  // lokasi Jakarta
  assert.ok(jakarta.jobs.every((j) => /jakarta/i.test(j.location)), jakarta.jobs.map((j) => j.location).join(' | '))  // semua hasil berlokasi Jakarta
  const remote = await ashby('engineer', 'Remote')  // lokasi Remote
  assert.deepEqual(remote.jobs.map((j) => `${j.board}: ${j.location}`), ['deepgram: APAC - Remote'])  // hanya remote APAC Deepgram
  const ai = await ashby('AI engineer', 'Remote')  // "AI engineer" remote
  assert.equal(ai.total, 0, 'semua remote "AI engineer" di fixture dibatasi ke negara lain')  // nol hasil (semua dibatasi ke negara lain)
})

// ---- Greenhouse: fixture nyata ----

// TES: Greenhouse tanpa lokasi: lowongan Indonesia tampil, remote khusus negara lain (Datadog) tidak.
test('Greenhouse, lokasi kosong: lowongan Indonesia tampil, remote khusus negara lain (Datadog) tidak', async () => {
  const res = await greenhouse('')  // tanpa kata kunci dan lokasi
  assert.ok(boards(res.jobs).includes('acommerce') && boards(res.jobs).includes('binance'), boards(res.jobs).join(','))  // aCommerce dan Binance muncul
  assert.ok(res.jobs.some((j) => j.board === 'acommerce' && /Jakarta, Indonesia/.test(j.location)))  // aCommerce di Jakarta
  assert.ok(res.jobs.some((j) => j.board === 'binance' && /Indonesia/.test(j.location)))  // Binance di Indonesia
  for (const j of res.jobs) assert.equal(matchesLocation(j.location, DEFAULT_SEARCH_LOCATION), true, `${j.board}: ${j.location}`)  // semua hasil lolos filter bawaan
  assert.ok(!res.jobs.some((j) => j.board === 'datadog'), 'Datadog: semua lowongan remote dibatasi ke AS atau Eropa')  // Datadog tidak muncul
  assert.equal(res.query.location, DEFAULT_SEARCH_LOCATION)  // lokasi bawaan tercatat
})

// TES: "any" tetap membawa Datadog; kota yang diketik tetap menyaring.
test('Greenhouse: "any" tetap membawa Datadog, kota yang diketik tetap menyaring', async () => {
  const any = await greenhouse('', 'any')  // lokasi "any"
  assert.ok(boards(any.jobs).includes('datadog'))  // Datadog muncul
  const jakarta = await greenhouse('', 'Jakarta')  // lokasi Jakarta
  assert.ok(jakarta.total > 0 && jakarta.jobs.every((j) => /jakarta/i.test(j.location)), jakarta.jobs.map((j) => j.location).join(' | '))  // ada hasil dan semuanya Jakarta
})
