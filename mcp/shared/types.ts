// Tipe gabungan literal (union): hanya salah satu dari lima teks ini yang sah, sehingga salah ketik ditolak saat kompilasi.
/*
 * TIPE DAN KELAS DASAR KLIEN SUMBER LOWONGAN (mcp/shared/types.ts)
 *
 * PERAN FILE
 * Kontrak bersama semua klien sumber lowongan (Greenhouse, Lever, Dealls, Glints, dst.): bentuk satu lowongan (`JobPosting`), bentuk
 * parameter pencarian (`SearchParams`), bentuk jawaban (`MCPResponse`), dan kelas dasar abstrak `BaseMCPClient` yang diwarisi tiap klien.
 * Kelas dasar juga menyediakan `fetch` yang sudah memasang batas waktu, header, dan penanganan galat HTTP, sehingga tiap klien tidak
 * menulis ulang hal yang sama.
 *
 * POSISI DI ALUR APPLIFY
 * - Dipakai oleh semua file mcp/<portal>/index.ts (mewarisi `BaseMCPClient`), mcp/shared/utils.ts (menormalkan data ke `JobPosting`),
 *   mcp/server.ts, services/mcp-registry.ts (menyimpan semua klien), services/job-aggregation.service.ts (menggabungkan hasil), dan
 *   services/job-ingest.service.ts (menyimpan hasil ke tabel jobs, lewat automation.service.ts).
 * - Hasil akhirnya berupa daftar `JobPosting` yang tampil sebagai kartu di halaman /jobs.
 *
 * ANALOGI LARAVEL
 * `BaseMCPClient` setara kelas abstrak `BaseApiClient` (atau trait) yang membungkus `Http::` Laravel dengan timeout dan header bawaan, lalu
 * tiap portal membuat subkelasnya. `JobPosting` setara API Resource atau DTO (Data Transfer Object): bentuk data yang sama untuk semua sumber.
 *
 * DAFTAR ISI
 * - `SalaryPeriod` : satuan periode gaji. `JobPosting` : satu lowongan hasil normalisasi.
 * - `MCPRequest`, `MCPResponse` : bentuk permintaan dan jawaban klien. `SearchParams` : parameter pencarian. `SourceKind` : jenis sumber (ats, board, browser).
 * - `BaseMCPClient` : kelas dasar abstrak (`name`, `baseUrl`, `searchJobs`, `getJobDetails`, `fetch`). `BROWSER_LIKE_USER_AGENT` : User-Agent mirip browser asli.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * - "Kenapa memakai kelas abstrak?" Memaksa setiap klien baru mengimplementasikan `searchJobs` dan `getJobDetails` dengan bentuk jawaban sama; TypeScript menolak
 *   kompilasi bila ada yang terlewat. Menambah portal baru cukup membuat subkelas dan mendaftarkannya di registry.
 * - "Apa beda sumber 'ats', 'board', dan 'browser'?" 'ats' = API publik papan karier per perusahaan (butuh slug `company`); 'board' = portal agregator dengan endpoint pencarian publik;
 *   'browser' = butuh sesi browser Playwright (LinkedIn).
 * - "Kenapa ada `experience_level_known` dan `work_type_known`?" Basis data menyimpan nilai bawaan ('mid', 'on-site') walau sumber tidak menyebutnya; flag ini membedakan "diketahui" dari "tebakan bawaan" agar filter pengguna tidak menyesatkan.
 */
export type SalaryPeriod = 'month' | 'year' | 'hour' | 'day' | 'week'

/**
 * Satu lowongan dalam bentuk seragam, apa pun sumbernya. Wajib: `id`, `title`, `company`, `location`, `description`, `url`. Sisanya opsional (tanda `?`) karena tidak semua sumber memberi data itu.
 * `id` = id di sumber asal (bukan id baris database). `platform` dan `board` diisi oleh registry/aggregator. `raw_data` = data mentah sumber untuk keperluan lanjutan (bentuk bebas).
 * Gaji terstruktur (`salary_min`, `salary_max`, `salary_currency`, `salary_period`) bersifat opsional; teks asli ada di `salary_range`.
 */
export interface JobPosting {
  id: string
  title: string
  company: string
  location: string
  description: string
  url: string
  posted_at?: string
  experience_level?: string
  /**
   * False bila `experience_level` hanya tebakan bawaan ('mid') karena sumber tidak menyebut tingkat pengalaman.
   * Kosong dianggap diketahui. Dipakai filter pengguna; kolom basis data tetap menyimpan nilai bawaannya.
   */
  experience_level_known?: boolean
  job_type?: string
  work_type?: string
  /**
   * False bila `work_type` hanya bawaan ('on-site') karena sumber tidak menyebut tipe kerja. Kosong dianggap
   * diketahui. Dipakai filter pengguna; kolom basis data tetap menyimpan nilai bawaannya.
   */
  work_type_known?: boolean
  /** Teks gaji apa adanya dari sumber (untuk tampilan). Angka terstruktur ada di salary_min/max di bawah. */
  salary_range?: string
  /** Gaji terstruktur (diisi bila sumber memberi angka atau teks gaji yang terbaca; lihat services/salary.ts). */
  salary_min?: number
  salary_max?: number
  /** Kode ISO 4217 (IDR, USD, ...). */
  salary_currency?: string
  salary_period?: SalaryPeriod
  requirements?: string[]
  skills?: string[]
  /** Platform id asal lowongan (mis. 'kalibrr', 'greenhouse'). Diisi oleh registry/aggregator. */
  platform?: string
  /** Slug papan perusahaan (khusus ATS: greenhouse/lever/ashby/workable/smartrecruiters). */
  board?: string
  /** URL formulir lamaran bila berbeda dari halaman lowongan. */
  apply_url?: string
  raw_data?: any
}

// Bentuk permintaan generik ke sebuah tool (nama tool + parameter bebas).
export interface MCPRequest {
  tool: string
  params: Record<string, any>
}

// Bentuk jawaban semua klien: `success` benar/salah, `data` (isi bila sukses), `error` (pesan bila gagal). Klien tidak melempar galat ke pemanggil; kegagalan dilaporkan lewat `success: false`.
export interface MCPResponse {
  success: boolean
  data?: any
  error?: string
}

// Parameter pencarian yang dipahami semua klien. Tidak semua klien memakai semuanya (mis. klien ATS memakai `company`; portal memakai `page`).
// `keywordMode` mengatur cara menyaring kata kunci: 'title' = kata kunci harus cocok di judul; 'relevance' = longgar (dipakai untuk kueri turunan profil).
export interface SearchParams {
  keywords?: string
  /**
   * Cara klien ATS menyaring `keywords` (lihat matchesKeywords di utils.ts). Kosong = 'title': kata kunci yang
   * diketik pengguna harus cocok di judul. 'relevance' dipakai untuk kueri turunan profil.
   */
  keywordMode?: 'title' | 'relevance'
  location?: string
  /** Slug papan perusahaan; WAJIB untuk klien ATS (requiresCompany = true). */
  company?: string
  page?: number
  limit?: number
  // STATUS UAT-003: SELESAI | unit+integrasi LOLOS (mcp/__tests__/profile-relevance-uat003b.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru kata kunci kosong, Dealls: 17 dari 17 lowongan software, Footwear Developer hilang, bukti vault 51) | BEKU: jangan ubah
  /**
   * False = jangan ulangi kueri yang kosong per kata (searchWithTokenFallback). Dipakai pencarian turunan profil, yang sudah
   * mengirim beberapa kueri sendiri (lihat buildProfileQueryPlan); mengulang per kata hanya membawa kata umum seperti "developer".
   */
  tokenFallback?: boolean
}

// Jenis sumber lowongan (lihat uraian di komentar tepat di bawah).
/**
 * Kategori sumber lowongan:
 *  - 'ats'     : papan karier per perusahaan lewat API publik ATS (butuh `company`).
 *  - 'board'   : portal lowongan (agregator) lewat endpoint pencarian publik.
 *  - 'browser' : butuh sesi browser (Playwright) — mis. LinkedIn.
 */
export type SourceKind = 'ats' | 'board' | 'browser'

/**
 * Kelas dasar abstrak semua klien portal. `abstract` = tidak bisa dibuat langsung (`new BaseMCPClient()` ditolak); hanya subkelas yang dibuat.
 * Anggota abstrak (wajib diisi subkelas): `name`, `baseUrl`, `searchJobs`, `getJobDetails`. Anggota bernilai bawaan: `displayName` (''), `kind` ('ats'), `requiresCompany` (false) yang ditimpa subkelas bila perlu.
 */
export abstract class BaseMCPClient {
  abstract name: string
  abstract baseUrl: string
  /** Nama tampilan untuk UI/dokumentasi. */
  displayName = ''
  kind: SourceKind = 'ats'
  /** True bila searchJobs() hanya bisa jalan dengan parameter `company` (slug papan). */
  requiresCompany = false

  abstract searchJobs(params: SearchParams): Promise<MCPResponse>

  abstract getJobDetails(jobId: string, company?: string): Promise<MCPResponse>

  /**
   * Pembungkus `fetch` untuk semua klien.
   * Parameter: `url`; `options` = opsi fetch standar ditambah `timeoutMs` (bawaan 20000 ms).
   * Nilai kembali: Promise berisi JSON yang sudah di-parse (`response.json()`).
   * Langkah kerja:
   * 1. Pisahkan `timeoutMs` dari opsi lain (destructuring `{ timeoutMs = 20000, ...init }`); `options || {}` aman bila tidak diberi opsi.
   * 2. Panggil `fetch` global dengan `AbortSignal.timeout(timeoutMs)`: permintaan dibatalkan otomatis bila terlalu lama.
   * 3. Header bawaan: `Accept: application/json`, `User-Agent` mirip browser, dan `Content-Type: application/json` HANYA bila ada badan; header dari pemanggil (`...init.headers`) boleh menimpa.
   * 4. Bila status bukan 2xx, baca teks jawaban (`.catch(() => '')` agar galat baca tidak menutupi galat utama) dan lempar `Error('HTTP <status>: <200 karakter pertama>')`.
   * Galat: timeout atau jaringan melempar galat fetch; HTTP non-2xx melempar Error di atas. Efek samping: satu panggilan HTTP keluar.
   * Kalau diubah: timeout terlalu panjang membuat pencarian lintas sumber menunggu satu portal yang lambat; menghapus User-Agent membuat sebagian portal menolak permintaan.
   */
  protected async fetch(url: string, options?: RequestInit & { timeoutMs?: number }): Promise<any> {
    const { timeoutMs = 20000, ...init } = options || {}
    const response = await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        Accept: 'application/json',
        'User-Agent': BROWSER_LIKE_USER_AGENT,
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...init.headers,
      },
    })

    if (!response.ok) {
      const body = await response.text().catch(() => '')
      throw new Error(`HTTP ${response.status}: ${body.slice(0, 200)}`)
    }

    return response.json()
  }
}

// Teks User-Agent yang meniru Chrome di Windows. Sebagian portal menolak permintaan tanpa User-Agent atau dengan User-Agent skrip. Dibaca saat fetch dipanggil, jadi boleh dideklarasikan setelah kelas.
export const BROWSER_LIKE_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
