import { load } from 'cheerio'
import { BROWSER_LIKE_USER_AGENT, BaseMCPClient, JobPosting, MCPResponse, SearchParams } from '../shared/types.js'
import { getOrFetchBoardPayload } from '../shared/board-cache.js'
import {
  compareKeywordScore,
  experienceFields,
  htmlToText,
  keywordScore,
  mapWithConcurrency,
  matchesKeywords,
  matchesTitleKeywords,
  partitionByLocation,
  normalizeJobType,
  workTypeFields,
} from '../shared/utils.js'

/**
 * Breezy HR (publik, tanpa API key).
 *   GET https://{slug}.breezy.hr/json
 *   -> [ { id, friendly_id, name, url, published_date, type{id,name}, location{name,country{name},is_remote,remote_details{value}},
 *          locations[...], department, salary, company{name} } ]   (tanpa deskripsi)
 *   GET {url}   -> halaman HTML lowongan; deskripsi ada di `div.description`, dan sebagian halaman juga memuat ld+json JobPosting.
 * Formulir lamaran: {url}/apply, satu halaman, tanpa login (diperiksa 3 Des 2026). Formulirnya memuat isian jebakan `hp_7f2b`
 * di dalam pembungkus aria-hidden; penjaganya extension/tests/breezyHoneypot.test.ts.
 *
 * Dua tahap seperti Greenhouse: daftar disaring menurut judul dan lokasi, deskripsi hanya diunduh untuk kandidat teratas.
 */

export const BREEZY_LIST_TIMEOUT_MS = 15_000
export const BREEZY_DETAIL_TIMEOUT_MS = 10_000
export const BREEZY_DETAILS_PER_BOARD = 10
const DETAIL_CONCURRENCY = 5

/** Slug menjadi nama host, jadi hanya satu label DNS yang boleh lewat (mencegah permintaan ke host lain). */
const SLUG_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i

/** URL lowongan dari feed hanya diikuti bila https dan tepat di host papan itu sendiri. */
export function breezyJobUrl(slug: string, raw: unknown): string | null {
  if (!SLUG_RE.test(slug) || typeof raw !== 'string') return null
  try {
    const u = new URL(raw)
    if (u.protocol !== 'https:' || u.hostname !== `${slug.toLowerCase()}.breezy.hr` || u.username || u.password || u.port) return null
    if (!u.pathname.startsWith('/p/')) return null
    return `${u.origin}${u.pathname.replace(/\/+$/, '')}`
  } catch {
    return null
  }
}

const locationList = (job: any): any[] => (Array.isArray(job?.locations) && job.locations.length ? job.locations : job?.location ? [job.location] : [])

/** Teks lokasi: nama tiap lokasi, nama negaranya ("Jakarta, ID" tidak memuat kata Indonesia), lalu penanda Remote/Hybrid. */
export function breezyLocationText(job: any): string {
  const parts: string[] = []
  const add = (s: unknown) => {
    if (typeof s === 'string' && s.trim() && !parts.includes(s.trim())) parts.push(s.trim())
  }
  const list = locationList(job)
  for (const l of list) {
    add(l?.name)
    add(l?.country?.name)
  }
  const mode = breezyWorkHint(job)
  if (mode === 'remote') add('Remote')
  if (mode === 'hybrid') add('Hybrid')
  return parts.join(', ') || 'Unknown'
}

export function breezyWorkHint(job: any): 'remote' | 'hybrid' | '' {
  const list = locationList(job)
  if (list.some((l) => l?.remote_details?.value === 'hybrid')) return 'hybrid'
  return list.some((l) => l?.is_remote === true) ? 'remote' : ''
}

/** Deskripsi dari halaman lowongan: `div.description`, cadangan ld+json JobPosting. */
export function extractBreezyDescription(html: string): string {
  const $ = load(html)
  const block = $('div.description').first().html()
  if (block && block.trim()) return htmlToText(block)
  for (const el of $('script[type="application/ld+json"]').toArray()) {
    try {
      const data = JSON.parse($(el).text().replace(/[\u0000-\u001f]+/g, ' '))
      if (data?.['@type'] === 'JobPosting' && typeof data.description === 'string') return htmlToText(data.description)
    } catch {
      // blok ld+json rusak: coba blok berikutnya
    }
  }
  return ''
}

export function normalizeBreezyJob(job: any, slug: string, description = ''): JobPosting | null {
  if (!job || typeof job !== 'object' || !job.name || !job.id) return null
  const url = breezyJobUrl(slug, job.url)
  if (!url) return null
  const title = String(job.name).trim()
  const company = typeof job.company?.name === 'string' && job.company.name.trim() ? job.company.name.trim() : slug
  const salary = typeof job.salary === 'string' ? job.salary.trim() : ''
  return {
    id: String(job.id),
    title,
    company,
    location: breezyLocationText(job),
    description,
    url,
    apply_url: `${url}/apply`,
    posted_at: job.published_date,
    ...experienceFields(title, description),
    job_type: normalizeJobType(job.type?.id ?? job.type?.name), // id seragam; name ikut bahasa papan ("A tiempo completo")
    ...workTypeFields(breezyWorkHint(job)),
    ...(salary ? { salary_range: salary } : {}),
    platform: 'breezy',
    board: slug,
    raw_data: { id: job.id, department: job.department || null },
  }
}

const publishedMs = (j: any): number => {
  const t = Date.parse(j?.published_date ?? '')
  return Number.isNaN(t) ? 0 : t
}

export class BreezyMCPClient extends BaseMCPClient {
  name = 'breezy'
  baseUrl = 'https://{company}.breezy.hr'
  displayName = 'Breezy HR'
  kind = 'ats' as const
  requiresCompany = true

  /** Halaman HTML lowongan. Pengalihan tidak diikuti: lowongan tutup dialihkan ke beranda papan. */
  protected async fetchText(url: string): Promise<string> {
    const res = await fetch(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(BREEZY_DETAIL_TIMEOUT_MS),
      headers: { Accept: 'text/html', 'User-Agent': BROWSER_LIKE_USER_AGENT },
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return res.text()
  }

  private async listing(slug: string): Promise<any[]> {
    return getOrFetchBoardPayload<any[]>(`breezy:list:${slug}`, async () => {
      const data = await this.fetch(`https://${slug}.breezy.hr/json`, { timeoutMs: BREEZY_LIST_TIMEOUT_MS })
      if (!Array.isArray(data)) throw new Error('jawaban /json bukan daftar lowongan')
      // Papan nyata memuat lowongan percobaan milik perusahaan ("[DO NOT APPLY] Test Eel", kredivo-group, 3 Des 2026).
      return data.filter((j: any) => j && j.name && j.id && !/\bdo not apply\b/i.test(j.name))
    })
  }

  private async description(slug: string, job: any): Promise<string> {
    const url = breezyJobUrl(slug, job.url)
    if (!url) return ''
    return getOrFetchBoardPayload<string>(`breezy:job:${slug}:${job.id}`, async () => extractBreezyDescription(await this.fetchText(url)))
  }

  // STATUS REQ-059: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (mcp/__tests__/breezy-discovery.test.ts) | E2E BELUM
  async searchJobs(params: SearchParams): Promise<MCPResponse> {
    const { company, keywords, keywordMode, location } = params
    if (!company) return { success: false, error: 'breezy: parameter company (slug papan) wajib diisi' }
    if (!SLUG_RE.test(company)) return { success: false, error: 'breezy: slug papan tidak sah' }
    const slug = company.toLowerCase()
    try {
      const listing = await this.listing(slug)
      const titleMatched = listing.filter((j) => matchesTitleKeywords(j.name, keywords, keywordMode))
      // STATUS UAT-022: SELESAI | unit+integrasi LOLOS (mcp/__tests__/search-relevance-g6.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru: "QA intern" Dealls 5 dari 5 kartu QA; "QA Engineer" Remote Greenhouse 0 hasil dengan petunjuk lokasi, bukti vault 51) | BEKU: jangan ubah
      // Lowongan yang cocok kata kunci tetapi dibuang lokasi dihitung dan dilaporkan (data.droppedByLocation) untuk petunjuk pencarian.
      const byLocation = partitionByLocation(titleMatched, (j) => breezyLocationText(j), location)
      const candidates = byLocation.kept
        .map((j) => ({ j, k: keywordScore({ title: j.name }, keywords) }))
        .sort((a, b) => compareKeywordScore(a.k, b.k) || publishedMs(b.j) - publishedMs(a.j))
        .slice(0, BREEZY_DETAILS_PER_BOARD)
        .map((c) => c.j)

      // Gagal mengunduh satu deskripsi tidak membuang lowongannya.
      const jobs = (
        await mapWithConcurrency(candidates, DETAIL_CONCURRENCY, async (j) =>
          normalizeBreezyJob(j, slug, await this.description(slug, j).catch(() => '')),
        )
      ).filter((j: JobPosting | null): j is JobPosting => !!j && matchesKeywords(j, keywords, keywordMode))
      return { success: true, data: { jobs, total: jobs.length, totalOnBoard: listing.length, droppedByLocation: byLocation.dropped, droppedLocationSamples: byLocation.samples } }
    } catch (error: any) {
      return { success: false, error: `breezy(${slug}): ${error.message}` }
    }
  }

  async getJobDetails(jobId: string, company?: string): Promise<MCPResponse> {
    if (!company || !SLUG_RE.test(company)) return { success: false, error: 'breezy: company (slug papan) wajib untuk detail' }
    const slug = company.toLowerCase()
    try {
      const job = (await this.listing(slug)).find((j) => String(j.id) === jobId)
      if (!job) return { success: false, error: `breezy(${slug}): lowongan ${jobId} tidak ada di papan` }
      return { success: true, data: normalizeBreezyJob(job, slug, await this.description(slug, job)) }
    } catch (error: any) {
      return { success: false, error: `breezy(${slug}): ${error.message}` }
    }
  }
}
