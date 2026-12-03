import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BaseMCPClient, MCPResponse, SearchParams, JobPosting } from '../shared/types.js'
import { compareKeywordScore, keywordScore, matchesKeywords, tokenize } from '../shared/utils.js'
import { mcpRegistry } from '../../services/mcp-registry.js'
import { aggregateJobs } from '../../services/job-aggregation.service.js'

/**
 * Kata kunci sebagai relevansi, bukan AND. Kueri dari profil ("Data Analyst SQL Python Tableau") jarang muncul
 * utuh di satu lowongan; sebelumnya itu menghasilkan 0 lowongan. Semua data uji sintetis, tanpa jaringan.
 */

const QUERY = 'Data Analyst SQL Python Tableau'

test('keywordScore: token judul berbobot 3, deskripsi 1; semua cocok = all true dan skor tertinggi', () => {
  const titleOnly = keywordScore({ title: 'Data Analyst', description: '' }, QUERY)
  assert.deepEqual(titleOnly, { score: 40, matched: 2, total: 5, all: false }) // (3+3) / 15

  const full = keywordScore({ title: 'Senior Data Analyst', description: 'SQL Python Tableau dashboard' }, QUERY)
  assert.deepEqual(full, { score: 60, matched: 5, total: 5, all: true }) // (3+3+1+1+1) / 15
  assert.ok(full.score > titleOnly.score)

  const inTitle = keywordScore({ title: 'Python Dev', description: '' }, 'python')
  const inDesc = keywordScore({ title: 'Dev', description: 'python' }, 'python')
  assert.equal(inTitle.score, 100)
  assert.equal(inDesc.score, 33.33)
  assert.ok(inTitle.score > inDesc.score, 'hit judul lebih berat daripada hit deskripsi')

  const none = keywordScore({ title: 'Akuntan', description: 'Pembukuan' }, QUERY)
  assert.deepEqual(none, { score: 0, matched: 0, total: 5, all: false })
})

test('keywordScore: stopword (EN+ID) dan token 1 huruf diabaikan, token 2 huruf (qa, ai, hr) dipakai, duplikat dihitung sekali', () => {
  assert.deepEqual(tokenize('Data and Analyst of the untuk yang dan di'), ['data', 'analyst'])
  assert.equal(keywordScore({ title: 'Data Analyst' }, 'Data & Analyst').total, 2)
  assert.equal(keywordScore({ title: 'Research Development' }, 'Research & Development').total, 2)
  // 1 huruf: R, C, & diabaikan sehingga tidak ada token bermakna.
  assert.equal(keywordScore({ title: 'R Developer' }, 'R').total, 0)
  for (const q of ['qa', 'AI', 'hr', 'UI', 'ux']) assert.equal(keywordScore({ title: 'x' }, q).total, 1, q)
  const qa = keywordScore({ title: 'QA Engineer', description: '' }, 'QA')
  assert.deepEqual(qa, { score: 100, matched: 1, total: 1, all: true })
  assert.equal(keywordScore({ title: 'SQL Developer' }, 'sql SQL Sql').total, 1)
})

test('keywordScore: kueri kosong atau hanya stopword = tidak ada token, semua lowongan setara (all true, skor 0)', () => {
  for (const q of [undefined, '', '   ', 'the of and untuk yang', '& a']) {
    assert.deepEqual(keywordScore({ title: 'Apa saja' }, q), { score: 0, matched: 0, total: 0, all: true }, String(q))
  }
})

// UAT-038 (3 Des 2026): perilaku longgar 1 Des 2026 ini kini adalah mode 'relevance', dipakai untuk kueri turunan profil
// dan Pengaturan Otomasi. Kata kunci ketikan pengguna memakai mode 'title' (lihat greenhouse-discovery.test.ts).
test("matchesKeywords mode 'relevance': lolos bila SATU token bermakna cocok; tidak ada yang cocok ditolak; kueri kosong lolos", () => {
  const job = { title: 'Senior Data Analyst', description: 'SQL, Python, Tableau dashboard untuk tim bisnis' }
  assert.ok(matchesKeywords(job, 'data analyst', 'relevance'))
  assert.ok(matchesKeywords(job, QUERY, 'relevance'))
  assert.ok(matchesKeywords({ title: 'Backend Developer', description: 'Kami memakai SQL' }, QUERY, 'relevance'), 'cocok sebagian lolos')
  assert.ok(matchesKeywords({ title: 'Data Entry' }, 'Data Analyst', 'relevance'), 'satu dari dua token cukup')
  assert.ok(!matchesKeywords(job, 'frontend developer', 'relevance'))
  assert.ok(!matchesKeywords({ title: 'Akuntan', description: 'Pembukuan' }, QUERY, 'relevance'))
  assert.ok(matchesKeywords({ title: 'Apa saja' }, '', 'relevance'))
  assert.ok(matchesKeywords({ title: 'Apa saja' }, undefined, 'relevance'))
  assert.ok(matchesKeywords({ title: 'Apa saja' }, 'the of and', 'relevance'))
})

test("matchesKeywords mode 'relevance': kueri turunan profil dari log produksi tidak lagi menolak semua lowongan", () => {
  assert.ok(matchesKeywords({ title: 'Database Administrator', description: 'Mengelola MySQL' }, 'MySQL PostgreSQL Supabase', 'relevance'))
  assert.ok(matchesKeywords({ title: 'Prompt Engineer', description: 'Prompting LLM' }, 'Prompting', 'relevance'))
  assert.ok(
    matchesKeywords(
      { title: 'Compliance Officer', description: 'ISO 27001 dan manajemen risiko' },
      'Security Compliance Manajemen Risiko Pemahaman Dasar ISO 27001',
      'relevance',
    ),
  )
  assert.ok(!matchesKeywords({ title: 'Barista', description: 'Kopi' }, 'Indonesian Privy Wallet Web3', 'relevance'))
})

test('compareKeywordScore: cocok semua token dulu, lalu skor menurun', () => {
  const allLow = { all: true, score: 20 }
  const partialHigh = { all: false, score: 80 }
  assert.ok(compareKeywordScore(allLow, partialHigh) < 0, 'cocok semua di atas cocok sebagian walau skor lebih kecil')
  assert.ok(compareKeywordScore({ all: false, score: 80 }, { all: false, score: 20 }) < 0)
  assert.equal(compareKeywordScore({ all: true, score: 0 }, { all: true, score: 0 }), 0)
})

// ---- tingkat agregasi ----

const job = (p: Partial<JobPosting> & { id: string; title: string }): JobPosting => ({
  company: 'PT Uji',
  location: 'Jakarta, Indonesia',
  description: '',
  url: `https://example.test/kw/${p.id}`,
  ...p,
})

class KwAts extends BaseMCPClient {
  name = 'kwats'
  baseUrl = 'https://kw.ats'
  displayName = 'Kw ATS'
  kind = 'ats' as const
  requiresCompany = true
  async searchJobs(_p: SearchParams): Promise<MCPResponse> {
    // Klien ATS asli menyaring dengan matchesKeywords sebelum mengembalikan; di sini semua dikembalikan
    // supaya filter lanjutan di aggregator ikut teruji.
    return {
      success: true,
      data: {
        jobs: [
          job({ id: 'a-sql', title: 'Backend Developer', description: 'Kami memakai SQL untuk laporan' }),
          job({ id: 'a-da', title: 'Data Analyst', description: '' }),
          job({ id: 'a-none', title: 'Receptionist', description: 'Front office' }),
          job({ id: 'a-full', title: 'Senior Data Analyst', description: 'SQL Python Tableau dashboard' }),
        ],
      },
    }
  }
  async getJobDetails(): Promise<MCPResponse> {
    return { success: false, error: 'n/a' }
  }
}

class KwBoard extends BaseMCPClient {
  name = 'kwboard'
  baseUrl = 'https://kw.board'
  displayName = 'Kw Board'
  kind = 'board' as const
  async searchJobs(): Promise<MCPResponse> {
    return {
      success: true,
      data: {
        jobs: [
          job({ id: 'b-sql', title: 'SQL Developer', description: 'SQL Developer — PT Uji (Jakarta)' }),
          job({ id: 'b-da', title: 'Data Analyst', description: 'Data Analyst — PT Uji (Jakarta)' }),
          job({ id: 'b-none', title: 'Receptionist', description: 'Receptionist — PT Uji (Jakarta)' }),
        ],
      },
    }
  }
  async getJobDetails(): Promise<MCPResponse> {
    return { success: false, error: 'n/a' }
  }
}

class KwTie extends BaseMCPClient {
  name = 'kwtie'
  baseUrl = 'https://kw.tie'
  displayName = 'Kw Tie'
  kind = 'board' as const
  async searchJobs(): Promise<MCPResponse> {
    return {
      success: true,
      data: {
        jobs: [
          job({ id: 't-old', title: 'Data Analyst', posted_at: '2026-10-01T00:00:00Z' }),
          job({ id: 't-new', title: 'Data Analyst', posted_at: '2026-11-20T00:00:00Z' }),
        ],
      },
    }
  }
  async getJobDetails(): Promise<MCPResponse> {
    return { success: false, error: 'n/a' }
  }
}

mcpRegistry.register('kwats', new KwAts())
mcpRegistry.register('kwboard', new KwBoard())
mcpRegistry.register('kwtie', new KwTie())

test('aggregateJobs: kueri gaya profil "Data Analyst SQL Python Tableau" tidak 0, "Data Analyst" di atas yang hanya cocok "SQL"', async () => {
  const r = await aggregateJobs({
    keywords: QUERY,
    keywordMode: 'relevance', // kueri turunan profil (UAT-038: kata kunci ketikan memakai mode 'title')
    location: 'Indonesia',
    platforms: ['kwats', 'kwboard'],
    companies: { kwats: ['acme'] },
    nowMs: Date.parse('2026-11-25T00:00:00Z'),
  })

  const ats = r.stats.find((s) => s.platform === 'kwats')!
  assert.equal(ats.fetched, 4)
  assert.equal(ats.afterFilter, 3) // Receptionist tidak cocok satu token pun; cocok sebagian tetap lolos (dulu semuanya 0)
  const board = r.stats.find((s) => s.platform === 'kwboard')!
  assert.equal(board.afterFilter, 3) // portal board tidak disaring kata kunci di aggregator

  const ids = r.jobs.map((j) => j.id)
  assert.equal(ids[0], 'a-full', 'cocok semua token paling atas')
  assert.equal(r.jobs[0].keyword_all_matched, true)
  assert.equal(r.jobs[0].keyword_score, 60)
  assert.ok(r.jobs.slice(1).every((j) => j.keyword_all_matched === false))

  const pos = (id: string) => ids.indexOf(id)
  assert.ok(pos('a-da') < pos('b-sql') && pos('b-da') < pos('b-sql'), 'berjudul "Data Analyst" (2 token di judul) di atas "SQL Developer" (1 token di judul)')
  assert.ok(pos('b-sql') < pos('a-sql'), 'SQL di judul di atas SQL hanya di deskripsi')
  assert.ok(pos('a-sql') < pos('b-none'), 'cocok sebagian di atas tidak cocok sama sekali')

  // Urutan keyword-first: skor kata kunci tidak pernah naik ke bawah (all-matched dulu).
  for (let i = 1; i < r.jobs.length; i++) {
    const a = r.jobs[i - 1]
    const b = r.jobs[i]
    assert.ok(compareKeywordScore({ all: a.keyword_all_matched!, score: a.keyword_score! }, { all: b.keyword_all_matched!, score: b.keyword_score! }) <= 0)
  }
})

test('aggregateJobs: batas per sumber dipotong SETELAH diurutkan menurut kata kunci', async () => {
  const r = await aggregateJobs({
    keywords: QUERY,
    keywordMode: 'relevance',
    location: 'Indonesia',
    platforms: ['kwats'],
    companies: { kwats: ['acme'] },
    limitPerSource: 2,
  })
  assert.deepEqual(r.jobs.map((j) => j.id), ['a-full', 'a-da']) // a-sql (cocok terlemah) terpotong, bukan yang di urutan API paling akhir
  assert.equal(r.stats[0].afterFilter, 2)
})

test('aggregateJobs: kata kunci sama -> urutan lama (tanggal terbit) jadi penentu', async () => {
  const r = await aggregateJobs({ keywords: 'data analyst', location: 'any', platforms: ['kwtie'], nowMs: Date.parse('2026-11-25T00:00:00Z') })
  assert.deepEqual(r.jobs.map((j) => j.id), ['t-new', 't-old'])
  assert.equal(r.jobs[0].keyword_score, r.jobs[1].keyword_score)
})

test('aggregateJobs: tanpa kata kunci semua lowongan setara dan urutan lama tetap berlaku', async () => {
  const r = await aggregateJobs({ keywords: '', location: 'any', platforms: ['kwtie'], nowMs: Date.parse('2026-11-25T00:00:00Z') })
  assert.ok(r.jobs.every((j) => j.keyword_all_matched === true && j.keyword_score === 0))
  assert.deepEqual(r.jobs.map((j) => j.id), ['t-new', 't-old'])
})
