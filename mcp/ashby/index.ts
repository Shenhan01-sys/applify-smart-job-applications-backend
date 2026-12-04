import { BaseMCPClient, JobPosting, MCPResponse, SearchParams } from '../shared/types.js'
import { getOrFetchBoardPayload } from '../shared/board-cache.js'
import {
  experienceFields,
  htmlToText,
  matchesKeywords,
  matchesTitleKeywords,
  partitionByLocation,
  normalizeJobType,
  workTypeFields,
} from '../shared/utils.js'

/**
 * Ashby public Job Posting API (terdokumentasi, tanpa API key). Menggantikan
 * endpoint GraphQL internal (non-user-graphql) yang dipakai versi sebelumnya.
 *   GET https://api.ashbyhq.com/posting-api/job-board/{board}?includeCompensation=true
 *   -> { jobs: [ { id, title, location, secondaryLocations[{location}], department,
 *                  isRemote, workplaceType, employmentType, descriptionPlain,
 *                  descriptionHtml, publishedAt, jobUrl, applyUrl } ] }
 *
 * Tidak ada endpoint per lowongan dan tidak ada daftar tanpa deskripsi, jadi satu permintaan selalu membawa seluruh papan
 * beserta deskripsinya: airwallex 8,6 MB, openai 14,5 MB, bjakcareer 18 MB / 15-28 detik (3 Des 2026). Karena itu papan
 * disusutkan sebelum masuk cache (slimAshbyJob: descriptionHtml dibuang, sekitar separuh ukuran), disaring menurut lokasi
 * dan judul sebelum dinormalkan, dan diberi batas waktu sendiri (ASHBY_BOARD_TIMEOUT_MS).
 */

// STATUS UAT-047: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (mcp/__tests__/ashby-discovery.test.ts) | E2E BELUM
/**
 * Batas waktu unduhan satu papan. Lebih longgar daripada daftar ringan Greenhouse (15 detik) karena papan Ashby membawa semua
 * deskripsi; bjakcareer (18 MB) butuh 15-28 detik dari mesin pengembang. Papan yang melewatinya dilaporkan sebagai galat
 * papan itu saja (hasil papan lain tetap dipakai, lihat aggregateJobs).
 */
export const ASHBY_BOARD_TIMEOUT_MS = 30_000

/**
 * Susutkan satu lowongan mentah menjadi bidang yang dibaca normalizeAshbyJob. descriptionHtml (55% ukuran papan) dibuang
 * selama descriptionPlain ada; kompensasi hanya menyisakan komponen gaji.
 */
export function slimAshbyJob(job: any): any {
  const plain = typeof job.descriptionPlain === 'string' ? job.descriptionPlain : ''
  const comp = job.compensation
  const compensation = Array.isArray(comp?.summaryComponents) && comp.summaryComponents.length
    ? { summaryComponents: comp.summaryComponents }
    : Array.isArray(comp?.compensationTiers?.[0]?.components)
      ? { compensationTiers: [{ components: comp.compensationTiers[0].components }] }
      : undefined
  return {
    id: job.id,
    title: job.title,
    department: job.department,
    employmentType: job.employmentType,
    location: job.location,
    secondaryLocations: Array.isArray(job.secondaryLocations) ? job.secondaryLocations.map((s: any) => ({ location: s?.location })) : [],
    address: job.address?.postalAddress?.addressCountry ? { postalAddress: { addressCountry: job.address.postalAddress.addressCountry } } : undefined,
    isRemote: job.isRemote,
    workplaceType: job.workplaceType,
    publishedAt: job.publishedAt,
    jobUrl: job.jobUrl,
    applyUrl: job.applyUrl,
    descriptionPlain: plain || undefined,
    descriptionHtml: plain ? undefined : job.descriptionHtml,
    compensation,
  }
}

/** Teks lokasi satu lowongan: lokasi utama, lokasi sekunder, lalu negara alamat bila belum tercantum. */
export function ashbyLocationText(job: any): string {
  const locs = [job.location, ...(Array.isArray(job.secondaryLocations) ? job.secondaryLocations.map((s: any) => s?.location) : [])]
    .filter((l: any) => typeof l === 'string' && l.trim())
  const country = job.address?.postalAddress?.addressCountry
  if (country && !locs.some((l: string) => l.includes(country))) locs.push(country)
  return locs.join(', ') || (job.isRemote ? 'Remote' : 'Unknown')
}
export function extractAshbyCompensation(comp: any): { salary_min?: number; salary_max?: number; salary_currency?: string } {
  if (!comp || typeof comp !== 'object') return {}
  const comps: any[] = Array.isArray(comp.summaryComponents)
    ? comp.summaryComponents
    : Array.isArray(comp.compensationTiers?.[0]?.components)
      ? comp.compensationTiers[0].components
      : []
  const salaryComp = comps.find((c) => /salary/i.test(String(c?.compensationType ?? ''))) ?? comps[0]
  if (!salaryComp) return {}
  const min = Number(salaryComp.minValue)
  const max = Number(salaryComp.maxValue)
  const currency = typeof salaryComp.currencyCode === 'string' && salaryComp.currencyCode.trim() ? salaryComp.currencyCode.trim().toUpperCase() : undefined
  const out: { salary_min?: number; salary_max?: number; salary_currency?: string } = {}
  if (Number.isFinite(min) && min > 0) out.salary_min = Math.round(min)
  if (Number.isFinite(max) && max > 0) out.salary_max = Math.round(max)
  if (currency && (out.salary_min || out.salary_max)) out.salary_currency = currency
  return out
}

export function normalizeAshbyJob(job: any, board: string, companyName?: string): JobPosting | null {
  if (!job || typeof job !== 'object' || !job.title) return null
  const location = ashbyLocationText(job)
  const description = job.descriptionPlain || htmlToText(job.descriptionHtml)
  const salary = extractAshbyCompensation(job.compensation)
  return {
    id: String(job.id),
    title: String(job.title).trim(),
    company: companyName || board,
    location,
    description,
    url: job.jobUrl || job.applyUrl,
    apply_url: job.applyUrl || job.jobUrl,
    posted_at: job.publishedAt,
    ...experienceFields(job.title, description),
    job_type: normalizeJobType(job.employmentType),
    ...workTypeFields(job.workplaceType, job.isRemote === true && !job.workplaceType ? 'remote' : ''),
    ...salary,
    platform: 'ashby',
    board,
    raw_data: { id: job.id, department: job.department ?? null },
  }
}

export class AshbyMCPClient extends BaseMCPClient {
  name = 'ashby'
  baseUrl = 'https://api.ashbyhq.com/posting-api/job-board'
  displayName = 'Ashby'
  kind = 'ats' as const
  requiresCompany = true

  // STATUS UAT-047: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (mcp/__tests__/ashby-discovery.test.ts) | E2E BELUM
  async searchJobs(params: SearchParams): Promise<MCPResponse> {
    const { company, keywords, keywordMode, location } = params
    if (!company) return { success: false, error: 'ashby: parameter company (slug papan) wajib diisi' }
    try {
      // Cache menyimpan papan yang sudah disusutkan (slimAshbyJob), bukan respons mentah 8-18 MB.
      const listing = await getOrFetchBoardPayload<any[]>(`ashby:${company}`, async () => {
        const data = await this.fetch(`${this.baseUrl}/${encodeURIComponent(company)}?includeCompensation=true`, { timeoutMs: ASHBY_BOARD_TIMEOUT_MS })
        return (Array.isArray(data?.jobs) ? data.jobs : []).filter((j: any) => j && j.title && j.isListed !== false).map(slimAshbyJob)
      })
      const mode = keywordMode ?? 'title'
      // Lokasi dan judul disaring sebelum dinormalkan (seperti tahap 1 Greenhouse). Prasaring judul hanya untuk mode 'title':
      // di mode 'relevance' lowongan yang cocok lewat deskripsi tetap lolos, dan deskripsi Ashby sudah ada di tangan.
      // Hitungan "cocok judul tetapi di luar lokasi" hanya dilaporkan di mode 'title' (di mode 'relevance' kecocokan ditentukan
      // deskripsi, jadi lowongan yang dibuang lokasi belum tentu cocok kata kunci).
      const titleMatched = listing.filter((j) => mode === 'relevance' || matchesTitleKeywords(j.title, keywords, 'title'))
      // STATUS UAT-022: SELESAI | unit+integrasi LOLOS (mcp/__tests__/search-relevance-g6.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru: "QA intern" Dealls 5 dari 5 kartu QA; "QA Engineer" Remote Greenhouse 0 hasil dengan petunjuk lokasi, bukti vault 51) | BEKU: jangan ubah
      // Lowongan yang cocok kata kunci tetapi dibuang lokasi dihitung dan dilaporkan (data.droppedByLocation) untuk petunjuk pencarian.
      const byLocation = partitionByLocation(titleMatched, (j) => ashbyLocationText(j), location)
      const jobs = byLocation.kept
        .map((j) => normalizeAshbyJob(j, company))
        // STATUS UAT-038: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (mcp/__tests__/greenhouse-discovery.test.ts) | E2E BELUM
        .filter((j: JobPosting | null): j is JobPosting => !!j && matchesKeywords(j, keywords, mode))
      const reported = mode === 'title' ? byLocation : { dropped: 0, samples: [] as string[] }
      return { success: true, data: { jobs, total: jobs.length, totalOnBoard: listing.length, droppedByLocation: reported.dropped, droppedLocationSamples: reported.samples } }
    } catch (error: any) {
      return { success: false, error: `ashby(${company}): ${error.message}` }
    }
  }

  async getJobDetails(_jobId: string): Promise<MCPResponse> {
    return { success: false, error: 'ashby: detail sudah disertakan pada hasil pencarian papan' }
  }
}
