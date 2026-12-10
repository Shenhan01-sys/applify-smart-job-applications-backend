/*
 * KLIEN MANATAL (mcp/manatal/index.ts)
 *
 * PERAN FILE
 * Mengambil lowongan dari API terbuka Manatal (halaman karier `careers-page.com/<slug>`, tanpa API key), dengan penomoran halaman, lalu menyaring menurut kata kunci dan lokasi dan menormalkannya ke `JobPosting` (mcp/shared/types.ts).
 * Jenis sumber 'ats': satu "papan" = satu halaman karier perusahaan, ditentukan oleh `company` (slug halaman karier).
 *
 * POSISI DI ALUR APPLIFY
 * - Didaftarkan di services/mcp-registry.ts; dipanggil oleh services/job-aggregation.service.ts untuk tiap papan di config/job-boards.json (6 papan pada berkas saat ini) dan oleh mcp/server.ts.
 * - Memanggil: `getOrFetchBoardPayload` (cache 5 menit, mcp/shared/board-cache.ts), `this.fetch` (kelas dasar), dan fungsi bantu mcp/shared/utils.ts.
 * - Hasil: `JobPosting` dengan `apply_url` = `<halaman lowongan>/apply`, yang diisi worker atau ekstensi. Menurut komentar kode, formulirnya tanpa login dan routing lamaran (services/apply-channel.ts) mengalihkan ke ekstensi bila worker pernah tertahan CAPTCHA.
 *
 * ANALOGI LARAVEL
 * Layanan pembungkus `Http::get()` dengan `Cache::remember`, ditambah perulangan paginasi (`?page=N`) seperti memanggil `paginate()` sampai halaman terakhir, lalu `collect()->filter()->map()`.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * - "Kenapa slug dan hash divalidasi?" Slug masuk ke jalur URL; regex `SLUG_RE` (huruf, angka, strip, garis bawah) mencegah karakter berbahaya, dan `HASH_RE` memastikan penanda lowongan berbentuk wajar sebelum menjadi URL.
 * - "Bagaimana kalau lokasi lowongan kosong?" Menurut komentar kode, banyak lowongan Manatal tak mengisi lokasi (61 dari 168 di satu papan nyata); hasilnya 'Unknown' sehingga ikut tersaring filter lokasi bawaan, sama seperti sumber lain.
 * - "Berapa halaman dibaca?" Paling banyak `MANATAL_MAX_PAGES` (5) halaman berisi 100 lowongan; halaman pertama yang gagal menggagalkan papan, halaman berikutnya yang gagal hanya memotong daftar.
 */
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
 * Manatal (halaman karier www.careers-page.com/{slug}), API terbuka tanpa kunci. Riset: Applify-Obsidian/NextRoadMap/54 - Riset Portal ATS Terbuka (2026-12-03).md.
 *   GET https://api.manatal.com/open/v3/career-page/{slug}/jobs/?page_size=100&page=N   (page_size paling banyak 100)
 *   -> { count, next, previous, results: [ { id, hash, position_name, description (HTML), country, state, city, address,
 *        zipcode, location_display, is_remote, contract_details (full_time | part_time | internship | temporary | ...),
 *        is_salary_visible, is_pinned_in_career_page, organization_name? } ] }
 *   GET https://api.manatal.com/open/v3/career-page/{slug}/            -> { name, logo, website, ... } (nama perusahaan)
 *   GET https://api.manatal.com/open/v3/career-page/{slug}/jobs/{id}/application-form/ -> daftar isian formulir (id angka, bukan hash)
 * Halaman lowongan: https://www.careers-page.com/{slug}/job/{hash}; tombol "Apply for Position" menuju {halaman}/apply.
 * Formulir /apply dirender Vue di peramban dari daftar isian di atas, tanpa login dan tanpa CAPTCHA terlihat saat dimuat.
 * Kode klien halamannya memuat penanganan tantangan AWS WAF, jadi tantangan bisa muncul saat kirim; routing lamaran
 * (services/apply-channel.ts) mengalihkan ke ekstensi bila worker pernah tertahan CAPTCHA.
 * Fixture nyata ada di mcp/__tests__/fixtures/manatal.
 */

// Konstanta pembatas: batas waktu per permintaan (20 detik), jumlah lowongan per halaman (100, batas API), dan jumlah halaman maksimum per papan (5). Garis bawah pada angka hanya pemisah ribuan.
export const MANATAL_LIST_TIMEOUT_MS = 20_000
export const MANATAL_PAGE_SIZE = 100
/** Halaman daftar yang dibaca per papan (papan nyata terbesar yang dicek: 168 lowongan = 2 halaman). */
export const MANATAL_MAX_PAGES = 5

// Alamat dasar API terbuka Manatal; slug ditambahkan di belakangnya pada tiap permintaan.
const API = 'https://api.manatal.com/open/v3/career-page'
// Regex slug halaman karier: diawali huruf atau angka, diikuti huruf/angka/strip/garis bawah, panjang sampai 100. `^` dan `$` = awal dan akhir teks; flag `i` = abaikan besar-kecil huruf.
/** Slug masuk ke path URL, jadi hanya huruf, angka, strip, dan garis bawah. */
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,99}$/i
// Regex penanda lowongan (`hash`): 4 sampai 20 huruf atau angka.
const HASH_RE = /^[A-Za-z0-9]{4,20}$/

// Membangun URL halaman lowongan `careers-page.com/<slug>/job/<hash>`; `null` bila slug atau hash tidak sah. Parameter `hash` bertipe `unknown` (diperiksa dulu bahwa berupa teks).
/** Alamat halaman lowongan di careers-page.com. Null bila slug atau hash tidak sah. */
export function manatalJobUrl(slug: string, hash: unknown): string | null {
  if (!SLUG_RE.test(slug) || typeof hash !== 'string' || !HASH_RE.test(hash)) return null
  return `https://www.careers-page.com/${slug}/job/${hash}`
}

// Membuang garis miring di akhir (`replace(/\/+$/, '')`) lalu menambahkan `/apply`.
/** Alamat formulir lamaran: {halaman lowongan}/apply (sama dengan tautan "Apply for Position" di halaman lowongan). */
export function manatalApplyUrl(jobUrl: string): string {
  return `${jobUrl.replace(/\/+$/, '')}/apply`
}

// (Penjelasan tambahan.) Prioritas: `location_display` bila ada; selain itu gabungan kota, provinsi, negara tanpa duplikat. Bila `is_remote` benar: "<lokasi> (Remote)" atau 'Remote'. Tanpa lokasi dan tidak remote: 'Unknown'.
/**
 * Teks lokasi dari `location_display` ("Jakarta, Jakarta, Indonesia"), cadangan: kota, provinsi, negara. Lowongan remote ditandai
 * "(Remote)". Banyak lowongan Manatal tidak mengisi lokasi (mis. 61 dari 168 di satu papan nyata): tanpa lokasi dan tidak remote
 * hasilnya "Unknown", sama seperti sumber lain, jadi tersaring oleh filter lokasi bawaan.
 */
export function manatalLocationText(job: any): string {
  const display = typeof job?.location_display === 'string' ? job.location_display.trim() : ''
  const parts: string[] = []
  if (display) parts.push(display)
  else {
    for (const s of [job?.city, job?.state, job?.country]) {
      if (typeof s === 'string' && s.trim() && !parts.includes(s.trim())) parts.push(s.trim())
    }
  }
  const text = parts.join(', ')
  if (job?.is_remote === true) return text ? `${text} (Remote)` : 'Remote'
  return text || 'Unknown'
}

// Mengubah satu lowongan mentah Manatal menjadi `JobPosting`; `null` bila bukan objek, tanpa `position_name`, atau URL tidak sah. `companyName = ''` = parameter berbawaan. Nama perusahaan: parameter `companyName` (dari halaman karier), lalu `organization_name`, lalu slug.
// STATUS REQ-059: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (mcp/__tests__/teamtailor-manatal-discovery.test.ts) | E2E BELUM
export function normalizeManatalJob(job: any, slug: string, companyName = ''): JobPosting | null {
  if (!job || typeof job !== 'object') return null
  const title = typeof job.position_name === 'string' ? job.position_name.trim() : ''
  const url = manatalJobUrl(slug, job.hash)
  if (!title || !url) return null
  const description = htmlToText(job.description)
  const location = manatalLocationText(job)
  const orgName = companyName.trim() || (typeof job.organization_name === 'string' ? job.organization_name.trim() : '')
  // Objek hasil bentuk `JobPosting`. `id` memakai `hash` (bukan id angka). Tipe pekerjaan dari `contract_details` dengan garis bawah diganti spasi (mis. full_time -> "full time"). Feed Manatal tidak memuat tanggal tayang, jadi `posted_at` tidak diisi.
  return {
    id: String(job.hash),
    title,
    company: orgName || slug,
    location,
    description,
    url,
    apply_url: manatalApplyUrl(url),
    // Feed Manatal tidak memuat tanggal tayang.
    ...experienceFields(title, description),
    job_type: normalizeJobType(typeof job.contract_details === 'string' ? job.contract_details.replace(/_/g, ' ') : ''),
    ...workTypeFields(job.is_remote === true ? 'remote' : '', location),
    platform: 'manatal',
    board: slug,
    raw_data: { id: job.id ?? null, hash: job.hash, contract_details: job.contract_details ?? null },
  }
}

// Bentuk data papan yang disimpan di cache: nama perusahaan, daftar lowongan mentah, dan total di server. `interface` hanya ada saat kompilasi (seperti type hint).
interface ManatalListing {
  name: string
  jobs: any[]
  total: number
}

// Klien Manatal. Mewarisi `BaseMCPClient`; `kind = 'ats' as const`; `requiresCompany = true` (wajib slug halaman karier).
export class ManatalMCPClient extends BaseMCPClient {
  name = 'manatal'
  baseUrl = API
  displayName = 'Manatal'
  kind = 'ats' as const
  requiresCompany = true

  // (Penjelasan tambahan.) Dibungkus cache (`manatal:list:<slug>`) sehingga unduhan hanya terjadi bila cache kosong atau kedaluwarsa.
  /**
   * Semua halaman daftar (paling banyak MANATAL_MAX_PAGES) ditambah nama perusahaan. Halaman pertama yang gagal menggagalkan
   * papan; halaman berikutnya yang gagal membuat daftar terpotong, bukan hilang. Nama perusahaan opsional.
   */
  private async listing(slug: string): Promise<ManatalListing> {
    return getOrFetchBoardPayload<ManatalListing>(`manatal:list:${slug}`, async () => {
      const base = `${API}/${encodeURIComponent(slug)}`
      // Permintaan nama perusahaan dijalankan paralel dengan pengambilan daftar (tidak ditunggu dulu); bila gagal diganti '' lewat `.catch(() => '')` karena namanya opsional. Hasilnya ditunggu (`await nameReq`) di akhir.
      const nameReq = this.fetch(`${base}/`, { timeoutMs: MANATAL_LIST_TIMEOUT_MS })
        .then((d: any) => (typeof d?.name === 'string' ? d.name.trim() : ''))
        .catch(() => '')
      const jobs: any[] = []
      let total = 0
      // Perulangan paginasi: ambil halaman 1 sampai maksimum. Berhenti bila tidak ada halaman berikutnya (`next` kosong) atau halaman kosong. Halaman pertama yang gagal atau berbentuk salah melempar galat; halaman berikutnya yang gagal menghentikan perulangan (`break`) dengan hasil yang sudah terkumpul.
      for (let page = 1; page <= MANATAL_MAX_PAGES; page++) {
        let data: any
        try {
          data = await this.fetch(`${base}/jobs/?page_size=${MANATAL_PAGE_SIZE}&page=${page}`, { timeoutMs: MANATAL_LIST_TIMEOUT_MS })
        } catch (err) {
          if (page === 1) throw err
          break
        }
        if (!data || !Array.isArray(data.results)) {
          if (page === 1) throw new Error('jawaban daftar lowongan bukan JSON Manatal')
          break
        }
        total = typeof data.count === 'number' ? data.count : total
        jobs.push(...data.results.filter((j: any) => j && typeof j === 'object' && j.position_name))
        if (!data.next || data.results.length === 0) break
      }
      return { name: await nameReq, jobs, total: total || jobs.length }
    })
  }

  // Mencari lowongan satu halaman karier. Alur: validasi slug (`SLUG_RE`), ambil daftar (cache), saring judul lalu normalisasi dan saring akhir dengan `matchesKeywords`, kemudian saring lokasi dengan `partitionByLocation`. Galat ditangkap dan dikembalikan sebagai `success: false`.
  // STATUS REQ-059: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (mcp/__tests__/teamtailor-manatal-discovery.test.ts) | E2E BELUM
  async searchJobs(params: SearchParams): Promise<MCPResponse> {
    const { company, keywords, keywordMode, location } = params
    if (!company) return { success: false, error: 'manatal: parameter company (slug halaman karier) wajib diisi' }
    if (!SLUG_RE.test(company)) return { success: false, error: 'manatal: slug halaman karier tidak sah' }
    try {
      const { name, jobs: all, total } = await this.listing(company)
      // Urutan penyaringan: judul dulu (murah), normalisasi (membersihkan HTML deskripsi), lalu saring ulang dengan deskripsi. Type predicate `j is JobPosting` membuang `null`.
      const keywordMatched = all
        .filter((j) => matchesTitleKeywords(j.position_name, keywords, keywordMode))
        .map((j) => normalizeManatalJob(j, company, name))
        .filter((j: JobPosting | null): j is JobPosting => !!j && matchesKeywords(j, keywords, keywordMode))
      // Penyaringan lokasi: `kept` lolos, `dropped` jumlah yang dibuang, `samples` contoh lokasi yang dibuang (untuk petunjuk pencarian di antarmuka).
      // STATUS UAT-022: SELESAI | unit+integrasi LOLOS (mcp/__tests__/search-relevance-g6.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru: "QA intern" Dealls 5 dari 5 kartu QA; "QA Engineer" Remote Greenhouse 0 hasil dengan petunjuk lokasi, bukti vault 51) | BEKU: jangan ubah
      // Lowongan yang cocok kata kunci tetapi dibuang lokasi dihitung dan dilaporkan (data.droppedByLocation) untuk petunjuk pencarian.
      const byLocation = partitionByLocation(keywordMatched, (j) => j.location, location)
      const jobs = byLocation.kept
      return { success: true, data: { jobs, total: jobs.length, totalOnBoard: total, droppedByLocation: byLocation.dropped, droppedLocationSamples: byLocation.samples } }
    } catch (error: any) {
      return { success: false, error: `manatal(${company}): ${error.message}` }
    }
  }

  // Mengambil satu lowongan berdasarkan `hash` dari daftar yang sudah di-cache (bukan endpoint terpisah). `String(j.hash) === jobId` membandingkan sebagai teks.
  async getJobDetails(jobId: string, company?: string): Promise<MCPResponse> {
    if (!company || !SLUG_RE.test(company)) return { success: false, error: 'manatal: company (slug halaman karier) wajib untuk detail' }
    try {
      const { name, jobs } = await this.listing(company)
      const raw = jobs.find((j) => String(j.hash) === jobId)
      const job = raw ? normalizeManatalJob(raw, company, name) : null
      if (!job) return { success: false, error: `manatal(${company}): lowongan ${jobId} tidak ada di halaman karier` }
      return { success: true, data: job }
    } catch (error: any) {
      return { success: false, error: `manatal(${company}): ${error.message}` }
    }
  }
}
