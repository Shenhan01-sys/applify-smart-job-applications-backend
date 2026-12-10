// KONSEP MCP singkat: server MCP (mcp/server.ts) memajang tool yang bisa dipanggil klien MCP (agen AI atau worker). File
// ini adalah adapter satu portal di balik tool itu: ia yang melakukan fetch ke API portal, menormalkan jawabannya ke
// `JobPosting`, dan mengembalikan `MCPResponse` (success/data/error). Penjelasan konsep lengkap ada di
// mcp/shared/types.ts. Khusus LinkedIn: tidak ada API publik, jadi adapter ini menjalankan browser sungguhan
// (Playwright) lalu membaca halaman HTML-nya.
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
import { chromium } from 'playwright'  // Playwright = pustaka otomasi browser; `chromium` meluncurkan Chrome tanpa tampilan (headless)
import { chromiumLaunchOptions } from '../shared/browser.js'  // pembentuk opsi peluncuran Chromium yang seragam di seluruh proyek (mcp/shared/browser.ts)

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
  // Kembalikan opsi konteks browser berupa objek biasa.
  return {
    userAgent: BROWSER_LIKE_USER_AGENT,  // User-Agent mirip Chrome asli (konstanta dari mcp/shared/types.ts)
    viewport: { width: 1280, height: 720 },  // ukuran jendela 1280x720
    ...(storageState ? { storageState } : {}),  // bila ada `storageState` (berkas cookie login), ikut dimuat; kalau tidak, spread objek kosong
  }
}

// Klien LinkedIn. Mewarisi `BaseMCPClient`; `kind = 'browser' as const` (butuh sesi browser); `requiresCompany = false`. Field `browser` dan `context` menyimpan browser yang dibuka lewat `initBrowser`; `launchFn` opsional mengganti peluncur sungguhan (dipakai tes).
export class LinkedInMCPClient extends BaseMCPClient {
  name = 'linkedin'  // nama pendek sumber, dipakai sebagai kunci registry
  baseUrl = 'https://www.linkedin.com'  // alamat dasar situs
  displayName = 'LinkedIn'  // nama tampilan di UI
  // Butuh sesi browser login -> tidak ikut agregasi default (opt-in lewat `platforms`).
  kind = 'browser' as const
  requiresCompany = false  // LinkedIn tidak butuh slug perusahaan, pencarian cukup kata kunci dan lokasi
  private browser: any = null  // browser Playwright; null sampai `initBrowser()` dipanggil
  private context: any = null  // konteks browser (mirip satu profil terpisah dengan cookie sendiri)
  private launchFn?: (opts: any) => Promise<any>  // peluncur tiruan (hanya diisi di tes)

  // Konstruktor menerima peluncur tiruan opsional (`opts.launch`) supaya tes tidak membuka browser sungguhan. `super()` memanggil konstruktor kelas induk (seperti `parent::__construct()` di PHP).
  constructor(opts?: { launch?: (opts: any) => Promise<any> }) {
    super()  // jalankan konstruktor kelas induk (`BaseMCPClient`) dulu, wajib di TypeScript sebelum memakai `this`
    this.launchFn = opts?.launch  // simpan peluncur tiruan bila diberikan
  }

  // Meluncurkan browser: lewat peluncur tiruan bila ada, selain itu `chromium.launch(...)`. `headless` = tanpa jendela tampilan.
  private launchBrowser(headless: boolean) {
    // Bila ada peluncur tiruan (tes), pakai itu supaya tidak membuka browser sungguhan.
    if (this.launchFn) {
      return this.launchFn(chromiumLaunchOptions({ headless, args: LINKEDIN_LAUNCH_ARGS }))  // panggil peluncur tiruan dengan opsi yang sama dengan produksi
    }
    return chromium.launch(chromiumLaunchOptions({ headless, args: LINKEDIN_LAUNCH_ARGS }))  // produksi: luncurkan Chromium dengan opsi seragam (`headless` + argumen)
  }

  // Membuka browser dan konteks yang dipakai bersama sampai `closeBrowser()` dipanggil. Catatan: parameter bernama `userDataDir` diteruskan sebagai `storageState` ke `linkedinContextOptions`; `storageState` Playwright berupa jalur berkas sesi (JSON), bukan direktori profil, jadi nama parameternya kurang tepat (tidak memengaruhi perilaku).
  async initBrowser(headless = true, userDataDir?: string) {
    this.browser = await this.launchBrowser(headless)  // luncurkan browser dan simpan di field kelas
    this.context = await this.browser.newContext(linkedinContextOptions(userDataDir))  // buat konteks baru; parameter `userDataDir` sebenarnya berisi path berkas sesi (storageState)
  }

  // Menutup konteks lalu browser dan mengosongkan referensinya.
  async closeBrowser() {
    if (this.context) {  // ada konteks terbuka
      await this.context.close()  // tutup konteks (menghapus cookie dan tab di memorinya)
      this.context = null  // kosongkan referensi supaya tidak ditutup dua kali
    }
    if (this.browser) {  // ada browser terbuka
      await this.browser.close()  // tutup proses browser
      this.browser = null  // kosongkan referensi
    }
  }

  // (Penjelasan tambahan.) Membuka satu halaman baru, menjalankan `fn(page)`, lalu menutup halaman. `owned` benar bila tidak ada konteks bersama sehingga browser dan konteks dibuat sendiri dan ditutup sendiri di `finally`. Blok `try { ... } catch {}` kosong sengaja menelan galat penutupan agar tidak menimpa hasil atau galat utama.
  /**
   * Jalankan satu tugas halaman dengan isolasi context per permintaan (BS-P2-06):
   * bila caller tidak memanggil initBrowser() secara eksplisit, browser & context dibuat khusus
   * untuk panggilan ini dan selalu ditutup di finally agar tidak bocor atau bentrok antar-permintaan.
   */
  private async withPage<T>(fn: (page: any) => Promise<T>): Promise<T> {
    const owned = !this.context  // `owned` benar bila belum ada konteks bersama: browser sementara harus dibuat dan ditutup di sini
    const browser = owned ? await this.launchBrowser(true) : null  // bila `owned`, luncurkan browser headless baru; kalau tidak, tidak perlu
    const context = owned ? await browser.newContext(linkedinContextOptions()) : this.context  // konteks: baru bila `owned`, kalau tidak pakai konteks bersama (yang membawa cookie login)
    let page: any = null  // halaman (tab) belum dibuka
    try {  // try/finally: halaman dan browser sementara PASTI ditutup walau `fn` melempar galat
      page = await context.newPage()  // buka tab baru
      return await fn(page)  // jalankan fungsi pemanggil pada tab itu dan kembalikan hasilnya
    } finally {  // blok pembersihan, selalu jalan
      if (page) {  // ada tab terbuka
        try {
          await page.close()  // tutup tab
        } catch {}  // galat saat menutup diabaikan agar tidak menimpa galat utama
      }
      if (owned) {  // hanya bila browser dibuat di fungsi ini
        try {
          await context.close()  // tutup konteks sementara
        } catch {}
        try {  // lalu tutup browser sementara
          await browser.close()
        } catch {}
      }
    }
  }

  // Mencari lowongan: buka halaman pencarian LinkedIn (`/jobs/search`) dengan `keywords`, `location`, dan filter 24 jam terakhir (`f_TPR=r86400`), tunggu kartu `[data-job-id]`, ambil paling banyak 25 kartu, lalu ubah ke `JobPosting`.
  // Galat (mis. kartu tidak muncul dalam 10 detik karena belum login atau halaman berubah) ditangkap dan dikembalikan sebagai `success: false`. Tipe parameter ditulis sebaris (`{ keywords?: string; ... }`) alih-alih `SearchParams`; bentuknya cocok dengan sebagian `SearchParams`.
  async searchJobs(params: {
    keywords?: string  // kata kunci jabatan
    location?: string  // lokasi
    company?: string  // tidak dipakai LinkedIn (hanya agar bentuk parameter sama dengan klien lain)
    page?: number  // tidak dipakai (LinkedIn dibatasi 25 kartu pertama)
    limit?: number  // tidak dipakai
  }): Promise<MCPResponse> {
    try {  // galat apa pun di bawah (halaman tak muncul, belum login) ditangkap di `catch` dan jadi `success: false`
      const jobs = await this.withPage(async (page) => {  // buka halaman lewat `withPage`; hasilnya larik kartu mentah
        const { keywords = '', location = '' } = params  // ambil kata kunci dan lokasi, bawaan teks kosong

        // Build search URL
        const searchUrl = new URL(`${this.baseUrl}/jobs/search`)  // URL pencarian: https://www.linkedin.com/jobs/search
        if (keywords) searchUrl.searchParams.set('keywords', keywords)  // parameter `keywords` bila ada, contoh `?keywords=qa+engineer`
        if (location) searchUrl.searchParams.set('location', location)  // parameter `location` bila ada
        searchUrl.searchParams.set('f_TPR', 'r86400') // Past 24 hours

        await page.goto(searchUrl.toString(), { waitUntil: 'networkidle' })  // buka halaman; `networkidle` = tunggu sampai tidak ada lalu lintas jaringan lagi (halaman selesai memuat)

        // Wait for job listings
        await page.waitForSelector('[data-job-id]', { timeout: 10000 })  // tunggu maksimal 10 detik sampai kartu lowongan muncul; bila tidak, lempar galat (biasanya belum login)

        // Extract job data
        // `page.evaluate` menjalankan fungsi ini DI DALAM halaman (konteks browser, bukan Node.js): membaca kartu lowongan dengan selektor CSS. Hasilnya (objek biasa) dikirim kembali ke Node.js. Selektor mengikuti struktur halaman LinkedIn saat ini dan dapat patah bila LinkedIn mengubah tampilannya.
        return await page.evaluate(() => {  // jalankan fungsi di dalam halaman; hasil objek biasa kembali ke Node.js
          const jobCards = document.querySelectorAll('[data-job-id]')  // semua kartu lowongan di halaman (atribut `data-job-id`)
          return Array.from(jobCards).slice(0, 25).map((card: any) => {  // ubah ke array, ambil 25 pertama, lalu petakan tiap kartu jadi objek
            const jobId = card.getAttribute('data-job-id') || ''  // id lowongan dari atribut kartu
            const titleEl = card.querySelector('.job-card-list__title')  // elemen judul (selektor CSS)
            const companyEl = card.querySelector('.job-card-container__company-name')  // elemen nama perusahaan
            const locationEl = card.querySelector('.job-card-container__metadata-item')  // elemen lokasi

            return {  // objek mentah satu kartu
              id: jobId,  // id lowongan
              title: titleEl?.textContent?.trim() || '',  // judul; `?.` aman bila elemen tidak ada, `|| ''` bawaan kosong
              company: companyEl?.textContent?.trim() || '',  // perusahaan
              location: locationEl?.textContent?.trim() || '',  // lokasi
              url: `https://www.linkedin.com/jobs/view/${jobId}`,  // URL halaman lowongan dibentuk dari id
            }
          })
        })
      })

      // Menyaring kartu yang punya id dan judul, lalu memetakannya ke `JobPosting`. Tipe kerja 'remote' bila teks lokasi memuat kata remote; selain itu nilai bawaan 'on-site' dengan flag `work_type_known` salah (kartu pencarian tidak menyebut tipe kerja lain).
      const jobPostings: JobPosting[] = jobs
        .filter((j: any) => j.id && j.title)  // buang kartu tanpa id atau judul
        .map((j: any) => ({  // petakan tiap kartu ke bentuk `JobPosting`
          id: j.id,  // id
          title: j.title,  // judul
          company: j.company || 'Unknown',  // bila perusahaan kosong, tulis "Unknown"
          location: j.location || 'Remote',  // bila lokasi kosong, tulis "Remote"
          description: '',  // kartu pencarian tidak memuat deskripsi
          url: j.url,  // URL lowongan
          work_type: j.location?.toLowerCase().includes('remote') ? 'remote' : 'on-site',  // remote bila teks lokasi memuat kata remote, selain itu bawaan on-site
          // 'on-site' di sini hanya bawaan: kartu pencarian LinkedIn tidak menyebut tipe kerja selain remote.
          work_type_known: !!j.location?.toLowerCase().includes('remote'),  // flag "diketahui" hanya benar bila terbaca remote (`!!` mengubah nilai jadi boolean)
          platform: 'linkedin',  // penanda asal lowongan
          raw_data: j,  // simpan data mentah kartu untuk debug
        }))

      return {  // jawaban sukses
        success: true,  // tanda berhasil
        data: { jobs: jobPostings, total: jobPostings.length },  // daftar lowongan dan jumlahnya
      }
    } catch (error: any) {  // galat apa pun menjadi jawaban gagal, bukan lemparan galat ke pemanggil
      return { success: false, error: error.message }  // `success: false` beserta pesan galat
    }
  }

  // Membaca detail satu lowongan: buka `/jobs/view/<id>`, tunggu kartu atas, lalu ambil judul, perusahaan, lokasi, dan deskripsi lewat selektor CSS. Hasilnya dikembalikan apa adanya (bukan `JobPosting`). Galat dikembalikan sebagai `success: false`.
  async getJobDetails(jobId: string): Promise<MCPResponse> {
    try {  // galat (halaman tak muncul dst.) ditangkap di `catch`
      const details = await this.withPage(async (page) => {  // buka tab lewat `withPage` dan baca detail
        await page.goto(`${this.baseUrl}/jobs/view/${jobId}`, {  // buka halaman detail `/jobs/view/<id>`
          waitUntil: 'networkidle',  // tunggu jaringan tenang
        })

        await page.waitForSelector('.jobs-unified-top-card', { timeout: 10000 })  // tunggu kartu atas halaman, maksimal 10 detik

        // Fungsi ini juga berjalan di dalam halaman (konteks browser): membaca teks elemen detail lowongan; `?.` = baca hanya bila elemennya ada.
        return await page.evaluate(() => {  // jalankan fungsi di dalam halaman (konteks browser)
          const title = document.querySelector('.jobs-unified-top-card__job-title')?.textContent?.trim()  // judul lowongan
          const company = document.querySelector('.jobs-unified-top-card__company-name')?.textContent?.trim()  // nama perusahaan
          const location = document.querySelector('.jobs-unified-top-card__bullet')?.textContent?.trim()  // lokasi
          const description = document.querySelector('.jobs-description__container')?.textContent?.trim()  // deskripsi lengkap

          return { title, company, location, description }  // kembalikan empat teks itu (bisa undefined bila elemen tidak ada)
        })
      })

      return {  // jawaban sukses
        success: true,  // tanda berhasil
        data: details,  // detail apa adanya (tidak dinormalisasi ke `JobPosting`)
      }
    } catch (error: any) {  // galat menjadi jawaban gagal
      return { success: false, error: error.message }  // `success: false` beserta pesan galat
    }
  }
}
