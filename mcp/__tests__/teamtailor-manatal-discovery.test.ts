// FILE TES: mcp/__tests__/teamtailor-manatal-discovery.test.ts. Menguji dua sumber lowongan ATS: mcp/teamtailor/index.ts dan mcp/manatal/index.ts (normalisasi, URL aman, lokasi, paginasi),
// plus registrasi di mcp-registry dan agregasi di job-aggregation.service.ts. Jenis: tes integrasi tanpa jaringan; fixture JSON/HTML adalah respons NYATA 3 Des 2026 (fixtures/teamtailor, fixtures/manatal).
// Cara menjalankan: `npx tsx --test mcp/__tests__/teamtailor-manatal-discovery.test.ts`. Konsep: subclass menimpa metode fetch (mock lewat pewarisan), padanan Laravel: Http::fake([...]) dengan respons rekaman.
import { test, beforeEach, after } from 'node:test'  // test/beforeEach/after: kasus uji, hook sebelum tiap kasus, hook setelah semua kasus (node:test)
import assert from 'node:assert/strict'  // assert strict
import { readFileSync } from 'node:fs'  // baca fixture dari disk
import { clearBoardCache } from '../shared/board-cache.js'  // pengosong cache papan agar tiap tes mulai bersih
import {  // impor dari klien Teamtailor: klien, normalizer, pembentuk URL, nama negara, teks lokasi
  TeamtailorMCPClient,
  normalizeTeamtailorJob,
  teamtailorApplyUrl,
  teamtailorCountryName,
  teamtailorJobUrl,
  teamtailorLocationText,
} from '../teamtailor/index.js'
import {  // impor dari klien Manatal: batas halaman, klien, pembentuk URL, teks lokasi, normalizer
  MANATAL_MAX_PAGES,
  ManatalMCPClient,
  manatalApplyUrl,
  manatalJobUrl,
  manatalLocationText,
  normalizeManatalJob,
} from '../manatal/index.js'
import { mcpRegistry } from '../../services/mcp-registry.js'  // registry sumber, untuk dicek dan sementara diganti
import { aggregateJobs } from '../../services/job-aggregation.service.js'  // agregator pencarian lintas sumber

/**
 * REQ-059: sumber lowongan Teamtailor dan Manatal. Fixture di ./fixtures/teamtailor dan ./fixtures/manatal adalah respons NYATA
 * (GET 3 Des 2026; URL sumber dan keterangan pemangkasan ada di kunci _source, _captured, _trimmed tiap berkas):
 *   - https://sdg.teamtailor.com/jobs.json, https://bobobox.teamtailor.com/jobs.json
 *   - https://api.manatal.com/open/v3/career-page/{mamikos,merdekacoppergold}/jobs/, .../mamikos/, .../mamikos/jobs/277155/application-form/
 *   - halaman lowongan dan formulir: sdg.teamtailor.com/jobs/8819526-head-of-ai-hub(/applications/new), www.careers-page.com/mamikos/job/5WW994R(/apply)
 * Tes ini tidak memakai jaringan. Pemanggilan langsung ke klien memakai location '' (tanpa filter): aggregateJobs yang mengubah 'any' menjadi kosong.
 */

const TT = new URL('./fixtures/teamtailor/', import.meta.url)  // folder fixture Teamtailor (URL relatif terhadap file ini)
const MN = new URL('./fixtures/manatal/', import.meta.url)  // folder fixture Manatal
const json = (dir: URL, name: string): any => JSON.parse(readFileSync(new URL(name, dir), 'utf8'))  // pembaca fixture JSON
const text = (dir: URL, name: string): string => readFileSync(new URL(name, dir), 'utf8')  // pembaca fixture teks/HTML
const ttFeed = (slug: string): any => json(TT, `${slug}.jobs.json`)  // feed Teamtailor per slug papan
const mnFeed = (slug: string): any => json(MN, `${slug}.jobs.json`)  // feed Manatal per slug papan
const ttItem = (slug: string, id: string): any => ttFeed(slug).items.find((i: any) => i.url.includes(`/jobs/${id}-`))  // cari satu item Teamtailor berdasarkan id di URL
const mnItem = (slug: string, hash: string): any => mnFeed(slug).results.find((j: any) => j.hash === hash)  // cari satu lowongan Manatal berdasarkan hash

// Klien Teamtailor palsu: fetch membaca fixture (bukan jaringan) dan mencatat URL yang diminta; slug yang tidak ada di fixture menjadi HTTP 404.
class FixtureTeamtailor extends TeamtailorMCPClient {
  calls: string[] = []  // rekaman URL yang diminta
  protected async fetch(url: string): Promise<any> {  // menimpa fetch asli
    this.calls.push(url)
    const m = url.match(/^https:\/\/([a-z0-9-]+)\.teamtailor\.com\/jobs\.json$/)  // hanya URL feed yang sah yang dilayani
    if (!m) throw new Error('HTTP 404: bukan URL feed')  // selain itu: 404
    try {
      return ttFeed(m[1])  // kembalikan feed fixture
    } catch {
      throw new Error(`HTTP 404: ${m[1]} tidak ada di fixture`)  // papan tak ada di fixture: 404
    }
  }
}

// Klien Manatal palsu: melayani halaman karier organisasi dan daftar lowongan dari fixture; halaman tambahan dan kegagalan halaman bisa diatur.
class FixtureManatal extends ManatalMCPClient {
  calls: string[] = []  // rekaman URL yang diminta
  /** Halaman tambahan (nyata dipakai ulang dari papan lain) untuk menguji penelusuran halaman; kunci = nomor halaman. */
  pages: Record<number, any> = {}  // halaman tambahan buatan tes
  failPage: number | null = null  // nomor halaman yang dipaksa gagal
  protected async fetch(url: string): Promise<any> {
    this.calls.push(url)  // catat URL
    const org = url.match(/^https:\/\/api\.manatal\.com\/open\/v3\/career-page\/([^/]+)\/$/)  // URL halaman karier organisasi
    if (org) {
      if (org[1] !== 'mamikos') throw new Error('HTTP 404')  // hanya organisasi mamikos yang ada
      return json(MN, 'mamikos.career-page.json')  // file karier mamikos
    }
    const list = url.match(/^https:\/\/api\.manatal\.com\/open\/v3\/career-page\/([^/]+)\/jobs\/\?page_size=(\d+)&page=(\d+)$/)  // URL daftar lowongan dengan page_size dan page
    if (!list) throw new Error('HTTP 404: bukan URL daftar')  // selain itu: 404
    const [, slug, , page] = list
    if (this.failPage === Number(page)) throw new Error('HTTP 500: galat sementara')  // paksa galat 500 pada halaman tertentu
    if (this.pages[Number(page)]) return this.pages[Number(page)]  // halaman buatan tes didahulukan
    try {
      const feed = mnFeed(slug)
      // Fixture hanya menyimpan halaman 1; halaman sesudahnya kosong dan tanpa `next` seperti halaman terakhir yang sebenarnya.
      return Number(page) === 1 ? feed : { ...feed, next: null, results: [] }  // halaman 1 dari fixture; sesudahnya kosong tanpa next
    } catch {
      throw new Error(`HTTP 404: ${slug} tidak ada di fixture`)
    }
  }
}

// Bersihkan cache papan sebelum tiap tes agar tes tidak saling memengaruhi.
beforeEach(() => clearBoardCache())

const originalTeamtailor = mcpRegistry.get('teamtailor')  // simpan klien asli di registry
const originalManatal = mcpRegistry.get('manatal')  // simpan klien Manatal asli
after(() => {  // setelah semua tes selesai
  if (originalTeamtailor) mcpRegistry.register('teamtailor', originalTeamtailor)  // pulihkan klien Teamtailor asli (tes agregasi menggantinya dengan palsu)
  if (originalManatal) mcpRegistry.register('manatal', originalManatal)  // pulihkan klien Manatal asli
})

// ---------------------------------------------------------------- fixture

// Kasus: setiap berkas feed fixture mencatat URL sumber nyata dan tanggal pengambilan (bukti data bukan karangan).
test('fixture REQ-059: tiap berkas feed mencatat URL sumber nyata dan tanggal pengambilan', () => {
  for (const slug of ['sdg', 'bobobox']) {
    const f = ttFeed(slug)  // feed Teamtailor
    assert.equal(f._source, `https://${slug}.teamtailor.com/jobs.json`)  // URL sumber sesuai
    assert.equal(f._captured, '2026-12-03')  // tanggal ambil
    assert.equal(f.version, 'https://jsonfeed.org/version/1.1')  // format JSON Feed 1.1
    assert.equal(f.items.length, 5)  // 5 lowongan tersimpan
  }
  for (const slug of ['mamikos', 'merdekacoppergold']) {
    const f = mnFeed(slug)  // feed Manatal
    assert.equal(f._source, `https://api.manatal.com/open/v3/career-page/${slug}/jobs/`)  // URL sumber sesuai
    assert.equal(f._captured, '2026-12-03')  // tanggal ambil
    assert.ok(f.count > f.results.length, 'count asli lebih besar dari lowongan yang disimpan')  // count asli lebih besar daripada yang disimpan
  }
})

// ---------------------------------------------------------------- Teamtailor

// Kasus: teamtailorJobUrl hanya menerima https, host tepat papan, dan bentuk /jobs/id; selain itu null (mencegah URL jahat masuk ke DB).
test('Teamtailor: URL lowongan hanya diikuti bila https, tepat di host papan, dan berbentuk /jobs/{id}', () => {
  assert.equal(  // URL sah dipertahankan
    teamtailorJobUrl('sdg', 'https://sdg.teamtailor.com/jobs/8791378-senior-frontend-developer'),
    'https://sdg.teamtailor.com/jobs/8791378-senior-frontend-developer',
  )
  assert.equal(teamtailorJobUrl('sdg', 'https://sdg.teamtailor.com/jobs/8791378-x/?utm=1'), 'https://sdg.teamtailor.com/jobs/8791378-x')  // query string dan garis miring akhir dibuang
  assert.equal(teamtailorJobUrl('sdg', 'https://sdg.teamtailor.com/jobs/8791378'), 'https://sdg.teamtailor.com/jobs/8791378')  // URL tanpa slug judul tetap sah
  for (const bad of [  // daftar URL yang HARUS ditolak: http, host lain, subdomain palsu, port, kredensial, id bukan angka, javascript:, kosong, bukan string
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
    assert.equal(teamtailorJobUrl('sdg', bad), null, String(bad))  // semua menghasilkan null
  }
  assert.equal(teamtailorJobUrl('bad slug!', 'https://sdg.teamtailor.com/jobs/8791378-x'), null)  // slug papan tidak sah: null
})

// Kasus: alamat formulir buatan adapter sama dengan atribut job-application-url-value pada halaman lowongan asli.
test('Teamtailor: alamat formulir = atribut job-application-url-value pada halaman lowongan asli', () => {
  const main = text(TT, 'sdg-8819526.job-main-tag.html')  // baca halaman asli dari fixture
  const real = /job-application-url-value="([^"]+)"/.exec(main)?.[1]  // ambil alamat formulir asli dengan regex
  assert.equal(real, 'https://sdg.teamtailor.com/jobs/8819526-head-of-ai-hub/applications/new')  // alamat asli yang diharapkan
  const item = ttItem('sdg', '8819526')  // item feed untuk id yang sama
  assert.equal(teamtailorApplyUrl(item.url), real)  // pembentuk alamat adapter menghasilkan alamat yang sama
  assert.equal(normalizeTeamtailorJob(item, 'sdg')!.apply_url, real)  // normalizer juga mengisi apply_url sama
})

// Kasus: lokasi menulis nama negara (ID menjadi Indonesia); banyak tempat dipisah ' | '; penanda Remote tidak ganda.
test('Teamtailor: lokasi menulis nama negara (ID -> Indonesia), banyak tempat dipisah |, penanda Remote tidak ganda', () => {
  assert.equal(teamtailorCountryName('ID'), 'Indonesia')  // kode ISO huruf besar
  assert.equal(teamtailorCountryName('id'), 'Indonesia')  // huruf kecil juga
  assert.equal(teamtailorCountryName('CY'), 'Cyprus')  // negara lain
  assert.equal(teamtailorCountryName('Atlantis'), 'Atlantis')  // kode tak dikenal dipertahankan
  assert.equal(teamtailorCountryName(null), '')  // null: kosong

  const loc = (slug: string, id: string) => teamtailorLocationText(ttItem(slug, id)._jobposting)  // pembantu: teks lokasi dari satu lowongan fixture
  assert.equal(loc('sdg', '8819526'), 'Paphos, Cyprus (Remote)') // TELECOMMUTE, kota Paphos
  assert.equal(loc('sdg', '8814528'), 'Remote, Serbia') // TELECOMMUTE dan kota bernama "Remote": tidak ditulis dua kali
  assert.equal(loc('sdg', '8813308'), 'Remote, Poland') // tanpa TELECOMMUTE, tetapi kotanya "Remote"
  assert.equal(loc('bobobox', '8502177'), 'Cipanas, West Java, Indonesia')  // lokasi biasa
  assert.equal(loc('bobobox', '8766794'), 'Unknown') // alamat tanpa kota dan negara di feed asli
  const multi = loc('bobobox', '8053017')  // lowongan dengan beberapa lokasi
  assert.ok(multi.split(' | ').length >= 2 && multi.split(' | ').length <= 6, multi)  // 2 sampai 6 lokasi dipisah ' | '
  assert.ok(multi.split(' | ').every((p) => /Indonesia$/.test(p)), multi)  // semuanya berakhir Indonesia
  assert.equal(teamtailorLocationText({ jobLocationType: 'TELECOMMUTE', jobLocation: [] }), 'Remote')  // hanya TELECOMMUTE tanpa lokasi: Remote
  assert.equal(teamtailorLocationText({}), 'Unknown')  // objek kosong: Unknown
})

// Kasus: normalisasi Teamtailor membawa deskripsi penuh (HTML dibuang), tipe kerja, tanggal, URL formulir, dan menolak data tidak sah.
test('Teamtailor: normalisasi membawa deskripsi penuh, tipe kerja, tanggal, dan URL formulir', () => {
  const fe = normalizeTeamtailorJob(ttItem('sdg', '8791378'), 'sdg', 'Social Discovery Group')!  // lowongan fullTime remote dengan nama perusahaan
  assert.equal(fe.id, '8791378')  // id dari URL
  assert.equal(fe.title, 'Senior Frontend Developer')  // judul
  assert.equal(fe.company, 'Social Discovery Group')  // nama perusahaan yang diberikan
  assert.equal(fe.url, 'https://sdg.teamtailor.com/jobs/8791378-senior-frontend-developer')  // URL lowongan
  assert.equal(fe.apply_url, 'https://sdg.teamtailor.com/jobs/8791378-senior-frontend-developer/applications/new')  // URL formulir
  assert.equal(fe.platform, 'teamtailor')  // nama platform
  assert.equal(fe.board, 'sdg')  // papan asal
  assert.equal(fe.job_type, 'full-time')  // tipe kerja
  assert.equal(fe.work_type, 'remote')  // tipe tempat kerja
  assert.equal(fe.work_type_known, true)  // tipe tempat kerja diketahui dari data
  assert.ok(fe.posted_at && !Number.isNaN(Date.parse(fe.posted_at)))  // tanggal tayang valid
  assert.ok(fe.description.length > 200, 'deskripsi dari content_html, tanpa tahap detail')  // deskripsi dari content_html (tanpa tahap detail)
  assert.doesNotMatch(fe.description, /<[a-z][^>]*>/i, 'HTML dibuang')  // tag HTML dibuang

  const intern = normalizeTeamtailorJob(ttItem('bobobox', '8475609'), 'bobobox')!  // lowongan magang Bobobox
  assert.equal(intern.job_type, 'internship')  // tipe magang
  assert.equal(intern.company, 'Bobobox')  // nama perusahaan diturunkan dari slug
  assert.equal(intern.work_type_known, false, 'Bobobox tidak menyebut tipe kerja: bawaan on-site hanya tebakan')  // tipe kerja tidak disebut: bawaan on-site hanya tebakan
  const contractor = normalizeTeamtailorJob(ttItem('bobobox', '8053017'), 'bobobox')!
  assert.equal(contractor.job_type, 'contract')  // tipe kontrak

  assert.equal(normalizeTeamtailorJob({ title: 'X', url: 'https://evil.example/jobs/1-x' }, 'sdg'), null)  // URL host lain: ditolak
  assert.equal(normalizeTeamtailorJob({ url: 'https://sdg.teamtailor.com/jobs/1-x' }, 'sdg'), null)  // tanpa judul: ditolak
  assert.equal(normalizeTeamtailorJob(null, 'sdg'), null)  // null: ditolak
})

// Kasus: papan Bobobox (Indonesia) lolos filter lokasi bawaan; SDG (remote terikat negara lain) tidak, kecuali tanpa filter lokasi.
test('Teamtailor: bobobox (Indonesia) lolos filter lokasi bawaan; sdg (remote terikat negara) tidak, kecuali tanpa filter lokasi', async () => {
  const client = new FixtureTeamtailor()  // klien palsu
  const bobo = await client.searchJobs({ company: 'bobobox', location: 'Indonesia, Remote' })  // cari dengan lokasi bawaan
  assert.equal(bobo.success, true)  // sukses
  // 4 dari 5 lowongan fixture berlokasi Indonesia; satu tanpa lokasi ("Unknown") tersaring.
  assert.equal(bobo.data.total, 4)  // 4 dari 5 berlokasi Indonesia
  assert.equal(bobo.data.totalOnBoard, 5)  // total di papan 5
  assert.ok(bobo.data.jobs.every((j: any) => /Indonesia/.test(j.location)))  // semua hasil berlokasi Indonesia

  const sdg = await client.searchJobs({ company: 'sdg', location: 'Indonesia, Remote' })  // papan SDG dengan lokasi bawaan
  assert.equal(sdg.data.total, 0, 'remote yang terikat Siprus, Serbia, atau Polandia tidak disajikan sebagai cocok untuk Indonesia')  // 0: remote terikat negara lain tidak dianggap cocok
  assert.equal(sdg.data.droppedByLocation, 5, 'REQ-071: kelima lowongan dilaporkan sebagai cocok kata kunci tetapi di luar lokasi')  // kelima lowongan dilaporkan sebagai terbuang oleh lokasi
  assert.equal(bobo.data.droppedByLocation, 1, 'lowongan tanpa lokasi (Unknown) ikut dilaporkan')  // lowongan tanpa lokasi juga dilaporkan terbuang
  const sdgAny = await client.searchJobs({ company: 'sdg', location: '' })  // tanpa filter lokasi
  assert.equal(sdgAny.data.total, 5)  // semua 5 lolos
})

// Kasus: kata kunci mengikuti judul; papan diunduh sekali berkat cache.
test('Teamtailor: kata kunci mengikuti judul (mode bawaan) dan satu permintaan per papan berkat cache', async () => {
  const client = new FixtureTeamtailor()  // klien palsu
  const hit = await client.searchJobs({ company: 'sdg', keywords: 'Frontend Developer', location: '' })  // cari 'Frontend Developer'
  assert.deepEqual(hit.data.jobs.map((j: any) => j.title), ['Senior Frontend Developer'])  // hanya satu judul cocok
  const miss = await client.searchJobs({ company: 'sdg', keywords: 'Barista', location: '' })  // cari 'Barista'
  assert.equal(miss.data.total, 0)  // tidak ada yang cocok
  assert.equal(client.calls.length, 1, 'feed papan diunduh sekali')  // feed hanya diminta sekali (cache)
})

// Kasus: galat papan dilaporkan sebagai galat papan itu (bukan dilempar): papan tak ada, tanpa slug, slug jahat, bukan JSON Feed, domain kustom; papan kosong bukan galat.
test('Teamtailor: galat papan dilaporkan sebagai galat papan itu, bukan dilempar', async () => {
  const client = new FixtureTeamtailor()  // klien palsu
  const missing = await client.searchJobs({ company: 'tidak-ada', location: '' })  // papan tidak ada di fixture
  assert.equal(missing.success, false)  // gagal
  assert.match(missing.error!, /^teamtailor\(tidak-ada\): HTTP 404/)  // pesan berawalan teamtailor(slug) dan HTTP 404

  assert.equal((await client.searchJobs({ location: '' })).success, false)  // tanpa slug papan: gagal
  assert.match((await client.searchJobs({ company: 'a.evil.example/x' })).error!, /slug papan tidak sah/)  // slug jahat ditolak

  class NotFeed extends TeamtailorMCPClient {  // klien yang menjawab HTML, bukan JSON Feed
    protected async fetch(): Promise<any> {
      return { html: '<html>' }
    }
  }
  const notFeed = await new NotFeed().searchJobs({ company: 'sdg' })  // jalankan pencarian
  assert.equal(notFeed.success, false)  // gagal
  assert.match(notFeed.error!, /bukan JSON Feed/)  // pesan bukan JSON Feed

  class CustomDomain extends TeamtailorMCPClient {  // klien yang menjawab item dengan domain kustom perusahaan
    protected async fetch(): Promise<any> {
      return { title: 'X', items: [{ title: 'Engineer', url: 'https://karir.contoh.example/jobs/1-engineer', _jobposting: {} }] }
    }
  }
  const custom = await new CustomDomain().searchJobs({ company: 'sdg' })  // jalankan pencarian
  assert.equal(custom.success, false)  // gagal
  assert.match(custom.error!, /domain kustom/)  // pesan menyebut domain kustom

  class Empty extends TeamtailorMCPClient {  // klien yang menjawab papan kosong
    protected async fetch(): Promise<any> {
      return { title: 'X', items: [] }
    }
  }
  const empty = await new Empty().searchJobs({ company: 'sdg' })  // jalankan pencarian
  assert.deepEqual([empty.success, empty.data.total], [true, 0], 'papan kosong bukan galat')  // papan kosong: sukses dengan total 0
})

// Kasus: getJobDetails mencari id di feed papan; id tak ada atau papan tak disebut menghasilkan gagal.
test('Teamtailor: getJobDetails mencari id di feed papan', async () => {
  const client = new FixtureTeamtailor()  // klien palsu
  const ok = await client.getJobDetails('8627200', 'bobobox')  // id lowongan yang ada
  assert.equal(ok.success, true)  // sukses
  assert.equal(ok.data.title, 'Engineering Staff - Bobocabin Kawah Ijen, Banyuwangi')  // judul
  assert.equal(ok.data.apply_url, 'https://bobobox.teamtailor.com/jobs/8627200-engineering-staff-bobocabin-kawah-ijen-banyuwangi/applications/new')  // URL formulir
  assert.equal((await client.getJobDetails('1', 'bobobox')).success, false)  // id tak ada: gagal
  assert.equal((await client.getJobDetails('1')).success, false)  // tanpa papan: gagal
})

// ---------------------------------------------------------------- Manatal

// Kasus: alamat lowongan dan formulir Manatal dibentuk adapter; hash dan slug divalidasi (path traversal dan nilai aneh ditolak).
test('Manatal: alamat lowongan dan formulir; hash dan slug divalidasi', () => {
  assert.equal(manatalJobUrl('mamikos', '5WW994R'), 'https://www.careers-page.com/mamikos/job/5WW994R')  // URL lowongan biasa
  assert.equal(manatalJobUrl('pt-diksha-teknologi-indonesia', 'QX654XYR'), 'https://www.careers-page.com/pt-diksha-teknologi-indonesia/job/QX654XYR')  // slug dengan tanda hubung
  assert.equal(manatalApplyUrl('https://www.careers-page.com/mamikos/job/5WW994R'), 'https://www.careers-page.com/mamikos/job/5WW994R/apply')  // URL formulir = URL lowongan + /apply
  for (const [slug, hash] of [  // pasangan slug dan hash yang HARUS ditolak
    ['mamikos', '../../etc'],
    ['mamikos', ''],
    ['mamikos', 'ab'],
    ['mamikos', undefined],
    ['mamikos', 277155],
    ['ma mikos', '5WW994R'],
    ['mamikos/../x', '5WW994R'],
    ['', '5WW994R'],
  ] as Array<[string, unknown]>) {
    assert.equal(manatalJobUrl(slug, hash), null, `${slug}|${String(hash)}`)  // semuanya null
  }
})

// Kasus: tautan Apply di halaman lowongan asli sama dengan alamat formulir yang dibentuk adapter.
test('Manatal: tautan Apply di halaman lowongan asli = alamat formulir yang dibentuk adapter', () => {
  const page = text(MN, 'mamikos-5WW994R.job-page.html')  // halaman lowongan asli dari fixture
  const hrefs = [...page.matchAll(/<a href="([^"]*\/apply)"/g)].map((m) => m[1])  // semua href berakhiran /apply
  assert.deepEqual([...new Set(hrefs)], ['/mamikos/job/5WW994R/apply'])  // hanya satu tautan unik
  assert.match(page, /Apply for Position/)  // teks tombol asli
  const job = normalizeManatalJob(mnItem('mamikos', '5WW994R'), 'mamikos', 'Mamikos')!  // normalisasi lowongan Mamikos
  assert.equal(new URL(job.apply_url!).pathname, hrefs[0])  // path apply_url sama dengan href asli
  assert.equal(new URL(job.apply_url!).origin, 'https://www.careers-page.com')  // host apply_url careers-page.com
})

// Kasus: lokasi dari location_display; remote ditandai; tanpa lokasi menjadi Unknown.
test('Manatal: lokasi dari location_display, remote ditandai, tanpa lokasi = Unknown', () => {
  const loc = (slug: string, hash: string) => manatalLocationText(mnItem(slug, hash))  // pembantu: teks lokasi satu lowongan
  assert.equal(loc('mamikos', 'X996893'), 'Jakarta, Jakarta, Indonesia')  // lokasi biasa
  assert.equal(loc('mamikos', '5WWW645'), 'Yogyakarta, Jogja, Indonesia') // is_remote false
  assert.equal(loc('mamikos', '5WW994R'), 'Remote') // is_remote true, lokasi kosong
  assert.equal(loc('merdekacoppergold', '3WR757RW'), 'Unknown') // lokasi kosong, tidak remote (lowongan contoh riset)
  assert.equal(loc('merdekacoppergold', 'W35V375W'), 'Central Sulawesi, Indonesia')  // provinsi dan negara
  assert.equal(manatalLocationText({ is_remote: true, location_display: 'Jakarta, Jakarta, Indonesia' }), 'Jakarta, Jakarta, Indonesia (Remote)')  // remote dengan lokasi: tanda (Remote) ditambahkan
  assert.equal(manatalLocationText({ city: 'Bandung', state: 'Jawa Barat', country: 'Indonesia' }), 'Bandung, Jawa Barat, Indonesia')  // lokasi disusun dari kota, provinsi, negara
})

// Kasus: normalisasi Manatal memetakan tipe kontrak, tipe kerja, dan nama perusahaan dari halaman karier.
test('Manatal: normalisasi memetakan tipe kontrak, tipe kerja, dan nama perusahaan dari halaman karier', () => {
  const org = json(MN, 'mamikos.career-page.json')  // halaman karier organisasi
  assert.equal(org.name, 'Mamikos')  // nama perusahaan resmi
  const intern = normalizeManatalJob(mnItem('mamikos', '3WW33WV'), 'mamikos', org.name)!  // lowongan magang remote
  assert.equal(intern.job_type, 'internship')  // tipe magang
  assert.equal(intern.work_type, 'remote')  // tipe tempat kerja remote
  assert.equal(intern.company, 'Mamikos')  // nama perusahaan dari halaman karier
  assert.equal(intern.platform, 'manatal')  // platform
  assert.equal(intern.board, 'mamikos')  // papan
  assert.equal(intern.id, '3WW33WV')  // id = hash
  assert.equal(intern.posted_at, undefined, 'feed Manatal tidak memuat tanggal tayang')  // feed tidak memuat tanggal tayang
  assert.equal(normalizeManatalJob(mnItem('mamikos', '8XX9933'), 'mamikos')!.job_type, 'part-time')  // paruh waktu
  const bd = normalizeManatalJob(mnItem('mamikos', 'X996893'), 'mamikos', org.name)!  // lowongan penuh waktu
  assert.equal(bd.job_type, 'full-time')  // tipe kerja
  assert.equal(bd.work_type_known, false, 'is_remote kosong dan teks lokasi tanpa penanda: tipe kerja hanya tebakan')  // tipe tempat kerja hanya tebakan
  assert.ok(bd.description.length > 100)  // deskripsi cukup panjang
  assert.doesNotMatch(bd.description, /<[a-z][^>]*>/i)  // tag HTML dibuang
  assert.equal(normalizeManatalJob(mnItem('merdekacoppergold', '3WR757RW'), 'merdekacoppergold')!.company, 'merdekacoppergold', 'tanpa nama: slug (pemindai menggantinya dengan nama papan di config)')  // tanpa nama organisasi: dipakai slug
  assert.equal(normalizeManatalJob({ position_name: 'X', hash: '../' }, 'mamikos'), null)  // hash jahat: ditolak
  assert.equal(normalizeManatalJob({ hash: '5WW994R' }, 'mamikos'), null)  // tanpa judul: ditolak
})

// Kasus: definisi formulir nyata hanya meminta isian biasa dan CV; halaman formulir tidak memakai CAPTCHA pihak ketiga (tantangan WAF tetap mungkin).
test('Manatal: definisi formulir nyata hanya meminta isian biasa dan CV; halaman formulir tanpa pihak CAPTCHA', () => {
  const form: Array<{ slug: string; is_required: boolean; field_category: string }> = json(MN, 'mamikos-277155.application-form.json')  // definisi formulir lamaran asli
  assert.deepEqual(  // isian wajib: nama, email, telepon, CV
    form.filter((f) => f.is_required).map((f) => f.slug || f.field_category),
    ['full_name', 'email', 'phone_number', 'resume'],
  )
  const page = text(MN, 'mamikos-5WW994R.apply-page.html')  // halaman formulir asli
  assert.match(page, /<form @submit\.prevent="submitApplicationForm">/)  // formulir Vue memakai submitApplicationForm
  assert.doesNotMatch(page, /recaptcha|hcaptcha|turnstile|g-recaptcha|cf-challenge/i)  // tidak ada CAPTCHA pihak ketiga
  // Kode klien memuat penanganan tantangan AWS WAF: tantangan bisa muncul saat kirim, jadi ekstensi tetap cadangan.
  assert.match(page, /challenge-iframe/)  // ada penanganan tantangan WAF
})

// Kasus: semua halaman daftar dibaca; URL dibentuk sendiri di host API; galat halaman berikutnya hanya memotong daftar; galat halaman 1 menjadi galat papan.
test('Manatal: semua halaman daftar dibaca, URL dibentuk sendiri di host API, galat halaman berikutnya hanya memotong daftar', async () => {
  const client = new FixtureManatal()  // klien palsu
  const first = mnFeed('mamikos')  // halaman 1 dari fixture
  const second = { ...mnFeed('merdekacoppergold'), count: first.count, next: null }  // halaman 2 buatan: next null
  client.pages = { 1: first, 2: second }  // pasang dua halaman
  const r = await client.searchJobs({ company: 'mamikos', location: '' })  // cari tanpa filter lokasi
  assert.equal(r.success, true)  // sukses
  assert.equal(r.data.total, 8, '5 + 3 baris dari dua halaman')  // 5 + 3 baris dari dua halaman
  assert.equal(r.data.totalOnBoard, 24)  // total di papan
  const listCalls = client.calls.filter((u) => u.includes('/jobs/'))  // URL daftar yang diminta
  assert.deepEqual(listCalls, [  // dua halaman, URL dibentuk dengan host API tetap
    'https://api.manatal.com/open/v3/career-page/mamikos/jobs/?page_size=100&page=1',
    'https://api.manatal.com/open/v3/career-page/mamikos/jobs/?page_size=100&page=2',
  ])
  assert.ok(client.calls.every((u) => u.startsWith('https://api.manatal.com/')), '`next` dari respons (core.api.manatal.com) tidak diikuti')  // next dari respons (host lain) tidak diikuti: aman dari SSRF
  assert.ok(r.data.jobs.every((j: any) => j.company === 'Mamikos'), 'nama perusahaan dari halaman karier')  // nama perusahaan dari halaman karier

  clearBoardCache()  // kosongkan cache
  const partial = new FixtureManatal()  // klien baru
  partial.pages = { 1: first }  // hanya halaman 1
  partial.failPage = 2  // halaman 2 gagal
  const p = await partial.searchJobs({ company: 'mamikos', location: '' })  // cari
  assert.equal(p.success, true)  // tetap sukses
  assert.equal(p.data.total, 5, 'halaman 2 gagal: halaman 1 tetap dipakai')  // hasil halaman 1 dipakai

  clearBoardCache()  // kosongkan cache
  const dead = new FixtureManatal()  // klien baru
  dead.failPage = 1  // halaman 1 gagal
  const d = await dead.searchJobs({ company: 'mamikos', location: '' })  // cari
  assert.equal(d.success, false)  // gagal
  assert.match(d.error!, /^manatal\(mamikos\): HTTP 500/)  // pesan galat berawalan manatal(slug)
})

// Kasus: penelusuran halaman berhenti di batas MANATAL_MAX_PAGES walau API terus menjawab next.
test('Manatal: penelusuran halaman berhenti di batas halaman', async () => {
  const client = new FixtureManatal()  // klien palsu
  const endless = { ...mnFeed('mamikos'), next: 'https://core.api.manatal.com/open/v3/career-page/mamikos/jobs/?page=99' }  // halaman yang selalu punya next
  client.pages = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [i + 1, endless]))  // 20 halaman tersedia
  await client.searchJobs({ company: 'mamikos', location: '' })  // jalankan pencarian
  assert.equal(client.calls.filter((u) => u.includes('/jobs/')).length, MANATAL_MAX_PAGES)  // jumlah permintaan daftar dibatasi
})

// Kasus: filter lokasi bawaan menyisakan Indonesia dan remote; tanpa filter menyisakan semua; kata kunci memilih judul.
test('Manatal: filter lokasi bawaan menyisakan Indonesia dan remote; tanpa filter menyisakan semuanya', async () => {
  const client = new FixtureManatal()  // klien palsu
  const def = await client.searchJobs({ company: 'merdekacoppergold', location: 'Indonesia, Remote' })  // lokasi bawaan
  assert.deepEqual(def.data.jobs.map((j: any) => j.id).sort(), ['W35V375W', 'X9993W43'], 'lowongan tanpa lokasi (3WR757RW) tersaring')  // lowongan tanpa lokasi tersaring
  const any = await client.searchJobs({ company: 'merdekacoppergold', location: '' })  // tanpa filter lokasi
  assert.equal(any.data.total, 3)  // semua 3 lolos

  const mami = await client.searchJobs({ company: 'mamikos', location: 'Indonesia, Remote' })  // Mamikos dengan lokasi bawaan
  // 3 remote tanpa lokasi + Jakarta + Yogyakarta
  assert.equal(mami.data.total, 5)  // 5 lolos
  const titled = await client.searchJobs({ company: 'mamikos', keywords: 'Android Engineer', location: '' })  // kata kunci 'Android Engineer'
  assert.deepEqual(titled.data.jobs.map((j: any) => j.id), ['5WW994R'])  // satu lowongan cocok
})

// Kasus: getJobDetails mencari hash di daftar papan; hash tak ada atau papan tak disebut menghasilkan gagal.
test('Manatal: getJobDetails mencari hash di daftar papan', async () => {
  const client = new FixtureManatal()  // klien palsu
  const ok = await client.getJobDetails('5WW994R', 'mamikos')  // hash yang ada
  assert.equal(ok.success, true)  // sukses
  assert.equal(ok.data.title, 'Android Engineer')  // judul
  assert.equal(ok.data.apply_url, 'https://www.careers-page.com/mamikos/job/5WW994R/apply')  // URL formulir
  assert.equal((await client.getJobDetails('ZZZZZZZ', 'mamikos')).success, false)  // hash tak ada: gagal
  assert.equal((await client.getJobDetails('5WW994R')).success, false)  // tanpa papan: gagal
})

// Kasus: slug yang tidak sah ditolak sebelum permintaan jaringan apa pun.
test('Manatal: slug yang tidak sah ditolak sebelum permintaan', async () => {
  const client = new FixtureManatal()  // klien palsu
  assert.equal((await client.searchJobs({})).success, false)  // tanpa slug: gagal
  const bad = await client.searchJobs({ company: '../admin' })  // slug traversal
  assert.equal(bad.success, false)  // gagal
  assert.equal(client.calls.length, 0)  // tidak ada permintaan keluar
})

// ---------------------------------------------------------------- registry dan agregasi

// Kasus: registry mendaftarkan teamtailor dan manatal sebagai sumber ATS yang butuh slug perusahaan, dengan papan awal dari config.
test('registry: teamtailor dan manatal terdaftar sebagai sumber ATS dengan papan awal dari config', () => {
  const d = mcpRegistry.describe()  // deskripsi semua sumber di registry
  for (const [name, display, seeds] of [  // nama, nama tampil, papan awal yang diharapkan
    ['teamtailor', 'Teamtailor', ['bobobox', 'sdg']],
    ['manatal', 'Manatal', ['pt-diksha-teknologi-indonesia', 'bukuwarung', 'merdekacoppergold', 'engio', 'mamikos', 'smartfren']],
  ] as const) {
    const s = d.find((x) => x.name === name)  // cari sumber
    assert.ok(s, name)  // harus terdaftar
    assert.equal(s!.displayName, display)  // nama tampil
    assert.equal(s!.kind, 'ats')  // jenis ATS
    assert.equal(s!.requiresCompany, true)  // butuh slug perusahaan
    assert.deepEqual(s!.defaultBoards, seeds)  // papan awal bawaan
    assert.deepEqual(mcpRegistry.boardsFor(name).map((b) => b.slug), seeds)  // daftar papan di registry sama
  }
})

// Kasus: papan yang gagal tidak menggagalkan papan lain dan sumber lain; galat dilaporkan per sumber.
test('agregasi: papan Teamtailor yang gagal tidak menggagalkan papan lain dan sumber lain', async () => {
  mcpRegistry.register('teamtailor', new FixtureTeamtailor())  // ganti klien Teamtailor dengan palsu (dipulihkan hook after)
  mcpRegistry.register('manatal', new FixtureManatal())  // ganti klien Manatal dengan palsu
  const r = await aggregateJobs({  // agregasi dua sumber, satu papan salah per sumber, tanpa filter lokasi
    keywords: '',
    location: 'any',
    platforms: ['teamtailor', 'manatal'],
    companies: { teamtailor: ['bobobox', 'tidak-ada', 'sdg'], manatal: ['mamikos', 'tidak-ada'] },
    limitPerSource: 50,
  })
  const tt = r.stats.find((s) => s.platform === 'teamtailor')!  // statistik Teamtailor
  const mn = r.stats.find((s) => s.platform === 'manatal')!  // statistik Manatal
  assert.equal(tt.errors.length, 1)  // satu galat Teamtailor
  assert.match(tt.errors[0], /^teamtailor\(tidak-ada\)/)  // galat menyebut papan tak ada
  assert.equal(mn.errors.length, 1)  // satu galat Manatal
  assert.match(mn.errors[0], /^manatal\(tidak-ada\)/)  // galat menyebut papan tak ada
  assert.equal(tt.afterFilter, 10, '5 sdg + 5 bobobox')  // 10 lolos: 5 SDG + 5 Bobobox
  assert.equal(mn.afterFilter, 5)  // 5 lolos dari Mamikos
  assert.ok(r.jobs.every((j) => j.platform === 'teamtailor' || j.platform === 'manatal'))  // semua hasil berasal dari dua sumber ini
  assert.ok(r.jobs.some((j) => j.platform === 'teamtailor' && j.company === 'Bobobox'))  // ada lowongan Bobobox
  assert.ok(r.jobs.some((j) => j.platform === 'manatal' && j.apply_url === 'https://www.careers-page.com/mamikos/job/5WW994R/apply'))  // ada lowongan Manatal dengan URL formulir benar
})
