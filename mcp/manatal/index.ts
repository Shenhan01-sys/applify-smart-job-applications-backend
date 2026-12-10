// KONSEP MCP singkat: server MCP (mcp/server.ts) memajang tool yang bisa dipanggil klien MCP (agen AI atau worker). File
// ini adalah adapter satu portal di balik tool itu: ia yang melakukan fetch ke API portal, menormalkan jawabannya ke
// `JobPosting`, dan mengembalikan `MCPResponse` (success/data/error). Penjelasan konsep lengkap ada di
// mcp/shared/types.ts. Khusus Manatal: sumbernya API terbuka `https://api.manatal.com/open/v3/career-page/<slug>/jobs/`
// (berhalaman, tanpa API key); satu slug = satu halaman karier perusahaan.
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
import { getOrFetchBoardPayload } from '../shared/board-cache.js'  // `getOrFetchBoardPayload`: cache 5 menit per papan agar pencarian berulang tidak memanggil Manatal lagi (mcp/shared/board-cache.ts)
import {
  experienceFields,  // `experienceFields`: tebak tingkat pengalaman dari judul
  htmlToText,  // `htmlToText`: ubah HTML deskripsi jadi teks polos
  matchesKeywords,  // `matchesKeywords`: saring judul+deskripsi menurut kata kunci
  matchesTitleKeywords,  // `matchesTitleKeywords`: saring hanya menurut judul (murah)
  partitionByLocation,  // `partitionByLocation`: pisahkan lowongan lolos dan dibuang menurut lokasi
  normalizeJobType,  // `normalizeJobType`: ubah teks jenis kerja ke nilai standar tabel jobs
  workTypeFields,  // `workTypeFields`: tebak tipe kerja (remote/hybrid/on-site)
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
export const MANATAL_LIST_TIMEOUT_MS = 20_000  // batas waktu tiap permintaan: 20 detik
export const MANATAL_PAGE_SIZE = 100  // jumlah lowongan per halaman yang diminta (parameter `page_size`)
/** Halaman daftar yang dibaca per papan (papan nyata terbesar yang dicek: 168 lowongan = 2 halaman). */
export const MANATAL_MAX_PAGES = 5  // maksimal 5 halaman dibaca per papan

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
  if (!SLUG_RE.test(slug) || typeof hash !== 'string' || !HASH_RE.test(hash)) return null  // tolak bila slug atau hash tidak sah, atau hash bukan teks (null)
  return `https://www.careers-page.com/${slug}/job/${hash}`  // susun URL halaman lowongan
}

// Membuang garis miring di akhir (`replace(/\/+$/, '')`) lalu menambahkan `/apply`.
/** Alamat formulir lamaran: {halaman lowongan}/apply (sama dengan tautan "Apply for Position" di halaman lowongan). */
export function manatalApplyUrl(jobUrl: string): string {
  return `${jobUrl.replace(/\/+$/, '')}/apply`  // buang garis miring akhir, tambah `/apply` (formulir lamaran Manatal)
}

// (Penjelasan tambahan.) Prioritas: `location_display` bila ada; selain itu gabungan kota, provinsi, negara tanpa duplikat. Bila `is_remote` benar: "<lokasi> (Remote)" atau 'Remote'. Tanpa lokasi dan tidak remote: 'Unknown'.
/**
 * Teks lokasi dari `location_display` ("Jakarta, Jakarta, Indonesia"), cadangan: kota, provinsi, negara. Lowongan remote ditandai
 * "(Remote)". Banyak lowongan Manatal tidak mengisi lokasi (mis. 61 dari 168 di satu papan nyata): tanpa lokasi dan tidak remote
 * hasilnya "Unknown", sama seperti sumber lain, jadi tersaring oleh filter lokasi bawaan.
 */
export function manatalLocationText(job: any): string {
  const display = typeof job?.location_display === 'string' ? job.location_display.trim() : ''  // teks lokasi siap tampil dari API, bila ada
  const parts: string[] = []  // potongan lokasi
  if (display) parts.push(display)  // prioritas: pakai `location_display` bila ada
  else {  // bila tidak, susun dari kota, provinsi, dan negara
    for (const s of [job?.city, job?.state, job?.country]) {  // urutan kota, provinsi, negara
      if (typeof s === 'string' && s.trim() && !parts.includes(s.trim())) parts.push(s.trim())  // tambahkan potongan teks yang belum ada
    }
  }
  const text = parts.join(', ')  // gabungkan dengan koma
  if (job?.is_remote === true) return text ? `${text} (Remote)` : 'Remote'  // lowongan remote: tambahkan "(Remote)", atau hanya "Remote" bila lokasi kosong
  return text || 'Unknown'  // selain itu teks lokasi, atau "Unknown" bila kosong
}

// Mengubah satu lowongan mentah Manatal menjadi `JobPosting`; `null` bila bukan objek, tanpa `position_name`, atau URL tidak sah. `companyName = ''` = parameter berbawaan. Nama perusahaan: parameter `companyName` (dari halaman karier), lalu `organization_name`, lalu slug.
// STATUS REQ-059: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (mcp/__tests__/teamtailor-manatal-discovery.test.ts) | E2E BELUM
export function normalizeManatalJob(job: any, slug: string, companyName = ''): JobPosting | null {
  if (!job || typeof job !== 'object') return null  // bukan objek: null
  const title = typeof job.position_name === 'string' ? job.position_name.trim() : ''  // judul dari `position_name`
  const url = manatalJobUrl(slug, job.hash)  // URL lowongan dari slug dan hash (null bila tak sah)
  if (!title || !url) return null  // tanpa judul atau URL sah: buang
  const description = htmlToText(job.description)  // deskripsi: HTML jadi teks polos
  const location = manatalLocationText(job)  // lokasi
  const orgName = companyName.trim() || (typeof job.organization_name === 'string' ? job.organization_name.trim() : '')  // nama perusahaan: parameter dulu, lalu `organization_name`
  // Objek hasil bentuk `JobPosting`. `id` memakai `hash` (bukan id angka). Tipe pekerjaan dari `contract_details` dengan garis bawah diganti spasi (mis. full_time -> "full time"). Feed Manatal tidak memuat tanggal tayang, jadi `posted_at` tidak diisi.
  return {
    id: String(job.hash),  // id = hash lowongan (bukan id angka)
    title,  // judul
    company: orgName || slug,  // perusahaan, atau slug bila tak ada nama
    location,  // lokasi
    description,  // deskripsi
    url,  // URL halaman lowongan
    apply_url: manatalApplyUrl(url),  // URL formulir lamaran
    // Feed Manatal tidak memuat tanggal tayang.
    ...experienceFields(title, description),  // sebar `experience_level` dan `experience_level_known`
    job_type: normalizeJobType(typeof job.contract_details === 'string' ? job.contract_details.replace(/_/g, ' ') : ''),  // jenis kerja dari `contract_details` (garis bawah diganti spasi)
    ...workTypeFields(job.is_remote === true ? 'remote' : '', location),  // sebar `work_type` dan `work_type_known`
    platform: 'manatal',  // penanda asal
    board: slug,  // slug papan
    raw_data: { id: job.id ?? null, hash: job.hash, contract_details: job.contract_details ?? null },  // data mentah ringkas: id angka, hash, jenis kontrak
  }
}

// Bentuk data papan yang disimpan di cache: nama perusahaan, daftar lowongan mentah, dan total di server. `interface` hanya ada saat kompilasi (seperti type hint).
interface ManatalListing {
  name: string  // nama perusahaan
  jobs: any[]  // daftar lowongan mentah
  total: number  // total lowongan di server
}

// Klien Manatal. Mewarisi `BaseMCPClient`; `kind = 'ats' as const`; `requiresCompany = true` (wajib slug halaman karier).
export class ManatalMCPClient extends BaseMCPClient {
  name = 'manatal'  // nama pendek sumber
  baseUrl = API  // alamat dasar API
  displayName = 'Manatal'  // nama tampilan
  kind = 'ats' as const  // 'ats' = API karier per perusahaan
  requiresCompany = true  // butuh slug halaman karier

  // (Penjelasan tambahan.) Dibungkus cache (`manatal:list:<slug>`) sehingga unduhan hanya terjadi bila cache kosong atau kedaluwarsa.
  /**
   * Semua halaman daftar (paling banyak MANATAL_MAX_PAGES) ditambah nama perusahaan. Halaman pertama yang gagal menggagalkan
   * papan; halaman berikutnya yang gagal membuat daftar terpotong, bukan hilang. Nama perusahaan opsional.
   */
  private async listing(slug: string): Promise<ManatalListing> {
    return getOrFetchBoardPayload<ManatalListing>(`manatal:list:${slug}`, async () => {  // ambil data lewat cache: kunci `manatal:list:<slug>`, isi cache bila belum ada
      const base = `${API}/${encodeURIComponent(slug)}`  // alamat dasar halaman karier ini; `encodeURIComponent` mengamankan slug di URL
      // Permintaan nama perusahaan dijalankan paralel dengan pengambilan daftar (tidak ditunggu dulu); bila gagal diganti '' lewat `.catch(() => '')` karena namanya opsional. Hasilnya ditunggu (`await nameReq`) di akhir.
      const nameReq = this.fetch(`${base}/`, { timeoutMs: MANATAL_LIST_TIMEOUT_MS })  // GET `<base>/` (info perusahaan, mis. `{ name }`), dijalankan paralel tanpa ditunggu dulu
        .then((d: any) => (typeof d?.name === 'string' ? d.name.trim() : ''))  // ambil nama perusahaan bila berupa teks
        .catch(() => '')  // gagal: nama kosong (nama opsional)
      const jobs: any[] = []  // penampung lowongan
      let total = 0  // total dari server
      // Perulangan paginasi: ambil halaman 1 sampai maksimum. Berhenti bila tidak ada halaman berikutnya (`next` kosong) atau halaman kosong. Halaman pertama yang gagal atau berbentuk salah melempar galat; halaman berikutnya yang gagal menghentikan perulangan (`break`) dengan hasil yang sudah terkumpul.
      for (let page = 1; page <= MANATAL_MAX_PAGES; page++) {  // ulangi halaman 1 sampai 5
        let data: any  // jawaban halaman ini
        try {  // galat jaringan ditangkap di `catch`
          data = await this.fetch(`${base}/jobs/?page_size=${MANATAL_PAGE_SIZE}&page=${page}`, { timeoutMs: MANATAL_LIST_TIMEOUT_MS })  // GET `<base>/jobs/?page_size=100&page=<n>` lewat `this.fetch`; jawaban `{ count, next, results: [...] }`
        } catch (err) {  // halaman gagal
          if (page === 1) throw err  // halaman pertama gagal: lempar galat (papan ini gagal); halaman berikutnya: berhenti saja
          break  // keluar dari loop dengan hasil yang sudah terkumpul
        }
        if (!data || !Array.isArray(data.results)) {  // jawaban bukan daftar `results`
          if (page === 1) throw new Error('jawaban daftar lowongan bukan JSON Manatal')  // halaman pertama bentuk salah: lempar galat
          break  // halaman berikutnya salah: berhenti
        }
        total = typeof data.count === 'number' ? data.count : total  // perbarui total dari `count` bila angka
        jobs.push(...data.results.filter((j: any) => j && typeof j === 'object' && j.position_name))  // tambah lowongan yang berupa objek dan punya `position_name`
        if (!data.next || data.results.length === 0) break  // tidak ada halaman berikutnya atau halaman kosong: selesai
      }
      return { name: await nameReq, jobs, total: total || jobs.length }  // tunggu nama perusahaan lalu kembalikan nama, lowongan, dan total (cadangan: jumlah yang terkumpul)
    })
  }

  // Mencari lowongan satu halaman karier. Alur: validasi slug (`SLUG_RE`), ambil daftar (cache), saring judul lalu normalisasi dan saring akhir dengan `matchesKeywords`, kemudian saring lokasi dengan `partitionByLocation`. Galat ditangkap dan dikembalikan sebagai `success: false`.
  // STATUS REQ-059: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (mcp/__tests__/teamtailor-manatal-discovery.test.ts) | E2E BELUM
  async searchJobs(params: SearchParams): Promise<MCPResponse> {
    const { company, keywords, keywordMode, location } = params  // ambil parameter pencarian lewat destructuring
    if (!company) return { success: false, error: 'manatal: parameter company (slug halaman karier) wajib diisi' }  // tanpa slug: gagal
    if (!SLUG_RE.test(company)) return { success: false, error: 'manatal: slug halaman karier tidak sah' }  // slug tak sah: gagal (slug masuk ke path URL)
    try {  // galat jaringan ditangkap di `catch`
      const { name, jobs: all, total } = await this.listing(company)  // ambil daftar lowongan papan (dari cache bila ada)
      // Urutan penyaringan: judul dulu (murah), normalisasi (membersihkan HTML deskripsi), lalu saring ulang dengan deskripsi. Type predicate `j is JobPosting` membuang `null`.
      const keywordMatched = all
        .filter((j) => matchesTitleKeywords(j.position_name, keywords, keywordMode))  // saring murah menurut judul
        .map((j) => normalizeManatalJob(j, company, name))  // normalkan jadi `JobPosting`
        .filter((j: JobPosting | null): j is JobPosting => !!j && matchesKeywords(j, keywords, keywordMode))  // saring ulang dengan deskripsi; type guard membuang null
      // Penyaringan lokasi: `kept` lolos, `dropped` jumlah yang dibuang, `samples` contoh lokasi yang dibuang (untuk petunjuk pencarian di antarmuka).
      // STATUS UAT-022: SELESAI | unit+integrasi LOLOS (mcp/__tests__/search-relevance-g6.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru: "QA intern" Dealls 5 dari 5 kartu QA; "QA Engineer" Remote Greenhouse 0 hasil dengan petunjuk lokasi, bukti vault 51) | BEKU: jangan ubah
      // Lowongan yang cocok kata kunci tetapi dibuang lokasi dihitung dan dilaporkan (data.droppedByLocation) untuk petunjuk pencarian.
      const byLocation = partitionByLocation(keywordMatched, (j) => j.location, location)
      const jobs = byLocation.kept  // lowongan yang lolos lokasi
      return { success: true, data: { jobs, total: jobs.length, totalOnBoard: total, droppedByLocation: byLocation.dropped, droppedLocationSamples: byLocation.samples } }  // jawaban sukses: lowongan, jumlah, total di papan, jumlah dibuang lokasi, contoh lokasi dibuang
    } catch (error: any) {  // galat apa pun ditangkap
      return { success: false, error: `manatal(${company}): ${error.message}` }  // jawaban gagal dengan slug papan
    }
  }

  // Mengambil satu lowongan berdasarkan `hash` dari daftar yang sudah di-cache (bukan endpoint terpisah). `String(j.hash) === jobId` membandingkan sebagai teks.
  async getJobDetails(jobId: string, company?: string): Promise<MCPResponse> {
    if (!company || !SLUG_RE.test(company)) return { success: false, error: 'manatal: company (slug halaman karier) wajib untuk detail' }  // butuh slug sah
    try {  // galat ditangkap di `catch`
      const { name, jobs } = await this.listing(company)  // ambil daftar papan
      const raw = jobs.find((j) => String(j.hash) === jobId)  // cari lowongan dengan hash sama (dibandingkan sebagai teks)
      const job = raw ? normalizeManatalJob(raw, company, name) : null  // normalkan bila ketemu, kalau tidak null
      if (!job) return { success: false, error: `manatal(${company}): lowongan ${jobId} tidak ada di halaman karier` }  // tidak ketemu: gagal
      return { success: true, data: job }  // ketemu: jawaban sukses berisi lowongan
    } catch (error: any) {  // galat ditangkap
      return { success: false, error: `manatal(${company}): ${error.message}` }  // jawaban gagal dengan slug papan
    }
  }
}
