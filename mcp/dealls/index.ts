// KONSEP MCP singkat: server MCP (mcp/server.ts) memajang tool yang bisa dipanggil klien MCP (agen AI atau worker). File
// ini adalah adapter satu portal di balik tool itu: ia yang melakukan fetch ke API portal, menormalkan jawabannya ke
// `JobPosting`, dan mengembalikan `MCPResponse` (success/data/error). Penjelasan konsep lengkap ada di
// mcp/shared/types.ts. Khusus Dealls: sumbernya API pencarian `GET https://api.sejutacita.id/v1/explore-
// job/job?page=..&limit=..&search=..` yang mengembalikan `{ data: { docs: [...], totalDocs } }`, tanpa API key.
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
import { experienceFields, normalizeJobType, workTypeFields } from '../shared/utils.js'  // `experienceFields`: tebak pengalaman; `normalizeJobType`: standarkan jenis kerja; `workTypeFields`: tebak tipe kerja
import { searchWithTokenFallback } from '../shared/token-fallback.js'  // `searchWithTokenFallback`: bila kueri utuh kosong, coba per kata (mcp/shared/token-fallback.ts)
import { salaryFields, sanitizeSalary } from '../../services/salary.js'  // `salaryFields`: kolom gaji terstruktur; `sanitizeSalary`: buang angka gaji tak wajar (services/salary.ts)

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
export const DEALLS_API = 'https://api.sejutacita.id/v1/explore-job/job'  // alamat endpoint pencarian
// Alamat dasar situs Dealls, dipakai untuk URL lowongan dan header `Origin`/`Referer` pada permintaan.
const SITE = 'https://dealls.com'  // alamat dasar situs

// Mengubah satu item hasil pencarian Dealls menjadi `JobPosting`. Fungsi murni. Mengembalikan `null` bila bukan objek, tanpa judul (`role`), `id`, atau `slug`, atau bila `status` ada dan bukan 'active' (lowongan yang sudah ditutup dibuang).
// Pola `typeof x === 'string' ? x.trim() : ''` = ambil teks hanya bila tipenya benar; `item.id != null` (satu tanda sama) menolak null dan undefined sekaligus.
export function normalizeDeallsJob(item: any): JobPosting | null {
  if (!item || typeof item !== 'object') return null  // bukan objek: null
  const title = typeof item.role === 'string' ? item.role.trim() : ''  // judul dari `role`
  const id = item.id != null ? String(item.id).trim() : ''  // id dalam bentuk teks
  const slug = typeof item.slug === 'string' ? item.slug.trim() : ''  // slug lowongan untuk URL
  if (!title || !id || !slug) return null  // tanpa judul, id, atau slug: buang
  if (item.status && item.status !== 'active') return null  // lowongan yang statusnya ada tetapi bukan 'active' dibuang

  const company = (item.company?.name || '').trim() || 'Unknown'  // nama perusahaan, atau "Unknown"
  const companySlug = typeof item.company?.slug === 'string' ? item.company.slug.trim() : ''  // slug perusahaan untuk URL
  const city = (item.city?.name || '').trim()  // nama kota
  const country = (item.country?.name || '').trim()  // nama negara
  const workplace = typeof item.workplaceType === 'string' ? item.workplaceType : ''  // tipe tempat kerja (remote/hybrid/onsite) bila berupa teks
  const location = [city, country].filter(Boolean).join(', ') || 'Indonesia'  // lokasi "Kota, Negara"; bila kosong "Indonesia"
  const types = Array.isArray(item.employmentTypes) ? item.employmentTypes.join(' ') : ''  // jenis kerja digabung jadi satu teks
  // Hasil pencarian tidak memuat deskripsi, jadi deskripsi dibuat dari "judul — perusahaan (kota)". Template literal (teks di antara tanda backtick) memungkinkan `${ekspresi}` disisipkan ke dalam teks.
  const description = `${title} — ${company}${city ? ` (${city})` : ''}`
  // Bagian jalur URL lowongan: `<slug>~<slug perusahaan>` bila slug perusahaan ada, selain itu hanya `<slug>`. `encodeURIComponent` meng-escape karakter khusus agar URL aman.
  const path = companySlug ? `${encodeURIComponent(slug)}~${encodeURIComponent(companySlug)}` : encodeURIComponent(slug)
  // salaryRange: { start, end } dalam rupiah per bulan; null bila tidak dicantumkan.
  const sr = item.salaryRange
  const salary = sr && typeof sr === 'object' ? sanitizeSalary({ min: sr.start, max: sr.end, currency: 'IDR', period: 'month' }) : null  // gaji bulanan rupiah hanya bila `salaryRange` berupa objek; `sanitizeSalary` memvalidasi angkanya
  // Daftar skill: ambil nama dari tiap elemen (teks langsung atau properti `name`), buang yang kosong, hilangkan duplikat dengan `new Set`, ubah kembali ke array lewat spread, dan batasi 20 pertama (`slice(0, 20)`).
  const skills = Array.isArray(item.skills)
    ? [...new Set<string>(item.skills.map((s: any) => (typeof s === 'string' ? s : s?.name)).filter((n: any) => typeof n === 'string' && n.trim()).map((n: string) => n.trim()))].slice(0, 20)  // ambil nama tiap skill, buang yang kosong, buang duplikat, maksimal 20
    : []  // bukan larik: daftar kosong

  // Objek hasil bentuk `JobPosting`. Lokasi diberi ", Remote" bila `workplaceType` memuat kata remote. `...(salary ? {...} : {})` = sisipkan kolom gaji hanya bila ada gaji (spread objek kosong tidak menambah apa pun); `salary_range` berupa teks "IDR min - max / month" berformat angka Indonesia,
  // sedangkan `...salaryFields(salary)` menambah kolom terstruktur.
  return {
    id,  // id lowongan
    title,  // judul
    company,  // perusahaan
    location: /remote/i.test(workplace) ? `${location}, Remote` : location,  // lokasi; ditambah ", Remote" bila tipe tempat kerja memuat kata remote
    description,  // deskripsi ringkas
    url: `${SITE}/loker/${path}`,  // URL halaman lowongan: `<situs>/loker/<slug>[~<slug perusahaan>]`
    posted_at: item.publishedAt || item.createdAt || undefined,  // tanggal terbit atau dibuat
    ...experienceFields(title),  // sebar `experience_level` dan `experience_level_known`
    // employmentTypes memakai camelCase (fullTime, partTime, internship); pisahkan agar normalizeJobType mengenalinya.
    job_type: normalizeJobType(types.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase()),
    ...workTypeFields(workplace, location),  // sebar tipe kerja dari tipe tempat kerja dan lokasi
    ...(salary  // bila ada gaji, sisipkan teks gaji dan kolom terstruktur ...
      ? { salary_range: `IDR ${salary.min.toLocaleString('id-ID')} - ${salary.max.toLocaleString('id-ID')} / month`, ...salaryFields(salary) }  // ... teks "IDR min - maks / month" dengan format angka Indonesia, plus kolom gaji terstruktur
      : {}),  // tanpa gaji: tidak disisipkan
    ...(skills.length ? { skills } : {}),  // skill disisipkan hanya bila ada
    platform: 'dealls',  // penanda asal
    raw_data: { id, workplaceType: workplace || null, employmentTypes: item.employmentTypes ?? [] },  // data mentah ringkas
  }
}

// Klien Dealls. Mewarisi `BaseMCPClient`; `kind = 'board' as const` (portal dengan pencarian, bukan ATS); `requiresCompany = false`.
export class DeallsMCPClient extends BaseMCPClient {
  name = 'dealls'  // nama pendek sumber
  baseUrl = DEALLS_API  // alamat dasar = endpoint pencarian
  displayName = 'Dealls'  // nama tampilan
  kind = 'board' as const  // 'board' = portal dengan endpoint pencarian publik
  requiresCompany = false  // tidak butuh slug perusahaan

  // Mencari lowongan Dealls. Alur: bangun fungsi `fetchOnce(kueri)` yang menjalankan SATU permintaan, lalu serahkan ke `searchWithTokenFallback` yang menjalankan kueri utuh dan (bila kosong) pencarian per kata.
  // Jawaban sukses memuat `jobs`, `total`, `totalAvailable` (total di portal, hanya untuk kueri utuh), dan `keywordMode` ('full' atau 'tokens'). Galat ditangkap dan dikembalikan sebagai `success: false`.
  async searchJobs(params: SearchParams): Promise<MCPResponse> {
    try {  // galat apa pun ditangkap di `catch` bawah
      let totalAvailable: number | null = null  // total lowongan di portal (diisi dari kueri utuh)
      // Satu permintaan ke Dealls. Parameter yang dikirim: `page` (mulai 1), `limit` (dijepit 1 sampai 50 dengan `Math.min(Math.max(...))`), pengurutan 'mostRelevant', dan `search` bila kueri ada. Tipe `string | undefined` = kueri boleh kosong.
      // `let totalAvailable` di luar fungsi dipakai bersama (closure) untuk menyimpan total dari kueri utuh.
      const fetchOnce = async (query: string | undefined): Promise<JobPosting[]> => {
        const url = new URL(DEALLS_API)  // URL permintaan dibangun dari endpoint
        url.searchParams.set('page', String(Math.max(params.page ?? 1, 1)))  // `page` minimal 1
        url.searchParams.set('limit', String(Math.min(Math.max(params.limit ?? 30, 1), 50)))  // `limit` dijepit 1 sampai 50 (bawaan 30)
        url.searchParams.set('sortParam', 'mostRelevant')  // urutkan menurut relevansi
        url.searchParams.set('sortBy', 'asc')  // arah urutan
        if (query) url.searchParams.set('search', query)  // kata kunci dikirim sebagai `search` hanya bila ada

        // Header `Origin` dan `Referer` meniru permintaan dari halaman Dealls sendiri. Bila bentuk respons tidak sesuai (tanpa `data.docs`), dilempar galat yang memuat nama kunci respons agar mudah ditelusuri.
        const data = await this.fetch(url.href, { headers: { Origin: SITE, Referer: `${SITE}/` } })  // GET lewat `this.fetch` dengan header `Origin` dan `Referer` agar mirip permintaan dari situs Dealls
        const docs = data?.data?.docs  // larik lowongan di `data.docs`
        if (!Array.isArray(docs)) {  // jawaban tanpa larik `docs`
          throw new Error(`respons Dealls tidak berisi data.docs (keys: ${Object.keys(data ?? {}).join(',')})`)  // lempar galat berisi nama kunci jawaban agar mudah dilacak
        }
        // Total dari kueri utuh (panggilan pertama) saja; total per kata tidak mewakili pencarian pengguna.
        if (query === params.keywords) totalAvailable = data.data.totalDocs ?? null  // simpan total hanya dari kueri utuh
        // Normalisasi tiap item lalu buang `null` (`filter(Boolean)`). `as JobPosting[]` = penegasan tipe: kompiler tidak bisa menyimpulkan bahwa `null` sudah dibuang, jadi ditegaskan manual.
        return docs.map(normalizeDeallsJob).filter(Boolean) as JobPosting[]  // normalkan tiap item, buang null
      }
      // Pencarian dengan cadangan per kata. Argumen ketiga adalah fungsi `canRetry`: pencarian turunan profil memberi `tokenFallback: false` sehingga tidak diulang per kata. Hasil berupa daftar lowongan dan `mode` yang dipakai.
      // Kueri utuh kosong -> ulangi per kata (maks. 3 permintaan tambahan), lihat searchWithTokenFallback.
      // STATUS UAT-003: SELESAI | unit+integrasi LOLOS (mcp/__tests__/profile-relevance-uat003b.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru kata kunci kosong, Dealls: 17 dari 17 lowongan software, Footwear Developer hilang, bukti vault 51) | BEKU: jangan ubah
      // tokenFallback=false: pencarian turunan profil mengirim kueri per jabatan dan skill sendiri, tanpa pencarian ulang per kata umum.
      const { jobs, mode } = await searchWithTokenFallback(params.keywords, fetchOnce, () => params.tokenFallback !== false)  // jalankan kueri utuh, lalu per kata bila kosong dan pemanggil tidak melarang
      // `totalAvailable` hanya diisi pada mode 'full' karena total per kata tidak mewakili pencarian pengguna.
      return { success: true, data: { jobs, total: jobs.length, totalAvailable: mode === 'full' ? totalAvailable : null, keywordMode: mode } }  // jawaban sukses: lowongan, jumlah, total di portal (hanya mode 'full'), mode kata kunci
    } catch (error: any) {  // galat ditangkap
      return { success: false, error: `dealls: ${error.message}` }  // jawaban gagal
    }
  }

  // Awalan `_` pada `_jobId` menandai parameter yang sengaja tidak dipakai. Dealls tidak menyediakan detail lewat API ini; detail lengkap dibuka lewat URL lowongan (butuh browser).
  async getJobDetails(_jobId: string): Promise<MCPResponse> {
    return { success: false, error: 'dealls: detail lengkap dibuka lewat URL lowongan (butuh browser)' }  // detail lengkap lewat URL lowongan: jawaban gagal dengan penjelasan
  }
}
