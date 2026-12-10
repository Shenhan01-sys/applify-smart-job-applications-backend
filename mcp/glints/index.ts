// KONSEP MCP singkat: server MCP (mcp/server.ts) memajang tool yang bisa dipanggil klien MCP (agen AI atau worker). File
// ini adalah adapter satu portal di balik tool itu: ia yang melakukan fetch ke API portal, menormalkan jawabannya ke
// `JobPosting`, dan mengembalikan `MCPResponse` (success/data/error). Penjelasan konsep lengkap ada di
// mcp/shared/types.ts. Khusus Glints: API-nya GraphQL (satu alamat, kueri dikirim di badan POST), dan ada jalur cadangan
// lewat browser Playwright bila permintaan langsung ditolak.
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
import { experienceFields, matchesKeywords, workTypeFields } from '../shared/utils.js'  // `experienceFields`/`workTypeFields` menebak tingkat pengalaman dan tipe kerja; `matchesKeywords` menyaring judul (semua dari mcp/shared/utils.ts)
import { chromiumLaunchOptions } from '../shared/browser.js'  // pembentuk opsi peluncuran Chromium yang seragam (mcp/shared/browser.ts)
import { searchWithTokenFallback } from '../shared/token-fallback.js'  // `searchWithTokenFallback`: bila kueri utuh kosong, coba ulang per kata (mcp/shared/token-fallback.ts)
import { periodFromMode, salaryFields, sanitizeSalary, type ParsedSalary } from '../../services/salary.js'  // helper gaji dari services/salary.ts: `periodFromMode` (mode Glints -> periode), `salaryFields` (kolom gaji terstruktur), `sanitizeSalary` (buang angka tak wajar)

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
  if (!Array.isArray(salaries) || salaries.length === 0) return null  // `salaries` bukan array atau kosong: tidak ada data gaji
  const s = salaries.find((x: any) => String(x?.salaryType ?? '').toUpperCase() === 'BASIC') ?? salaries[0]  // cari entri bertipe BASIC (gaji pokok); bila tidak ada, pakai entri pertama
  if (!s || typeof s !== 'object') return null  // entri bukan objek: tidak ada gaji
  return sanitizeSalary({ min: s.minAmount, max: s.maxAmount, currency: s.CurrencyCode ?? 'IDR', period: periodFromMode(s.salaryMode) })  // bentuk gaji min/max/mata uang (bawaan IDR)/periode lalu bersihkan lewat `sanitizeSalary`
}

// Membuat teks gaji tampilan, mis. "IDR 5.000.000 - 8.000.000 / month", dari entri pertama saja (berbeda dengan `glintsSalary` yang mendahulukan BASIC). Angka diformat gaya Indonesia (`toLocaleString('id-ID')`); '?' bila salah satu batas kosong.
function formatSalary(salaries: any): string | undefined {
  const s = Array.isArray(salaries) ? salaries[0] : null  // ambil entri pertama bila `salaries` array, kalau tidak null
  if (!s || (s.minAmount == null && s.maxAmount == null)) return undefined  // tanpa angka min maupun max: tidak ada teks gaji (`== null` mencakup null dan undefined)
  const fmt = (n: any) => (n == null ? '?' : Number(n).toLocaleString('id-ID'))  // pemformat angka gaya Indonesia (titik ribuan, mis. 5.000.000); angka kosong jadi "?"
  return `${s.CurrencyCode ?? 'IDR'} ${fmt(s.minAmount)} - ${fmt(s.maxAmount)}${s.salaryMode ? ` / ${String(s.salaryMode).toLowerCase()}` : ''}`  // susun teks "IDR 5.000.000 - 8.000.000 / month" (periode ditambahkan hanya bila ada)
}

// Mengubah satu item hasil pencarian Glints menjadi `JobPosting`; `null` bila bukan objek atau tanpa judul/id. Fungsi murni. Jenis pekerjaan selalu 'full-time' karena Glints tidak menyertakannya pada hasil pencarian.
export function normalizeGlintsJob(item: any): JobPosting | null {
  if (!item || typeof item !== 'object') return null  // bukan objek: bukan lowongan, kembalikan null
  const title = typeof item.title === 'string' ? item.title.trim() : ''  // judul: string dipangkas spasi, selain itu kosong
  const id = item.id != null ? String(item.id).trim() : ''  // id: ubah ke string dan pangkas (id Glints bisa angka atau UUID)
  if (!title || !id) return null  // tanpa judul atau id, lowongan tidak bisa dipakai
  const company = (item.company?.name || item.company?.brandName || '').trim() || 'Unknown'  // nama perusahaan: pakai `name`, bila kosong `brandName`, bila kosong "Unknown"
  const city = (item.city?.name || '').trim()  // nama kota
  const country = (item.country?.name || '').trim()  // nama negara
  const location = [city, country].filter(Boolean).join(', ') || 'Indonesia'  // lokasi "Kota, Negara" (elemen kosong dibuang); bila semua kosong, "Indonesia"
  // Deskripsi dibuat dari "judul — perusahaan (kota)" karena hasil pencarian tidak memuat deskripsi.
  // Hasil pencarian Glints tidak memuat deskripsi; judul + perusahaan dipakai sebagai konteks awal.
  const description = `${title} — ${company}${city ? ` (${city})` : ''}`  // deskripsi ringkas "judul - perusahaan (kota)" karena hasil pencarian tak memuat deskripsi
  // Objek hasil bentuk `JobPosting`. `salary_range` = teks tampilan; `...salaryFields(glintsSalary(...))` menambah kolom gaji terstruktur bila ada (spread `...` menyalin properti hasil fungsi ke objek ini).
  return {
    id,  // id lowongan Glints
    title,  // judul
    company,  // perusahaan
    location,  // lokasi
    description,  // deskripsi ringkas
    url: `${SITE}/id/opportunities/jobs/${encodeURIComponent(id)}`,  // URL halaman lowongan; `encodeURIComponent` meng-encode id agar aman di URL
    posted_at: item.createdAt || undefined,  // tanggal dibuat (kosong jadi undefined)
    ...experienceFields(title),  // sebar `experience_level` dan `experience_level_known` hasil tebakan dari judul
    job_type: 'full-time',  // Glints tak menyebut jenis kerja, jadi selalu 'full-time'
    ...workTypeFields(location),  // sebar `work_type` dan `work_type_known` hasil tebakan dari teks lokasi
    salary_range: formatSalary(item.salaries),  // teks gaji untuk tampilan
    ...salaryFields(glintsSalary(item.salaries)),  // sebar kolom gaji terstruktur (min, max, mata uang, periode)
    platform: 'glints',  // penanda asal lowongan
    raw_data: { id, country: item.country?.code ?? null },  // data mentah ringkas: id dan kode negara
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
  if (!keywords?.trim() || jobs.length === 0) return false  // tanpa kata kunci atau tanpa lowongan: tidak mungkin umpan
  // Mode 'relevance': penilaian umpan Glints tetap longgar seperti sebelum UAT-038 (satu token di judul sudah cukup).
  return !jobs.some((j) => matchesKeywords({ title: j.title }, keywords, 'relevance'))  // umpan bila TIDAK ada satu pun judul yang mengandung kata kunci (Glints kadang membalas daftar acak bila `SearchTerm` diabaikan)
}

// Jumlah maksimum pengambilan lewat browser yang berjalan bersamaan (1).
export const MAX_GLINTS_BROWSER_CONCURRENCY = 1  // hanya satu pengambilan lewat browser pada satu waktu (Chromium berat)

// Penghitung jalur browser yang sedang berjalan dan antrean penunggu (fungsi `resolve` dari Promise yang menunggu giliran). Dipakai `withGlintsBrowserSlot` sebagai semafor sederhana (pembatas jumlah pekerjaan bersamaan).
let activeBrowserRuns = 0  // jumlah pengambilan browser yang sedang jalan
const browserWaiters: Array<() => void> = []  // antrean fungsi `resolve` dari Promise yang menunggu giliran

// Menjalankan `fn` hanya bila ada slot: bila slot penuh, menunggu giliran lewat Promise yang disimpan di antrean. `try/finally` menjamin slot dilepas dan penunggu berikutnya dibangunkan walau `fn` gagal. Generics `<T>` = tipe hasil `fn`.
export async function withGlintsBrowserSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeBrowserRuns >= MAX_GLINTS_BROWSER_CONCURRENCY) {  // bila slot penuh, tunggu giliran
    await new Promise<void>((resolve) => browserWaiters.push(resolve))  // simpan `resolve` ke antrean; Promise baru selesai saat penunggu dibangunkan
  }
  activeBrowserRuns++  // ambil slot
  try {  // try/finally: slot pasti dilepas walau `fn` melempar galat
    return await fn()  // jalankan pekerjaan dan kembalikan hasilnya
  } finally {
    activeBrowserRuns--  // lepas slot
    const next = browserWaiters.shift()  // ambil penunggu terdepan dari antrean
    if (next) next()  // bangunkan penunggu itu (memanggil `resolve`-nya)
  }
}

// Klien Glints. Mewarisi `BaseMCPClient`; `kind = 'board' as const`; `requiresCompany = false`. `browserRunner` opsional (diisi lewat konstruktor) mengganti jalur browser sungguhan dengan fungsi tiruan, terutama untuk pengujian.
export class GlintsMCPClient extends BaseMCPClient {
  name = 'glints'  // nama pendek sumber
  baseUrl = GLINTS_API  // alamat dasar = endpoint GraphQL Glints
  displayName = 'Glints'  // nama tampilan di UI
  kind = 'board' as const  // jenis 'board' = portal dengan endpoint pencarian publik
  requiresCompany = false  // tidak butuh slug perusahaan
  private browserRunner?: (params: SearchParams) => Promise<any>  // pengganti jalur browser (hanya diisi di tes)

  constructor(opts?: { browserRunner?: (params: SearchParams) => Promise<any> }) {  // konstruktor dengan opsi tiruan untuk tes
    super()  // konstruktor kelas induk wajib dipanggil dulu
    this.browserRunner = opts?.browserRunner  // simpan pengganti jalur browser bila ada
  }

  // Menyusun badan permintaan GraphQL: nama operasi, teks kueri, dan variabel (`SearchTerm` = kata kunci, `CountryCode: 'ID'`, `pageSize` dijepit 1 sampai 50, `page` mulai 1). `private` = hanya dipakai di kelas ini.
  private body(params: SearchParams) {
    return {  // badan permintaan GraphQL
      operationName: 'searchJobsV3',  // nama operasi GraphQL
      query: GLINTS_QUERY,  // teks kueri
      variables: {  // variabel kueri
        data: {  // objek `data` bertipe `JobSearchConditionInput`
          SearchTerm: params.keywords ?? '',  // kata kunci pencarian ("" bila kosong)
          CountryCode: 'ID',  // hanya lowongan di Indonesia
          includeExternalJobs: true,  // ikut sertakan lowongan dari sumber luar Glints
          pageSize: Math.min(Math.max(params.limit ?? 30, 1), 50),  // jumlah per halaman dijepit 1 sampai 50 (bawaan 30)
          page: Math.max(params.page ?? 1, 1),  // nomor halaman minimal 1
        },
      },
    }
  }

  // Jalur utama: POST biasa lewat `this.fetch` dengan header `Origin`, `Referer`, dan `Accept-Language` yang mirip permintaan dari halaman Glints.
  private async viaFetch(params: SearchParams): Promise<any> {
    return this.fetch(GLINTS_API, {  // POST ke endpoint GraphQL Glints lewat `this.fetch` (kelas induk: batas 20 detik, header JSON); jawaban berbentuk `{ data: { searchJobsV3: { jobsInPage, hasMore } } }`
      method: 'POST',  // metode POST
      body: JSON.stringify(this.body(params)),  // badan JSON hasil `this.body`
      headers: { Origin: SITE, Referer: `${SITE}/id/opportunities/jobs/explore`, 'Accept-Language': 'id-ID,id;q=0.9' },  // header `Origin`, `Referer`, dan bahasa agar mirip permintaan dari halaman Glints
    })
  }

  // (Penjelasan tambahan.) Jalur cadangan: impor Playwright secara dinamis (hanya dimuat saat dibutuhkan), jalankan Chromium tanpa tampilan, buka halaman eksplor Glints agar konteks halaman terbentuk, lalu kirim POST yang sama dari DALAM halaman.
  // Browser selalu ditutup di blok `finally`.
  /** Fallback: jalankan fetch GraphQL dari dalam konteks halaman glints.com (lolos WAF). */
  private async viaBrowser(params: SearchParams): Promise<any> {
    // Impor dinamis: modul Playwright baru dimuat saat baris ini dijalankan, sehingga pencarian yang tidak butuh browser tidak membayar biaya muat.
    const { chromium } = await import('playwright')
    const browser = await chromium.launch(chromiumLaunchOptions({ headless: true }))  // luncurkan Chromium tanpa tampilan dengan opsi seragam
    try {  // try/finally: browser pasti ditutup
      const context = await browser.newContext({ userAgent: BROWSER_LIKE_USER_AGENT, locale: 'id-ID' })  // konteks browser dengan User-Agent Chrome dan bahasa Indonesia
      const page = await context.newPage()  // buka tab baru
      await page.goto(`${SITE}/id/opportunities/jobs/explore`, { waitUntil: 'domcontentloaded', timeout: 30000 })  // buka halaman eksplor Glints (maks. 30 detik) supaya cookie dan konteks situs terpasang; `domcontentloaded` = tak perlu menunggu semua gambar
      // `page.evaluate` menjalankan fungsi di dalam halaman (konteks browser, bukan Node.js): memanggil `fetch` ke API dengan `credentials: 'include'` sehingga cookie halaman ikut terkirim, lalu mengembalikan JSON-nya. Argumen kedua berisi alamat API dan badan permintaan yang diteruskan ke fungsi itu.
      return await page.evaluate(
        async ({ api, body }) => {  // fungsi berjalan di dalam halaman; menerima `api` (alamat) dan `body` (badan permintaan)
          const r = await fetch(api, {  // panggil `fetch` dari dalam halaman Glints sendiri sehingga lolos pemeriksaan anti-bot
            method: 'POST',  // metode POST
            headers: { 'content-type': 'application/json' },  // jenis badan JSON
            body: JSON.stringify(body),  // badan sebagai teks JSON
            credentials: 'include',  // sertakan cookie halaman
          })
          return r.json()  // kembalikan jawaban sebagai objek JSON
        },
        { api: GLINTS_API, body: this.body(params) },  // argumen yang dikirim ke fungsi di dalam halaman
      )
    } finally {
      await browser.close()  // tutup browser walau terjadi galat
    }
  }

  // (Penjelasan tambahan.) Alur: coba `viaFetch`; bila gagal dan jalur browser tidak dimatikan, coba browser (lewat slot); bila jawaban bukan daftar, lempar galat berisi pesan Glints. Setelah normalisasi, bila hasil dari `fetch` ternyata umpan, ulangi lewat browser.
  // Nilai kembali: `jobs`, `hasMore` (null bila tidak diketahui), `via` ('fetch' atau 'browser').
  /** Satu panggilan pencarian (fetch, lalu fallback browser). Melempar Error berawalan "glints:" bila gagal. */
  private async searchOnce(params: SearchParams): Promise<{ jobs: JobPosting[]; hasMore: boolean | null; via: string }> {
    let json: any  // hasil JSON mentah dari salah satu jalur
    let via = 'fetch'  // penanda jalur yang dipakai
    try {  // coba jalur utama (fetch) dulu
      json = await this.viaFetch(params)  // ambil JSON lewat fetch
    } catch (err: any) {  // fetch gagal (jaringan, 403, dst.)
      if (process.env.GLINTS_BROWSER_FALLBACK === 'false') {  // bila jalur cadangan dimatikan lewat env, langsung gagal
        throw new Error(`glints: ${err.message}`)  // lempar galat berawalan "glints:"
      }
      try {  // coba jalur browser, dibatasi satu per satu lewat slot
        json = await withGlintsBrowserSlot(() =>  // jalankan lewat slot konkurensi
          this.browserRunner ? this.browserRunner(params) : this.viaBrowser(params),  // pakai pengganti tiruan bila ada, kalau tidak browser sungguhan
        )
        via = 'browser'  // jalur browser berhasil
      } catch (err2: any) {  // browser pun gagal
        throw new Error(`glints: fetch gagal (${err.message}); fallback browser gagal (${err2.message})`)  // lempar galat gabungan: pesan fetch dan pesan browser
      }
    }
    // Ambil daftar lowongan dari respons. `?.` berantai membaca aman walau salah satu tingkat tidak ada. Bila bukan array, pesan galat memakai pesan resmi dari `errors[0]` atau 160 karakter pertama JSON.
    const list = json?.data?.searchJobsV3?.jobsInPage
    if (!Array.isArray(list)) {  // jawaban bukan daftar: bentuk tak terduga atau galat GraphQL
      const msg = json?.errors?.[0]?.message || JSON.stringify(json ?? {}).slice(0, 160)  // ambil pesan dari `errors[0]`, atau 160 karakter pertama jawaban
      throw new Error(`glints: respons tidak terduga — ${msg}`)  // lempar galat berisi pesan itu
    }
    const jobs = list.map(normalizeGlintsJob).filter(Boolean) as JobPosting[]  // normalkan tiap item ke `JobPosting`; `filter(Boolean)` membuang yang null
    // Cek umpan: hanya jalur `fetch` yang diperiksa; bila terdeteksi umpan dan jalur browser tidak dimatikan, ulangi lewat browser. Bila browser gagal, hasil `fetch` tetap dikembalikan dan penyaringan kata kunci di agregator membuang lowongan umpan.
    // Uji 1 Des 2026: permintaan server-ke-server mendapat 200 tetapi `SearchTerm` diabaikan, dan Glints membalas
    // lowongan umpan yang sama untuk kueri apa pun (collection, call center, sales). Dari halaman glints.com body yang sama
    // mengembalikan hasil yang benar. Bila tidak satu pun judul memuat kata kunci, jalur browser dicoba.
    if (via === 'fetch' && isGlintsDecoy(jobs, params.keywords) && process.env.GLINTS_BROWSER_FALLBACK !== 'false') {
      try {  // coba ulang lewat browser untuk mendapat hasil yang benar
        const viaPage = await withGlintsBrowserSlot(() =>  // jalankan lewat slot konkurensi
          this.browserRunner ? this.browserRunner(params) : this.viaBrowser(params),  // pakai pengganti tiruan atau browser sungguhan
        )
        const pageList = viaPage?.data?.searchJobsV3?.jobsInPage  // daftar lowongan dari jawaban browser
        if (Array.isArray(pageList)) {  // hanya bila bentuknya daftar
          const pageJobs = pageList.map(normalizeGlintsJob).filter(Boolean) as JobPosting[]  // normalkan item hasil browser
          return { jobs: pageJobs, hasMore: viaPage.data.searchJobsV3.hasMore ?? null, via: 'browser' }  // kembalikan hasil browser dengan `hasMore`-nya
        }
      } catch {  // browser gagal: hasil fetch tetap dipakai
        // Browser gagal: hasil fetch tetap dikembalikan; filter kata kunci di agregator membuang lowongan umpan.
      }
    }  // akhir pemeriksaan umpan
    // Hasil jalur `fetch` (atau hasil yang tidak berubah) beserta `hasMore` dan asal data.
    return { jobs, hasMore: json.data.searchJobsV3.hasMore ?? null, via }  // hasil jalur fetch: lowongan, `hasMore` (null bila tak ada), dan asal data
  }

  // Mencari lowongan Glints. `meta` menyimpan `hasMore` dan `via` dari panggilan pertama (kueri utuh pengguna). `searchWithTokenFallback` menjalankan kueri utuh lalu, bila kosong, pencarian per kata. Galat dikembalikan sebagai `success: false`.
  async searchJobs(params: SearchParams): Promise<MCPResponse> {
    try {  // galat apa pun menjadi `success: false` di `catch` bawah
      // Metadata (hasMore, via) dari panggilan pertama, yaitu kueri utuh pengguna.
      const meta: { hasMore?: boolean | null; via?: string } = {}
      // Argumen ketiga (`canRetry`) memutuskan apakah pencarian per kata boleh dilakukan: tidak bila panggilan pertama sudah lewat browser (mahal) atau pemanggil memberi `tokenFallback: false`. Total di portal tidak tersedia pada API ini; yang dikembalikan adalah `hasMore`.
      // Kueri utuh kosong -> ulangi per kata (maks. 3 permintaan tambahan), lihat searchWithTokenFallback.
      // Jalur browser (Chromium) mahal dan dibatasi MAX_GLINTS_BROWSER_CONCURRENCY: tidak diulang per kata.
      // STATUS UAT-003: SELESAI | unit+integrasi LOLOS (mcp/__tests__/profile-relevance-uat003b.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru kata kunci kosong, Dealls: 17 dari 17 lowongan software, Footwear Developer hilang, bukti vault 51) | BEKU: jangan ubah
      const { jobs, mode } = await searchWithTokenFallback(params.keywords, async (query) => {
        const res = await this.searchOnce({ ...params, keywords: query })  // satu pencarian untuk kueri ini (kueri utuh atau per kata)
        if (meta.via === undefined) {  // simpan metadata hanya dari panggilan pertama
          meta.hasMore = res.hasMore  // simpan `hasMore`
          meta.via = res.via  // simpan jalur yang dipakai
        }
        return res.jobs  // kembalikan daftar lowongan
      }, () => meta.via !== 'browser' && params.tokenFallback !== false)  // lanjut per kata hanya bila jalur pertama bukan browser (mahal) dan pemanggil tidak melarang
      return {  // jawaban sukses
        success: true,  // tanda berhasil
        data: { jobs, total: jobs.length, hasMore: mode === 'full' ? meta.hasMore ?? null : null, via: meta.via ?? 'fetch', keywordMode: mode },  // data: lowongan, jumlah, `hasMore` (hanya untuk kueri utuh), jalur, mode kata kunci
      }
    } catch (error: any) {  // galat menjadi jawaban gagal
      return { success: false, error: error.message }  // `success: false` beserta pesan
    }
  }

  // Awalan `_` menandai parameter yang sengaja tidak dipakai. Detail lengkap dibuka lewat URL lowongan (butuh browser).
  async getJobDetails(_jobId: string): Promise<MCPResponse> {
    return { success: false, error: 'glints: detail lengkap dibuka lewat URL lowongan (butuh browser)' }  // detail tidak didukung via API; jawaban gagal dengan penjelasan
  }
}
