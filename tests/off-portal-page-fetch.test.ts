import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import Fastify from 'fastify'
import { jobRoutes } from '../api/routes/jobs.js'
import {
  createJobPageFetcher,
  extractJobPageMetadata,
  fetchJobPageMetadata,
  fetchPublicPageHtml,
  isSafePageFetchUrl,
  splitTitleAndCompany,
} from '../services/off-portal-page-fetch.js'
import {
  OFF_PORTAL_PAGE_RESULT_WARNING,
  parseOffPortalPostingWithAi,
} from '../services/off-portal-ingest.service.js'

// STATUS UAT-015: DIPERBAIKI 2026-12-05 | unit+integrasi LOLOS (tests/off-portal-page-fetch.test.ts) | E2E BELUM

const here = path.dirname(fileURLToPath(import.meta.url))
const fixture = (name: string) => fs.readFileSync(path.join(here, 'fixtures', 'off-portal-pages', name), 'utf8')

// Halaman asli yang diambil dengan curl pada 5 Des 2026.
const ASHBY_URL = 'https://jobs.ashbyhq.com/bjakcareer/57f33e54-bac9-411f-9125-8793025bfa24'
const TT_URL = 'https://sdg.teamtailor.com/jobs/8791378-senior-frontend-developer'
const MANATAL_URL = 'https://www.careers-page.com/mamikos/job/5WW994R'
const ASHBY_HTML = fixture('ashby-bjakcareer-applied-ai-engineer.html')
const TT_HTML = fixture('teamtailor-sdg-8791378-senior-frontend-developer.html')
const TT_HEAD_HTML = fixture('teamtailor-sdg-8819526-head-of-ai-hub.html')
const MANATAL_HTML = fixture('manatal-mamikos-5WW994R.html')

const publicDns = async () => [{ address: '93.184.216.34', family: 4 }]

function htmlResponse(body: string, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(body, {
    status: init.status ?? 200,
    headers: { 'content-type': 'text/html; charset=utf-8', ...(init.headers ?? {}) },
  })
}

// ───────────────────────────────────────────────────────────── ekstraksi HTML

test('JSON-LD JobPosting Ashby asli: judul, perusahaan, lokasi remote, deskripsi', () => {
  const m = extractJobPageMetadata(ASHBY_HTML)
  assert.ok(m)
  assert.equal(m.source, 'json-ld')
  assert.equal(m.title, 'Applied AI Engineer')
  assert.equal(m.company, 'BJAK')
  assert.equal(m.location, 'Remote (Jakarta, Indonesia)')
  assert.match(m.description ?? '', /About BJAK/)
  assert.doesNotMatch(m.description ?? '', /<[a-z]/i)
})

test('JSON-LD JobPosting Teamtailor asli (SDG): judul, perusahaan, remote', () => {
  const a = extractJobPageMetadata(TT_HTML)
  assert.ok(a)
  assert.equal(a.source, 'json-ld')
  assert.equal(a.title, 'Senior Frontend Developer')
  assert.equal(a.company, 'Social Discovery Group')
  assert.match(a.location ?? '', /^Remote/)
  const b = extractJobPageMetadata(TT_HEAD_HTML)
  assert.equal(b?.title, 'Head of AI Hub')
  assert.equal(b?.company, 'Social Discovery Group')
})

test('Manatal asli (Mamikos) tanpa JSON-LD: OpenGraph "Role - Company | Career Page"', () => {
  const m = extractJobPageMetadata(MANATAL_HTML)
  assert.ok(m)
  assert.equal(m.source, 'opengraph')
  assert.equal(m.title, 'Android Engineer')
  assert.equal(m.company, 'Mamikos')
  assert.equal(m.location, null)
  assert.match(m.description ?? '', /Job Description/)
})

test('tanpa JSON-LD: <title> "Role @ Company" (pola Ashby) dibaca dari title saat og:title hanya berisi posisi', () => {
  const html = `<html><head><title>Applied AI Engineer  @ BJAK</title><meta property="og:title" content="Applied AI Engineer "></head></html>`
  const m = extractJobPageMetadata(html)
  assert.deepEqual({ t: m?.title, c: m?.company }, { t: 'Applied AI Engineer', c: 'BJAK' })
})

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
  assert.equal(m?.title, 'Staf Administrasi & Keuangan')
  assert.equal(m?.company, 'PT Contoh Maju')
  assert.equal(m?.location, 'Yogyakarta, ID')
})

test('JSON-LD rusak diabaikan dan jatuh ke OpenGraph; tanpa judul sama sekali mengembalikan null', () => {
  const broken = `<script type="application/ld+json">{ not json</script><meta property="og:title" content="Data Analyst at Acme"><meta property="og:site_name" content="Acme Careers">`
  const m = extractJobPageMetadata(broken)
  assert.deepEqual({ t: m?.title, c: m?.company }, { t: 'Data Analyst', c: 'Acme' })
  assert.equal(extractJobPageMetadata('<html><body>halo</body></html>'), null)
  assert.equal(extractJobPageMetadata(''), null)
})

test('splitTitleAndCompany: @, at, tanda hubung, pipa, akhiran Career Page, dan nama situs', () => {
  assert.deepEqual(splitTitleAndCompany('Applied AI Engineer @ BJAK'), { title: 'Applied AI Engineer', company: 'BJAK' })
  assert.deepEqual(splitTitleAndCompany('Backend Engineer at Tokopedia'), { title: 'Backend Engineer', company: 'Tokopedia' })
  assert.deepEqual(splitTitleAndCompany('UI Designer - Gojek'), { title: 'UI Designer', company: 'Gojek' })
  assert.deepEqual(splitTitleAndCompany('Android Engineer - Mamikos | Career Page'), { title: 'Android Engineer', company: 'Mamikos' })
  assert.deepEqual(splitTitleAndCompany('Product Manager | Bukalapak'), { title: 'Product Manager', company: 'Bukalapak' })
  assert.deepEqual(splitTitleAndCompany('Head of AI Hub', 'Social Discovery Group'), { title: 'Head of AI Hub', company: 'Social Discovery Group' })
})

// ───────────────────────────────────────────────────────────── keamanan SSRF

test('isSafePageFetchUrl: hanya https publik tanpa userinfo dan port khusus', () => {
  assert.equal(isSafePageFetchUrl(ASHBY_URL), true)
  for (const bad of [
    'http://jobs.ashbyhq.com/x',
    'http://localhost/x',
    'https://localhost/x',
    'https://127.0.0.1/x',
    'https://10.0.0.5/x',
    'https://172.16.0.1/x',
    'https://192.168.1.1/x',
    'https://169.254.169.254/latest/meta-data',
    'https://[::1]/x',
    'https://[fd00::1]/x',
    'https://[fe80::1]/x',
    'https://2130706433/x',
    'https://0x7f.1/x',
    'https://intranet.local/x',
    'https://svc.internal/x',
    'https://user:pw@jobs.ashbyhq.com/x',
    'https://jobs.ashbyhq.com:8443/x',
    'ftp://jobs.ashbyhq.com/x',
    'javascript:alert(1)',
    'bukan url',
  ]) {
    assert.equal(isSafePageFetchUrl(bad), false, bad)
  }
})

test('URL privat atau http tidak pernah memicu fetch', async () => {
  let calls = 0
  const fetchImpl = (async () => {
    calls++
    return htmlResponse('x')
  }) as typeof fetch
  for (const u of ['http://jobs.ashbyhq.com/x', 'https://127.0.0.1/x', 'https://localhost/x', 'https://169.254.169.254/']) {
    assert.equal(await fetchPublicPageHtml(u, { fetchImpl, dnsLookup: publicDns }), null, u)
  }
  assert.equal(calls, 0)
})

test('DNS yang beresolusi ke IP privat (rebinding) ditolak sebelum fetch', async () => {
  let calls = 0
  const fetchImpl = (async () => {
    calls++
    return htmlResponse('x')
  }) as typeof fetch
  for (const address of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '192.168.0.9', '::1', 'fd12::1', '::ffff:127.0.0.1']) {
    const dnsLookup = async () => [{ address }, { address: '93.184.216.34' }]
    assert.equal(await fetchPublicPageHtml(ASHBY_URL, { fetchImpl, dnsLookup }), null, address)
  }
  assert.equal(calls, 0)
})

test('redirect ke host privat atau http divalidasi dan berhenti tanpa memanggil host itu', async () => {
  const seen: string[] = []
  const fetchImpl = (async (u: string) => {
    seen.push(u)
    return new Response(null, { status: 302, headers: { location: 'https://169.254.169.254/latest/meta-data' } })
  }) as unknown as typeof fetch
  assert.equal(await fetchPublicPageHtml(ASHBY_URL, { fetchImpl, dnsLookup: publicDns }), null)
  assert.deepEqual(seen, [ASHBY_URL])

  const seen2: string[] = []
  const fetchHttp = (async (u: string) => {
    seen2.push(u)
    return new Response(null, { status: 301, headers: { location: 'http://jobs.ashbyhq.com/downgrade' } })
  }) as unknown as typeof fetch
  assert.equal(await fetchPublicPageHtml(ASHBY_URL, { fetchImpl: fetchHttp, dnsLookup: publicDns }), null)
  assert.deepEqual(seen2, [ASHBY_URL])
})

test('hop redirect yang DNS-nya privat ditolak; redirect publik diikuti sampai maksimal 3', async () => {
  const dnsLookup = async (host: string) => (host === 'evil.example.com' ? [{ address: '10.0.0.1' }] : [{ address: '93.184.216.34' }])
  const toEvil = (async (u: string) =>
    u === ASHBY_URL
      ? new Response(null, { status: 302, headers: { location: 'https://evil.example.com/p' } })
      : htmlResponse('rahasia')) as unknown as typeof fetch
  assert.equal(await fetchPublicPageHtml(ASHBY_URL, { fetchImpl: toEvil, dnsLookup }), null)

  let n = 0
  const chain = (async () => {
    n++
    return n <= 3
      ? new Response(null, { status: 302, headers: { location: `https://a${n}.example.com/p` } })
      : htmlResponse('<title>ok</title>')
  }) as unknown as typeof fetch
  assert.equal(await fetchPublicPageHtml(ASHBY_URL, { fetchImpl: chain, dnsLookup: publicDns }), '<title>ok</title>')

  n = 0
  const tooMany = (async () => {
    n++
    return new Response(null, { status: 302, headers: { location: `https://b${n}.example.com/p` } })
  }) as unknown as typeof fetch
  assert.equal(await fetchPublicPageHtml(ASHBY_URL, { fetchImpl: tooMany, dnsLookup: publicDns }), null)
  assert.equal(n, 4)
})

test('batas ukuran: content-length dan aliran lebih dari 512 KB ditolak', async () => {
  const declared = (async () => htmlResponse('x', { headers: { 'content-length': String(600 * 1024) } })) as unknown as typeof fetch
  assert.equal(await fetchPublicPageHtml(ASHBY_URL, { fetchImpl: declared, dnsLookup: publicDns }), null)
  const big = 'a'.repeat(513 * 1024)
  const streamed = (async () => htmlResponse(big)) as unknown as typeof fetch
  assert.equal(await fetchPublicPageHtml(ASHBY_URL, { fetchImpl: streamed, dnsLookup: publicDns }), null)
  const ok = (async () => htmlResponse(ASHBY_HTML)) as unknown as typeof fetch
  assert.ok((await fetchPublicPageHtml(ASHBY_URL, { fetchImpl: ok, dnsLookup: publicDns }))?.includes('JobPosting'))
})

test('403, 404, 500, bukan HTML, fetch melempar, dan timeout semuanya null tanpa melempar', async () => {
  for (const status of [403, 404, 429, 500]) {
    const f = (async () => htmlResponse('blokir', { status })) as unknown as typeof fetch
    assert.equal(await fetchJobPageMetadata(ASHBY_URL, { fetchImpl: f, dnsLookup: publicDns }), null, String(status))
  }
  const pdf = (async () => new Response('%PDF', { status: 200, headers: { 'content-type': 'application/pdf' } })) as unknown as typeof fetch
  assert.equal(await fetchJobPageMetadata(ASHBY_URL, { fetchImpl: pdf, dnsLookup: publicDns }), null)
  const boom = (async () => {
    throw new Error('ECONNRESET')
  }) as unknown as typeof fetch
  assert.equal(await fetchJobPageMetadata(ASHBY_URL, { fetchImpl: boom, dnsLookup: publicDns }), null)
  const hang = ((_u: string, init: RequestInit) =>
    new Promise((_, reject) => {
      init.signal?.addEventListener('abort', () => reject(new Error('aborted')))
    })) as unknown as typeof fetch
  const t0 = Date.now()
  assert.equal(await fetchJobPageMetadata(ASHBY_URL, { fetchImpl: hang, dnsLookup: publicDns, timeoutMs: 80 }), null)
  assert.ok(Date.now() - t0 < 2_000)
})

test('fetch mengirim redirect manual, tanpa cookie, dengan batas waktu', async () => {
  let init: RequestInit | undefined
  const f = (async (_u: string, i: RequestInit) => {
    init = i
    return htmlResponse(ASHBY_HTML)
  }) as unknown as typeof fetch
  const meta = await createJobPageFetcher({ fetchImpl: f, dnsLookup: publicDns })(ASHBY_URL)
  assert.equal(meta?.company, 'BJAK')
  assert.equal(init?.redirect, 'manual')
  assert.ok(init?.signal)
  const headers = init?.headers as Record<string, string>
  assert.equal(headers.Cookie, undefined)
  assert.equal(headers.Authorization, undefined)
})

// ───────────────────────────────────────────────────────────── integrasi parser

const pageFetcherFor = (html: string, calls?: string[]) =>
  createJobPageFetcher({
    fetchImpl: (async (u: string) => {
      calls?.push(u)
      return htmlResponse(html)
    }) as unknown as typeof fetch,
    dnsLookup: publicDns,
  })

test('kasus UAT-015: tautan Ashby saja (bjakcareer) terbaca "Applied AI Engineer" di BJAK', async () => {
  const calls: string[] = []
  const r = await parseOffPortalPostingWithAi(
    { sourceUrl: ASHBY_URL, sourceType: 'off_portal_link' },
    new Date('2026-12-05T00:00:00Z'),
    { pageFetch: pageFetcherFor(ASHBY_HTML, calls) },
  )
  assert.deepEqual(calls, [ASHBY_URL])
  assert.equal(r.jobs.length, 1)
  const j = r.jobs[0]
  assert.equal(j.title, 'Applied AI Engineer')
  assert.equal(j.company, 'BJAK')
  assert.match(j.location, /Remote/)
  assert.deepEqual(j.unreadFields, [])
  assert.equal(j.applyUrl, ASHBY_URL)
  assert.ok(j.warnings.some((w) => w.startsWith('Dibaca dari halaman lowongan')))
  assert.ok(r.warnings.includes(OFF_PORTAL_PAGE_RESULT_WARNING))
})

test('kasus UAT-015: tautan Teamtailor saja (Sdg) terbaca judul dan Social Discovery Group', async () => {
  const r = await parseOffPortalPostingWithAi({ rawText: TT_URL, sourceType: 'off_portal_link' }, new Date('2026-12-05T00:00:00Z'), {
    pageFetch: pageFetcherFor(TT_HTML),
  })
  const j = r.jobs[0]
  assert.equal(j.title, 'Senior Frontend Developer')
  assert.equal(j.company, 'Social Discovery Group')
  assert.deepEqual(j.unreadFields, [])
})

test('tautan Manatal saja: judul dan perusahaan dari OpenGraph, lokasi tetap belum terbaca', async () => {
  const r = await parseOffPortalPostingWithAi({ sourceUrl: MANATAL_URL, sourceType: 'off_portal_link' }, new Date('2026-12-05T00:00:00Z'), {
    pageFetch: pageFetcherFor(MANATAL_HTML),
  })
  const j = r.jobs[0]
  assert.equal(j.title, 'Android Engineer')
  assert.equal(j.company, 'Mamikos')
  assert.deepEqual(j.unreadFields, ['location'])
})

test('fetch gagal: jatuh ke parser teks (judul bawaan) tanpa melempar', async () => {
  const failing = createJobPageFetcher({
    fetchImpl: (async () => htmlResponse('blokir', { status: 403 })) as unknown as typeof fetch,
    dnsLookup: publicDns,
  })
  const r = await parseOffPortalPostingWithAi({ sourceUrl: ASHBY_URL, sourceType: 'off_portal_link' }, new Date('2026-12-05T00:00:00Z'), {
    pageFetch: failing,
  })
  assert.equal(r.jobs[0].title, 'Lowongan Off-Portal')
  assert.ok(r.jobs[0].unreadFields.includes('title'))
  assert.ok(!r.warnings.includes(OFF_PORTAL_PAGE_RESULT_WARNING))

  const throwing = async () => {
    throw new Error('boom')
  }
  const r2 = await parseOffPortalPostingWithAi({ sourceUrl: ASHBY_URL }, new Date('2026-12-05T00:00:00Z'), {
    pageFetch: throwing,
    log: () => {},
  })
  assert.equal(r2.jobs[0].title, 'Lowongan Off-Portal')
})

test('teks lowongan yang sudah memuat judul tidak memicu fetch dan tidak ditimpa', async () => {
  const calls: string[] = []
  const r = await parseOffPortalPostingWithAi(
    {
      rawText: `Applied AI Engineer - BJAK\nLokasi: Indonesia (Remote)\nFull-time\nApply: ${ASHBY_URL}`,
      sourceType: 'off_portal_caption',
    },
    new Date('2026-12-05T00:00:00Z'),
    { pageFetch: pageFetcherFor(TT_HTML, calls) },
  )
  assert.deepEqual(calls, [])
  assert.equal(r.jobs[0].title, 'Applied AI Engineer')
  assert.ok(!r.warnings.includes(OFF_PORTAL_PAGE_RESULT_WARNING))
})

test('tautan postingan sosial, LinkedIn, atau host privat tidak pernah di-fetch server', async () => {
  const calls: string[] = []
  const pageFetch = pageFetcherFor(ASHBY_HTML, calls)
  for (const u of [
    'https://www.linkedin.com/jobs/view/123456789',
    'https://x.com/someone/status/1234567890',
    'https://www.instagram.com/p/Cabc123/',
    'https://127.0.0.1/job',
    'http://jobs.ashbyhq.com/bjakcareer/abc',
  ]) {
    await parseOffPortalPostingWithAi({ sourceUrl: u, sourceType: 'off_portal_link' }, new Date('2026-12-05T00:00:00Z'), { pageFetch })
  }
  assert.deepEqual(calls, [])
})

test('tanpa pageFetch perilaku lama tidak berubah', async () => {
  const r = await parseOffPortalPostingWithAi({ sourceUrl: ASHBY_URL }, new Date('2026-12-05T00:00:00Z'), {})
  assert.equal(r.jobs[0].title, 'Lowongan Off-Portal')
  assert.equal(r.jobs[0].company, 'Bjakcareer')
})

// ───────────────────────────────────────────────────────────── rute API

async function appWith(offPortalPageFetch: unknown) {
  const app = Fastify()
  app.addHook('preHandler', async (req) => {
    ;(req as any).user = { id: 'user-1' }
  })
  await app.register(jobRoutes, {
    prefix: '/api/jobs',
    db: {} as any,
    offPortalAi: null,
    ...(offPortalPageFetch === undefined ? {} : { offPortalPageFetch: offPortalPageFetch as any }),
  })
  return app
}

test('POST /off-portal/parse dengan tautan saja: metadata halaman masuk ke pratinjau', async () => {
  const app = await appWith(pageFetcherFor(ASHBY_HTML))
  const res = await app.inject({ method: 'POST', url: '/api/jobs/off-portal/parse', payload: { sourceUrl: ASHBY_URL } })
  assert.equal(res.statusCode, 200)
  const body = res.json()
  assert.equal(body.jobs[0].title, 'Applied AI Engineer')
  assert.equal(body.jobs[0].company, 'BJAK')
  assert.ok(body.warnings.includes(OFF_PORTAL_PAGE_RESULT_WARNING))
  await app.close()
})

test('POST /off-portal/parse: pengambil halaman melempar atau diblokir tetap 200 dengan parser teks', async () => {
  const blocked = await appWith(async () => {
    throw new Error('connect ETIMEDOUT')
  })
  const a = await blocked.inject({ method: 'POST', url: '/api/jobs/off-portal/parse', payload: { sourceUrl: ASHBY_URL } })
  assert.equal(a.statusCode, 200)
  assert.equal(a.json().jobs[0].title, 'Lowongan Off-Portal')
  await blocked.close()

  const forbidden = await appWith(
    createJobPageFetcher({
      fetchImpl: (async () => htmlResponse('Access denied', { status: 403 })) as unknown as typeof fetch,
      dnsLookup: publicDns,
    }),
  )
  const b = await forbidden.inject({ method: 'POST', url: '/api/jobs/off-portal/parse', payload: { sourceUrl: TT_URL } })
  assert.equal(b.statusCode, 200)
  assert.equal(b.json().jobs[0].title, 'Lowongan Off-Portal')
  await forbidden.close()
})

test('POST /off-portal/parse tanpa opsi di tes (db suntikan): tidak membuka jaringan', async () => {
  const app = await appWith(undefined)
  const res = await app.inject({ method: 'POST', url: '/api/jobs/off-portal/parse', payload: { sourceUrl: ASHBY_URL } })
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().jobs[0].title, 'Lowongan Off-Portal')
  await app.close()
})
