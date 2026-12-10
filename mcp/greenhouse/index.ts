// KONSEP MCP singkat: server MCP (mcp/server.ts) memajang tool yang bisa dipanggil klien MCP (agen AI atau worker). File
// ini adalah adapter satu portal di balik tool itu: ia yang melakukan fetch ke API portal, menormalkan jawabannya ke
// `JobPosting`, dan mengembalikan `MCPResponse` (success/data/error). Penjelasan konsep lengkap ada di
// mcp/shared/types.ts. Khusus Greenhouse: sumbernya Job Board API publik `GET https://boards-
// api.greenhouse.io/v1/boards/<slug>/jobs` (daftar ringan) dan `.../jobs/<id>` (detail dengan deskripsi), tanpa API key.
/*
 * KLIEN GREENHOUSE (mcp/greenhouse/index.ts)
 *
 * PERAN FILE
 * Mengambil lowongan dari Job Board API publik Greenhouse (satu papan = satu perusahaan, tanpa API key) dengan pemindaian DUA TAHAP: daftar ringan (tanpa deskripsi) disaring menurut judul dan lokasi,
 * lalu deskripsi hanya diunduh untuk sejumlah kandidat teratas. Hasil dinormalkan ke `JobPosting` (mcp/shared/types.ts). Jenis sumber 'ats'. Ini sumber dengan papan terbanyak (config/job-boards.json).
 *
 * POSISI DI ALUR APPLIFY
 * - Didaftarkan di services/mcp-registry.ts; dipanggil oleh services/job-aggregation.service.ts untuk tiap papan, dan oleh mcp/server.ts.
 * - Memanggil: `getOrFetchBoardPayload` (cache 5 menit, mcp/shared/board-cache.ts), `this.fetch` (kelas dasar), dan `matchesTitleKeywords`, `partitionByLocation`, `keywordScore`, `compareKeywordScore`, `mapWithConcurrency`, `htmlToText`,
 *   `experienceFields`, `workTypeFields`, `jobTypeFromTitle`, `matchesKeywords` dari mcp/shared/utils.ts.
 * - Hasil: `JobPosting` yang disimpan ke tabel `jobs` dan tampil di halaman /jobs. `apply_url` dibangun supaya worker mengirim lamaran lewat host Greenhouse (lihat `greenhouseApplyUrl`).
 *
 * ANALOGI LARAVEL
 * Layanan pembungkus `Http::get()` dengan `Cache::remember`. Pemindaian dua tahap setara query yang lebih dulu memakai `select('id','title','location')` untuk menyaring, lalu hanya memuat relasi berat (`with('content')`) untuk 10 baris teratas (menghindari N+1 yang mahal).
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * - "Kenapa dua tahap?" Menurut komentar kode, mengunduh deskripsi semua lowongan satu papan sangat berat (Datadog 4,9 MB sekitar 10 detik, Databricks 9,7 MB), sehingga 25 papan tidak masuk akal. Daftar ringan disaring dulu; deskripsi hanya untuk `GREENHOUSE_DETAILS_PER_BOARD` (10) kandidat.
 * - "Kenapa `apply_url` diganti URL embed?" `absolute_url` kadang menunjuk halaman karier perusahaan sendiri (host tidak ada di daftar host yang boleh dikirim worker) dan beberapa papan mengalihkan (302) halaman Greenhouse ke situ, sehingga lamaran terisi tetapi tidak terkirim.
 *   Formulir embed Greenhouse tidak dialihkan. (Alasan menurut komentar kode, tercatat 25 November 2026.)
 * - "Bagaimana kalau satu deskripsi gagal diunduh?" Lowongannya tetap dipakai tanpa deskripsi (blok `catch` mengembalikan data daftar), tidak dibuang.
 */
import { BaseMCPClient, JobPosting, MCPResponse, SearchParams } from '../shared/types.js'
import { getOrFetchBoardPayload } from '../shared/board-cache.js'  // cache 5 menit per papan (mcp/shared/board-cache.ts)
import {
  compareKeywordScore,  // `compareKeywordScore`: pembanding urutan skor
  experienceFields,  // `experienceFields`: tebak tingkat pengalaman
  htmlToText,  // `htmlToText`: ubah HTML jadi teks polos
  jobTypeFromTitle,  // `jobTypeFromTitle`: tebak jenis kerja dari judul
  keywordScore,  // `keywordScore`: skor kecocokan kata kunci
  mapWithConcurrency,  // `mapWithConcurrency`: jalankan tugas async dengan batas jumlah bersamaan
  matchesKeywords,  // `matchesKeywords`: saring judul+deskripsi
  matchesTitleKeywords,  // `matchesTitleKeywords`: saring hanya judul
  partitionByLocation,  // `partitionByLocation`: pisah lolos dan dibuang menurut lokasi
  workTypeFields,  // `workTypeFields`: tebak tipe kerja
} from '../shared/utils.js'

/**
 * Greenhouse Job Board API (publik, tanpa API key).
 *   GET https://boards-api.greenhouse.io/v1/boards/{board}/jobs
 *   -> { jobs: [ { id, title, location{name}, absolute_url, updated_at, company_name } ], meta }   (tanpa deskripsi, ringan)
 *   GET https://boards-api.greenhouse.io/v1/boards/{board}/jobs/{id}
 *   -> satu lowongan lengkap dengan `content` (HTML ter-escape) dan departments/offices
 * Formulir lamaran Greenhouse (job-boards.greenhouse.io/{board}/jobs/{id}) bisa diisi tanpa login.
 *
 * Pemindaian dua tahap (UAT-038): `?content=true` mengunduh deskripsi SEMUA lowongan papan (Datadog 4,9 MB dalam 10 detik,
 * Databricks 9,7 MB), sehingga 6 papan saja sudah makan ~10 detik dan 25 papan tidak masuk akal. Daftar tanpa deskripsi
 * disaring dulu menurut judul dan lokasi; deskripsi hanya diunduh untuk kandidat teratas (GREENHOUSE_DETAILS_PER_BOARD).
 */
// Menentukan URL formulir lamaran yang aman dikirim worker. Parameter bertipe `unknown` (tipe apa pun, harus diperiksa dulu sebelum dipakai; lebih aman daripada `any`).
// Aturan: (1) bila `absolute_url` sudah berhost greenhouse.io (atau subdomainnya), pakai apa adanya; (2) bila tidak, dan slug papan serta id lowongan berbentuk sah, bangun URL embed `job-boards.greenhouse.io/embed/job_app?for=<papan>&token=<id>`;
// (3) selain itu kembalikan `absolute_url` (bisa kosong) atau `null`. Regex slug `^[A-Za-z0-9_-]{1,100}$` dan id `^\d{1,20}$` mencegah karakter aneh masuk ke URL. `encodeURIComponent` meng-escape slug.
/**
 * URL formulir yang bisa dikirim worker. `absolute_url` bisa berupa halaman karier perusahaan
 * (contoh: careers.datadoghq.com/detail/7131726/?gh_jid=7131726). Host itu tidak ada di SUBMIT_ALLOWED_HOSTS, dan papan
 * seperti Datadog juga mengalihkan job-boards.greenhouse.io/{board}/jobs/{id} ke halaman perusahaan (302), jadi
 * lamaran terisi tetapi tidak pernah terkirim (25 November 2026). Formulir embed Greenhouse
 * (job-boards.greenhouse.io/embed/job_app?for={board}&token={id}) tidak dialihkan dan tetap di host Greenhouse.
 * Bila `absolute_url` sudah di host Greenhouse, URL itu dipakai apa adanya.
 */
export function greenhouseApplyUrl(board: unknown, id: unknown, absoluteUrl: unknown): string | null {
  // Ambil `absolute_url` hanya bila berupa teks; selain itu string kosong. `new URL(abs)` di bawah melempar galat bila bukan URL sah; galat itu ditangkap `try/catch` dan alur lanjut ke langkah embed.
  const abs = typeof absoluteUrl === 'string' ? absoluteUrl.trim() : ''
  try {  // coba baca host dari URL; `new URL` melempar galat bila bukan URL
    if (abs && /(^|\.)greenhouse\.io$/i.test(new URL(abs).hostname)) return abs  // host berakhiran greenhouse.io (atau subdomainnya): pakai URL apa adanya
  } catch {  // URL tak sah ditangkap di sini
    // URL tidak sah: pakai formulir embed bila papan dan id sah.
  }
  const b = typeof board === 'string' ? board.trim() : ''  // slug papan sebagai teks
  const i = typeof id === 'number' || typeof id === 'string' ? String(id).trim() : ''  // id sebagai teks (boleh angka atau string)
  // Validasi bentuk slug dan id. Bila tidak sah, jangan membangun URL embed; kembalikan `absolute_url` apa adanya (atau `null` bila kosong).
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(b) || !/^\d{1,20}$/.test(i)) return abs || null
  return `https://job-boards.greenhouse.io/embed/job_app?for=${encodeURIComponent(b)}&token=${i}`
}

// Mengubah satu lowongan mentah Greenhouse menjadi `JobPosting`; `null` bila bukan objek atau tanpa judul. Fungsi murni. `job.content` berupa HTML yang ter-escape, dibersihkan `htmlToText` (yang mendeteksi dan men-decode HTML ter-escape).
// Perusahaan: `companyName` bila diberikan, lalu `company_name` dari API, lalu slug papan. Tipe pekerjaan ditebak dari judul (`jobTypeFromTitle`); tipe kerja dari teks lokasi.
export function normalizeGreenhouseJob(job: any, board: string, companyName?: string): JobPosting | null {
  if (!job || typeof job !== 'object' || !job.title) return null  // bukan objek atau tanpa judul: null
  const description = htmlToText(job.content)  // HTML ter-escape jadi teks polos
  const location = job.location?.name || 'Unknown'  // nama lokasi, atau "Unknown"
  const apiCompany = typeof job.company_name === 'string' ? job.company_name.trim() : ''  // nama perusahaan dari API
  // Objek hasil bentuk `JobPosting`. `apply_url` memakai `greenhouseApplyUrl`; `??` memakai `absolute_url` bila hasilnya null. Spread `...experienceFields(...)` dan `...workTypeFields(...)` menyalin tingkat pengalaman, tipe kerja, dan flag `*_known`.
  return {
    id: String(job.id),  // id lowongan (teks)
    title: String(job.title).trim(),  // judul dipangkas
    company: companyName || apiCompany || board,  // perusahaan: parameter, lalu dari API, lalu slug
    location,  // lokasi
    description,  // deskripsi
    url: job.absolute_url,  // URL halaman lowongan
    apply_url: greenhouseApplyUrl(board, job.id, job.absolute_url) ?? job.absolute_url,  // URL formulir yang aman dikirim worker; cadangan `absolute_url`
    posted_at: job.updated_at,  // tanggal pembaruan terakhir
    ...experienceFields(job.title, description),  // sebar `experience_level` dan `experience_level_known`
    job_type: jobTypeFromTitle(job.title),  // jenis kerja dari judul
    ...workTypeFields(location),  // sebar `work_type` dan `work_type_known`
    platform: 'greenhouse',  // penanda asal
    board,  // slug papan
    raw_data: { id: job.id, board },  // data mentah ringkas
  }
}

// `interface` = deklarasi bentuk objek (hanya ada saat kompilasi, tidak menjadi kode JavaScript; seperti type hint/DTO). Tanda `?` = properti opsional. `number | string` = bisa salah satu dari dua tipe.
/** Bidang daftar papan yang dipakai pemindai. Sisanya (data_compliance, metadata, ...) dibuang supaya cache kecil. */
interface ListedJob {
  id: number | string  // id lowongan (angka atau teks)
  title: string  // judul
  location?: { name?: string }  // lokasi (hanya nama)
  absolute_url?: string  // URL halaman lowongan
  updated_at?: string  // tanggal pembaruan
  company_name?: string  // nama perusahaan
}

// Fungsi panah yang memilih hanya field daftar yang dibutuhkan dari objek mentah (kurung `({ ... })` setelah `=>` berarti "kembalikan objek ini"). Tujuannya agar cache kecil.
const asListedJob = (j: any): ListedJob => ({
  id: j.id,  // id
  title: j.title,  // judul
  location: { name: j.location?.name },  // hanya nama lokasi yang disimpan
  absolute_url: j.absolute_url,  // URL
  updated_at: j.updated_at,  // tanggal pembaruan
  company_name: j.company_name,  // nama perusahaan
})

// Tiga konstanta pembatas pemindaian: batas waktu unduhan daftar (15 detik) dan detail (10 detik), serta jumlah maksimum lowongan per papan yang deskripsinya diunduh (10). Garis bawah pada angka hanya pemisah ribuan.
/** Waktu tunggu per permintaan; papan yang lambat tidak boleh menahan seluruh pencarian 20 detik per papan. */
export const GREENHOUSE_LIST_TIMEOUT_MS = 15_000
export const GREENHOUSE_DETAIL_TIMEOUT_MS = 10_000  // batas waktu tiap permintaan detail: 10 detik
/** Paling banyak berapa lowongan per papan yang deskripsinya diunduh pada satu pencarian. */
export const GREENHOUSE_DETAILS_PER_BOARD = 10
/** Permintaan detail yang berjalan bersamaan untuk satu papan. */
const DETAIL_CONCURRENCY = 5

// Mengubah `updated_at` menjadi milidetik untuk pengurutan "terbaru dulu"; tanggal yang tidak terbaca menjadi 0 (`Number.isNaN` memeriksa hasil `Date.parse`).
const updatedAtMs = (j: ListedJob): number => {
  const t = Date.parse(j.updated_at ?? '')  // `Date.parse` mengembalikan milidetik (NaN bila tak terbaca)
  return Number.isNaN(t) ? 0 : t  // NaN jadi 0
}

// Klien Greenhouse. Mewarisi `BaseMCPClient`; `kind = 'ats' as const`; `requiresCompany = true` (wajib slug papan).
export class GreenhouseMCPClient extends BaseMCPClient {
  name = 'greenhouse'  // nama pendek sumber
  baseUrl = 'https://boards-api.greenhouse.io/v1'  // alamat dasar API Greenhouse
  displayName = 'Greenhouse'  // nama tampilan
  kind = 'ats' as const  // 'ats' = API papan karier per perusahaan
  requiresCompany = true  // butuh slug papan

  // Mencari lowongan satu papan dalam dua tahap (lihat header file). Galat apa pun ditangkap dan dikembalikan sebagai `success: false` berawalan nama sumber dan slug. Jawaban sukses memuat `jobs`, `total`, `totalOnBoard`, `droppedByLocation`, `droppedLocationSamples`.
  // STATUS UAT-038: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (mcp/__tests__/greenhouse-discovery.test.ts) | E2E BELUM
  async searchJobs(params: SearchParams): Promise<MCPResponse> {
    const { company, keywords, keywordMode, location } = params  // ambil parameter pencarian lewat destructuring
    if (!company) return { success: false, error: 'greenhouse: parameter company (slug papan) wajib diisi' }  // tanpa slug papan: gagal
    try {  // galat jaringan ditangkap di `catch`
      // Slug papan yang sudah di-escape untuk dipakai di URL (mencegah karakter khusus merusak jalur permintaan).
      const board = encodeURIComponent(company)
      // Ambil daftar ringan papan lewat cache (kunci `greenhouse:list:<slug>`). Callback async hanya jalan bila cache kosong atau kedaluwarsa; hasilnya disaring (wajib punya judul) dan dipersempit oleh `asListedJob`. `<ListedJob[]>` = tipe generik hasil cache.
      const listing = await getOrFetchBoardPayload<ListedJob[]>(`greenhouse:list:${company}`, async () => {
        const data = await this.fetch(`${this.baseUrl}/boards/${board}/jobs`, { timeoutMs: GREENHOUSE_LIST_TIMEOUT_MS })  // GET `<baseUrl>/boards/<slug>/jobs` lewat `this.fetch` (timeout 15 detik); jawaban `{ jobs: [ { id, title, location{name}, absolute_url, updated_at } ], meta }`
        return (Array.isArray(data?.jobs) ? data.jobs : []).filter((j: any) => j && j.title).map(asListedJob)  // ambil larik `jobs` (kosong bila bentuk salah), buang yang tanpa judul, ringkas tiap lowongan
      })

      // Tahap 1: judul dan lokasi dari daftar ringan. Kandidat diurutkan menurut skor judul, lalu yang terbaru dulu.
      // Lowongan yang cocok judul tetapi di luar lokasi dihitung dan dilaporkan (droppedByLocation), bukan hilang diam-diam.
      const titleMatched = listing.filter((j) => matchesTitleKeywords(j.title, keywords, keywordMode))  // prasaring murah menurut judul
      // STATUS UAT-022: SELESAI | unit+integrasi LOLOS (mcp/__tests__/search-relevance-g6.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru: "QA intern" Dealls 5 dari 5 kartu QA; "QA Engineer" Remote Greenhouse 0 hasil dengan petunjuk lokasi, bukti vault 51) | BEKU: jangan ubah
      // Lowongan yang cocok kata kunci tetapi dibuang lokasi dihitung dan dilaporkan (data.droppedByLocation) untuk petunjuk pencarian.
      const byLocation = partitionByLocation(titleMatched, (j) => j.location?.name, location)  // saring lokasi; `j.location?.name` aman bila lokasi tidak ada
      // Urutkan kandidat: dahulukan yang cocok semua kata kunci dan skor judul tertinggi (`compareKeywordScore`); bila setara, yang `updated_at`-nya terbaru (operator `||` jatuh ke pembanding kedua bila yang pertama bernilai 0). Ambil `GREENHOUSE_DETAILS_PER_BOARD` teratas, lalu kembalikan hanya lowongannya (`c.j`).
      const candidates = byLocation.kept
        .map((j) => ({ j, k: keywordScore({ title: j.title }, keywords) }))  // beri skor judul tiap lowongan
        .sort((a, b) => compareKeywordScore(a.k, b.k) || updatedAtMs(b.j) - updatedAtMs(a.j))  // urutkan: skor tertinggi dulu, bila setara yang paling baru diperbarui
        .slice(0, GREENHOUSE_DETAILS_PER_BOARD)  // ambil 10 teratas yang deskripsinya akan diunduh
        .map((c) => c.j)  // ambil objek lowongannya saja

      // Tahap 2: unduh deskripsi tiap kandidat, paling banyak `DETAIL_CONCURRENCY` (5) permintaan bersamaan (`mapWithConcurrency` di utils.ts). Tiap detail juga di-cache (`greenhouse:job:<slug>:<id>`). `&` pada tipe berarti gabungan dua tipe (daftar + `content`).
      // Tahap 2: deskripsi hanya untuk kandidat. Gagal mengunduh satu detail tidak membuang lowongannya.
      const withContent = await mapWithConcurrency(candidates, DETAIL_CONCURRENCY, async (j): Promise<ListedJob & { content?: string }> => {  // unduh detail 10 kandidat, maksimal 5 bersamaan; tiap hasil berupa lowongan + `content`
        try {  // galat unduh satu detail ditangkap di `catch`
          return await getOrFetchBoardPayload<ListedJob & { content?: string }>(`greenhouse:job:${company}:${j.id}`, async () => {  // ambil lewat cache per lowongan (`greenhouse:job:<slug>:<id>`)
            const d = await this.fetch(`${this.baseUrl}/boards/${board}/jobs/${encodeURIComponent(String(j.id))}`, {  // GET `<baseUrl>/boards/<slug>/jobs/<id>` lewat `this.fetch`; jawaban satu lowongan dengan `content` (HTML ter-escape)
              timeoutMs: GREENHOUSE_DETAIL_TIMEOUT_MS,  // batas waktu 10 detik
            })
            return { ...asListedJob({ ...j, ...d }), content: typeof d?.content === 'string' ? d.content : undefined }  // gabungkan data daftar dan detail, simpan `content` bila berupa teks
          })
        } catch {  // gagal mengunduh: lowongan tetap dipakai tanpa deskripsi
          return { ...j }  // salinan data daftar saja
        }
      })

      // Normalisasi lowongan yang sudah punya deskripsi, lalu saring ulang dengan `matchesKeywords` (kini deskripsi ikut dinilai). Type predicate `j is JobPosting` memberi tahu kompiler bahwa `null` sudah dibuang.
      const jobs = withContent
        .map((j) => normalizeGreenhouseJob(j, company))  // normalkan jadi `JobPosting`
        .filter((j: JobPosting | null): j is JobPosting => !!j && matchesKeywords(j, keywords, keywordMode))  // saring ulang dengan deskripsi; type guard membuang null
      return { success: true, data: { jobs, total: jobs.length, totalOnBoard: listing.length, droppedByLocation: byLocation.dropped, droppedLocationSamples: byLocation.samples } }  // jawaban sukses: lowongan, jumlah, total di papan, jumlah dibuang lokasi, contoh lokasi dibuang
    } catch (error: any) {  // galat apa pun ditangkap
      return { success: false, error: `greenhouse(${company}): ${error.message}` }  // jawaban gagal dengan slug papan
    }
  }

  // Mengambil satu lowongan lengkap berdasarkan id (endpoint `/boards/<papan>/jobs/<id>`), tanpa cache. `company` wajib.
  async getJobDetails(jobId: string, company?: string): Promise<MCPResponse> {
    if (!company) return { success: false, error: 'greenhouse: company wajib untuk detail' }  // butuh slug papan
    try {  // galat ditangkap di `catch`
      const job = await this.fetch(`${this.baseUrl}/boards/${encodeURIComponent(company)}/jobs/${encodeURIComponent(jobId)}`)  // GET `<baseUrl>/boards/<slug>/jobs/<id>` (tanpa cache) lewat `this.fetch`; slug dan id di-encode
      return { success: true, data: normalizeGreenhouseJob(job, company) }  // normalkan jadi `JobPosting` dan kembalikan
    } catch (error: any) {  // galat ditangkap
      return { success: false, error: `greenhouse: ${error.message}` }  // jawaban gagal
    }
  }
}
