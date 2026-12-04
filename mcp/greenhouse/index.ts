import { BaseMCPClient, JobPosting, MCPResponse, SearchParams } from '../shared/types.js'
import { getOrFetchBoardPayload } from '../shared/board-cache.js'
import {
  compareKeywordScore,
  experienceFields,
  htmlToText,
  jobTypeFromTitle,
  keywordScore,
  mapWithConcurrency,
  matchesKeywords,
  matchesTitleKeywords,
  partitionByLocation,
  workTypeFields,
} from '../shared/utils.js'

/**
 * Greenhouse Job Board API (publik, tanpa API key).
 *   GET https://boards-api.greenhouse.io/v1/boards/{board}/jobs
 *   -> { jobs: [ { id, title, location{name}, absolute_url, updated_at, company_name } ], meta }   (tanpa deskripsi, ringan)
 *   GET https://boards-api.greenhouse.io/v1/boards/{board}/jobs/{id}
 *   -> satu lowongan lengkap dengan `content` (HTML ter-escape) dan departments/offices
 * Formulir lamaran Greenhouse (job-boards.greenhouse.io/{board}/jobs/{id}) bisa diisi tanpa login.
 *
 * Pemindaian dua tahap (UAT-038): `?content=true` mengunduh deskripsi SEMUA lowongan papan (Datadog 4,9 MB dalam 10 detik,
 * Databricks 9,7 MB), sehingga 6 papan saja sudah makan ~10 detik dan 25 papan tidak masuk akal. Daftar tanpa deskripsi
 * disaring dulu menurut judul dan lokasi; deskripsi hanya diunduh untuk kandidat teratas (GREENHOUSE_DETAILS_PER_BOARD).
 */
/**
 * URL formulir yang bisa dikirim worker. `absolute_url` bisa berupa halaman karier perusahaan
 * (contoh: careers.datadoghq.com/detail/7131726/?gh_jid=7131726). Host itu tidak ada di SUBMIT_ALLOWED_HOSTS, dan papan
 * seperti Datadog juga mengalihkan job-boards.greenhouse.io/{board}/jobs/{id} ke halaman perusahaan (302), jadi
 * lamaran terisi tetapi tidak pernah terkirim (25 November 2026). Formulir embed Greenhouse
 * (job-boards.greenhouse.io/embed/job_app?for={board}&token={id}) tidak dialihkan dan tetap di host Greenhouse.
 * Bila `absolute_url` sudah di host Greenhouse, URL itu dipakai apa adanya.
 */
export function greenhouseApplyUrl(board: unknown, id: unknown, absoluteUrl: unknown): string | null {
  const abs = typeof absoluteUrl === 'string' ? absoluteUrl.trim() : ''
  try {
    if (abs && /(^|\.)greenhouse\.io$/i.test(new URL(abs).hostname)) return abs
  } catch {
    // URL tidak sah: pakai formulir embed bila papan dan id sah.
  }
  const b = typeof board === 'string' ? board.trim() : ''
  const i = typeof id === 'number' || typeof id === 'string' ? String(id).trim() : ''
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(b) || !/^\d{1,20}$/.test(i)) return abs || null
  return `https://job-boards.greenhouse.io/embed/job_app?for=${encodeURIComponent(b)}&token=${i}`
}

export function normalizeGreenhouseJob(job: any, board: string, companyName?: string): JobPosting | null {
  if (!job || typeof job !== 'object' || !job.title) return null
  const description = htmlToText(job.content)
  const location = job.location?.name || 'Unknown'
  const apiCompany = typeof job.company_name === 'string' ? job.company_name.trim() : ''
  return {
    id: String(job.id),
    title: String(job.title).trim(),
    company: companyName || apiCompany || board,
    location,
    description,
    url: job.absolute_url,
    apply_url: greenhouseApplyUrl(board, job.id, job.absolute_url) ?? job.absolute_url,
    posted_at: job.updated_at,
    ...experienceFields(job.title, description),
    job_type: jobTypeFromTitle(job.title),
    ...workTypeFields(location),
    platform: 'greenhouse',
    board,
    raw_data: { id: job.id, board },
  }
}

/** Bidang daftar papan yang dipakai pemindai. Sisanya (data_compliance, metadata, ...) dibuang supaya cache kecil. */
interface ListedJob {
  id: number | string
  title: string
  location?: { name?: string }
  absolute_url?: string
  updated_at?: string
  company_name?: string
}

const asListedJob = (j: any): ListedJob => ({
  id: j.id,
  title: j.title,
  location: { name: j.location?.name },
  absolute_url: j.absolute_url,
  updated_at: j.updated_at,
  company_name: j.company_name,
})

/** Waktu tunggu per permintaan; papan yang lambat tidak boleh menahan seluruh pencarian 20 detik per papan. */
export const GREENHOUSE_LIST_TIMEOUT_MS = 15_000
export const GREENHOUSE_DETAIL_TIMEOUT_MS = 10_000
/** Paling banyak berapa lowongan per papan yang deskripsinya diunduh pada satu pencarian. */
export const GREENHOUSE_DETAILS_PER_BOARD = 10
/** Permintaan detail yang berjalan bersamaan untuk satu papan. */
const DETAIL_CONCURRENCY = 5

const updatedAtMs = (j: ListedJob): number => {
  const t = Date.parse(j.updated_at ?? '')
  return Number.isNaN(t) ? 0 : t
}

export class GreenhouseMCPClient extends BaseMCPClient {
  name = 'greenhouse'
  baseUrl = 'https://boards-api.greenhouse.io/v1'
  displayName = 'Greenhouse'
  kind = 'ats' as const
  requiresCompany = true

  // STATUS UAT-038: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (mcp/__tests__/greenhouse-discovery.test.ts) | E2E BELUM
  async searchJobs(params: SearchParams): Promise<MCPResponse> {
    const { company, keywords, keywordMode, location } = params
    if (!company) return { success: false, error: 'greenhouse: parameter company (slug papan) wajib diisi' }
    try {
      const board = encodeURIComponent(company)
      const listing = await getOrFetchBoardPayload<ListedJob[]>(`greenhouse:list:${company}`, async () => {
        const data = await this.fetch(`${this.baseUrl}/boards/${board}/jobs`, { timeoutMs: GREENHOUSE_LIST_TIMEOUT_MS })
        return (Array.isArray(data?.jobs) ? data.jobs : []).filter((j: any) => j && j.title).map(asListedJob)
      })

      // Tahap 1: judul dan lokasi dari daftar ringan. Kandidat diurutkan menurut skor judul, lalu yang terbaru dulu.
      // Lowongan yang cocok judul tetapi di luar lokasi dihitung dan dilaporkan (droppedByLocation), bukan hilang diam-diam.
      const titleMatched = listing.filter((j) => matchesTitleKeywords(j.title, keywords, keywordMode))
      // STATUS UAT-022: SELESAI | unit+integrasi LOLOS (mcp/__tests__/search-relevance-g6.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru: "QA intern" Dealls 5 dari 5 kartu QA; "QA Engineer" Remote Greenhouse 0 hasil dengan petunjuk lokasi, bukti vault 51) | BEKU: jangan ubah
      // Lowongan yang cocok kata kunci tetapi dibuang lokasi dihitung dan dilaporkan (data.droppedByLocation) untuk petunjuk pencarian.
      const byLocation = partitionByLocation(titleMatched, (j) => j.location?.name, location)
      const candidates = byLocation.kept
        .map((j) => ({ j, k: keywordScore({ title: j.title }, keywords) }))
        .sort((a, b) => compareKeywordScore(a.k, b.k) || updatedAtMs(b.j) - updatedAtMs(a.j))
        .slice(0, GREENHOUSE_DETAILS_PER_BOARD)
        .map((c) => c.j)

      // Tahap 2: deskripsi hanya untuk kandidat. Gagal mengunduh satu detail tidak membuang lowongannya.
      const withContent = await mapWithConcurrency(candidates, DETAIL_CONCURRENCY, async (j): Promise<ListedJob & { content?: string }> => {
        try {
          return await getOrFetchBoardPayload<ListedJob & { content?: string }>(`greenhouse:job:${company}:${j.id}`, async () => {
            const d = await this.fetch(`${this.baseUrl}/boards/${board}/jobs/${encodeURIComponent(String(j.id))}`, {
              timeoutMs: GREENHOUSE_DETAIL_TIMEOUT_MS,
            })
            return { ...asListedJob({ ...j, ...d }), content: typeof d?.content === 'string' ? d.content : undefined }
          })
        } catch {
          return { ...j }
        }
      })

      const jobs = withContent
        .map((j) => normalizeGreenhouseJob(j, company))
        .filter((j: JobPosting | null): j is JobPosting => !!j && matchesKeywords(j, keywords, keywordMode))
      return { success: true, data: { jobs, total: jobs.length, totalOnBoard: listing.length, droppedByLocation: byLocation.dropped, droppedLocationSamples: byLocation.samples } }
    } catch (error: any) {
      return { success: false, error: `greenhouse(${company}): ${error.message}` }
    }
  }

  async getJobDetails(jobId: string, company?: string): Promise<MCPResponse> {
    if (!company) return { success: false, error: 'greenhouse: company wajib untuk detail' }
    try {
      const job = await this.fetch(`${this.baseUrl}/boards/${encodeURIComponent(company)}/jobs/${encodeURIComponent(jobId)}`)
      return { success: true, data: normalizeGreenhouseJob(job, company) }
    } catch (error: any) {
      return { success: false, error: `greenhouse: ${error.message}` }
    }
  }
}
