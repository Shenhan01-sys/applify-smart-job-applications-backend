import { BaseMCPClient, JobPosting, MCPResponse, SearchParams } from '../shared/types.js'
import { experienceFields, normalizeJobType, workTypeFields } from '../shared/utils.js'
import { searchWithTokenFallback } from '../shared/token-fallback.js'
import { salaryFields, sanitizeSalary } from '../../services/salary.js'

/**
 * Dealls (dealls.com) — portal lowongan Indonesia (grup Sejutacita), banyak untuk fresh graduate dan magang.
 *
 * Sumber data: API publik tanpa autentikasi yang dipakai halaman eksplor Dealls sendiri:
 *   GET https://api.sejutacita.id/v1/explore-job/job?page=&limit=&sortParam=mostRelevant&sortBy=asc&search=
 *   -> { data: { docs: [ { id, slug, role, employmentTypes[], workplaceType, publishedAt, status,
 *                          country{name}, city{name}, company{name,slug} } ], totalDocs, totalPages, page } }
 * Bentuk respons diverifikasi 2026-11-19. `limit` maksimum 50 (nilai 100 mengembalikan galat), `page` mulai dari 1.
 * URL detail: https://dealls.com/loker/<slug>~<company.slug> (dibuka 200 pada pemeriksaan yang sama).
 * Hasil pencarian tidak memuat deskripsi; judul + perusahaan dipakai sebagai konteks awal.
 *
 * Otomasi lamaran: butuh akun Dealls -> worker memakai sesi pengguna, HITL (belum ada handler khusus).
 */
export const DEALLS_API = 'https://api.sejutacita.id/v1/explore-job/job'
const SITE = 'https://dealls.com'

export function normalizeDeallsJob(item: any): JobPosting | null {
  if (!item || typeof item !== 'object') return null
  const title = typeof item.role === 'string' ? item.role.trim() : ''
  const id = item.id != null ? String(item.id).trim() : ''
  const slug = typeof item.slug === 'string' ? item.slug.trim() : ''
  if (!title || !id || !slug) return null
  if (item.status && item.status !== 'active') return null

  const company = (item.company?.name || '').trim() || 'Unknown'
  const companySlug = typeof item.company?.slug === 'string' ? item.company.slug.trim() : ''
  const city = (item.city?.name || '').trim()
  const country = (item.country?.name || '').trim()
  const workplace = typeof item.workplaceType === 'string' ? item.workplaceType : ''
  const location = [city, country].filter(Boolean).join(', ') || 'Indonesia'
  const types = Array.isArray(item.employmentTypes) ? item.employmentTypes.join(' ') : ''
  const description = `${title} — ${company}${city ? ` (${city})` : ''}`
  const path = companySlug ? `${encodeURIComponent(slug)}~${encodeURIComponent(companySlug)}` : encodeURIComponent(slug)
  // salaryRange: { start, end } dalam rupiah per bulan; null bila tidak dicantumkan.
  const sr = item.salaryRange
  const salary = sr && typeof sr === 'object' ? sanitizeSalary({ min: sr.start, max: sr.end, currency: 'IDR', period: 'month' }) : null
  const skills = Array.isArray(item.skills)
    ? [...new Set<string>(item.skills.map((s: any) => (typeof s === 'string' ? s : s?.name)).filter((n: any) => typeof n === 'string' && n.trim()).map((n: string) => n.trim()))].slice(0, 20)
    : []

  return {
    id,
    title,
    company,
    location: /remote/i.test(workplace) ? `${location}, Remote` : location,
    description,
    url: `${SITE}/loker/${path}`,
    posted_at: item.publishedAt || item.createdAt || undefined,
    ...experienceFields(title),
    // employmentTypes memakai camelCase (fullTime, partTime, internship); pisahkan agar normalizeJobType mengenalinya.
    job_type: normalizeJobType(types.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase()),
    ...workTypeFields(workplace, location),
    ...(salary
      ? { salary_range: `IDR ${salary.min.toLocaleString('id-ID')} - ${salary.max.toLocaleString('id-ID')} / month`, ...salaryFields(salary) }
      : {}),
    ...(skills.length ? { skills } : {}),
    platform: 'dealls',
    raw_data: { id, workplaceType: workplace || null, employmentTypes: item.employmentTypes ?? [] },
  }
}

export class DeallsMCPClient extends BaseMCPClient {
  name = 'dealls'
  baseUrl = DEALLS_API
  displayName = 'Dealls'
  kind = 'board' as const
  requiresCompany = false

  async searchJobs(params: SearchParams): Promise<MCPResponse> {
    try {
      let totalAvailable: number | null = null
      const fetchOnce = async (query: string | undefined): Promise<JobPosting[]> => {
        const url = new URL(DEALLS_API)
        url.searchParams.set('page', String(Math.max(params.page ?? 1, 1)))
        url.searchParams.set('limit', String(Math.min(Math.max(params.limit ?? 30, 1), 50)))
        url.searchParams.set('sortParam', 'mostRelevant')
        url.searchParams.set('sortBy', 'asc')
        if (query) url.searchParams.set('search', query)

        const data = await this.fetch(url.href, { headers: { Origin: SITE, Referer: `${SITE}/` } })
        const docs = data?.data?.docs
        if (!Array.isArray(docs)) {
          throw new Error(`respons Dealls tidak berisi data.docs (keys: ${Object.keys(data ?? {}).join(',')})`)
        }
        // Total dari kueri utuh (panggilan pertama) saja; total per kata tidak mewakili pencarian pengguna.
        if (query === params.keywords) totalAvailable = data.data.totalDocs ?? null
        return docs.map(normalizeDeallsJob).filter(Boolean) as JobPosting[]
      }
      // Kueri utuh kosong -> ulangi per kata (maks. 3 permintaan tambahan), lihat searchWithTokenFallback.
      // STATUS UAT-003: SELESAI | unit+integrasi LOLOS (mcp/__tests__/profile-relevance-uat003b.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru kata kunci kosong, Dealls: 17 dari 17 lowongan software, Footwear Developer hilang, bukti vault 51) | BEKU: jangan ubah
      // tokenFallback=false: pencarian turunan profil mengirim kueri per jabatan dan skill sendiri, tanpa pencarian ulang per kata umum.
      const { jobs, mode } = await searchWithTokenFallback(params.keywords, fetchOnce, () => params.tokenFallback !== false)
      return { success: true, data: { jobs, total: jobs.length, totalAvailable: mode === 'full' ? totalAvailable : null, keywordMode: mode } }
    } catch (error: any) {
      return { success: false, error: `dealls: ${error.message}` }
    }
  }

  async getJobDetails(_jobId: string): Promise<MCPResponse> {
    return { success: false, error: 'dealls: detail lengkap dibuka lewat URL lowongan (butuh browser)' }
  }
}
