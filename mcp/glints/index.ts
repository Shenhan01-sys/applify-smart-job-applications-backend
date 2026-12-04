import { BaseMCPClient, BROWSER_LIKE_USER_AGENT, JobPosting, MCPResponse, SearchParams } from '../shared/types.js'
import { experienceFields, matchesKeywords, workTypeFields } from '../shared/utils.js'
import { chromiumLaunchOptions } from '../shared/browser.js'
import { searchWithTokenFallback } from '../shared/token-fallback.js'
import { periodFromMode, salaryFields, sanitizeSalary, type ParsedSalary } from '../../services/salary.js'

/**
 * Glints — platform karier populer di Indonesia (juga SG/MY/VN).
 *
 * Sumber data: GraphQL publik `searchJobsV3` yang dipakai halaman eksplor Glints:
 *   POST https://glints.com/api/v2-alc/graphql?op=searchJobsV3
 *   variables.data = { SearchTerm, CountryCode: 'ID', includeExternalJobs, pageSize, page }
 *   -> data.searchJobsV3 { jobsInPage[ {id,title,company{name,brandName},city{name},
 *                                      country{code,name},salaries[],createdAt} ], hasMore }
 * Query & header mengikuti provider glints pada career-ops (MIT). Catatan mereka:
 * WAF Glints kadang menolak request non-browser -> klien ini punya fallback
 * menjalankan request yang sama dari dalam halaman glints.com via Playwright
 * (backend sudah memakai Playwright untuk LinkedIn). Matikan dengan
 * GLINTS_BROWSER_FALLBACK=false.
 *
 * Otomasi lamaran: butuh akun Glints -> worker memakai sesi pengguna, HITL.
 */
export const GLINTS_API = 'https://glints.com/api/v2-alc/graphql?op=searchJobsV3'
const SITE = 'https://glints.com'

export const GLINTS_QUERY = `
query searchJobsV3($data: JobSearchConditionInput!) {
  searchJobsV3(data: $data) {
    jobsInPage {
      id
      title
      company { name brandName }
      city { name }
      country { code name }
      salaries { salaryType salaryMode maxAmount minAmount CurrencyCode }
      createdAt
    }
    expInfo
    hasMore
  }
}`

/**
 * Gaji terstruktur dari salaries[]: entri BASIC didahulukan (entri lain bisa berupa tunjangan), lalu entri pertama.
 * salaryMode (MONTH/YEAR/HOUR/DAY/WEEK) menjadi periode; tanpa mode rupiah dianggap per bulan.
 */
export function glintsSalary(salaries: any): ParsedSalary | null {
  if (!Array.isArray(salaries) || salaries.length === 0) return null
  const s = salaries.find((x: any) => String(x?.salaryType ?? '').toUpperCase() === 'BASIC') ?? salaries[0]
  if (!s || typeof s !== 'object') return null
  return sanitizeSalary({ min: s.minAmount, max: s.maxAmount, currency: s.CurrencyCode ?? 'IDR', period: periodFromMode(s.salaryMode) })
}

function formatSalary(salaries: any): string | undefined {
  const s = Array.isArray(salaries) ? salaries[0] : null
  if (!s || (s.minAmount == null && s.maxAmount == null)) return undefined
  const fmt = (n: any) => (n == null ? '?' : Number(n).toLocaleString('id-ID'))
  return `${s.CurrencyCode ?? 'IDR'} ${fmt(s.minAmount)} - ${fmt(s.maxAmount)}${s.salaryMode ? ` / ${String(s.salaryMode).toLowerCase()}` : ''}`
}

export function normalizeGlintsJob(item: any): JobPosting | null {
  if (!item || typeof item !== 'object') return null
  const title = typeof item.title === 'string' ? item.title.trim() : ''
  const id = item.id != null ? String(item.id).trim() : ''
  if (!title || !id) return null
  const company = (item.company?.name || item.company?.brandName || '').trim() || 'Unknown'
  const city = (item.city?.name || '').trim()
  const country = (item.country?.name || '').trim()
  const location = [city, country].filter(Boolean).join(', ') || 'Indonesia'
  // Hasil pencarian Glints tidak memuat deskripsi; judul + perusahaan dipakai sebagai konteks awal.
  const description = `${title} — ${company}${city ? ` (${city})` : ''}`
  return {
    id,
    title,
    company,
    location,
    description,
    url: `${SITE}/id/opportunities/jobs/${encodeURIComponent(id)}`,
    posted_at: item.createdAt || undefined,
    ...experienceFields(title),
    job_type: 'full-time',
    ...workTypeFields(location),
    salary_range: formatSalary(item.salaries),
    ...salaryFields(glintsSalary(item.salaries)),
    platform: 'glints',
    raw_data: { id, country: item.country?.code ?? null },
  }
}

/** Batas konkurensi fallback Chromium Glints agar permintaan serentak tidak memicu lonjakan memori (47.3 P1-02). */
/**
 * Hasil fetch Glints adalah umpan: ada kata kunci, ada lowongan, tetapi tidak satu pun judulnya memuat token kata kunci.
 * Deskripsi lowongan Glints hanya ringkasan judul, jadi yang dinilai judulnya saja.
 */
export function isGlintsDecoy(jobs: readonly JobPosting[], keywords?: string): boolean {
  if (!keywords?.trim() || jobs.length === 0) return false
  // Mode 'relevance': penilaian umpan Glints tetap longgar seperti sebelum UAT-038 (satu token di judul sudah cukup).
  return !jobs.some((j) => matchesKeywords({ title: j.title }, keywords, 'relevance'))
}

export const MAX_GLINTS_BROWSER_CONCURRENCY = 1

let activeBrowserRuns = 0
const browserWaiters: Array<() => void> = []

export async function withGlintsBrowserSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeBrowserRuns >= MAX_GLINTS_BROWSER_CONCURRENCY) {
    await new Promise<void>((resolve) => browserWaiters.push(resolve))
  }
  activeBrowserRuns++
  try {
    return await fn()
  } finally {
    activeBrowserRuns--
    const next = browserWaiters.shift()
    if (next) next()
  }
}

export class GlintsMCPClient extends BaseMCPClient {
  name = 'glints'
  baseUrl = GLINTS_API
  displayName = 'Glints'
  kind = 'board' as const
  requiresCompany = false
  private browserRunner?: (params: SearchParams) => Promise<any>

  constructor(opts?: { browserRunner?: (params: SearchParams) => Promise<any> }) {
    super()
    this.browserRunner = opts?.browserRunner
  }

  private body(params: SearchParams) {
    return {
      operationName: 'searchJobsV3',
      query: GLINTS_QUERY,
      variables: {
        data: {
          SearchTerm: params.keywords ?? '',
          CountryCode: 'ID',
          includeExternalJobs: true,
          pageSize: Math.min(Math.max(params.limit ?? 30, 1), 50),
          page: Math.max(params.page ?? 1, 1),
        },
      },
    }
  }

  private async viaFetch(params: SearchParams): Promise<any> {
    return this.fetch(GLINTS_API, {
      method: 'POST',
      body: JSON.stringify(this.body(params)),
      headers: { Origin: SITE, Referer: `${SITE}/id/opportunities/jobs/explore`, 'Accept-Language': 'id-ID,id;q=0.9' },
    })
  }

  /** Fallback: jalankan fetch GraphQL dari dalam konteks halaman glints.com (lolos WAF). */
  private async viaBrowser(params: SearchParams): Promise<any> {
    const { chromium } = await import('playwright')
    const browser = await chromium.launch(chromiumLaunchOptions({ headless: true }))
    try {
      const context = await browser.newContext({ userAgent: BROWSER_LIKE_USER_AGENT, locale: 'id-ID' })
      const page = await context.newPage()
      await page.goto(`${SITE}/id/opportunities/jobs/explore`, { waitUntil: 'domcontentloaded', timeout: 30000 })
      return await page.evaluate(
        async ({ api, body }) => {
          const r = await fetch(api, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
            credentials: 'include',
          })
          return r.json()
        },
        { api: GLINTS_API, body: this.body(params) },
      )
    } finally {
      await browser.close()
    }
  }

  /** Satu panggilan pencarian (fetch, lalu fallback browser). Melempar Error berawalan "glints:" bila gagal. */
  private async searchOnce(params: SearchParams): Promise<{ jobs: JobPosting[]; hasMore: boolean | null; via: string }> {
    let json: any
    let via = 'fetch'
    try {
      json = await this.viaFetch(params)
    } catch (err: any) {
      if (process.env.GLINTS_BROWSER_FALLBACK === 'false') {
        throw new Error(`glints: ${err.message}`)
      }
      try {
        json = await withGlintsBrowserSlot(() =>
          this.browserRunner ? this.browserRunner(params) : this.viaBrowser(params),
        )
        via = 'browser'
      } catch (err2: any) {
        throw new Error(`glints: fetch gagal (${err.message}); fallback browser gagal (${err2.message})`)
      }
    }
    const list = json?.data?.searchJobsV3?.jobsInPage
    if (!Array.isArray(list)) {
      const msg = json?.errors?.[0]?.message || JSON.stringify(json ?? {}).slice(0, 160)
      throw new Error(`glints: respons tidak terduga — ${msg}`)
    }
    const jobs = list.map(normalizeGlintsJob).filter(Boolean) as JobPosting[]
    // Uji 1 Des 2026: permintaan server-ke-server mendapat 200 tetapi `SearchTerm` diabaikan, dan Glints membalas
    // lowongan umpan yang sama untuk kueri apa pun (collection, call center, sales). Dari halaman glints.com body yang sama
    // mengembalikan hasil yang benar. Bila tidak satu pun judul memuat kata kunci, jalur browser dicoba.
    if (via === 'fetch' && isGlintsDecoy(jobs, params.keywords) && process.env.GLINTS_BROWSER_FALLBACK !== 'false') {
      try {
        const viaPage = await withGlintsBrowserSlot(() =>
          this.browserRunner ? this.browserRunner(params) : this.viaBrowser(params),
        )
        const pageList = viaPage?.data?.searchJobsV3?.jobsInPage
        if (Array.isArray(pageList)) {
          const pageJobs = pageList.map(normalizeGlintsJob).filter(Boolean) as JobPosting[]
          return { jobs: pageJobs, hasMore: viaPage.data.searchJobsV3.hasMore ?? null, via: 'browser' }
        }
      } catch {
        // Browser gagal: hasil fetch tetap dikembalikan; filter kata kunci di agregator membuang lowongan umpan.
      }
    }
    return { jobs, hasMore: json.data.searchJobsV3.hasMore ?? null, via }
  }

  async searchJobs(params: SearchParams): Promise<MCPResponse> {
    try {
      // Metadata (hasMore, via) dari panggilan pertama, yaitu kueri utuh pengguna.
      const meta: { hasMore?: boolean | null; via?: string } = {}
      // Kueri utuh kosong -> ulangi per kata (maks. 3 permintaan tambahan), lihat searchWithTokenFallback.
      // Jalur browser (Chromium) mahal dan dibatasi MAX_GLINTS_BROWSER_CONCURRENCY: tidak diulang per kata.
      // STATUS UAT-003: SELESAI | unit+integrasi LOLOS (mcp/__tests__/profile-relevance-uat003b.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru kata kunci kosong, Dealls: 17 dari 17 lowongan software, Footwear Developer hilang, bukti vault 51) | BEKU: jangan ubah
      const { jobs, mode } = await searchWithTokenFallback(params.keywords, async (query) => {
        const res = await this.searchOnce({ ...params, keywords: query })
        if (meta.via === undefined) {
          meta.hasMore = res.hasMore
          meta.via = res.via
        }
        return res.jobs
      }, () => meta.via !== 'browser' && params.tokenFallback !== false)
      return {
        success: true,
        data: { jobs, total: jobs.length, hasMore: mode === 'full' ? meta.hasMore ?? null : null, via: meta.via ?? 'fetch', keywordMode: mode },
      }
    } catch (error: any) {
      return { success: false, error: error.message }
    }
  }

  async getJobDetails(_jobId: string): Promise<MCPResponse> {
    return { success: false, error: 'glints: detail lengkap dibuka lewat URL lowongan (butuh browser)' }
  }
}
