import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fallbackTokens, MAX_FALLBACK_TOKENS, searchWithTokenFallback } from '../shared/token-fallback.js'
import { DeallsMCPClient } from '../dealls/index.js'
import { GlintsMCPClient } from '../glints/index.js'
import { KalibrrMCPClient } from '../kalibrr/index.js'
import { JobStreetMCPClient } from '../jobstreet/index.js'
import { SmartRecruitersMCPClient } from '../smartrecruiters/index.js'

/**
 * Portal yang mengirim kueri ke server (Dealls, Glints, Kalibrr, JobStreet) mencocokkan kueri sebagai satu frasa.
 * Kueri utuh yang kosong diulang per kata (maks. 3 permintaan tambahan) lalu digabung tanpa duplikat.
 * Semua tanpa jaringan: fetch tiap klien diganti tiruan. Data uji sintetis.
 */

test('fallbackTokens: maksimal 3 token bermakna berurutan (judul dulu), tanpa duplikat; satu token tidak diulang', () => {
  assert.equal(MAX_FALLBACK_TOKENS, 3)
  assert.deepEqual(fallbackTokens('Security Compliance Manajemen Risiko Pemahaman Dasar ISO 27001'), ['security', 'compliance', 'manajemen'])
  assert.deepEqual(fallbackTokens('Data Analyst SQL Python Tableau'), ['data', 'analyst', 'sql'])
  assert.deepEqual(fallbackTokens('the Data data of Analyst'), ['data', 'analyst'])
  assert.deepEqual(fallbackTokens('Prompting'), [])
  assert.deepEqual(fallbackTokens('Engineer engineer'), [])
  assert.deepEqual(fallbackTokens(''), [])
  assert.deepEqual(fallbackTokens(undefined), [])
})

test('searchWithTokenFallback: kueri utuh berhasil -> satu panggilan; kosong -> per kata, gabung tanpa duplikat', async () => {
  const calls: Array<string | undefined> = []
  const j = (url: string) => ({ url, id: url })
  // Semua token 1 huruf: tidak ada token bermakna, jadi kueri kosong tidak memicu percobaan ulang.
  const r = await searchWithTokenFallback('a b c d', async (q) => {
    calls.push(q)
    return []
  })
  assert.equal(r.mode, 'full')
  assert.deepEqual(calls, ['a b c d'])

  calls.length = 0
  const q2: Record<string, Array<{ url: string; id: string }>> = {
    'aa bb cc dd': [],
    aa: [j('https://x/1')],
    bb: [j('https://x/1'), j('https://X/2')],
    cc: [j('https://x/3')],
    dd: [j('https://x/4')],
  }
  const r2 = await searchWithTokenFallback('aa bb cc dd', async (q) => {
    calls.push(q)
    return q2[q ?? ''] ?? []
  })
  assert.equal(r2.mode, 'tokens')
  assert.deepEqual(calls, ['aa bb cc dd', 'aa', 'bb', 'cc']) // paling banyak 3 kata, 'dd' tidak dicoba
  assert.deepEqual(r2.tokens, ['aa', 'bb', 'cc'])
  assert.deepEqual(r2.jobs.map((x) => x.url), ['https://x/1', 'https://X/2', 'https://x/3'])

  calls.length = 0
  const r3 = await searchWithTokenFallback('aa bb', async (q) => {
    calls.push(q)
    return [j('https://x/full')]
  })
  assert.equal(r3.mode, 'full')
  assert.deepEqual(calls, ['aa bb']) // kueri utuh ada hasil: tanpa permintaan tambahan
})

test('searchWithTokenFallback: kegagalan satu kata diabaikan, semua gagal dilempar, kueri utuh gagal tidak diulang, canRetry=false', async () => {
  const calls: Array<string | undefined> = []
  const ok = await searchWithTokenFallback('aa bb cc', async (q) => {
    calls.push(q)
    if (q === 'aa') throw new Error('timeout')
    return q === 'bb' ? [{ url: 'https://x/b', id: 'b' }] : []
  })
  assert.equal(ok.mode, 'tokens')
  assert.equal(ok.jobs.length, 1)
  assert.deepEqual(calls, ['aa bb cc', 'aa', 'bb', 'cc'])

  await assert.rejects(
    searchWithTokenFallback('aa bb', async (q) => {
      if (q !== 'aa bb') throw new Error(`gagal ${q}`)
      return []
    }),
    /gagal aa/,
  )

  const fullFail: Array<string | undefined> = []
  await assert.rejects(
    searchWithTokenFallback('aa bb', async (q) => {
      fullFail.push(q)
      throw new Error('HTTP 500')
    }),
    /HTTP 500/,
  )
  assert.deepEqual(fullFail, ['aa bb'])

  const noRetry: Array<string | undefined> = []
  const r = await searchWithTokenFallback('aa bb', async (q) => (noRetry.push(q), []), () => false)
  assert.equal(r.mode, 'full')
  assert.deepEqual(noRetry, ['aa bb'])
})

// ---- Dealls ----

const deallsDoc = (id: string, role: string) => ({
  id,
  slug: `${role.toLowerCase().replace(/\s+/g, '-')}-${id}`,
  role,
  status: 'active',
  employmentTypes: ['fullTime'],
  workplaceType: 'onsite',
  publishedAt: '2026-11-12T00:00:00Z',
  country: { name: 'Indonesia' },
  city: { name: 'Jakarta' },
  company: { name: 'PT Uji', slug: 'pt-uji' },
})

function mockDealls(byQuery: Record<string, any[]>, failOn: string[] = []) {
  const client = new DeallsMCPClient()
  const calls: Array<{ search: string | null; page: string | null; limit: string | null }> = []
  ;(client as any).fetch = async (u: string) => {
    const q = new URL(u).searchParams
    const search = q.get('search')
    calls.push({ search, page: q.get('page'), limit: q.get('limit') })
    if (failOn.includes(search ?? '')) throw new Error('HTTP 429')
    const docs = byQuery[search ?? ''] ?? []
    return { data: { docs, totalDocs: docs.length, totalPages: 1, page: 1 } }
  }
  return { client, calls }
}

test('Dealls: kueri utuh kosong diulang per kata (maks. 3), digabung tanpa duplikat, halaman dan limit ikut', async () => {
  const A = deallsDoc('1', 'Database Administrator')
  const B = deallsDoc('2', 'Backend Engineer')
  const { client, calls } = mockDealls({ mysql: [A], postgresql: [A, B] })
  const res = await client.searchJobs({ keywords: 'MySQL PostgreSQL Supabase Docker', page: 2, limit: 20 })
  assert.equal(res.success, true)
  assert.deepEqual(calls.map((c) => c.search), ['MySQL PostgreSQL Supabase Docker', 'mysql', 'postgresql', 'supabase'])
  assert.ok(calls.every((c) => c.page === '2' && c.limit === '20'))
  assert.deepEqual(res.data.jobs.map((j: any) => j.id), ['1', '2'])
  assert.equal(res.data.keywordMode, 'tokens')
  assert.equal(res.data.totalAvailable, null)
  assert.equal(res.data.total, 2)
})

test('Dealls: kueri utuh ada hasil -> satu permintaan; satu kata kosong -> tidak diulang; kueri kosong tanpa search', async () => {
  const A = deallsDoc('1', 'Data Analyst')
  const full = mockDealls({ 'data analyst': [A] })
  const r1 = await full.client.searchJobs({ keywords: 'data analyst' })
  assert.equal(full.calls.length, 1)
  assert.equal(r1.data.keywordMode, 'full')
  assert.equal(r1.data.totalAvailable, 1)

  const single = mockDealls({})
  const r2 = await single.client.searchJobs({ keywords: 'Prompting' })
  assert.equal(r2.success, true)
  assert.equal(single.calls.length, 1)
  assert.equal(r2.data.jobs.length, 0)

  const none = mockDealls({})
  await none.client.searchJobs({})
  assert.deepEqual(none.calls.map((c) => c.search), [null])
})

test('Dealls: galat kueri utuh tidak diulang; satu kata gagal diabaikan; semua kata gagal jadi galat', async () => {
  const failFull = mockDealls({}, ['aa bb'])
  const r1 = await failFull.client.searchJobs({ keywords: 'aa bb' })
  assert.equal(r1.success, false)
  assert.match(r1.error!, /^dealls: HTTP 429/)
  assert.equal(failFull.calls.length, 1)

  const partial = mockDealls({ bb: [deallsDoc('9', 'Analyst')] }, ['aa'])
  const r2 = await partial.client.searchJobs({ keywords: 'aa bb' })
  assert.equal(r2.success, true)
  assert.deepEqual(r2.data.jobs.map((j: any) => j.id), ['9'])

  const allFail = mockDealls({}, ['aa', 'bb'])
  const r3 = await allFail.client.searchJobs({ keywords: 'aa bb' })
  assert.equal(r3.success, false)
  assert.match(r3.error!, /^dealls: /)
})

// ---- Glints ----

const glintsItem = (id: string, title: string) => ({
  id,
  title,
  company: { name: 'PT Uji' },
  city: { name: 'Jakarta' },
  country: { code: 'ID', name: 'Indonesia' },
  salaries: [],
  createdAt: '2026-11-20T00:00:00Z',
})
const glintsPayload = (items: any[]) => ({ data: { searchJobsV3: { jobsInPage: items, hasMore: false } } })

test('Glints: kueri utuh kosong diulang per SearchTerm (maks. 3), hasil digabung tanpa duplikat', async () => {
  const client = new GlintsMCPClient()
  const terms: string[] = []
  const byTerm: Record<string, any[]> = {
    privy: [glintsItem('g1', 'Web3 Engineer')],
    wallet: [glintsItem('g1', 'Web3 Engineer'), glintsItem('g2', 'Wallet Product Manager')],
  }
  ;(client as any).fetch = async (_u: string, opts: any) => {
    const term = JSON.parse(opts.body).variables.data.SearchTerm
    terms.push(term)
    return glintsPayload(byTerm[term] ?? [])
  }
  const res = await client.searchJobs({ keywords: 'Indonesian Privy Wallet Web3', limit: 30, page: 1 })
  assert.equal(res.success, true)
  assert.deepEqual(terms, ['Indonesian Privy Wallet Web3', 'indonesian', 'privy', 'wallet'])
  assert.deepEqual(res.data.jobs.map((j: any) => j.id), ['g1', 'g2']) // g1 muncul dua kali, dihitung sekali
  assert.equal(res.data.keywordMode, 'tokens')
  assert.equal(res.data.via, 'fetch')
  assert.equal(res.data.hasMore, null)
})

test('Glints: kueri utuh ada hasil -> satu permintaan, bentuk respons lama (hasMore, via) tetap', async () => {
  const client = new GlintsMCPClient()
  let n = 0
  ;(client as any).fetch = async () => (n++, glintsPayload([glintsItem('g1', 'Data Analyst')]))
  const res = await client.searchJobs({ keywords: 'data analyst' })
  assert.equal(n, 1)
  assert.equal(res.data.keywordMode, 'full')
  assert.equal(res.data.hasMore, false)
  assert.equal(res.data.via, 'fetch')
  assert.equal(res.data.jobs[0].work_type, 'on-site') // nilai enum DB tetap bawaan
  assert.equal(res.data.jobs[0].work_type_known, false)
})

test('Glints: jalur browser (mahal) tidak diulang per kata; galat tetap berawalan "glints:"', async () => {
  const saved = process.env.GLINTS_BROWSER_FALLBACK
  delete process.env.GLINTS_BROWSER_FALLBACK
  try {
    let browserRuns = 0
    const client = new GlintsMCPClient({ browserRunner: async () => (browserRuns++, glintsPayload([])) })
    ;(client as any).fetch = async () => {
      throw new Error('HTTP 403')
    }
    const res = await client.searchJobs({ keywords: 'aa bb cc' })
    assert.equal(res.success, true)
    assert.equal(browserRuns, 1)
    assert.equal(res.data.via, 'browser')
    assert.equal(res.data.keywordMode, 'full')

    process.env.GLINTS_BROWSER_FALLBACK = 'false'
    const failing = new GlintsMCPClient()
    ;(failing as any).fetch = async () => {
      throw new Error('HTTP 403')
    }
    const bad = await failing.searchJobs({ keywords: 'aa bb' })
    assert.deepEqual(bad, { success: false, error: 'glints: HTTP 403' })

    const odd = new GlintsMCPClient()
    ;(odd as any).fetch = async () => ({ errors: [{ message: 'rate limited' }] })
    const r = await odd.searchJobs({ keywords: 'aa' })
    assert.deepEqual(r, { success: false, error: 'glints: respons tidak terduga — rate limited' })
  } finally {
    if (saved === undefined) delete process.env.GLINTS_BROWSER_FALLBACK
    else process.env.GLINTS_BROWSER_FALLBACK = saved
  }
})

// ---- Kalibrr dan JobStreet ----

test('Kalibrr: kueri utuh kosong diulang per kata lewat parameter text; offset dan country tetap', async () => {
  const client = new KalibrrMCPClient()
  const texts: Array<string | null> = []
  ;(client as any).fetch = async (u: string) => {
    const q = new URL(u).searchParams
    texts.push(q.get('text'))
    assert.equal(q.get('country'), 'Indonesia')
    assert.equal(q.get('offset'), '50')
    const jobs = q.get('text') === 'mysql' ? [{ id: 1, name: 'DBA', slug: 'dba', company: { name: 'PT Uji', code: 'ptuji' }, description: 'MySQL', google_location: { address_components: { city: 'Jakarta', country: 'Indonesia' } } }] : []
    return { jobs, count: jobs.length }
  }
  const res = await client.searchJobs({ keywords: 'MySQL PostgreSQL Supabase', limit: 50, page: 2 })
  assert.deepEqual(texts, ['MySQL PostgreSQL Supabase', 'mysql', 'postgresql', 'supabase'])
  assert.equal(res.data.jobs.length, 1)
  assert.equal(res.data.keywordMode, 'tokens')
})

test('JobStreet: kueri utuh kosong diulang per kata; where hanya untuk satu lokasi, tidak untuk daftar kota atau "Indonesia"', async () => {
  const item = (id: string) => ({ id, title: 'Data Analyst', advertiser: { description: 'PT Uji' }, locations: [{ label: 'Jakarta' }], teaser: 'x', workTypes: ['Full time'], listingDate: '2026-11-01T00:00:00Z' })
  const run = async (location: string | undefined, keywords = 'aa bb') => {
    const client = new JobStreetMCPClient()
    const seen: Array<{ keywords: string | null; where: string | null }> = []
    ;(client as any).fetch = async (u: string) => {
      const q = new URL(u).searchParams
      seen.push({ keywords: q.get('keywords'), where: q.get('where') })
      return { data: q.get('keywords') === 'bb' ? [item('1')] : [], totalCount: 0 }
    }
    const res = await client.searchJobs({ keywords, location })
    return { res, seen }
  }

  const single = await run('Jakarta')
  assert.deepEqual(single.seen.map((s) => s.keywords), ['aa bb', 'aa', 'bb'])
  assert.ok(single.seen.every((s) => s.where === 'Jakarta'))
  assert.equal(single.res.data.jobs.length, 1)
  assert.equal(single.res.data.keywordMode, 'tokens')

  const multi = await run('Yogyakarta, Jakarta, Medan')
  assert.ok(multi.seen.every((s) => s.where === null), 'daftar beberapa kota tidak dikirim sebagai where')
  const country = await run('Indonesia')
  assert.ok(country.seen.every((s) => s.where === null))
  const qualified = await run('Jakarta, Indonesia') // satu kota dengan keterangan negara: perilaku lama
  assert.ok(qualified.seen.every((s) => s.where === 'Jakarta, Indonesia'))
})

// ---- SmartRecruiters ----

const srPosting = (id: string, name: string, city: string, country: string) => ({
  id,
  name,
  company: { identifier: 'acme', name: 'Acme' },
  location: { city, country, fullLocation: `${city}, ${country}`, remote: false },
  releasedDate: '2026-11-01T00:00:00Z',
  typeOfEmployment: { label: 'Full-time' },
  department: { label: 'Tech' },
})

test('SmartRecruiters: filter lokasi dan urut skor dulu, baru dipotong ke N teratas (bukan N pertama dari API)', async () => {
  const client = new SmartRecruitersMCPClient()
  ;(client as any).fetch = async (u: string) => {
    if (u.includes('/postings?')) {
      return {
        content: [
          srPosting('s1', 'Data Analyst', 'Singapore', 'Singapore'),
          srPosting('s2', 'Data Analyst', 'Singapore', 'Singapore'),
          srPosting('s3', 'Data Scientist', 'Singapore', 'Singapore'),
          srPosting('j1', 'Accountant', 'Jakarta', 'Indonesia'),
          srPosting('j2', 'SQL Developer', 'Jakarta', 'Indonesia'),
          srPosting('j3', 'Data Analyst', 'Jakarta', 'Indonesia'),
          srPosting('j4', 'Data Analyst SQL', 'Jakarta', 'Indonesia'),
        ],
      }
    }
    return {} // detail: tanpa jobAd, deskripsi ringkasan judul dibiarkan
  }
  const res = await client.searchJobs({ company: 'acme', keywords: 'Data Analyst SQL Tableau', location: 'Indonesia', limit: 2 })
  assert.equal(res.success, true)
  // Dulu: 2 pertama cocok kata kunci menurut urutan API = s1, s2 (Singapore) -> dibuang aggregator -> 0 hasil.
  assert.deepEqual(res.data.jobs.map((j: any) => j.id), ['j4', 'j3'])
  assert.equal(res.data.totalOnBoard, 7)

  // Tanpa lokasi: Singapore ikut dan urutan murni menurut skor kata kunci (stabil untuk skor sama).
  const anywhere = await client.searchJobs({ company: 'acme', keywords: 'Data Analyst SQL Tableau', limit: 3 })
  assert.deepEqual(anywhere.data.jobs.map((j: any) => j.id), ['j4', 's1', 's2'])
})
