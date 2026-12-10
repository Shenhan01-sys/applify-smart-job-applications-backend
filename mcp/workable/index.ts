/*
 * KLIEN WORKABLE (mcp/workable/index.ts)
 *
 * PERAN FILE
 * Mengambil lowongan dari widget API publik Workable (tanpa API key) untuk satu perusahaan (slug papan) dan menormalkannya ke `JobPosting` (mcp/shared/types.ts).
 * Jenis sumber 'ats': satu papan = satu perusahaan.
 *
 * POSISI DI ALUR APPLIFY
 * - Didaftarkan di services/mcp-registry.ts (`this.register('workable', new WorkableMCPClient())`); dipanggil oleh services/job-aggregation.service.ts untuk tiap papan di config/job-boards.json dan oleh mcp/server.ts.
 * - Memanggil: `getOrFetchBoardPayload` (cache 5 menit, mcp/shared/board-cache.ts), `this.fetch` (kelas dasar), dan fungsi bantu mcp/shared/utils.ts.
 * - Hasil: `JobPosting` yang disimpan ke tabel `jobs` dan tampil di halaman /jobs.
 *
 * ANALOGI LARAVEL
 * Layanan pembungkus `Http::get()` + `collect()->map()->filter()`; `normalizeWorkableJob` setara API Resource yang menyeragamkan bentuk data pihak ketiga.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * - "Apa yang diperbaiki dari versi sebelumnya?" Menurut komentar di kode, versi lama membaca field yang tidak ada di API (`location.location_str`, `application_url`) sehingga lokasi selalu "Remote". Kini lokasi disusun dari `city`, `state`, `country`.
 * - "Mengapa detail lowongan tidak diambil terpisah?" Parameter `details=true` sudah membuat daftar papan menyertakan deskripsi, jadi `getJobDetails` hanya mengembalikan pesan penjelasan.
 */
import { BaseMCPClient, JobPosting, MCPResponse, SearchParams } from '../shared/types.js'
import { getOrFetchBoardPayload } from '../shared/board-cache.js'
import { experienceFields, htmlToText, matchesKeywords, normalizeJobType, workTypeFields } from '../shared/utils.js'

// Mengubah satu lowongan mentah Workable menjadi `JobPosting`; `null` bila data tidak layak (bukan objek atau tanpa `title`). Fungsi murni sehingga mudah diuji dengan fixture.
// Parameter: `job` (objek mentah, `any`), `board` (slug), `companyName` (nama dari respons papan; bila kosong dipakai slug).
/**
 * Workable widget API (publik, tanpa API key).
 *   GET https://apply.workable.com/api/v1/widget/accounts/{board}?details=true
 *   -> { name, jobs: [ { title, shortcode, shortlink, url, department, city, state,
 *                        country, telecommuting, published_on, description, employment_type } ] }
 * Versi sebelumnya membaca field yang tidak ada (location.location_str, application_url)
 * sehingga lokasi selalu "Remote" — diperbaiki.
 */
export function normalizeWorkableJob(job: any, board: string, companyName?: string): JobPosting | null {
  if (!job || typeof job !== 'object' || !job.title) return null
  // Lokasi disusun dari kota, provinsi/negara bagian, dan negara yang berupa teks tidak kosong, digabung dengan koma. Bila semuanya kosong: 'Remote' jika `telecommuting` benar, selain itu 'Unknown'. `||` = pakai nilai kanan bila kiri kosong.
  const location = [job.city, job.state, job.country].filter((x: any) => typeof x === 'string' && x.trim()).join(', ')
    || (job.telecommuting ? 'Remote' : 'Unknown')
  const description = htmlToText(job.description)
  // Tautan lowongan: pilih `shortlink`, cadangan `url`. Dipakai sebagai `url` dan `apply_url` (Workable tidak menyediakan alamat lamaran terpisah di widget API).
  const url = job.shortlink || job.url
  // Objek hasil bentuk `JobPosting`. `id` memakai `shortcode`, cadangan `id`, lalu url; `??` = pakai nilai kanan hanya bila kiri null/undefined. Bila `telecommuting` dan lokasi belum memuat kata 'remote', ditambahkan ", Remote" supaya filter lokasi 'Remote' bisa mengenalinya.
  // `...experienceFields(...)` dan `...workTypeFields(...)` (spread) menyalin properti tingkat pengalaman dan tipe kerja beserta flag `*_known`. `raw_data` menyimpan `shortcode` dan `department`.
  return {
    id: String(job.shortcode ?? job.id ?? url),
    title: String(job.title).trim(),
    company: companyName || board,
    location: job.telecommuting && !/remote/i.test(location) ? `${location}, Remote` : location,
    description,
    url,
    apply_url: url,
    posted_at: job.published_on || job.created_at,
    ...experienceFields(job.title, description),
    job_type: normalizeJobType(job.employment_type),
    ...workTypeFields(job.telecommuting ? 'remote' : '', location),
    platform: 'workable',
    board,
    raw_data: { shortcode: job.shortcode ?? null, department: job.department ?? null },
  }
}

// Klien Workable. Mewarisi `BaseMCPClient`; `kind = 'ats' as const` (sumber ATS); `requiresCompany = true` (wajib slug papan).
export class WorkableMCPClient extends BaseMCPClient {
  name = 'workable'
  baseUrl = 'https://apply.workable.com/api/v1'
  displayName = 'Workable'
  kind = 'ats' as const
  requiresCompany = true

  // Mencari lowongan satu papan. Alur: tolak bila `company` kosong; ambil JSON papan lewat cache (kunci `workable:<slug>`, `details=true` agar deskripsi ikut); normalisasi tiap lowongan di `data.jobs` (nama perusahaan dari `data.name`);
  // saring dengan `matchesKeywords`; kembalikan `{ jobs, total }`. Galat ditangkap dan dikembalikan sebagai `success: false` (tidak melempar).
  async searchJobs(params: SearchParams): Promise<MCPResponse> {
    const { company, keywords, keywordMode } = params
    if (!company) return { success: false, error: 'workable: parameter company (slug papan) wajib diisi' }
    try {
      const data = await getOrFetchBoardPayload(`workable:${company}`, () =>
        this.fetch(`${this.baseUrl}/widget/accounts/${encodeURIComponent(company)}?details=true`)
      )
      const jobs = (Array.isArray(data?.jobs) ? data.jobs : [])
        .map((j: any) => normalizeWorkableJob(j, company, data?.name))
        // STATUS UAT-038: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (mcp/__tests__/greenhouse-discovery.test.ts) | E2E BELUM
        .filter((j: JobPosting | null): j is JobPosting => !!j && matchesKeywords(j, keywords, keywordMode))
      return { success: true, data: { jobs, total: jobs.length } }
    } catch (error: any) {
      return { success: false, error: `workable(${company}): ${error.message}` }
    }
  }

  // Awalan garis bawah pada `_jobId` menandai parameter yang sengaja tidak dipakai. Selalu mengembalikan `success: false` dengan penjelasan, karena detail sudah ada pada hasil pencarian.
  async getJobDetails(_jobId: string): Promise<MCPResponse> {
    return { success: false, error: 'workable: detail sudah disertakan pada hasil pencarian papan (details=true)' }
  }
}
