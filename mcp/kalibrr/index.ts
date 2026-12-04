import { BaseMCPClient, JobPosting, MCPResponse, SearchParams } from '../shared/types.js'
import { experienceFields, htmlToText, normalizeJobType, workTypeFields } from '../shared/utils.js'
import { searchWithTokenFallback } from '../shared/token-fallback.js'

/**
 * Kalibrr (kalibrr.com) — portal lowongan Asia Tenggara, mayoritas lowongan Indonesia.
 *
 * Sumber data: endpoint JSON publik tanpa autentikasi yang dipakai halaman
 * job board Kalibrr sendiri:
 *   GET https://www.kalibrr.com/kjs/job_board/search?limit=&offset=&text=
 *   -> { jobs: [...], count: <total match> }
 * Bentuk respons diverifikasi 2026-10-01 (id, name, slug, company{name,code},
 * google_location.address_components{city,region,country}, activation_date,
 * is_work_from_home, description). Referensi pola: provider Kalibrr pada
 * career-ops (MIT, career-ops-hq/career-ops PR #4420).
 *
 * Otomasi lamaran: melamar di Kalibrr butuh akun Kalibrr -> dijalankan worker
 * (agent-browser) memakai sesi pengguna, tetap berhenti sebelum submit (HITL).
 */
export const KALIBRR_API = 'https://www.kalibrr.com/kjs/job_board/search'
const SITE = 'https://www.kalibrr.com'

export function normalizeKalibrrJob(job: any): JobPosting | null {
  if (!job || typeof job !== 'object') return null
  const title = typeof job.name === 'string' ? job.name.trim() : ''
  const id = job.id != null ? String(job.id) : ''
  if (!title || !id) return null

  const code = typeof job.company?.code === 'string' && job.company.code.trim() ? job.company.code.trim() : '-'
  const slug = typeof job.slug === 'string' ? job.slug.trim() : ''
  const url = `${SITE}/c/${encodeURIComponent(code)}/jobs/${encodeURIComponent(id)}${slug ? `/${encodeURIComponent(slug)}` : ''}`

  const addr = job.google_location?.address_components ?? {}
  const parts: string[] = []
  for (const key of ['city', 'region', 'country']) {
    const v = typeof addr[key] === 'string' ? addr[key].trim() : ''
    if (v && !parts.includes(v)) parts.push(v)
  }
  if (job.is_work_from_home === true) parts.push('Remote')

  const description = htmlToText([job.description, job.qualifications].filter(Boolean).join('\n'))
  const company = (job.company?.name || job.company_name || '').trim() || 'Unknown'
  // 47.3 P2-03: parse gaji bila Kalibrr menyertakan base_salary / maximum_salary (bukan tersembunyi).
  const rawMin = Number(job.base_salary)
  const rawMax = Number(job.maximum_salary)
  const salaryShown = job.salary_shown !== false
  const salary_min = salaryShown && Number.isFinite(rawMin) && rawMin > 0 ? Math.round(rawMin) : undefined
  const salary_max = salaryShown && Number.isFinite(rawMax) && rawMax > 0 ? Math.round(rawMax) : undefined
  const salary_currency =
    salary_min || salary_max
      ? typeof job.salary_currency === 'string' && job.salary_currency.trim()
        ? job.salary_currency.trim().toUpperCase()
        : 'IDR'
      : undefined

  return {
    id,
    title,
    company,
    location: parts.join(', ') || 'Indonesia',
    description,
    url,
    posted_at: job.activation_date || job.created_at || undefined,
    ...experienceFields(title, description),
    job_type: normalizeJobType(job.tenure || job.employment_type),
    ...workTypeFields(job.is_work_from_home === true ? 'remote' : '', job.work_setup),
    ...(salary_min ? { salary_min } : {}),
    ...(salary_max ? { salary_max } : {}),
    ...(salary_currency ? { salary_currency } : {}),
    platform: 'kalibrr',
    raw_data: { id: job.id, company_code: code, country: addr.country ?? null },
  }
}

export class KalibrrMCPClient extends BaseMCPClient {
  name = 'kalibrr'
  baseUrl = KALIBRR_API
  displayName = 'Kalibrr'
  kind = 'board' as const
  requiresCompany = false

  async searchJobs(params: SearchParams): Promise<MCPResponse> {
    try {
      const pageSize = Math.min(Math.max(params.limit ?? 50, 1), 100)
      const page = Math.max(params.page ?? 1, 1)
      let totalAvailable: number | null = null
      const fetchOnce = async (query: string | undefined): Promise<JobPosting[]> => {
        const url = new URL(KALIBRR_API)
        url.searchParams.set('limit', String(pageSize))
        url.searchParams.set('offset', String((page - 1) * pageSize))
        if (query) url.searchParams.set('text', query)
        // Kalibrr melokalisasi hasil berdasarkan IP peminta (dari Railway hasilnya Filipina).
        // country=Indonesia mengunci hasil ke lowongan Indonesia: dari IP Indonesia 57 hasil dengan 7 Filipina
        // menjadi 50 hasil semuanya Indonesia (diverifikasi 2026-11-19). country_code=ID tidak berpengaruh.
        url.searchParams.set('country', 'Indonesia')

        const data = await this.fetch(url.href, { headers: { Referer: `${SITE}/job-board` } })
        if (!data || !Array.isArray(data.jobs)) {
          throw new Error(`respons Kalibrr tidak berisi array jobs (keys: ${Object.keys(data ?? {}).join(',')})`)
        }
        // Total dari kueri utuh (panggilan pertama) saja; total per kata tidak mewakili pencarian pengguna.
        if (query === params.keywords) totalAvailable = data.count ?? null
        return data.jobs.map(normalizeKalibrrJob).filter(Boolean) as JobPosting[]
      }
      // Kueri utuh kosong -> ulangi per kata (maks. 3 permintaan tambahan), lihat searchWithTokenFallback.
      // STATUS UAT-003: SELESAI | unit+integrasi LOLOS (mcp/__tests__/profile-relevance-uat003b.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru kata kunci kosong, Dealls: 17 dari 17 lowongan software, Footwear Developer hilang, bukti vault 51) | BEKU: jangan ubah
      // tokenFallback=false: pencarian turunan profil mengirim kueri per jabatan dan skill sendiri, tanpa pencarian ulang per kata umum.
      const { jobs, mode } = await searchWithTokenFallback(params.keywords, fetchOnce, () => params.tokenFallback !== false)
      return { success: true, data: { jobs, total: jobs.length, totalAvailable: mode === 'full' ? totalAvailable : null, keywordMode: mode } }
    } catch (error: any) {
      return { success: false, error: `kalibrr: ${error.message}` }
    }
  }

  async getJobDetails(_jobId: string): Promise<MCPResponse> {
    return { success: false, error: 'kalibrr: detail diambil dari hasil pencarian (deskripsi sudah disertakan)' }
  }
}
