import test from 'node:test'
import assert from 'node:assert/strict'
import { GlintsMCPClient, isGlintsDecoy } from '../glints/index.js'

// Uji 1 Des 2026: fetch server-ke-server ke GraphQL Glints mendapat 200, tetapi `SearchTerm` diabaikan. Untuk kueri apa pun
// ("Data Analyst", "MySQL", "Prompting") balasannya empat lowongan umpan yang sama. Dari halaman glints.com hasilnya benar.

const item = (id: string, title: string) => ({
  id,
  title,
  company: { name: 'PT Contoh', brandName: null },
  city: { name: 'Jakarta' },
  country: { code: 'ID', name: 'Indonesia' },
  salaries: [],
  createdAt: '2026-11-30T00:00:00Z',
})
const DECOY = [item('d1', 'DESK COLLECTION BANK MANDIRI PENEMPATAN JAKARTA PUSAT'), item('d2', 'CALL CENTER PENEMPATAN YOGYAKARTA (INTERNSHIP)')]
const RELEVANT = [item('r1', 'Data Analyst'), item('r2', 'Senior Data Analyst')]
const gql = (list: unknown[]) => ({ data: { searchJobsV3: { jobsInPage: list, hasMore: false } } })

test('isGlintsDecoy: ada kata kunci dan lowongan, tetapi tidak satu pun judul memuat tokennya', () => {
  const asJobs = (list: ReturnType<typeof item>[]) => list.map((x) => ({ title: x.title }) as any)
  assert.equal(isGlintsDecoy(asJobs(DECOY), 'Data Analyst'), true)
  assert.equal(isGlintsDecoy(asJobs(RELEVANT), 'Data Analyst'), false)
  // Satu token cocok sudah cukup (kueri profil multi-kata).
  assert.equal(isGlintsDecoy(asJobs(RELEVANT), 'Data Python Tableau'), false)
  assert.equal(isGlintsDecoy(asJobs(DECOY), ''), false, 'tanpa kata kunci bukan umpan')
  assert.equal(isGlintsDecoy([], 'Data Analyst'), false, 'hasil kosong bukan umpan')
})

test('Glints: balasan fetch umpan -> jalur browser dipakai dan hasilnya dikembalikan', async () => {
  let browserCalls = 0
  const client = new GlintsMCPClient({
    browserRunner: async () => {
      browserCalls++
      return gql(RELEVANT)
    },
  })
  ;(client as any).fetch = async () => gql(DECOY)
  const res = await client.searchJobs({ keywords: 'Data Analyst' })
  assert.equal(res.success, true)
  assert.equal(browserCalls, 1)
  assert.equal(res.data.via, 'browser')
  assert.deepEqual(
    res.data.jobs.map((j: any) => j.title),
    ['Data Analyst', 'Senior Data Analyst'],
  )
})

test('Glints: balasan fetch yang relevan tidak memicu browser', async () => {
  let browserCalls = 0
  const client = new GlintsMCPClient({
    browserRunner: async () => {
      browserCalls++
      return gql([])
    },
  })
  ;(client as any).fetch = async () => gql(RELEVANT)
  const res = await client.searchJobs({ keywords: 'Data Analyst' })
  assert.equal(browserCalls, 0)
  assert.equal(res.data.via, 'fetch')
  assert.equal(res.data.jobs.length, 2)
})

test('Glints: browser gagal saat balasan umpan -> hasil fetch tetap dikembalikan (filter agregator membuangnya)', async () => {
  const client = new GlintsMCPClient({
    browserRunner: async () => {
      throw new Error('chromium tidak ada')
    },
  })
  ;(client as any).fetch = async () => gql(DECOY)
  const res = await client.searchJobs({ keywords: 'Data Analyst' })
  assert.equal(res.success, true)
  assert.equal(res.data.via, 'fetch')
  assert.equal(res.data.jobs.length, 2)
})

test('Glints: GLINTS_BROWSER_FALLBACK=false mematikan jalur browser untuk balasan umpan', async () => {
  const prev = process.env.GLINTS_BROWSER_FALLBACK
  process.env.GLINTS_BROWSER_FALLBACK = 'false'
  try {
    let browserCalls = 0
    const client = new GlintsMCPClient({
      browserRunner: async () => {
        browserCalls++
        return gql(RELEVANT)
      },
    })
    ;(client as any).fetch = async () => gql(DECOY)
    await client.searchJobs({ keywords: 'Data Analyst' })
    assert.equal(browserCalls, 0)
  } finally {
    if (prev === undefined) delete process.env.GLINTS_BROWSER_FALLBACK
    else process.env.GLINTS_BROWSER_FALLBACK = prev
  }
})
