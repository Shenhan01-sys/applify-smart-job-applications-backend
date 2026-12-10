/*
 * KLIEN GLINTS (mcp/glints/index.ts)
 *
 * PERAN FILE
 * Mengambil lowongan dari GraphQL publik Glints (`searchJobsV3`, dipakai halaman eksplor Glints sendiri; platform karier populer di Indonesia) dan menormalkannya ke `JobPosting` (mcp/shared/types.ts).
 * Jenis sumber 'board'. Klien ini punya JALUR CADANGAN: bila permintaan HTTP biasa ditolak (WAF) atau hasilnya "umpan" (lowongan sama untuk kueri apa pun), permintaan yang sama dijalankan dari dalam halaman glints.com memakai Playwright (browser Chromium tanpa tampilan).
 *
 * POSISI DI ALUR APPLIFY
 * - Didaftarkan di services/mcp-registry.ts; dipanggil oleh services/job-aggregation.service.ts dan mcp/server.ts.
 * - Memanggil: `this.fetch` (kelas dasar), `chromiumLaunchOptions` (mcp/shared/browser.ts), `searchWithTokenFallback` (mcp/shared/token-fallback.ts), `matchesKeywords` dan fungsi bantu mcp/shared/utils.ts, serta `sanitizeSalary`, `periodFromMode`, `salaryFields` (services/salary.ts).
 * - Variabel lingkungan: `GLINTS_BROWSER_FALLBACK=false` mematikan jalur browser.
 * - Hasil: `JobPosting` dengan deskripsi singkat (judul, perusahaan, kota); penyaringan lanjutan dilakukan agregator.
 *
 * ANALOGI LARAVEL
 * Layanan pembungkus `Http::post()` ke GraphQL; jalur browser setara memakai Laravel Dusk (mengendalikan browser sungguhan) hanya sebagai cadangan bila `Http::` diblokir.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * - "Apa itu lowongan umpan (decoy)?" Menurut komentar kode (uji 1 Des 2026), permintaan server-ke-server mendapat status 200 tetapi kata kunci diabaikan: Glints membalas lowongan yang sama untuk kueri apa pun. `isGlintsDecoy` mendeteksinya bila tak satu pun judul memuat kata kunci, lalu jalur browser dicoba.
 * - "Kenapa jalur browser dibatasi satu per satu?" Chromium memakai banyak memori; `withGlintsBrowserSlot` menahan permintaan browser berikutnya sampai yang berjalan selesai (`MAX_GLINTS_BROWSER_CONCURRENCY = 1`).
 * - "Apakah Applify menyembunyikan bahwa itu otomasi?" Browser memakai User-Agent tetap `BROWSER_LIKE_USER_AGENT` yang sama dengan klien lain; tidak ada rotasi atau penyembunyian penanda otomasi di klien ini.
 */
import { BaseMCPClient, BROWSER_LIKE_USER_AGENT, JobPosting, MCPResponse, SearchParams } from '../shared/types.js'
import { experienceFields, matchesKeywords, workTypeFields } from '../shared/utils.js'
import { chromiumLaunchOptions } from '../shared/browser.js'
import { searchWithTokenFallback } from '../shared/token-fallback.js'
import { periodFromMode, salaryFields, sanitizeSalary, type ParsedSalary } from '../../services/salary.js'

// `GLINTS_API` = alamat endpoint GraphQL Glints (operasi `searchJobsV3`). Bentuk permintaan dan respons dijelaskan pada komentar di bawah.
/**
 * Glints — platform karier populer di Indonesia (juga SG/MY/VN).
 *
 * Sumber data: GraphQL publik `searchJobsV3` yang dipakai halaman eksplor Glints:
 *   POST https://glints.com/api/v2-alc/graphql?op=searchJobsV3
 *   variables.data = { SearchTerm, CountryCode: 'ID', includeExternalJobs, pageSize, page }
 *   -> data.searchJobsV3 { jobsInPage[ {id,title,company{name,brandName},city{name},
 *                                      country{code,name},salaries[],createdAt} ], hasMore }
 * Query & header mengikuti provider glints pada career-ops (MIT). Catatan mereka:
 * WAF Glints kadang menolak request non-browser -> klien ini punya fallback
 * menjalankan request yang sama dari dalam halaman glints.com via Playwright
 * (backend sudah memakai Playwright untuk LinkedIn). Matikan dengan
 * GLINTS_BROWSER_FALLBACK=false.
 *
 * Otomasi lamaran: butuh akun Glints -> worker memakai sesi pengguna, HITL.
 */
export const GLINTS_API = 'https://glints.com/api/v2-alc/graphql?op=searchJobsV3'
// Alamat dasar situs Glints, dipakai untuk URL lowongan, `Origin`, `Referer`, dan halaman yang dibuka jalur browser.
const SITE = 'https://glints.com'

// Teks kueri GraphQL (bahasa kueri API, bukan SQL): meminta `jobsInPage` (daftar lowongan: id, judul, perusahaan, kota, negara, gaji, waktu dibuat) dan `hasMore` (apakah masih ada halaman berikutnya). Variabel `$data` diisi oleh `body()`. Teks ini dikirim apa adanya ke server.
export const GLINTS_QUERY = `
query searchJobsV3($data: JobSearchConditionInput!) {
  searchJobsV3(data: $data) {
    jobsInPage {
      id
      title
      company { name brandName }
      city { name }
      country { code name }
      salaries { salaryType salaryMode maxAmount minAmount CurrencyCode }
      createdAt
    }
    expInfo
    hasMore
  }
}`

// Mengambil gaji terstruktur: dahulukan entri bertipe BASIC (entri lain bisa tunjangan), selain itu entri pertama. `??` = cadangan bila kiri null/undefined. Mata uang bawaan 'IDR'; periode dari `salaryMode` lewat `periodFromMode`. `sanitizeSalary` merapikan dan menolak nilai yang tidak wajar.
/**
 * Gaji terstruktur dari salaries[]: entri BASIC didahulukan (entri lain bisa berupa tunjangan), lalu entri pertama.
 * salaryMode (MONTH/YEAR/HOUR/DAY/WEEK) menjadi periode; tanpa mode rupiah dianggap per bulan.
 */
export function glintsSalary(salaries: any): ParsedSalary | null {
  if (!Array.isArray(salaries) || salaries.length === 0) return null
  const s = salaries.find((x: any) => String(x?.salaryType ?? '').toUpperCase() === 'BASIC') ?? salaries[0]
  if (!s || typeof s !== 'object') return null
  return sanitizeSalary({ min: s.minAmount, max: s.maxAmount, currency: s.CurrencyCode ?? 'IDR', period: periodFromMode(s.salaryMode) })
}

// Membuat teks gaji tampilan, mis. "IDR 5.000.000 - 8.000.000 / month", dari entri pertama saja (berbeda dengan `glintsSalary` yang mendahulukan BASIC). Angka diformat gaya Indonesia (`toLocaleString('id-ID')`); '?' bila salah satu batas kosong.
function formatSalary(salaries: any): string | undefined {
  const s = Array.isArray(salaries) ? salaries[0] : null
  if (!s || (s.minAmount == null && s.maxAmount == null)) return undefined
  const fmt = (n: any) => (n == null ? '?' : Number(n).toLocaleString('id-ID'))
  return `${s.CurrencyCode ?? 'IDR'} ${fmt(s.minAmount)} - ${fmt(s.maxAmount)}${s.salaryMode ? ` / ${String(s.salaryMode).toLowerCase()}` : ''}`
}

// Mengubah satu item hasil pencarian Glints menjadi `JobPosting`; `null` bila bukan objek atau tanpa judul/id. Fungsi murni. Jenis pekerjaan selalu 'full-time' karena Glints tidak menyertakannya pada hasil pencarian.
export function normalizeGlintsJob(item: any): JobPosting | null {
  if (!item || typeof item !== 'object') return null
  const title = typeof item.title === 'string' ? item.title.trim() : ''
  const id = item.id != null ? String(item.id).trim() : ''
  if (!title || !id) return null
  const company = (item.company?.name || item.company?.brandName || '').trim() || 'Unknown'
  const city = (item.city?.name || '').trim()
  const country = (item.country?.name || '').trim()
  const location = [city, country].filter(Boolean).join(', ') || 'Indonesia'
  // Deskripsi dibuat dari "judul — perusahaan (kota)" karena hasil pencarian tidak memuat deskripsi.
  // Hasil pencarian Glints tidak memuat deskripsi; judul + perusahaan dipakai sebagai konteks awal.
  const description = `${title} — ${company}${city ? ` (${city})` : ''}`
  // Objek hasil bentuk `JobPosting`. `salary_range` = teks tampilan; `...salaryFields(glintsSalary(...))` menambah kolom gaji terstruktur bila ada (spread `...` menyalin properti hasil fungsi ke objek ini).
  return {
    id,
    title,
    company,
    location,
    description,
    url: `${SITE}/id/opportunities/jobs/${encodeURIComponent(id)}`,
    posted_at: item.createdAt || undefined,
    ...experienceFields(title),
    job_type: 'full-time',
    ...workTypeFields(location),
    salary_range: formatSalary(item.salaries),
    ...salaryFields(glintsSalary(item.salaries)),
    platform: 'glints',
    raw_data: { id, country: item.country?.code ?? null },
  }
}

// Deteksi lowongan umpan dan pembatas konkurensi jalur browser (`isGlintsDecoy`, `MAX_GLINTS_BROWSER_CONCURRENCY`, `activeBrowserRuns`, `browserWaiters`, `withGlintsBrowserSlot`). `isGlintsDecoy` benar bila ada kata kunci, ada lowongan, tetapi tak satu pun judul cocok (mode 'relevance': satu kata di judul sudah cukup).
// Catatan: satu baris JSDoc pertama di bawah ini ("Batas konkurensi fallback Chromium...") membahas `MAX_GLINTS_BROWSER_CONCURRENCY`, tetapi letaknya di atas JSDoc `isGlintsDecoy`; kemungkinan bergeser saat penyuntingan. Tidak memengaruhi perilaku kode.
/** Batas konkurensi fallback Chromium Glints agar permintaan serentak tidak memicu lonjakan memori (47.3 P1-02). */
/**
 * Hasil fetch Glints adalah umpan: ada kata kunci, ada lowongan, tetapi tidak satu pun judulnya memuat token kata kunci.
 * Deskripsi lowongan Glints hanya ringkasan judul, jadi yang dinilai judulnya saja.
 */
export function isGlintsDecoy(jobs: readonly JobPosting[], keywords?: string): boolean {
  if (!keywords?.trim() || jobs.length === 0) return false
  // Mode 'relevance': penilaian umpan Glints tetap longgar seperti sebelum UAT-038 (satu token di judul sudah cukup).
  return !jobs.some((j) => matchesKeywords({ title: j.title }, keywords, 'relevance'))
}

// Jumlah maksimum pengambilan lewat browser yang berjalan bersamaan (1).
export const MAX_GLINTS_BROWSER_CONCURRENCY = 1

// Penghitung jalur browser yang sedang berjalan dan antrean penunggu (fungsi `resolve` dari Promise yang menunggu giliran). Dipakai `withGlintsBrowserSlot` sebagai semafor sederhana (pembatas jumlah pekerjaan bersamaan).
let activeBrowserRuns = 0
const browserWaiters: Array<() => void> = []

// Menjalankan `fn` hanya bila ada slot: bila slot penuh, menunggu giliran lewat Promise yang disimpan di antrean. `try/finally` menjamin slot dilepas dan penunggu berikutnya dibangunkan walau `fn` gagal. Generics `<T>` = tipe hasil `fn`.
export async function withGlintsBrowserSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeBrowserRuns >= MAX_GLINTS_BROWSER_CONCURRENCY) {
    await new Promise<void>((resolve) => browserWaiters.push(resolve))
  }
  activeBrowserRuns++
  try {
    return await fn()
  } finally {
    activeBrowserRuns--
    const next = browserWaiters.shift()
    if (next) next()
  }
}

// Klien Glints. Mewarisi `BaseMCPClient`; `kind = 'board' as const`; `requiresCompany = false`. `browserRunner` opsional (diisi lewat konstruktor) mengganti jalur browser sungguhan dengan fungsi tiruan, terutama untuk pengujian.
export class GlintsMCPClient extends BaseMCPClient {
  name = 'glints'
  baseUrl = GLINTS_API
  displayName = 'Glints'
  kind = 'board' as const
  requiresCompany = false
  private browserRunner?: (params: SearchParams) => Promise<any>

  constructor(opts?: { browserRunner?: (params: SearchParams) => Promise<any> }) {
    super()
    this.browserRunner = opts?.browserRunner
  }

  // Menyusun badan permintaan GraphQL: nama operasi, teks kueri, dan variabel (`SearchTerm` = kata kunci, `CountryCode: 'ID'`, `pageSize` dijepit 1 sampai 50, `page` mulai 1). `private` = hanya dipakai di kelas ini.
  private body(params: SearchParams) {
    return {
      operationName: 'searchJobsV3',
      query: GLINTS_QUERY,
      variables: {
        data: {
          SearchTerm: params.keywords ?? '',
          CountryCode: 'ID',
          includeExternalJobs: true,
          pageSize: Math.min(Math.max(params.limit ?? 30, 1), 50),
          page: Math.max(params.page ?? 1, 1),
        },
      },
    }
  }

  // Jalur utama: POST biasa lewat `this.fetch` dengan header `Origin`, `Referer`, dan `Accept-Language` yang mirip permintaan dari halaman Glints.
  private async viaFetch(params: SearchParams): Promise<any> {
    return this.fetch(GLINTS_API, {
      method: 'POST',
      body: JSON.stringify(this.body(params)),
      headers: { Origin: SITE, Referer: `${SITE}/id/opportunities/jobs/explore`, 'Accept-Language': 'id-ID,id;q=0.9' },
    })
  }

  // (Penjelasan tambahan.) Jalur cadangan: impor Playwright secara dinamis (hanya dimuat saat dibutuhkan), jalankan Chromium tanpa tampilan, buka halaman eksplor Glints agar konteks halaman terbentuk, lalu kirim POST yang sama dari DALAM halaman.
  // Browser selalu ditutup di blok `finally`.
  /** Fallback: jalankan fetch GraphQL dari dalam konteks halaman glints.com (lolos WAF). */
  private async viaBrowser(params: SearchParams): Promise<any> {
    // Impor dinamis: modul Playwright baru dimuat saat baris ini dijalankan, sehingga pencarian yang tidak butuh browser tidak membayar biaya muat.
    const { chromium } = await import('playwright')
    const browser = await chromium.launch(chromiumLaunchOptions({ headless: true }))
    try {
      const context = await browser.newContext({ userAgent: BROWSER_LIKE_USER_AGENT, locale: 'id-ID' })
      const page = await context.newPage()
      await page.goto(`${SITE}/id/opportunities/jobs/explore`, { waitUntil: 'domcontentloaded', timeout: 30000 })
      // `page.evaluate` menjalankan fungsi di dalam halaman (konteks browser, bukan Node.js): memanggil `fetch` ke API dengan `credentials: 'include'` sehingga cookie halaman ikut terkirim, lalu mengembalikan JSON-nya. Argumen kedua berisi alamat API dan badan permintaan yang diteruskan ke fungsi itu.
      return await page.evaluate(
        async ({ api, body }) => {
          const r = await fetch(api, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
            credentials: 'include',
          })
          return r.json()
        },
        { api: GLINTS_API, body: this.body(params) },
      )
    } finally {
      await browser.close()
    }
  }

  // (Penjelasan tambahan.) Alur: coba `viaFetch`; bila gagal dan jalur browser tidak dimatikan, coba browser (lewat slot); bila jawaban bukan daftar, lempar galat berisi pesan Glints. Setelah normalisasi, bila hasil dari `fetch` ternyata umpan, ulangi lewat browser.
  // Nilai kembali: `jobs`, `hasMore` (null bila tidak diketahui), `via` ('fetch' atau 'browser').
  /** Satu panggilan pencarian (fetch, lalu fallback browser). Melempar Error berawalan "glints:" bila gagal. */
  private async searchOnce(params: SearchParams): Promise<{ jobs: JobPosting[]; hasMore: boolean | null; via: string }> {
    let json: any
    let via = 'fetch'
    try {
      json = await this.viaFetch(params)
    } catch (err: any) {
      if (process.env.GLINTS_BROWSER_FALLBACK === 'false') {
        throw new Error(`glints: ${err.message}`)
      }
      try {
        json = await withGlintsBrowserSlot(() =>
          this.browserRunner ? this.browserRunner(params) : this.viaBrowser(params),
        )
        via = 'browser'
      } catch (err2: any) {
        throw new Error(`glints: fetch gagal (${err.message}); fallback browser gagal (${err2.message})`)
      }
    }
    // Ambil daftar lowongan dari respons. `?.` berantai membaca aman walau salah satu tingkat tidak ada. Bila bukan array, pesan galat memakai pesan resmi dari `errors[0]` atau 160 karakter pertama JSON.
    const list = json?.data?.searchJobsV3?.jobsInPage
    if (!Array.isArray(list)) {
      const msg = json?.errors?.[0]?.message || JSON.stringify(json ?? {}).slice(0, 160)
      throw new Error(`glints: respons tidak terduga — ${msg}`)
    }
    const jobs = list.map(normalizeGlintsJob).filter(Boolean) as JobPosting[]
    // Cek umpan: hanya jalur `fetch` yang diperiksa; bila terdeteksi umpan dan jalur browser tidak dimatikan, ulangi lewat browser. Bila browser gagal, hasil `fetch` tetap dikembalikan dan penyaringan kata kunci di agregator membuang lowongan umpan.
    // Uji 1 Des 2026: permintaan server-ke-server mendapat 200 tetapi `SearchTerm` diabaikan, dan Glints membalas
    // lowongan umpan yang sama untuk kueri apa pun (collection, call center, sales). Dari halaman glints.com body yang sama
    // mengembalikan hasil yang benar. Bila tidak satu pun judul memuat kata kunci, jalur browser dicoba.
    if (via === 'fetch' && isGlintsDecoy(jobs, params.keywords) && process.env.GLINTS_BROWSER_FALLBACK !== 'false') {
      try {
        const viaPage = await withGlintsBrowserSlot(() =>
          this.browserRunner ? this.browserRunner(params) : this.viaBrowser(params),
        )
        const pageList = viaPage?.data?.searchJobsV3?.jobsInPage
        if (Array.isArray(pageList)) {
          const pageJobs = pageList.map(normalizeGlintsJob).filter(Boolean) as JobPosting[]
          return { jobs: pageJobs, hasMore: viaPage.data.searchJobsV3.hasMore ?? null, via: 'browser' }
        }
      } catch {
        // Browser gagal: hasil fetch tetap dikembalikan; filter kata kunci di agregator membuang lowongan umpan.
      }
    }
    // Hasil jalur `fetch` (atau hasil yang tidak berubah) beserta `hasMore` dan asal data.
    return { jobs, hasMore: json.data.searchJobsV3.hasMore ?? null, via }
  }

  // Mencari lowongan Glints. `meta` menyimpan `hasMore` dan `via` dari panggilan pertama (kueri utuh pengguna). `searchWithTokenFallback` menjalankan kueri utuh lalu, bila kosong, pencarian per kata. Galat dikembalikan sebagai `success: false`.
  async searchJobs(params: SearchParams): Promise<MCPResponse> {
    try {
      // Metadata (hasMore, via) dari panggilan pertama, yaitu kueri utuh pengguna.
      const meta: { hasMore?: boolean | null; via?: string } = {}
      // Argumen ketiga (`canRetry`) memutuskan apakah pencarian per kata boleh dilakukan: tidak bila panggilan pertama sudah lewat browser (mahal) atau pemanggil memberi `tokenFallback: false`. Total di portal tidak tersedia pada API ini; yang dikembalikan adalah `hasMore`.
      // Kueri utuh kosong -> ulangi per kata (maks. 3 permintaan tambahan), lihat searchWithTokenFallback.
      // Jalur browser (Chromium) mahal dan dibatasi MAX_GLINTS_BROWSER_CONCURRENCY: tidak diulang per kata.
      // STATUS UAT-003: SELESAI | unit+integrasi LOLOS (mcp/__tests__/profile-relevance-uat003b.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru kata kunci kosong, Dealls: 17 dari 17 lowongan software, Footwear Developer hilang, bukti vault 51) | BEKU: jangan ubah
      const { jobs, mode } = await searchWithTokenFallback(params.keywords, async (query) => {
        const res = await this.searchOnce({ ...params, keywords: query })
        if (meta.via === undefined) {
          meta.hasMore = res.hasMore
          meta.via = res.via
        }
        return res.jobs
      }, () => meta.via !== 'browser' && params.tokenFallback !== false)
      return {
        success: true,
        data: { jobs, total: jobs.length, hasMore: mode === 'full' ? meta.hasMore ?? null : null, via: meta.via ?? 'fetch', keywordMode: mode },
      }
    } catch (error: any) {
      return { success: false, error: error.message }
    }
  }

  // Awalan `_` menandai parameter yang sengaja tidak dipakai. Detail lengkap dibuka lewat URL lowongan (butuh browser).
  async getJobDetails(_jobId: string): Promise<MCPResponse> {
    return { success: false, error: 'glints: detail lengkap dibuka lewat URL lowongan (butuh browser)' }
  }
}
