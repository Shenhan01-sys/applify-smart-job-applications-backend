/*
 * KLIEN DEALLS (mcp/dealls/index.ts)
 *
 * PERAN FILE
 * Mengambil lowongan dari API publik Dealls (portal lowongan Indonesia milik grup Sejutacita, banyak untuk lulusan baru dan magang) dan menormalkannya ke `JobPosting` (mcp/shared/types.ts).
 * Jenis sumber 'board' (portal dengan endpoint pencarian), bukan ATS per perusahaan: `requiresCompany = false`, pencarian memakai kata kunci dan tidak butuh slug.
 *
 * POSISI DI ALUR APPLIFY
 * - Didaftarkan di services/mcp-registry.ts; dipanggil oleh services/job-aggregation.service.ts dan mcp/server.ts saat pengguna menekan "Cari lowongan baru" di halaman /jobs.
 * - Memanggil: `this.fetch` (kelas dasar), `searchWithTokenFallback` (mcp/shared/token-fallback.ts: pencarian ulang per kata bila kueri utuh kosong), `experienceFields`, `normalizeJobType`, `workTypeFields` (mcp/shared/utils.ts),
 *   serta `sanitizeSalary` dan `salaryFields` (services/salary.ts) untuk gaji terstruktur.
 * - Hasil: `JobPosting` tanpa deskripsi panjang (hasil pencarian Dealls tidak memuat deskripsi; yang disimpan hanya "judul, perusahaan, kota"). Penyaringan lokasi dan kata kunci lanjutan dilakukan agregator.
 *
 * ANALOGI LARAVEL
 * Layanan pembungkus `Http::withHeaders([...])->get($url)` dengan pemetaan respons memakai API Resource (`normalizeDeallsJob`).
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * - "Kenapa `limit` dibatasi 50?" Menurut komentar kode, API Dealls menolak nilai 100 (galat); bentuk respons diperiksa 2026-11-19.
 * - "Kenapa ada pencarian ulang per kata?" Dealls mencocokkan kueri sebagai satu frasa; kueri turunan profil seperti "MySQL PostgreSQL Supabase" sering menghasilkan nol. Lihat token-fallback.ts.
 * - "Bagaimana lamaran ke Dealls dikerjakan?" Butuh akun Dealls; menurut komentar kode worker memakai sesi pengguna dengan persetujuan manusia (HITL), dan belum ada handler khusus.
 */
import { BaseMCPClient, JobPosting, MCPResponse, SearchParams } from '../shared/types.js'
import { experienceFields, normalizeJobType, workTypeFields } from '../shared/utils.js'
import { searchWithTokenFallback } from '../shared/token-fallback.js'
import { salaryFields, sanitizeSalary } from '../../services/salary.js'

// `DEALLS_API` = alamat endpoint pencarian Dealls (host milik Sejutacita). `SITE` di bawahnya = alamat situs untuk membentuk tautan lowongan. Keterangan bentuk respons ada pada komentar di bawah.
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
// Alamat dasar situs Dealls, dipakai untuk URL lowongan dan header `Origin`/`Referer` pada permintaan.
const SITE = 'https://dealls.com'

// Mengubah satu item hasil pencarian Dealls menjadi `JobPosting`. Fungsi murni. Mengembalikan `null` bila bukan objek, tanpa judul (`role`), `id`, atau `slug`, atau bila `status` ada dan bukan 'active' (lowongan yang sudah ditutup dibuang).
// Pola `typeof x === 'string' ? x.trim() : ''` = ambil teks hanya bila tipenya benar; `item.id != null` (satu tanda sama) menolak null dan undefined sekaligus.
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
  // Hasil pencarian tidak memuat deskripsi, jadi deskripsi dibuat dari "judul — perusahaan (kota)". Template literal (teks di antara tanda backtick) memungkinkan `${ekspresi}` disisipkan ke dalam teks.
  const description = `${title} — ${company}${city ? ` (${city})` : ''}`
  // Bagian jalur URL lowongan: `<slug>~<slug perusahaan>` bila slug perusahaan ada, selain itu hanya `<slug>`. `encodeURIComponent` meng-escape karakter khusus agar URL aman.
  const path = companySlug ? `${encodeURIComponent(slug)}~${encodeURIComponent(companySlug)}` : encodeURIComponent(slug)
  // salaryRange: { start, end } dalam rupiah per bulan; null bila tidak dicantumkan.
  const sr = item.salaryRange
  const salary = sr && typeof sr === 'object' ? sanitizeSalary({ min: sr.start, max: sr.end, currency: 'IDR', period: 'month' }) : null
  // Daftar skill: ambil nama dari tiap elemen (teks langsung atau properti `name`), buang yang kosong, hilangkan duplikat dengan `new Set`, ubah kembali ke array lewat spread, dan batasi 20 pertama (`slice(0, 20)`).
  const skills = Array.isArray(item.skills)
    ? [...new Set<string>(item.skills.map((s: any) => (typeof s === 'string' ? s : s?.name)).filter((n: any) => typeof n === 'string' && n.trim()).map((n: string) => n.trim()))].slice(0, 20)
    : []

  // Objek hasil bentuk `JobPosting`. Lokasi diberi ", Remote" bila `workplaceType` memuat kata remote. `...(salary ? {...} : {})` = sisipkan kolom gaji hanya bila ada gaji (spread objek kosong tidak menambah apa pun); `salary_range` berupa teks "IDR min - max / month" berformat angka Indonesia,
  // sedangkan `...salaryFields(salary)` menambah kolom terstruktur.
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

// Klien Dealls. Mewarisi `BaseMCPClient`; `kind = 'board' as const` (portal dengan pencarian, bukan ATS); `requiresCompany = false`.
export class DeallsMCPClient extends BaseMCPClient {
  name = 'dealls'
  baseUrl = DEALLS_API
  displayName = 'Dealls'
  kind = 'board' as const
  requiresCompany = false

  // Mencari lowongan Dealls. Alur: bangun fungsi `fetchOnce(kueri)` yang menjalankan SATU permintaan, lalu serahkan ke `searchWithTokenFallback` yang menjalankan kueri utuh dan (bila kosong) pencarian per kata.
  // Jawaban sukses memuat `jobs`, `total`, `totalAvailable` (total di portal, hanya untuk kueri utuh), dan `keywordMode` ('full' atau 'tokens'). Galat ditangkap dan dikembalikan sebagai `success: false`.
  async searchJobs(params: SearchParams): Promise<MCPResponse> {
    try {
      let totalAvailable: number | null = null
      // Satu permintaan ke Dealls. Parameter yang dikirim: `page` (mulai 1), `limit` (dijepit 1 sampai 50 dengan `Math.min(Math.max(...))`), pengurutan 'mostRelevant', dan `search` bila kueri ada. Tipe `string | undefined` = kueri boleh kosong.
      // `let totalAvailable` di luar fungsi dipakai bersama (closure) untuk menyimpan total dari kueri utuh.
      const fetchOnce = async (query: string | undefined): Promise<JobPosting[]> => {
        const url = new URL(DEALLS_API)
        url.searchParams.set('page', String(Math.max(params.page ?? 1, 1)))
        url.searchParams.set('limit', String(Math.min(Math.max(params.limit ?? 30, 1), 50)))
        url.searchParams.set('sortParam', 'mostRelevant')
        url.searchParams.set('sortBy', 'asc')
        if (query) url.searchParams.set('search', query)

        // Header `Origin` dan `Referer` meniru permintaan dari halaman Dealls sendiri. Bila bentuk respons tidak sesuai (tanpa `data.docs`), dilempar galat yang memuat nama kunci respons agar mudah ditelusuri.
        const data = await this.fetch(url.href, { headers: { Origin: SITE, Referer: `${SITE}/` } })
        const docs = data?.data?.docs
        if (!Array.isArray(docs)) {
          throw new Error(`respons Dealls tidak berisi data.docs (keys: ${Object.keys(data ?? {}).join(',')})`)
        }
        // Total dari kueri utuh (panggilan pertama) saja; total per kata tidak mewakili pencarian pengguna.
        if (query === params.keywords) totalAvailable = data.data.totalDocs ?? null
        // Normalisasi tiap item lalu buang `null` (`filter(Boolean)`). `as JobPosting[]` = penegasan tipe: kompiler tidak bisa menyimpulkan bahwa `null` sudah dibuang, jadi ditegaskan manual.
        return docs.map(normalizeDeallsJob).filter(Boolean) as JobPosting[]
      }
      // Pencarian dengan cadangan per kata. Argumen ketiga adalah fungsi `canRetry`: pencarian turunan profil memberi `tokenFallback: false` sehingga tidak diulang per kata. Hasil berupa daftar lowongan dan `mode` yang dipakai.
      // Kueri utuh kosong -> ulangi per kata (maks. 3 permintaan tambahan), lihat searchWithTokenFallback.
      // STATUS UAT-003: SELESAI | unit+integrasi LOLOS (mcp/__tests__/profile-relevance-uat003b.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru kata kunci kosong, Dealls: 17 dari 17 lowongan software, Footwear Developer hilang, bukti vault 51) | BEKU: jangan ubah
      // tokenFallback=false: pencarian turunan profil mengirim kueri per jabatan dan skill sendiri, tanpa pencarian ulang per kata umum.
      const { jobs, mode } = await searchWithTokenFallback(params.keywords, fetchOnce, () => params.tokenFallback !== false)
      // `totalAvailable` hanya diisi pada mode 'full' karena total per kata tidak mewakili pencarian pengguna.
      return { success: true, data: { jobs, total: jobs.length, totalAvailable: mode === 'full' ? totalAvailable : null, keywordMode: mode } }
    } catch (error: any) {
      return { success: false, error: `dealls: ${error.message}` }
    }
  }

  // Awalan `_` pada `_jobId` menandai parameter yang sengaja tidak dipakai. Dealls tidak menyediakan detail lewat API ini; detail lengkap dibuka lewat URL lowongan (butuh browser).
  async getJobDetails(_jobId: string): Promise<MCPResponse> {
    return { success: false, error: 'dealls: detail lengkap dibuka lewat URL lowongan (butuh browser)' }
  }
}
