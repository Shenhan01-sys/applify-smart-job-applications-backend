/*
 * KLIEN JOBSTREET INDONESIA (mcp/jobstreet/index.ts)
 *
 * PERAN FILE
 * Mengambil lowongan dari API pencarian SEEK v5 yang dipakai situs JobStreet Indonesia sendiri (publik, tanpa token) dan menormalkannya ke `JobPosting` (mcp/shared/types.ts).
 * Jenis sumber 'board' (portal dengan pencarian kata kunci, `requiresCompany = false`). Menurut komentar kode, versi lama men-scrape halaman dengan Playwright dan sudah tidak cocok dengan situs, lalu diganti API ini.
 *
 * POSISI DI ALUR APPLIFY
 * - Didaftarkan di services/mcp-registry.ts; dipanggil oleh services/job-aggregation.service.ts dan mcp/server.ts.
 * - Memanggil: `this.fetch` (kelas dasar), `searchWithTokenFallback` (mcp/shared/token-fallback.ts), `splitLocations` dan fungsi bantu mcp/shared/utils.ts, serta `parseSalaryLabel` dan `salaryFields` (services/salary.ts).
 * - Hasil: `JobPosting` dengan deskripsi singkat (teaser dan butir ringkas dari hasil pencarian). Penyaringan lokasi per kota dilakukan agregator setelahnya.
 *
 * ANALOGI LARAVEL
 * Layanan pembungkus `Http::withHeaders([...])->get()`; `normalizeJobStreetItem` setara API Resource yang menyeragamkan bentuk data.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * - "Kenapa parameter lokasi `where` kadang tidak dikirim?" API menerima satu lokasi, bukan daftar. Nilai "Indonesia" dan daftar beberapa kota tidak dikirim; agregator yang menyaring per kota (komentar kode, merujuk `matchesLocation`).
 * - "Bagaimana lamaran ke JobStreet dikerjakan?" Butuh akun JobStreet (SEEK); menurut komentar kode worker memakai sesi pengguna dengan persetujuan manusia (HITL).
 */
import { BaseMCPClient, JobPosting, MCPResponse, SearchParams } from '../shared/types.js'
import { experienceFields, htmlToText, normalizeJobType, splitLocations, workTypeFields } from '../shared/utils.js'  // pembantu: bidang pengalaman, HTML ke teks, jenis kerja, pisah lokasi, bidang jenis kerja
import { searchWithTokenFallback } from '../shared/token-fallback.js'  // cadangan pencarian per kata bila kueri utuh kosong
import { parseSalaryLabel, salaryFields } from '../../services/salary.js'  // penguraian label gaji dan pembuatan kolom gaji terstruktur

// `JOBSTREET_API` = alamat endpoint pencarian SEEK v5 untuk Indonesia. `ORIGIN` di bawahnya = alamat dasar situs untuk membentuk URL lowongan dan header. Bentuk respons dijelaskan pada komentar di bawah.
/**
 * JobStreet Indonesia (SEEK Group) — portal lowongan terbesar di Indonesia.
 *
 * Versi lama klien ini men-scrape halaman dengan Playwright + selector CSS yang
 * sudah tidak cocok dengan situs. Diganti ke SEEK v5 JobSearch API yang dipakai
 * front-end JobStreet sendiri (publik, tanpa token):
 *   GET https://id.jobstreet.com/api/jobsearch/v5/search
 *       ?siteKey=ID-Main&keywords=&where=&pageSize=&page=
 *   -> { data: [ { id, title, advertiser{description}, companyName,
 *                  locations[{label}], listingDate, teaser, bulletPoints,
 *                  workTypes[], workArrangements{data[{label{text}}]} } ], totalCount }
 * URL detail Indonesia memakai prefix locale /id/: https://id.jobstreet.com/id/job/<id>.
 * Referensi pola: provider jobstreet pada career-ops (MIT, diverifikasi live 2026-08-28).
 *
 * Otomasi lamaran: butuh akun JobStreet (SEEK) -> worker memakai sesi pengguna, HITL.
 */
export const JOBSTREET_API = 'https://id.jobstreet.com/api/jobsearch/v5/search'
// Alamat dasar situs JobStreet Indonesia.
const ORIGIN = 'https://id.jobstreet.com'

// Mengubah satu item hasil pencarian SEEK menjadi `JobPosting`; `null` bila bukan objek atau tanpa judul/id. Fungsi murni.
export function normalizeJobStreetItem(item: any): JobPosting | null {
  // Bukan objek (null, angka, dsb.): tidak ada yang bisa dinormalkan, kembalikan null.
  if (!item || typeof item !== 'object') return null
  // Judul lowongan sebagai teks yang dirapikan; bukan string jadi teks kosong.
  const title = typeof item.title === 'string' ? item.title.trim() : ''
  // Id lowongan sebagai teks (angka diubah ke string); `!= null` menolak null dan undefined.
  const id = item.id != null ? String(item.id).trim() : ''
  // Tanpa judul atau id lowongan tidak bisa dipakai: kembalikan null.
  if (!title || !id) return null

  // Nama perusahaan dari pengiklan atau companyName; kosong jadi 'Unknown'. `||` jatuh ke nilai kanan bila kiri kosong.
  const company = (item.advertiser?.description || item.companyName || '').trim() || 'Unknown'
  // Lokasi dari daftar lokasi pertama atau field location; kosong jadi 'Indonesia'.
  const location = (item.locations?.[0]?.label || item.location || '').trim() || 'Indonesia'
  // Butir ringkas lowongan digabung dengan baris baru; deskripsi akhir = teaser + butir, dibersihkan `htmlToText`. Hasil pencarian tidak memuat deskripsi penuh.
  const bullets = Array.isArray(item.bulletPoints) ? item.bulletPoints.join('\n') : ''
  // Deskripsi: gabung teaser dan butir ringkas (yang kosong dibuang lewat filter(Boolean)), lalu dibersihkan htmlToText.
  const description = htmlToText([item.teaser, bullets].filter(Boolean).join('\n'))
  // Pengaturan kerja (mis. remote/hybrid) dibaca dari label teks di `workArrangements.data`, digabung dengan spasi, lalu diteruskan ke `workTypeFields`. Operator `?.` = baca hanya bila objek ada; `??` = pakai '' bila nilainya null.
  const arrangement = Array.isArray(item.workArrangements?.data)
    ? item.workArrangements.data.map((d: any) => d?.label?.text ?? '').join(' ')  // gabungkan label tiap pengaturan kerja dengan spasi
    : ''  // tidak ada: teks kosong
  // Jenis kerja (penuh waktu, kontrak, dsb.) digabung menjadi satu teks.
  const workTypes = Array.isArray(item.workTypes) ? item.workTypes.join(' ') : ''

  // Objek hasil bentuk `JobPosting`. URL memakai awalan /id/ (bahasa Indonesia). Gaji: teks asli `salaryLabel` disimpan di `salary_range`, dan `parseSalaryLabel` memecahnya menjadi kolom terstruktur lewat `salaryFields` (spread `...`).
  return {
    id,  // id lowongan SEEK
    title,  // judul
    company,  // perusahaan
    location,  // lokasi
    description,  // deskripsi (teaser ditambah butir)
    url: `${ORIGIN}/id/job/${encodeURIComponent(id)}`,  // URL halaman lowongan (id di-encode agar aman di URL)
    posted_at: item.listingDate || undefined,  // tanggal tayang bila ada
    ...experienceFields(title, description),  // bidang pengalaman yang ditebak dari judul dan deskripsi
    job_type: normalizeJobType(workTypes),  // jenis pekerjaan yang sudah dinormalkan
    ...workTypeFields(arrangement, location),  // bidang jenis kerja (remote, hybrid, onsite) dari label dan lokasi
    salary_range: item.salaryLabel || undefined,  // teks gaji asli
    ...salaryFields(parseSalaryLabel(item.salaryLabel)),  // kolom gaji terstruktur hasil penguraian teks
    platform: 'jobstreet',  // asal lowongan
    raw_data: { id, roleId: item.roleId ?? null, workTypes: item.workTypes ?? [] },  // data mentah untuk jejak
  }  // akhir: return
}  // akhir: export function normalizeJobStreetItem(item: any): JobP...

// Klien JobStreet. Mewarisi `BaseMCPClient`; `kind = 'board' as const`; `requiresCompany = false`.
export class JobStreetMCPClient extends BaseMCPClient {
  name = 'jobstreet'  // nama internal klien (dipakai di log dan statistik)
  baseUrl = JOBSTREET_API  // endpoint pencarian
  displayName = 'JobStreet'  // nama tampilan untuk pengguna
  kind = 'board' as const  // jenis klien: papan lowongan (bukan ATS milik satu perusahaan)
  requiresCompany = false  // tidak butuh nama perusahaan untuk mencari

  // Mencari lowongan JobStreet. Alur sama dengan klien board lain: bangun `fetchOnce(kueri)` untuk SATU permintaan, lalu `searchWithTokenFallback` menjalankan kueri utuh dan (bila kosong) pencarian per kata. Galat ditangkap dan dikembalikan sebagai `success: false`.
  async searchJobs(params: SearchParams): Promise<MCPResponse> {
    // Seluruh pencarian dibungkus try: galat jaringan atau respons ditangkap dan dikembalikan sebagai gagal.
    try {
      // Total lowongan di portal; diisi dari kueri utuh.
      let totalAvailable: number | null = null
      // Satu permintaan ke SEEK. Parameter: `siteKey=ID-Main` (situs Indonesia), `keywords`, `where` (hanya satu lokasi), `pageSize` (dijepit 1 sampai 100), `page` (mulai 1), `locale=id-ID`.
      const fetchOnce = async (query: string | undefined): Promise<JobPosting[]> => {
        // Mulai membentuk URL permintaan dengan class `URL` (mengelola query string dengan aman).
        const url = new URL(JOBSTREET_API)
        // Situs yang dicari: Indonesia.
        url.searchParams.set('siteKey', 'ID-Main')
        // Kata kunci pencarian, bila ada.
        if (query) url.searchParams.set('keywords', query)
        // Syarat mengirim `where`: lokasi ada, bukan sekadar "Indonesia" (regex `^indonesia$` tanpa beda huruf besar-kecil), dan hanya satu tempat (`splitLocations` memecah daftar menurut koma, "atau", dll.).
        // "Indonesia" bukan filter kota yang dikenali SEEK — biarkan kosong (sudah ID-Main).
        // Daftar beberapa kota ("Yogyakarta, Jakarta, Medan") juga tidak dikirim: `where` untuk satu lokasi,
        // bukan daftar. Aggregator menyaring per kota sesudahnya (lihat matchesLocation).
        if (params.location && !/^indonesia$/i.test(params.location.trim()) && splitLocations(params.location).length <= 1) {
          url.searchParams.set('where', params.location)  // lokasi pencarian
        }
        // Jumlah per halaman: `limit` (bawaan 30), dijepit antara 1 dan 100.
        url.searchParams.set('pageSize', String(Math.min(Math.max(params.limit ?? 30, 1), 100)))
        // Nomor halaman, minimal 1.
        url.searchParams.set('page', String(Math.max(params.page ?? 1, 1)))
        // Bahasa respons: Indonesia.
        url.searchParams.set('locale', 'id-ID')

        // Header `Accept-Language` dan `Referer` meniru permintaan dari halaman JobStreet. Bila respons bukan objek dengan array `data`, dilempar galat berisi nama kunci respons.
        const data = await this.fetch(url.href, {
          headers: { 'Accept-Language': 'id-ID,id;q=0.9,en;q=0.8', Referer: `${ORIGIN}/id/jobs` },  // header meniru permintaan dari situs
        })
        // Respons bukan objek berisi array data: lempar galat supaya ditangkap catch dan dikembalikan sebagai gagal.
        if (!data || !Array.isArray(data.data)) {
          throw new Error(`respons SEEK v5 tidak berisi array data (keys: ${Object.keys(data ?? {}).join(',')})`)  // lempar galat berisi nama kunci respons untuk memudahkan debug
        }
        // Total dari kueri utuh (panggilan pertama) saja; total per kata tidak mewakili pencarian pengguna.
        if (query === params.keywords) totalAvailable = data.totalCount ?? null
        // Normalisasi tiap item, buang `null`, lalu tegaskan tipe hasil (`as JobPosting[]`) karena kompiler tidak bisa menyimpulkan bahwa `null` sudah dibuang.
        return data.data.map(normalizeJobStreetItem).filter(Boolean) as JobPosting[]
      }  // akhir: const fetchOnce = async (query: string | undefined): Pr...
      // Pencarian dengan cadangan per kata; argumen ketiga (`canRetry`) bernilai false bila pemanggil memberi `tokenFallback: false` (pencarian turunan profil).
      // Kueri utuh kosong -> ulangi per kata (maks. 3 permintaan tambahan), lihat searchWithTokenFallback.
      // STATUS UAT-003: SELESAI | unit+integrasi LOLOS (mcp/__tests__/profile-relevance-uat003b.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru kata kunci kosong, Dealls: 17 dari 17 lowongan software, Footwear Developer hilang, bukti vault 51) | BEKU: jangan ubah
      // tokenFallback=false: pencarian turunan profil mengirim kueri per jabatan dan skill sendiri, tanpa pencarian ulang per kata umum.
      const { jobs, mode } = await searchWithTokenFallback(params.keywords, fetchOnce, () => params.tokenFallback !== false)
      // `totalAvailable` (jumlah total di portal) hanya diisi pada mode 'full'.
      return { success: true, data: { jobs, total: jobs.length, totalAvailable: mode === 'full' ? totalAvailable : null, keywordMode: mode } }
    // Tangkap galat apa pun dari pencarian.
    } catch (error: any) {
      return { success: false, error: `jobstreet: ${error.message}` }  // kembalikan gagal dengan pesan berawalan nama klien
    }
  }  // akhir: async searchJobs(params: SearchParams): Promise<MCPResp...

  // Awalan `_` menandai parameter yang sengaja tidak dipakai. Detail lengkap dibuka lewat URL lowongan (butuh browser).
  async getJobDetails(_jobId: string): Promise<MCPResponse> {
    // Kembalikan hasil gagal: detail dibuka lewat URL lowongan.
    return { success: false, error: 'jobstreet: detail lengkap dibuka lewat URL lowongan (butuh browser)' }
  }
}  // akhir: export class JobStreetMCPClient extends BaseMCPClient
