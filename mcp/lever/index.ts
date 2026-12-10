/*
 * KLIEN LEVER (mcp/lever/index.ts)
 *
 * PERAN FILE
 * Mengambil daftar lowongan dari API publik Lever (papan karier per perusahaan, tanpa API key) lalu mengubah tiap lowongan ke bentuk seragam `JobPosting`
 * (mcp/shared/types.ts). Termasuk jenis sumber 'ats': satu "papan" = satu perusahaan, ditentukan oleh `company` (slug papan, mis. nama di jobs.lever.co/<slug>).
 *
 * POSISI DI ALUR APPLIFY
 * - Didaftarkan di services/mcp-registry.ts (`this.register('lever', new LeverMCPClient())`). Dipanggil oleh services/job-aggregation.service.ts untuk tiap papan di config/job-boards.json
 *   (lewat `mcpRegistry.boardsFor('lever')`), dan oleh mcp/server.ts untuk worker.
 * - Memanggil: `getOrFetchBoardPayload` (mcp/shared/board-cache.ts, cache 5 menit per papan), `this.fetch` (kelas dasar `BaseMCPClient`, ada batas waktu), dan fungsi bantu mcp/shared/utils.ts
 *   (`htmlToText`, `matchesKeywords`, `experienceFields`, `workTypeFields`, `normalizeJobType`).
 * - Hasil: daftar `JobPosting` yang kemudian disimpan ke tabel `jobs` dan tampil sebagai kartu di halaman /jobs. Lamaran ke lowongan Lever diisi worker lewat formulir publik (tanpa login).
 *
 * ANALOGI LARAVEL
 * Seperti satu kelas layanan yang membungkus `Http::get('https://api.lever.co/...')` lalu memetakan respons dengan `collect($json)->map(fn)->filter(fn)`.
 * `normalizeLeverPosting` setara API Resource (`toArray`) yang mengubah bentuk data pihak ketiga ke bentuk internal.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * - "Bagaimana kalau Lever tidak bisa dihubungi?" `searchJobs` menangkap galat dan mengembalikan `{ success: false, error }` (tidak melempar), sehingga agregator mencatat galat papan itu dan lanjut ke papan lain.
 * - "Kenapa hasilnya di-cache?" Papan yang sama bisa diminta berkali-kali dalam satu pencarian; cache 5 menit per slug mengurangi beban ke Lever dan mempercepat respons (lihat board-cache.ts).
 */
import { BaseMCPClient, JobPosting, MCPResponse, SearchParams } from '../shared/types.js'
import { getOrFetchBoardPayload } from '../shared/board-cache.js'  // cache papan ATS (umur 5 menit) supaya papan yang sama tidak diunduh berulang
import { experienceFields, htmlToText, matchesKeywords, normalizeJobType, workTypeFields } from '../shared/utils.js'  // pembantu: bidang pengalaman, HTML ke teks, penyaring kata kunci, jenis kerja, bidang jenis kerja

// Mengubah satu objek lowongan mentah Lever menjadi `JobPosting`. Fungsi murni (tanpa jaringan) sehingga diuji dengan fixture respons asli.
// Parameter: `job` (objek mentah, tipe `any` = tipe apa saja, tidak diperiksa kompiler), `board` (slug papan), `companyName` (nama perusahaan bila diketahui; bila kosong dipakai slug).
// Nilai kembali: `JobPosting`, atau `null` bila data tidak layak (bukan objek atau tanpa judul `text`). Pemanggil menyaring `null` lewat type predicate di `searchJobs`.
// Kalau diubah: urutan sumber deskripsi dan pemilihan lokasi memengaruhi hasil filter lokasi dan kata kunci di hilir.
/**
 * Lever Postings API (publik, tanpa API key).
 *   GET https://api.lever.co/v0/postings/{board}?mode=json
 *   -> [ { id, text, categories{location,commitment,team,department}, descriptionPlain,
 *          description, lists[{text,content}], hostedUrl, applyUrl, createdAt, workplaceType } ]
 * Formulir lamaran Lever (jobs.lever.co/{board}/{id}/apply) bisa diisi tanpa login.
 */
export function normalizeLeverPosting(job: any, board: string, companyName?: string): JobPosting | null {
  // Bukan objek, atau tanpa judul (`text`): tidak layak, kembalikan null.
  if (!job || typeof job !== 'object' || !job.text) return null
  // `lists` = bagian-bagian lowongan di Lever (mis. "Requirements", "Responsibilities"), tiap bagian berisi judul `text` dan isi HTML `content`. Operator `?.` (optional chaining) = baca properti hanya bila objeknya ada;
  // `??` = pakai nilai kanan bila kiri null/undefined. Hasil: tiap bagian jadi "judul\nisi teks polos", digabung dengan baris baru.
  const lists = Array.isArray(job.lists)
    ? job.lists.map((l: any) => `${l?.text ?? ''}\n${htmlToText(l?.content)}`).join('\n')  // tiap bagian menjadi "judul" lalu isi teks polos
    : ''  // tidak ada bagian: teks kosong
  // Deskripsi akhir = teks polos (`descriptionPlain`, atau HTML yang dibersihkan bila tidak ada) ditambah teks `lists`. `.filter(Boolean)` membuang bagian kosong. Deskripsi ini dipakai untuk pencocokan kata kunci dan skor relevansi.
  // Deskripsi akhir: teks polos ditambah teks bagian, bagian kosong dibuang lewat filter(Boolean).
  const description = [job.descriptionPlain || htmlToText(job.description), lists].filter(Boolean).join('\n').trim()
  // Lokasi: pakai `categories.location`; bila kosong pakai gabungan `categories.allLocations` (array, dipisah koma); bila keduanya kosong 'Unknown'. Operator `||` = pakai nilai kanan bila kiri kosong/falsy.
  // Lokasi: kategori lokasi, kalau kosong gabungan semua lokasi, kalau kosong juga 'Unknown'.
  const location = job.categories?.location || (Array.isArray(job.categories?.allLocations) ? job.categories.allLocations.join(', ') : '') || 'Unknown'
  // Daftar persyaratan: ambil hanya bagian yang judulnya memuat requirement/qualification/kualifikasi/persyaratan (regex, flag `i` = abaikan besar-kecil), ubah isinya jadi teks polos, pecah per baris, buang baris kosong.
  // `.flatMap` = map lalu ratakan hasil array bersarang menjadi satu array.
  const requirements = (Array.isArray(job.lists) ? job.lists : [])
    .filter((l: any) => /requirement|qualification|kualifikasi|persyaratan/i.test(l?.text ?? ''))  // ambil hanya bagian yang judulnya menyebut persyaratan atau kualifikasi
    .flatMap((l: any) => htmlToText(l.content).split('\n').map((s: string) => s.trim()).filter(Boolean))  // pecah isi per baris, rapikan, buang baris kosong, lalu ratakan menjadi satu daftar
  // Objek hasil dalam bentuk `JobPosting`. Catatan: `url` memakai `hostedUrl` lalu `applyUrl` sebagai cadangan (dan sebaliknya untuk `apply_url`); `posted_at` diubah ke teks ISO 8601 bila `createdAt` ada.
  // Sintaks `...experienceFields(...)` (spread) menyalin dua properti hasil fungsi (`experience_level` dan `experience_level_known`) ke objek ini; `...workTypeFields(...)` menyalin `work_type` dan `work_type_known`.
  // `raw_data` menyimpan sedikit data mentah (id dan tim) untuk keperluan lanjutan; bentuknya bebas.
  return {
    id: String(job.id),  // id lowongan
    title: String(job.text).trim(),  // judul yang dirapikan
    company: companyName || board,  // nama perusahaan bila diketahui, cadangan slug papan
    location,  // lokasi
    description,  // deskripsi gabungan
    url: job.hostedUrl || job.applyUrl,  // tautan halaman lowongan, cadangan tautan lamar
    apply_url: job.applyUrl || job.hostedUrl,  // tautan lamar, cadangan tautan halaman
    posted_at: job.createdAt ? new Date(job.createdAt).toISOString() : undefined,  // tanggal dibuat dalam format ISO, atau undefined
    ...experienceFields(job.text, description),  // bidang tingkat pengalaman dari judul dan deskripsi
    job_type: normalizeJobType(job.categories?.commitment),  // jenis pekerjaan yang dinormalkan
    ...workTypeFields(job.workplaceType, location),  // bidang jenis kerja (remote atau onsite)
    requirements,  // daftar persyaratan
    platform: 'lever',  // asal lowongan
    board,  // slug papan
    raw_data: { id: job.id, team: job.categories?.team ?? null },  // data mentah ringkas untuk jejak
  }  // akhir: return
}  // akhir: export function normalizeLeverPosting(job: any, board:...

// Klien Lever. `extends BaseMCPClient` = mewarisi kelas dasar (seperti `extends` di PHP) dan wajib mengisi `name`, `baseUrl`, `searchJobs`, `getJobDetails`.
// `kind = 'ats' as const` menandai sumber ini sebagai ATS (satu papan per perusahaan); `as const` membuat tipenya tepat teks 'ats', bukan sembarang string. `requiresCompany = true` = pencarian wajib menyertakan slug papan.
export class LeverMCPClient extends BaseMCPClient {
  name = 'lever'  // nama internal klien
  baseUrl = 'https://api.lever.co/v0/postings'  // alamat dasar API Lever
  displayName = 'Lever'  // nama tampilan untuk pengguna
  kind = 'ats' as const  // jenis klien: ATS (satu papan per perusahaan)
  requiresCompany = true  // wajib memberi slug papan perusahaan

  // Mencari lowongan satu papan. Alur: (1) tolak bila `company` kosong; (2) ambil JSON papan (lewat cache 5 menit, kunci `lever:<slug>`); (3) normalisasi tiap lowongan; (4) saring dengan kata kunci; (5) kembalikan `{ jobs, total }`.
  // `keywordMode` menentukan ketat atau longgarnya penyaring kata kunci (lihat `matchesKeywords` di utils.ts). Galat apa pun ditangkap `try/catch` dan dikembalikan sebagai `success: false` dengan pesan berawalan nama sumber dan slug.
  async searchJobs(params: SearchParams): Promise<MCPResponse> {
    // Ambil `company` (slug papan), kata kunci, dan mode kata kunci dari parameter.
    const { company, keywords, keywordMode } = params
    // Tanpa slug papan tidak ada yang bisa dicari: kembalikan galat.
    if (!company) return { success: false, error: 'lever: parameter company (slug papan) wajib diisi' }
    // Seluruh pencarian dibungkus try: galat ditangkap dan dikembalikan sebagai gagal.
    try {
      // Ambil data papan. Fungsi kedua (`() => this.fetch(...)`) hanya dipanggil bila cache belum punya data segar. `?mode=json` meminta format JSON; `encodeURIComponent` meng-escape slug supaya karakter khusus tidak merusak URL.
      const data = await getOrFetchBoardPayload(`lever:${company}`, () =>
        this.fetch(`${this.baseUrl}/${encodeURIComponent(company)}?mode=json`)  // hanya dijalankan bila cache kosong
      )
      // Respons Lever berupa array lowongan; bila bukan array diperlakukan kosong. `.map` menormalkan (hasil bisa `null`), lalu `.filter` membuang `null` dan lowongan yang tidak cocok kata kunci.
      // `(j): j is JobPosting` adalah type predicate: memberi tahu kompiler bahwa elemen yang lolos pasti `JobPosting` (bukan null).
      const jobs = (Array.isArray(data) ? data : [])
        .map((j: any) => normalizeLeverPosting(j, company))  // normalisasi tiap lowongan (hasil bisa null)
        // STATUS UAT-038: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (mcp/__tests__/greenhouse-discovery.test.ts) | E2E BELUM
        .filter((j: JobPosting | null): j is JobPosting => !!j && matchesKeywords(j, keywords, keywordMode))
      // Kembalikan lowongan beserta jumlahnya.
      return { success: true, data: { jobs, total: jobs.length } }
    // Tangkap galat jaringan atau respons.
    } catch (error: any) {
      return { success: false, error: `lever(${company}): ${error.message}` }  // gagal, dengan nama klien dan slug papan
    }
  }  // akhir: async searchJobs(params: SearchParams): Promise<MCPResp...

  // Mengambil satu lowongan berdasarkan id (endpoint `/<papan>/<id>`). Tidak memakai cache karena jarang dipanggil. `company` wajib; tanpa itu dikembalikan galat terkontrol.
  async getJobDetails(jobId: string, company?: string): Promise<MCPResponse> {
    // Tanpa slug perusahaan detail tidak bisa diambil: kembalikan galat.
    if (!company) return { success: false, error: 'lever: company wajib untuk detail' }
    // Pengambilan dibungkus try.
    try {
      // Ambil satu lowongan dari API (tanpa cache karena jarang dipanggil).
      const job = await this.fetch(`${this.baseUrl}/${encodeURIComponent(company)}/${encodeURIComponent(jobId)}?mode=json`)
      // Kembalikan lowongan yang sudah dinormalkan.
      return { success: true, data: normalizeLeverPosting(job, company) }
    // Tangkap galat.
    } catch (error: any) {
      return { success: false, error: `lever: ${error.message}` }  // gagal, dengan pesan galat
    }
  }  // akhir: async getJobDetails(jobId: string, company?: string): P...
}  // akhir: export class LeverMCPClient extends BaseMCPClient
