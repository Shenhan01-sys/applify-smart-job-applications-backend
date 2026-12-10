/*
 * KLIEN LINKEDIN (mcp/linkedin/index.ts)
 *
 * PERAN FILE
 * Mencari dan membaca lowongan LinkedIn lewat browser Playwright (Chromium), karena LinkedIn tidak punya API pencarian publik. Berbeda dengan klien lain yang memakai HTTP/JSON, klien ini membuka halaman pencarian dan membaca kartu lowongan dari DOM (struktur halaman).
 * Jenis sumber 'browser': butuh sesi browser, TIDAK ikut agregasi bawaan (opt-in lewat parameter `platforms`).
 *
 * POSISI DI ALUR APPLIFY
 * - Didaftarkan di services/mcp-registry.ts; dipanggil oleh services/job-aggregation.service.ts hanya bila `linkedin` diminta eksplisit, dan oleh mcp/server.ts.
 * - Memanggil: `chromiumLaunchOptions` (mcp/shared/browser.ts), `BROWSER_LIKE_USER_AGENT` (mcp/shared/types.ts), dan Playwright `chromium`.
 * - Hasil: `JobPosting` tanpa deskripsi (kartu pencarian hanya memuat judul, perusahaan, lokasi); detail dibaca terpisah lewat `getJobDetails`.
 *
 * ANALOGI LARAVEL
 * Seperti memakai Laravel Dusk (mengendalikan browser sungguhan) untuk membaca halaman yang tidak punya API; hasilnya dibungkus ke bentuk seragam `JobPosting`.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * - "Apakah Applify menyamarkan otomasi di LinkedIn?" Tidak. Komentar kode menyatakan tidak ada rotasi User-Agent dan tidak ada bendera yang menyembunyikan penanda otomasi; satu User-Agent tetap dipakai, sama dengan klien portal lain. Ada tes yang memeriksa hal ini.
 * - "Kenapa '--no-sandbox' dipakai?" Kontainer (Docker, EC2) tidak bisa menjalankan sandbox Chromium sebagai root (komentar kode).
 * - "Kenapa ada `withPage`?" Memberi isolasi per permintaan: bila pemanggil tidak memanggil `initBrowser()`, browser dan context dibuat khusus untuk panggilan itu dan selalu ditutup di `finally`, supaya tidak bocor atau bentrok antar-permintaan.
 */
import { BaseMCPClient, BROWSER_LIKE_USER_AGENT, JobPosting, MCPResponse } from '../shared/types.js'
import { chromium } from 'playwright'
import { chromiumLaunchOptions } from '../shared/browser.js'

// Argumen peluncuran Chromium untuk LinkedIn: hanya '--no-sandbox'. Diekspor agar tes dapat memeriksa bahwa tidak ada bendera penyamaran. `string[]` = array berisi teks.
/**
 * Browser options for LinkedIn. Applify does not disguise its automation: no User-Agent rotation and no
 * flag that hides the automation marker (--disable-blink-features=AutomationControlled). One fixed,
 * ordinary desktop Chrome UA, the same one the other portal clients use (BROWSER_LIKE_USER_AGENT).
 * '--no-sandbox' stays because containers (Docker, EC2) cannot run Chromium's sandbox as root.
 */
export const LINKEDIN_LAUNCH_ARGS: string[] = ['--no-sandbox']

// Opsi konteks browser: User-Agent tetap, ukuran layar 1280x720, dan (bila diberikan) `storageState` = berkas sesi tersimpan (cookie login) yang dimuat ke konteks. Spread bersyarat `...(x ? {...} : {})` menambah properti hanya bila ada nilainya.
export function linkedinContextOptions(storageState?: string) {
  return {
    userAgent: BROWSER_LIKE_USER_AGENT,
    viewport: { width: 1280, height: 720 },
    ...(storageState ? { storageState } : {}),
  }
}

// Klien LinkedIn. Mewarisi `BaseMCPClient`; `kind = 'browser' as const` (butuh sesi browser); `requiresCompany = false`. Field `browser` dan `context` menyimpan browser yang dibuka lewat `initBrowser`; `launchFn` opsional mengganti peluncur sungguhan (dipakai tes).
export class LinkedInMCPClient extends BaseMCPClient {
  name = 'linkedin'
  baseUrl = 'https://www.linkedin.com'
  displayName = 'LinkedIn'
  // Butuh sesi browser login -> tidak ikut agregasi default (opt-in lewat `platforms`).
  kind = 'browser' as const
  requiresCompany = false
  private browser: any = null
  private context: any = null
  private launchFn?: (opts: any) => Promise<any>

  // Konstruktor menerima peluncur tiruan opsional (`opts.launch`) supaya tes tidak membuka browser sungguhan. `super()` memanggil konstruktor kelas induk (seperti `parent::__construct()` di PHP).
  constructor(opts?: { launch?: (opts: any) => Promise<any> }) {
    super()
    this.launchFn = opts?.launch
  }

  // Meluncurkan browser: lewat peluncur tiruan bila ada, selain itu `chromium.launch(...)`. `headless` = tanpa jendela tampilan.
  private launchBrowser(headless: boolean) {
    if (this.launchFn) {
      return this.launchFn(chromiumLaunchOptions({ headless, args: LINKEDIN_LAUNCH_ARGS }))
    }
    return chromium.launch(chromiumLaunchOptions({ headless, args: LINKEDIN_LAUNCH_ARGS }))
  }

  // Membuka browser dan konteks yang dipakai bersama sampai `closeBrowser()` dipanggil. Catatan: parameter bernama `userDataDir` diteruskan sebagai `storageState` ke `linkedinContextOptions`; `storageState` Playwright berupa jalur berkas sesi (JSON), bukan direktori profil, jadi nama parameternya kurang tepat (tidak memengaruhi perilaku).
  async initBrowser(headless = true, userDataDir?: string) {
    this.browser = await this.launchBrowser(headless)
    this.context = await this.browser.newContext(linkedinContextOptions(userDataDir))
  }

  // Menutup konteks lalu browser dan mengosongkan referensinya.
  async closeBrowser() {
    if (this.context) {
      await this.context.close()
      this.context = null
    }
    if (this.browser) {
      await this.browser.close()
      this.browser = null
    }
  }

  // (Penjelasan tambahan.) Membuka satu halaman baru, menjalankan `fn(page)`, lalu menutup halaman. `owned` benar bila tidak ada konteks bersama sehingga browser dan konteks dibuat sendiri dan ditutup sendiri di `finally`. Blok `try { ... } catch {}` kosong sengaja menelan galat penutupan agar tidak menimpa hasil atau galat utama.
  /**
   * Jalankan satu tugas halaman dengan isolasi context per permintaan (BS-P2-06):
   * bila caller tidak memanggil initBrowser() secara eksplisit, browser & context dibuat khusus
   * untuk panggilan ini dan selalu ditutup di finally agar tidak bocor atau bentrok antar-permintaan.
   */
  private async withPage<T>(fn: (page: any) => Promise<T>): Promise<T> {
    const owned = !this.context
    const browser = owned ? await this.launchBrowser(true) : null
    const context = owned ? await browser.newContext(linkedinContextOptions()) : this.context
    let page: any = null
    try {
      page = await context.newPage()
      return await fn(page)
    } finally {
      if (page) {
        try {
          await page.close()
        } catch {}
      }
      if (owned) {
        try {
          await context.close()
        } catch {}
        try {
          await browser.close()
        } catch {}
      }
    }
  }

  // Mencari lowongan: buka halaman pencarian LinkedIn (`/jobs/search`) dengan `keywords`, `location`, dan filter 24 jam terakhir (`f_TPR=r86400`), tunggu kartu `[data-job-id]`, ambil paling banyak 25 kartu, lalu ubah ke `JobPosting`.
  // Galat (mis. kartu tidak muncul dalam 10 detik karena belum login atau halaman berubah) ditangkap dan dikembalikan sebagai `success: false`. Tipe parameter ditulis sebaris (`{ keywords?: string; ... }`) alih-alih `SearchParams`; bentuknya cocok dengan sebagian `SearchParams`.
  async searchJobs(params: {
    keywords?: string
    location?: string
    company?: string
    page?: number
    limit?: number
  }): Promise<MCPResponse> {
    try {
      const jobs = await this.withPage(async (page) => {
        const { keywords = '', location = '' } = params

        // Build search URL
        const searchUrl = new URL(`${this.baseUrl}/jobs/search`)
        if (keywords) searchUrl.searchParams.set('keywords', keywords)
        if (location) searchUrl.searchParams.set('location', location)
        searchUrl.searchParams.set('f_TPR', 'r86400') // Past 24 hours

        await page.goto(searchUrl.toString(), { waitUntil: 'networkidle' })

        // Wait for job listings
        await page.waitForSelector('[data-job-id]', { timeout: 10000 })

        // Extract job data
        // `page.evaluate` menjalankan fungsi ini DI DALAM halaman (konteks browser, bukan Node.js): membaca kartu lowongan dengan selektor CSS. Hasilnya (objek biasa) dikirim kembali ke Node.js. Selektor mengikuti struktur halaman LinkedIn saat ini dan dapat patah bila LinkedIn mengubah tampilannya.
        return await page.evaluate(() => {
          const jobCards = document.querySelectorAll('[data-job-id]')
          return Array.from(jobCards).slice(0, 25).map((card: any) => {
            const jobId = card.getAttribute('data-job-id') || ''
            const titleEl = card.querySelector('.job-card-list__title')
            const companyEl = card.querySelector('.job-card-container__company-name')
            const locationEl = card.querySelector('.job-card-container__metadata-item')

            return {
              id: jobId,
              title: titleEl?.textContent?.trim() || '',
              company: companyEl?.textContent?.trim() || '',
              location: locationEl?.textContent?.trim() || '',
              url: `https://www.linkedin.com/jobs/view/${jobId}`,
            }
          })
        })
      })

      // Menyaring kartu yang punya id dan judul, lalu memetakannya ke `JobPosting`. Tipe kerja 'remote' bila teks lokasi memuat kata remote; selain itu nilai bawaan 'on-site' dengan flag `work_type_known` salah (kartu pencarian tidak menyebut tipe kerja lain).
      const jobPostings: JobPosting[] = jobs
        .filter((j: any) => j.id && j.title)
        .map((j: any) => ({
          id: j.id,
          title: j.title,
          company: j.company || 'Unknown',
          location: j.location || 'Remote',
          description: '',
          url: j.url,
          work_type: j.location?.toLowerCase().includes('remote') ? 'remote' : 'on-site',
          // 'on-site' di sini hanya bawaan: kartu pencarian LinkedIn tidak menyebut tipe kerja selain remote.
          work_type_known: !!j.location?.toLowerCase().includes('remote'),
          platform: 'linkedin',
          raw_data: j,
        }))

      return {
        success: true,
        data: { jobs: jobPostings, total: jobPostings.length },
      }
    } catch (error: any) {
      return { success: false, error: error.message }
    }
  }

  // Membaca detail satu lowongan: buka `/jobs/view/<id>`, tunggu kartu atas, lalu ambil judul, perusahaan, lokasi, dan deskripsi lewat selektor CSS. Hasilnya dikembalikan apa adanya (bukan `JobPosting`). Galat dikembalikan sebagai `success: false`.
  async getJobDetails(jobId: string): Promise<MCPResponse> {
    try {
      const details = await this.withPage(async (page) => {
        await page.goto(`${this.baseUrl}/jobs/view/${jobId}`, {
          waitUntil: 'networkidle',
        })

        await page.waitForSelector('.jobs-unified-top-card', { timeout: 10000 })

        // Fungsi ini juga berjalan di dalam halaman (konteks browser): membaca teks elemen detail lowongan; `?.` = baca hanya bila elemennya ada.
        return await page.evaluate(() => {
          const title = document.querySelector('.jobs-unified-top-card__job-title')?.textContent?.trim()
          const company = document.querySelector('.jobs-unified-top-card__company-name')?.textContent?.trim()
          const location = document.querySelector('.jobs-unified-top-card__bullet')?.textContent?.trim()
          const description = document.querySelector('.jobs-description__container')?.textContent?.trim()

          return { title, company, location, description }
        })
      })

      return {
        success: true,
        data: details,
      }
    } catch (error: any) {
      return { success: false, error: error.message }
    }
  }
}
