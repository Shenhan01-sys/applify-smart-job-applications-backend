// Tes untuk services/off-portal-page-fetch.ts dan jalur POST /api/jobs/off-portal/parse: server membaca halaman lowongan dari tautan saja (JSON-LD, OpenGraph, title).
// Jenis: unit + integrasi ringan. fetch dan DNS dipalsukan, HTML diambil dari fixture asli di tests/fixtures; Fastify dipakai lewat app.inject (tanpa port). Jalankan: npx tsx --test tests/off-portal-page-fetch.test.ts
// Konsep keamanan: SSRF (server dipaksa membuka alamat internal). Maka hanya https publik yang di-fetch, DNS dicek sebelum dan sesudah redirect, ukuran dibatasi, dan cookie tidak dikirim.
// Padanan Laravel: feature test dengan Http::fake() untuk web scraper dan $this->postJson() untuk rute; fixture HTML mirip file respons tersimpan.
import test from 'node:test'
import assert from 'node:assert/strict'  // assert versi ketat
import fs from 'node:fs'  // baca fixture dari disk
import path from 'node:path'  // susun path fixture
import { fileURLToPath } from 'node:url'  // tentukan folder file tes ini di ESM
import Fastify from 'fastify'  // Fastify untuk tes rute
import { jobRoutes } from '../api/routes/jobs.js'  // rute lowongan yang diuji lewat HTTP
// Fungsi service yang diuji: pengambil halaman, pembaca metadata, pemeriksa URL aman, pemecah judul-perusahaan.
import {
  createJobPageFetcher,
  extractJobPageMetadata,
  fetchJobPageMetadata,
  fetchPublicPageHtml,
  isSafePageFetchUrl,  // cek apakah URL aman di-fetch
  splitTitleAndCompany,  // pisahkan "Judul @ Perusahaan"
} from '../services/off-portal-page-fetch.js'
// Pembungkus ingest off-portal: peringatan hasil halaman dan parser berbasis AI (di sini tanpa AI).
import {
  OFF_PORTAL_PAGE_RESULT_WARNING,
  parseOffPortalPostingWithAi,
} from '../services/off-portal-ingest.service.js'

// STATUS UAT-015: DIPERBAIKI 2026-12-05 | unit+integrasi LOLOS (tests/off-portal-page-fetch.test.ts) | E2E BELUM

const here = path.dirname(fileURLToPath(import.meta.url))  // folder file tes ini
const fixture = (name: string) => fs.readFileSync(path.join(here, 'fixtures', 'off-portal-pages', name), 'utf8')  // pembantu: baca fixture HTML asli

// Halaman asli yang diambil dengan curl pada 5 Des 2026.
// Fixture URL asli: Ashby, Teamtailor, dan Manatal, plus isi HTML tersimpan masing-masing.
const ASHBY_URL = 'https://jobs.ashbyhq.com/bjakcareer/57f33e54-bac9-411f-9125-8793025bfa24'
const TT_URL = 'https://sdg.teamtailor.com/jobs/8791378-senior-frontend-developer'
const MANATAL_URL = 'https://www.careers-page.com/mamikos/job/5WW994R'
const ASHBY_HTML = fixture('ashby-bjakcareer-applied-ai-engineer.html')  // HTML Ashby
const TT_HTML = fixture('teamtailor-sdg-8791378-senior-frontend-developer.html')  // HTML Teamtailor
const TT_HEAD_HTML = fixture('teamtailor-sdg-8819526-head-of-ai-hub.html')
const MANATAL_HTML = fixture('manatal-mamikos-5WW994R.html')  // HTML Manatal

// Pembantu: DNS palsu yang selalu menjawab alamat publik, supaya tes tidak butuh jaringan.
const publicDns = async () => [{ address: '93.184.216.34', family: 4 }]

// Pembantu: bungkus teks menjadi Response HTML palsu dengan status dan header yang bisa diubah.
function htmlResponse(body: string, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(body, {  // Response bawaan web standar
    status: init.status ?? 200,
    headers: { 'content-type': 'text/html; charset=utf-8', ...(init.headers ?? {}) },
  })
}

// ───────────────────────────────────────────────────────────── ekstraksi HTML

// Perilaku: JSON-LD JobPosting Ashby asli terbaca (judul, perusahaan, lokasi remote, deskripsi).
test('JSON-LD JobPosting Ashby asli: judul, perusahaan, lokasi remote, deskripsi', () => {
  const m = extractJobPageMetadata(ASHBY_HTML)
  assert.ok(m)  // hasil ada
  assert.equal(m.source, 'json-ld')  // sumber json-ld
  assert.equal(m.title, 'Applied AI Engineer')  // judul
  assert.equal(m.company, 'BJAK')  // perusahaan
  assert.equal(m.location, 'Remote (Jakarta, Indonesia)')  // lokasi remote
  assert.match(m.description ?? '', /About BJAK/)  // deskripsi memuat teks aslinya
  assert.doesNotMatch(m.description ?? '', /<[a-z]/i)  // tag HTML dibuang dari deskripsi
})

// Perilaku: JSON-LD Teamtailor asli terbaca (judul, perusahaan, remote).
test('JSON-LD JobPosting Teamtailor asli (SDG): judul, perusahaan, remote', () => {
  const a = extractJobPageMetadata(TT_HTML)
  assert.ok(a)  // hasil ada
  assert.equal(a.source, 'json-ld')
  assert.equal(a.title, 'Senior Frontend Developer')  // judul
  assert.equal(a.company, 'Social Discovery Group')  // perusahaan
  assert.match(a.location ?? '', /^Remote/)  // lokasi berawalan Remote
  const b = extractJobPageMetadata(TT_HEAD_HTML)
  assert.equal(b?.title, 'Head of AI Hub')  // halaman kedua: judul
  assert.equal(b?.company, 'Social Discovery Group')  // halaman kedua: perusahaan
})

// Perilaku: Manatal tanpa JSON-LD memakai OpenGraph dengan pola "Role - Company | Career Page".
test('Manatal asli (Mamikos) tanpa JSON-LD: OpenGraph "Role - Company | Career Page"', () => {
  const m = extractJobPageMetadata(MANATAL_HTML)
  assert.ok(m)  // hasil ada
  assert.equal(m.source, 'opengraph')  // sumber opengraph
  assert.equal(m.title, 'Android Engineer')  // judul
  assert.equal(m.company, 'Mamikos')  // perusahaan
  assert.equal(m.location, null)  // lokasi tidak tersedia
  assert.match(m.description ?? '', /Job Description/)  // deskripsi terbaca
})

// Perilaku: tanpa JSON-LD dan tanpa judul OpenGraph, tag title dengan pola "Role @ Company" dibaca.
test('tanpa JSON-LD: <title> "Role @ Company" (pola Ashby) dibaca dari title saat og:title hanya berisi posisi', () => {
  const html = `<html><head><title>Applied AI Engineer  @ BJAK</title><meta property="og:title" content="Applied AI Engineer "></head></html>`  // HTML kecil buatan
  const m = extractJobPageMetadata(html)
  assert.deepEqual({ t: m?.title, c: m?.company }, { t: 'Applied AI Engineer', c: 'BJAK' })  // judul dan perusahaan terpisah
})

// Perilaku: JSON-LD di dalam @graph dan jobLocation berupa larik tetap terbaca.
test('JSON-LD di dalam @graph dan jobLocation berupa larik', () => {
  const html = `<script type="application/ld+json">${JSON.stringify({
    '@context': 'https://schema.org',
    '@graph': [
      { '@type': 'WebSite', name: 'Situs' },
      {
        '@type': 'JobPosting',
        title: 'Staf Administrasi &amp; Keuangan',
        hiringOrganization: { '@type': 'Organization', name: 'PT Contoh Maju' },
        jobLocation: [{ '@type': 'Place', address: { '@type': 'PostalAddress', addressLocality: 'Yogyakarta', addressCountry: 'ID' } }],
      },
    ],
  })}</script>`
  const m = extractJobPageMetadata(html)
  assert.equal(m?.title, 'Staf Administrasi & Keuangan')  // entitas HTML didekode
  assert.equal(m?.company, 'PT Contoh Maju')  // perusahaan
  assert.equal(m?.location, 'Yogyakarta, ID')  // lokasi dari larik
})

// Perilaku: JSON-LD rusak diabaikan dan jatuh ke OpenGraph; tanpa judul sama sekali hasilnya null.
test('JSON-LD rusak diabaikan dan jatuh ke OpenGraph; tanpa judul sama sekali mengembalikan null', () => {
  const broken = `<script type="application/ld+json">{ not json</script><meta property="og:title" content="Data Analyst at Acme"><meta property="og:site_name" content="Acme Careers">`  // JSON-LD rusak + meta OpenGraph
  const m = extractJobPageMetadata(broken)
  assert.deepEqual({ t: m?.title, c: m?.company }, { t: 'Data Analyst', c: 'Acme' })  // jatuh ke OpenGraph
  assert.equal(extractJobPageMetadata('<html><body>halo</body></html>'), null)  // halaman tanpa judul menghasilkan null
  assert.equal(extractJobPageMetadata(''), null)  // string kosong menghasilkan null
})

// Perilaku: splitTitleAndCompany memisahkan judul dan perusahaan dari pola @, at, tanda hubung, pipa, akhiran Career Page, dan nama situs.
test('splitTitleAndCompany: @, at, tanda hubung, pipa, akhiran Career Page, dan nama situs', () => {
  assert.deepEqual(splitTitleAndCompany('Applied AI Engineer @ BJAK'), { title: 'Applied AI Engineer', company: 'BJAK' })  // pola @
  assert.deepEqual(splitTitleAndCompany('Backend Engineer at Tokopedia'), { title: 'Backend Engineer', company: 'Tokopedia' })  // pola "at"
  assert.deepEqual(splitTitleAndCompany('UI Designer - Gojek'), { title: 'UI Designer', company: 'Gojek' })  // pola tanda hubung
  assert.deepEqual(splitTitleAndCompany('Android Engineer - Mamikos | Career Page'), { title: 'Android Engineer', company: 'Mamikos' })  // akhiran Career Page dibuang
  assert.deepEqual(splitTitleAndCompany('Product Manager | Bukalapak'), { title: 'Product Manager', company: 'Bukalapak' })  // pola pipa
  assert.deepEqual(splitTitleAndCompany('Head of AI Hub', 'Social Discovery Group'), { title: 'Head of AI Hub', company: 'Social Discovery Group' })  // nama perusahaan dari argumen kedua
})

// ───────────────────────────────────────────────────────────── keamanan SSRF

// Perilaku: isSafePageFetchUrl hanya menerima https publik tanpa userinfo dan port khusus.
test('isSafePageFetchUrl: hanya https publik tanpa userinfo dan port khusus', () => {
  assert.equal(isSafePageFetchUrl(ASHBY_URL), true)  // URL Ashby sah
  for (const bad of [  // daftar URL berbahaya
    'http://jobs.ashbyhq.com/x',  // http (tanpa TLS)
    'http://localhost/x',
    'https://localhost/x',
    'https://127.0.0.1/x',  // alamat loopback IPv4
    'https://10.0.0.5/x',  // jaringan privat 10.x
    'https://172.16.0.1/x',
    'https://192.168.1.1/x',
    'https://169.254.169.254/latest/meta-data',  // alamat metadata cloud
    'https://[::1]/x',  // IPv6 loopback
    'https://[fd00::1]/x',
    'https://[fe80::1]/x',
    'https://2130706433/x',  // IP dalam bentuk desimal
    'https://0x7f.1/x',  // IP dalam bentuk heksadesimal
    'https://intranet.local/x',  // domain .local
    'https://svc.internal/x',
    'https://user:pw@jobs.ashbyhq.com/x',  // memuat user dan password
    'https://jobs.ashbyhq.com:8443/x',  // port khusus
    'ftp://jobs.ashbyhq.com/x',  // skema ftp
    'javascript:alert(1)',  // skema javascript
    'bukan url',  // bukan URL
  ]) {
    assert.equal(isSafePageFetchUrl(bad), false, bad)  // semuanya ditolak
  }
})

// Perilaku: URL privat atau http tidak pernah memicu fetch sama sekali.
test('URL privat atau http tidak pernah memicu fetch', async () => {
  let calls = 0  // penghitung panggilan fetch
  const fetchImpl = (async () => {  // fetch palsu yang menghitung
    calls++  // hitung
    return htmlResponse('x')
  }) as typeof fetch
  for (const u of ['http://jobs.ashbyhq.com/x', 'https://127.0.0.1/x', 'https://localhost/x', 'https://169.254.169.254/']) {  // empat URL berbahaya
    assert.equal(await fetchPublicPageHtml(u, { fetchImpl, dnsLookup: publicDns }), null, u)  // hasilnya null
  }
  assert.equal(calls, 0)  // fetch tidak pernah dipanggil
})

// Perilaku: DNS yang beresolusi ke IP privat (rebinding) ditolak sebelum fetch.
test('DNS yang beresolusi ke IP privat (rebinding) ditolak sebelum fetch', async () => {
  let calls = 0  // penghitung
  const fetchImpl = (async () => {  // fetch palsu
    calls++
    return htmlResponse('x')
  }) as typeof fetch
  for (const address of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '192.168.0.9', '::1', 'fd12::1', '::ffff:127.0.0.1']) {  // alamat privat muncul di salah satu jawaban DNS
    const dnsLookup = async () => [{ address }, { address: '93.184.216.34' }]  // DNS palsu: satu privat, satu publik
    assert.equal(await fetchPublicPageHtml(ASHBY_URL, { fetchImpl, dnsLookup }), null, address)  // ditolak, null
  }
  assert.equal(calls, 0)  // fetch tidak dipanggil
})

// Perilaku: redirect ke host privat atau http divalidasi dan berhenti tanpa memanggil host itu.
test('redirect ke host privat atau http divalidasi dan berhenti tanpa memanggil host itu', async () => {
  const seen: string[] = []  // URL yang pernah di-fetch
  const fetchImpl = (async (u: string) => {  // fetch palsu yang membalas redirect 302
    seen.push(u)  // catat URL
    return new Response(null, { status: 302, headers: { location: 'https://169.254.169.254/latest/meta-data' } })  // redirect ke alamat metadata cloud
  }) as unknown as typeof fetch
  assert.equal(await fetchPublicPageHtml(ASHBY_URL, { fetchImpl, dnsLookup: publicDns }), null)  // hasil null
  assert.deepEqual(seen, [ASHBY_URL])  // hanya URL awal yang dipanggil

  const seen2: string[] = []
  const fetchHttp = (async (u: string) => {  // redirect ke http biasa
    seen2.push(u)  // catat URL
    return new Response(null, { status: 301, headers: { location: 'http://jobs.ashbyhq.com/downgrade' } })
  }) as unknown as typeof fetch
  assert.equal(await fetchPublicPageHtml(ASHBY_URL, { fetchImpl: fetchHttp, dnsLookup: publicDns }), null)  // hasil null
  assert.deepEqual(seen2, [ASHBY_URL])  // hanya URL awal yang dipanggil
})

// Perilaku: hop redirect yang DNS-nya privat ditolak; redirect publik diikuti sampai batas maksimal (4 panggilan).
test('hop redirect yang DNS-nya privat ditolak; redirect publik diikuti sampai maksimal 3', async () => {
  const dnsLookup = async (host: string) => (host === 'evil.example.com' ? [{ address: '10.0.0.1' }] : [{ address: '93.184.216.34' }])  // DNS palsu: evil.example.com privat
  const toEvil = (async (u: string) =>  // fetch palsu: URL awal redirect ke evil
    u === ASHBY_URL
      ? new Response(null, { status: 302, headers: { location: 'https://evil.example.com/p' } })
      : htmlResponse('rahasia')) as unknown as typeof fetch  // halaman rahasia tidak boleh terbaca
  assert.equal(await fetchPublicPageHtml(ASHBY_URL, { fetchImpl: toEvil, dnsLookup }), null)  // hasil null

  let n = 0  // penghitung hop
  const chain = (async () => {  // rantai redirect 3 kali
    n++  // tambah hop
    return n <= 3  // 3 hop pertama redirect
      ? new Response(null, { status: 302, headers: { location: `https://a${n}.example.com/p` } })
      : htmlResponse('<title>ok</title>')  // hop ke-4 memberi HTML
  }) as unknown as typeof fetch
  assert.equal(await fetchPublicPageHtml(ASHBY_URL, { fetchImpl: chain, dnsLookup: publicDns }), '<title>ok</title>')  // rantai sampai 3 redirect masih diikuti

  n = 0  // reset penghitung
  const tooMany = (async () => {  // redirect tanpa henti
    n++  // tambah hop
    return new Response(null, { status: 302, headers: { location: `https://b${n}.example.com/p` } })
  }) as unknown as typeof fetch
  assert.equal(await fetchPublicPageHtml(ASHBY_URL, { fetchImpl: tooMany, dnsLookup: publicDns }), null)  // melebihi batas, null
  assert.equal(n, 4)  // total 4 panggilan
})

// Perilaku: batas ukuran, content-length dan aliran lebih dari 512 KB ditolak.
test('batas ukuran: content-length dan aliran lebih dari 512 KB ditolak', async () => {
  const declared = (async () => htmlResponse('x', { headers: { 'content-length': String(600 * 1024) } })) as unknown as typeof fetch  // server mengaku ukuran besar
  assert.equal(await fetchPublicPageHtml(ASHBY_URL, { fetchImpl: declared, dnsLookup: publicDns }), null)  // ditolak
  const big = 'a'.repeat(513 * 1024)  // teks 513 KB
  const streamed = (async () => htmlResponse(big)) as unknown as typeof fetch  // aliran besar tanpa content-length
  assert.equal(await fetchPublicPageHtml(ASHBY_URL, { fetchImpl: streamed, dnsLookup: publicDns }), null)  // ditolak
  const ok = (async () => htmlResponse(ASHBY_HTML)) as unknown as typeof fetch  // HTML normal
  assert.ok((await fetchPublicPageHtml(ASHBY_URL, { fetchImpl: ok, dnsLookup: publicDns }))?.includes('JobPosting'))  // dibaca
})

// Perilaku: status 403/404/429/500, bukan HTML, fetch melempar, dan timeout semuanya null tanpa melempar galat.
test('403, 404, 500, bukan HTML, fetch melempar, dan timeout semuanya null tanpa melempar', async () => {
  for (const status of [403, 404, 429, 500]) {  // status gagal
    const f = (async () => htmlResponse('blokir', { status })) as unknown as typeof fetch  // balasan galat
    assert.equal(await fetchJobPageMetadata(ASHBY_URL, { fetchImpl: f, dnsLookup: publicDns }), null, String(status))  // null
  }
  const pdf = (async () => new Response('%PDF', { status: 200, headers: { 'content-type': 'application/pdf' } })) as unknown as typeof fetch  // PDF bukan HTML
  assert.equal(await fetchJobPageMetadata(ASHBY_URL, { fetchImpl: pdf, dnsLookup: publicDns }), null)  // null
  const boom = (async () => {  // fetch yang melempar
    throw new Error('ECONNRESET')
  }) as unknown as typeof fetch
  assert.equal(await fetchJobPageMetadata(ASHBY_URL, { fetchImpl: boom, dnsLookup: publicDns }), null)  // null
  const hang = ((_u: string, init: RequestInit) =>  // fetch yang menggantung sampai dibatalkan
    new Promise((_, reject) => {
      init.signal?.addEventListener('abort', () => reject(new Error('aborted')))
    })) as unknown as typeof fetch
  const t0 = Date.now()  // catat waktu
  assert.equal(await fetchJobPageMetadata(ASHBY_URL, { fetchImpl: hang, dnsLookup: publicDns, timeoutMs: 80 }), null)  // null setelah timeout
  assert.ok(Date.now() - t0 < 2_000)  // tidak menunggu lama
})

// Perilaku: fetch mengirim redirect manual, tanpa cookie dan Authorization, dengan sinyal batas waktu.
test('fetch mengirim redirect manual, tanpa cookie, dengan batas waktu', async () => {
  let init: RequestInit | undefined  // tangkap opsi fetch
  const f = (async (_u: string, i: RequestInit) => {  // fetch palsu merekam opsi
    init = i  // simpan
    return htmlResponse(ASHBY_HTML)
  }) as unknown as typeof fetch
  const meta = await createJobPageFetcher({ fetchImpl: f, dnsLookup: publicDns })(ASHBY_URL)  // jalankan pengambil
  assert.equal(meta?.company, 'BJAK')  // perusahaan terbaca
  assert.equal(init?.redirect, 'manual')  // redirect diurus manual
  assert.ok(init?.signal)  // ada sinyal pembatalan
  const headers = init?.headers as Record<string, string>  // header yang dikirim
  assert.equal(headers.Cookie, undefined)  // tanpa Cookie
  assert.equal(headers.Authorization, undefined)  // tanpa Authorization
})

// ───────────────────────────────────────────────────────────── integrasi parser

// Pembantu: pengambil halaman dengan fetch palsu yang membalas HTML tertentu dan mencatat URL yang diminta.
const pageFetcherFor = (html: string, calls?: string[]) =>
  createJobPageFetcher({  // pabrik pengambil
    fetchImpl: (async (u: string) => {
      calls?.push(u)  // catat URL
      return htmlResponse(html)
    }) as unknown as typeof fetch,
    dnsLookup: publicDns,  // DNS publik palsu
  })

// Perilaku: tautan Ashby saja terbaca "Applied AI Engineer" di BJAK dari halaman.
test('kasus UAT-015: tautan Ashby saja (bjakcareer) terbaca "Applied AI Engineer" di BJAK', async () => {
  const calls: string[] = []  // catatan URL yang di-fetch
  const r = await parseOffPortalPostingWithAi(  // parse hanya dari tautan
    { sourceUrl: ASHBY_URL, sourceType: 'off_portal_link' },
    new Date('2026-12-05T00:00:00Z'),
    { pageFetch: pageFetcherFor(ASHBY_HTML, calls) },
  )
  assert.deepEqual(calls, [ASHBY_URL])  // halaman di-fetch sekali
  assert.equal(r.jobs.length, 1)  // satu kandidat
  const j = r.jobs[0]  // ambil kandidat
  assert.equal(j.title, 'Applied AI Engineer')  // judul
  assert.equal(j.company, 'BJAK')  // perusahaan
  assert.match(j.location, /Remote/)  // lokasi remote
  assert.deepEqual(j.unreadFields, [])  // tidak ada bidang yang gagal dibaca
  assert.equal(j.applyUrl, ASHBY_URL)  // tautan melamar = tautan awal
  assert.ok(j.warnings.some((w) => w.startsWith('Dibaca dari halaman lowongan')))  // kandidat diberi catatan sumber halaman
  assert.ok(r.warnings.includes(OFF_PORTAL_PAGE_RESULT_WARNING))  // hasil diberi peringatan sumber halaman
})

// Perilaku: tautan Teamtailor saja terbaca judul dan Social Discovery Group.
test('kasus UAT-015: tautan Teamtailor saja (Sdg) terbaca judul dan Social Discovery Group', async () => {
  const r = await parseOffPortalPostingWithAi({ rawText: TT_URL, sourceType: 'off_portal_link' }, new Date('2026-12-05T00:00:00Z'), {
    pageFetch: pageFetcherFor(TT_HTML),  // pengambil halaman palsu
  })
  const j = r.jobs[0]  // kandidat pertama
  assert.equal(j.title, 'Senior Frontend Developer')  // judul
  assert.equal(j.company, 'Social Discovery Group')  // perusahaan
  assert.deepEqual(j.unreadFields, [])  // semua bidang terbaca
})

// Perilaku: tautan Manatal saja: judul dan perusahaan dari OpenGraph, lokasi tetap belum terbaca.
test('tautan Manatal saja: judul dan perusahaan dari OpenGraph, lokasi tetap belum terbaca', async () => {
  const r = await parseOffPortalPostingWithAi({ sourceUrl: MANATAL_URL, sourceType: 'off_portal_link' }, new Date('2026-12-05T00:00:00Z'), {
    pageFetch: pageFetcherFor(MANATAL_HTML),  // pengambil halaman palsu
  })
  const j = r.jobs[0]  // kandidat pertama
  assert.equal(j.title, 'Android Engineer')  // judul
  assert.equal(j.company, 'Mamikos')  // perusahaan
  assert.deepEqual(j.unreadFields, ['location'])  // hanya lokasi yang belum terbaca
})

// Perilaku: fetch gagal menjatuhkan hasil ke parser teks (judul bawaan) tanpa melempar.
test('fetch gagal: jatuh ke parser teks (judul bawaan) tanpa melempar', async () => {
  const failing = createJobPageFetcher({  // pengambil yang selalu dapat 403
    fetchImpl: (async () => htmlResponse('blokir', { status: 403 })) as unknown as typeof fetch,
    dnsLookup: publicDns,
  })
  const r = await parseOffPortalPostingWithAi({ sourceUrl: ASHBY_URL, sourceType: 'off_portal_link' }, new Date('2026-12-05T00:00:00Z'), {  // parse tautan
    pageFetch: failing,
  })
  assert.equal(r.jobs[0].title, 'Lowongan Off-Portal')  // judul bawaan
  assert.ok(r.jobs[0].unreadFields.includes('title'))  // judul ditandai belum terbaca
  assert.ok(!r.warnings.includes(OFF_PORTAL_PAGE_RESULT_WARNING))  // tanpa peringatan sumber halaman

  const throwing = async () => {  // pengambil yang melempar
    throw new Error('boom')
  }
  const r2 = await parseOffPortalPostingWithAi({ sourceUrl: ASHBY_URL }, new Date('2026-12-05T00:00:00Z'), {  // parse tetap berhasil
    pageFetch: throwing,
    log: () => {},
  })
  assert.equal(r2.jobs[0].title, 'Lowongan Off-Portal')  // judul bawaan
})

// Perilaku: teks lowongan yang sudah memuat judul tidak memicu fetch dan tidak ditimpa.
test('teks lowongan yang sudah memuat judul tidak memicu fetch dan tidak ditimpa', async () => {
  const calls: string[] = []  // catatan URL
  const r = await parseOffPortalPostingWithAi(  // teks caption lengkap
    {
      rawText: `Applied AI Engineer - BJAK\nLokasi: Indonesia (Remote)\nFull-time\nApply: ${ASHBY_URL}`,
      sourceType: 'off_portal_caption',
    },
    new Date('2026-12-05T00:00:00Z'),
    { pageFetch: pageFetcherFor(TT_HTML, calls) },  // pengambil dengan HTML lain
  )
  assert.deepEqual(calls, [])  // tidak ada fetch
  assert.equal(r.jobs[0].title, 'Applied AI Engineer')  // judul dari teks sendiri
  assert.ok(!r.warnings.includes(OFF_PORTAL_PAGE_RESULT_WARNING))  // tanpa peringatan halaman
})

// Perilaku: tautan sosial, LinkedIn, atau host privat tidak pernah di-fetch server.
test('tautan postingan sosial, LinkedIn, atau host privat tidak pernah di-fetch server', async () => {
  const calls: string[] = []  // catatan URL
  const pageFetch = pageFetcherFor(ASHBY_HTML, calls)  // pengambil palsu
  for (const u of [  // daftar tautan terlarang
    'https://www.linkedin.com/jobs/view/123456789',
    'https://x.com/someone/status/1234567890',
    'https://www.instagram.com/p/Cabc123/',
    'https://127.0.0.1/job',
    'http://jobs.ashbyhq.com/bjakcareer/abc',
  ]) {
    await parseOffPortalPostingWithAi({ sourceUrl: u, sourceType: 'off_portal_link' }, new Date('2026-12-05T00:00:00Z'), { pageFetch })  // parse tiap tautan
  }
  assert.deepEqual(calls, [])  // tidak ada fetch
})

// Perilaku: tanpa pageFetch perilaku lama tidak berubah (judul bawaan, nama perusahaan dari subdomain).
test('tanpa pageFetch perilaku lama tidak berubah', async () => {
  const r = await parseOffPortalPostingWithAi({ sourceUrl: ASHBY_URL }, new Date('2026-12-05T00:00:00Z'), {})  // parse tanpa pengambil
  assert.equal(r.jobs[0].title, 'Lowongan Off-Portal')  // judul bawaan
  assert.equal(r.jobs[0].company, 'Bjakcareer')  // perusahaan dari nama subdomain
})

// ───────────────────────────────────────────────────────────── rute API

// Pembantu: bangun aplikasi Fastify dengan rute lowongan, pengguna palsu, dan pengambil halaman suntikan.
async function appWith(offPortalPageFetch: unknown) {
  const app = Fastify()  // aplikasi kosong
  app.addHook('preHandler', async (req) => {  // pengait sebelum handler
    ;(req as any).user = { id: 'user-1' }  // pengguna login palsu
  })
  await app.register(jobRoutes, {  // daftarkan rute lowongan
    prefix: '/api/jobs',  // awalan /api/jobs
    db: {} as any,  // database tidak dipakai
    offPortalAi: null,  // tanpa AI
    ...(offPortalPageFetch === undefined ? {} : { offPortalPageFetch: offPortalPageFetch as any }),  // pengambil suntikan bila ada
  })
  return app  // kembalikan aplikasi
}

// Perilaku: POST /off-portal/parse dengan tautan saja memasukkan metadata halaman ke pratinjau.
test('POST /off-portal/parse dengan tautan saja: metadata halaman masuk ke pratinjau', async () => {
  const app = await appWith(pageFetcherFor(ASHBY_HTML))  // aplikasi dengan pengambil Ashby palsu
  const res = await app.inject({ method: 'POST', url: '/api/jobs/off-portal/parse', payload: { sourceUrl: ASHBY_URL } })  // kirim permintaan tanpa port
  assert.equal(res.statusCode, 200)  // 200 OK
  const body = res.json()  // isi balasan
  assert.equal(body.jobs[0].title, 'Applied AI Engineer')  // judul
  assert.equal(body.jobs[0].company, 'BJAK')  // perusahaan
  assert.ok(body.warnings.includes(OFF_PORTAL_PAGE_RESULT_WARNING))  // peringatan sumber halaman
  await app.close()  // tutup aplikasi
})

// Perilaku: pengambil halaman yang melempar atau diblokir tetap menjawab 200 dengan judul bawaan.
test('POST /off-portal/parse: pengambil halaman melempar atau diblokir tetap 200 dengan parser teks', async () => {
  const blocked = await appWith(async () => {  // pengambil yang melempar
    throw new Error('connect ETIMEDOUT')
  })
  const a = await blocked.inject({ method: 'POST', url: '/api/jobs/off-portal/parse', payload: { sourceUrl: ASHBY_URL } })  // kirim permintaan
  assert.equal(a.statusCode, 200)  // tetap 200
  assert.equal(a.json().jobs[0].title, 'Lowongan Off-Portal')  // judul bawaan
  await blocked.close()  // tutup aplikasi

  const forbidden = await appWith(  // pengambil yang dapat 403
    createJobPageFetcher({
      fetchImpl: (async () => htmlResponse('Access denied', { status: 403 })) as unknown as typeof fetch,
      dnsLookup: publicDns,
    }),
  )
  const b = await forbidden.inject({ method: 'POST', url: '/api/jobs/off-portal/parse', payload: { sourceUrl: TT_URL } })  // kirim permintaan
  assert.equal(b.statusCode, 200)  // tetap 200
  assert.equal(b.json().jobs[0].title, 'Lowongan Off-Portal')  // judul bawaan
  await forbidden.close()  // tutup aplikasi
})

// Perilaku: rute tanpa opsi pengambil di tes tidak membuka jaringan.
test('POST /off-portal/parse tanpa opsi di tes (db suntikan): tidak membuka jaringan', async () => {
  const app = await appWith(undefined)  // tanpa pengambil
  const res = await app.inject({ method: 'POST', url: '/api/jobs/off-portal/parse', payload: { sourceUrl: ASHBY_URL } })  // kirim permintaan
  assert.equal(res.statusCode, 200)  // 200 OK
  assert.equal(res.json().jobs[0].title, 'Lowongan Off-Portal')  // judul bawaan
  await app.close()  // tutup aplikasi
})
