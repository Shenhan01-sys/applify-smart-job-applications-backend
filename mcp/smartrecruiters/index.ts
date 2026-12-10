/*
 * KLIEN SMARTRECRUITERS (mcp/smartrecruiters/index.ts)
 *
 * PERAN FILE
 * Mengambil lowongan dari Posting API publik resmi SmartRecruiters (ATS global, tanpa API key) untuk satu perusahaan (slug papan), menyaring dan mengurutkan menurut relevansi, lalu mengunduh deskripsi hanya untuk kandidat teratas dan menormalkan ke `JobPosting` (mcp/shared/types.ts).
 * Jenis sumber 'ats'. Menurut komentar kode, formulir lamaran SmartRecruiters dapat diisi tanpa login sehingga sumber ini paling layak untuk pengisian otomatis oleh worker (tetap berhenti sebelum submit untuk persetujuan manusia).
 *
 * POSISI DI ALUR APPLIFY
 * - Didaftarkan di services/mcp-registry.ts; dipanggil oleh services/job-aggregation.service.ts untuk tiap papan di config/job-boards.json dan oleh mcp/server.ts.
 * - Memanggil: `this.fetch` (kelas dasar) dan fungsi bantu mcp/shared/utils.ts (`matchesKeywords`, `keywordScore`, `compareKeywordScore`, `partitionByLocation`, `mapWithConcurrency`, dst.). Tidak memakai cache papan.
 * - Hasil: `JobPosting` yang disimpan ke tabel `jobs` dan tampil di halaman /jobs.
 *
 * ANALOGI LARAVEL
 * Layanan pembungkus `Http::get()` dengan paginasi manual (`?limit=&offset=`), lalu `collect()->filter()->sortBy()->take(N)` dan pemanggilan detail hanya untuk N baris itu (menghindari permintaan berlebihan).
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * - "Kenapa deskripsi diunduh belakangan?" Daftar posting tidak memuat deskripsi. Mengunduh detail untuk ratusan lowongan memboroskan permintaan; maka penyaringan dan pengurutan dilakukan dulu atas judul dan departemen, lalu detail hanya diambil untuk kandidat teratas (komentar kode: memotong sebelum filter lokasi atau tanpa urutan membuang lowongan yang paling cocok).
 * - "Berapa lowongan dikembalikan?" Paling banyak `params.limit`, bawaan `DETAIL_LIMIT` (15) per papan.
 * - "Apa batas paginasi?" Paling banyak 5 halaman berisi 100 lowongan (500 lowongan per papan).
 */
import { BaseMCPClient, JobPosting, MCPResponse, SearchParams } from '../shared/types.js'
import { compareKeywordScore, experienceFields, htmlToText, keywordScore, mapWithConcurrency, matchesKeywords, normalizeJobType, partitionByLocation, workTypeFields } from '../shared/utils.js'

// `API` = alamat dasar Posting API SmartRecruiters (diikuti slug perusahaan). `DETAIL_LIMIT` = jumlah bawaan lowongan yang dilengkapi deskripsinya dan dikembalikan per papan. Bentuk respons dijelaskan pada komentar di atas.
/**
 * SmartRecruiters — ATS global dengan Posting API publik resmi (tanpa API key).
 * Dipakai banyak perusahaan yang merekrut di Indonesia (mis. Grab, Cermati,
 * MCPayment, Veolia, Wall Street English).
 *
 *   GET https://api.smartrecruiters.com/v1/companies/{slug}/postings?limit=&offset=
 *     -> { totalFound, content: [ { id, name, ref, company{identifier,name},
 *                                   location{city,region,country,remote,fullLocation},
 *                                   releasedDate, typeOfEmployment{label},
 *                                   experienceLevel{label}, department{label} } ] }
 *   GET https://api.smartrecruiters.com/v1/companies/{slug}/postings/{id}
 *     -> { jobAd.sections{ companyDescription, jobDescription, qualifications, additionalInformation } }
 * Dokumentasi: https://developers.smartrecruiters.com/docs/get-job-postings
 *
 * Otomasi lamaran: formulir lamaran SmartRecruiters dapat diisi TANPA login
 * (halaman jobs.smartrecruiters.com/{slug}/{id}) -> sumber paling layak untuk
 * auto-fill oleh worker (tetap berhenti sebelum submit, HITL).
 */
const API = 'https://api.smartrecruiters.com/v1/companies'
// Jumlah bawaan lowongan teratas per papan yang dikembalikan dan dilengkapi deskripsinya (dapat diganti lewat `params.limit`).
const DETAIL_LIMIT = 15

// Mengubah judul menjadi slug URL: huruf kecil, rangkaian karakter selain a-z dan 0-9 menjadi satu tanda hubung, tanda hubung di awal dan akhir dibuang. Dipakai agar URL lowongan berbentuk `.../<id>-<judul-slug>`.
function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
}

// Menyusun deskripsi dari respons detail: gabungan empat bagian (`companyDescription`, `jobDescription`, `qualifications`, `additionalInformation`) yang berisi teks, dibersihkan `htmlToText`. Kosong bila tidak ada bagian iklan pekerjaan.
export function extractSmartRecruitersDescription(detail: any): string {
  const sections = detail?.jobAd?.sections
  if (!sections || typeof sections !== 'object') return ''
  return htmlToText(
    ['companyDescription', 'jobDescription', 'qualifications', 'additionalInformation']
      .map((k) => sections[k]?.text)
      .filter((t) => typeof t === 'string' && t.trim())
      .join('\n'),
  )
}

// Mengubah satu posting dari daftar menjadi `JobPosting`; `null` bila bukan objek atau tanpa nama/id. Fungsi murni. Deskripsi sementara hanya "judul — departemen" karena daftar tidak memuat deskripsi; `searchJobs` melengkapinya kemudian.
export function normalizeSmartRecruitersPosting(j: any, board: string): JobPosting | null {
  if (!j || typeof j !== 'object') return null
  const title = typeof j.name === 'string' ? j.name.trim() : ''
  const id = j.id != null ? String(j.id) : ''
  if (!title || !id) return null
  const slug = j.company?.identifier || board
  const loc = j.location ?? {}
  // Lokasi: pakai `fullLocation` bila ada, selain itu gabungan kota, wilayah, negara. 'Remote' ditambahkan bila `location.remote` benar; kosong -> 'Unknown'. Operator `||` memakai nilai kanan bila kiri kosong.
  const full = loc.fullLocation || [loc.city, loc.region, loc.country].filter(Boolean).join(', ')
  const location = [full, loc.remote ? 'Remote' : ''].filter(Boolean).join(', ') || 'Unknown'
  const department = j.department?.label ?? ''
  // URL lowongan di jobs.smartrecruiters.com: `/<slug perusahaan>/<id>-<judul-slug>`. `encodeURIComponent` meng-escape bagian dinamis. URL ini dipakai sebagai `url` dan `apply_url` (formulir lamaran ada di halaman yang sama).
  const url = `https://jobs.smartrecruiters.com/${encodeURIComponent(slug)}/${encodeURIComponent(id)}${title ? `-${slugify(title)}` : ''}`
  // Objek hasil bentuk `JobPosting`. Tingkat pengalaman dinormalkan lewat `experienceFields` (menerima label SmartRecruiters sebagai petunjuk). Tipe kerja dari petunjuk remote dan hybrid. `raw_data` menyimpan id, referensi, negara, dan departemen.
  return {
    id,
    title,
    company: j.company?.name || board,
    location,
    // Daftar posting tidak memuat deskripsi; diisi dari endpoint detail (lihat searchJobs).
    description: [title, department].filter(Boolean).join(' — '),
    url,
    apply_url: url,
    posted_at: j.releasedDate || undefined,
    // 47.3 P2-02: normalkan experience_level melalui guessExperienceLevel agar tidak menyimpan label mentah tak standar.
    ...experienceFields(title, j.experienceLevel?.label ?? ''),
    job_type: normalizeJobType(j.typeOfEmployment?.label),
    ...workTypeFields(loc.remote ? 'remote' : '', loc.hybrid ? 'hybrid' : ''),
    platform: 'smartrecruiters',
    board,
    raw_data: { id, ref: j.ref ?? null, country: loc.country ?? null, department },
  }
}

// Klien SmartRecruiters. Mewarisi `BaseMCPClient`; `kind = 'ats' as const`; `requiresCompany = true` (wajib slug papan).
export class SmartRecruitersMCPClient extends BaseMCPClient {
  name = 'smartrecruiters'
  baseUrl = API
  displayName = 'SmartRecruiters'
  kind = 'ats' as const
  requiresCompany = true

  // Mencari lowongan satu papan. Alur: (1) baca daftar posting beberapa halaman; (2) saring kata kunci lalu lokasi; (3) urutkan menurut skor kata kunci; (4) ambil N teratas; (5) lengkapi deskripsi N lowongan itu secara paralel terbatas; (6) kembalikan hasil dan statistik penyaringan. Galat ditangkap dan dikembalikan sebagai `success: false`.
  async searchJobs(params: SearchParams): Promise<MCPResponse> {
    const board = params.company
    if (!board) return { success: false, error: 'smartrecruiters: parameter company (slug papan) wajib diisi' }
    try {
      const all: JobPosting[] = []
      const pageSize = 100
      // Paginasi manual: halaman 0 sampai 4, tiap halaman 100 lowongan (`offset = page * pageSize`). Berhenti lebih awal bila halaman terakhir tidak penuh (`content.length < pageSize`). `all.push(...array)` menambahkan semua elemen sekaligus (spread).
      for (let page = 0; page < 5; page++) {
        const data = await this.fetch(`${API}/${encodeURIComponent(board)}/postings?limit=${pageSize}&offset=${page * pageSize}`)
        const content = Array.isArray(data?.content) ? data.content : []
        all.push(...(content.map((j: any) => normalizeSmartRecruitersPosting(j, board)).filter(Boolean) as JobPosting[]))
        if (content.length < pageSize) break
      }

      // Penyaringan kata kunci memakai judul dan deskripsi sementara ("judul — departemen"). Penjelasan alasan urutan penyaringan, pengurutan, lalu pemotongan ada pada komentar yang sudah ada di bawah ini.
      // Saring lokasi dan kata kunci (judul/departemen) dulu, urutkan menurut keywordScore, baru potong ke N teratas
      // lalu lengkapi deskripsi hanya untuk kandidat itu (hemat request). Memotong sebelum filter lokasi atau tanpa
      // urutan membuang lowongan yang justru paling cocok. sort() stabil: skor sama tetap berurutan seperti dari API.
      // STATUS UAT-038: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (mcp/__tests__/greenhouse-discovery.test.ts) | E2E BELUM
      const keywordMatched = all.filter((j) => matchesKeywords({ title: j.title, description: j.description }, params.keywords, params.keywordMode))
      // Penyaringan lokasi: `kept` lolos, `dropped` jumlah yang dibuang, `samples` contoh lokasi yang dibuang.
      // STATUS UAT-022: SELESAI | unit+integrasi LOLOS (mcp/__tests__/search-relevance-g6.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru: "QA intern" Dealls 5 dari 5 kartu QA; "QA Engineer" Remote Greenhouse 0 hasil dengan petunjuk lokasi, bukti vault 51) | BEKU: jangan ubah
      // Lowongan yang cocok kata kunci tetapi dibuang lokasi dihitung dan dilaporkan (data.droppedByLocation) untuk petunjuk pencarian.
      const byLocation = partitionByLocation(keywordMatched, (j) => j.location, params.location)
      // Urutkan menurut skor kata kunci (`compareKeywordScore`: yang cocok semua token dulu, lalu skor tertinggi). `.sort` pada JavaScript stabil: skor sama tetap berurutan seperti dari API. `.map((c) => c.job)` mengembalikan hanya lowongannya.
      const candidates = byLocation.kept
        .map((job) => ({ job, k: keywordScore({ title: job.title, description: job.description }, params.keywords) }))
        .sort((a, b) => compareKeywordScore(a.k, b.k))
        .map((c) => c.job)
      const top = candidates.slice(0, params.limit ?? DETAIL_LIMIT)
      // Unduh detail tiap lowongan teratas dengan paling banyak 4 permintaan bersamaan. Bila berhasil dan ada teks, `job.description` diganti (objek diubah langsung). Galat satu detail ditelan (blok `catch` kosong): deskripsi ringkas tetap dipakai.
      await mapWithConcurrency(top, 4, async (job) => {
        try {
          const detail = await this.fetch(`${API}/${encodeURIComponent(board)}/postings/${encodeURIComponent(job.id)}`)
          const text = extractSmartRecruitersDescription(detail)
          if (text) job.description = text
        } catch {
          /* deskripsi opsional — biarkan ringkasan judul */
        }
      })
      // Jawaban sukses: lowongan teratas, jumlahnya, jumlah total di papan, dan statistik lowongan yang dibuang karena lokasi (untuk petunjuk pencarian).
      return { success: true, data: { jobs: top, total: top.length, totalOnBoard: all.length, droppedByLocation: byLocation.dropped, droppedLocationSamples: byLocation.samples } }
    } catch (error: any) {
      return { success: false, error: `smartrecruiters(${board}): ${error.message}` }
    }
  }

  // Mengambil detail satu posting. Perhatikan: `{ ...normalizeSmartRecruitersPosting(detail, company), description: ... }` menyalin hasil normalisasi lalu menimpa `description` dengan teks dari bagian iklan pekerjaan. `company` wajib.
  async getJobDetails(jobId: string, company?: string): Promise<MCPResponse> {
    if (!company) return { success: false, error: 'smartrecruiters: company wajib untuk detail' }
    try {
      const detail = await this.fetch(`${API}/${encodeURIComponent(company)}/postings/${encodeURIComponent(jobId)}`)
      return { success: true, data: { ...normalizeSmartRecruitersPosting(detail, company), description: extractSmartRecruitersDescription(detail) } }
    } catch (error: any) {
      return { success: false, error: `smartrecruiters: ${error.message}` }
    }
  }
}
