// KONSEP MCP singkat: server MCP (mcp/server.ts) memajang tool yang bisa dipanggil klien MCP (agen AI atau worker). File
// ini adalah adapter satu portal di balik tool itu: ia yang melakukan fetch ke API portal, menormalkan jawabannya ke
// `JobPosting`, dan mengembalikan `MCPResponse` (success/data/error). Penjelasan konsep lengkap ada di
// mcp/shared/types.ts. Khusus Ashby: sumber API publiknya `GET https://api.ashbyhq.com/posting-api/job-
// board/<slug>?includeCompensation=true` yang mengembalikan `{ jobs: [...] }` (tanpa API key, satu slug = satu
// perusahaan).
/*
 * KLIEN ASHBY (mcp/ashby/index.ts)
 *
 * PERAN FILE
 * Mengambil lowongan dari Job Posting API publik Ashby (satu papan = satu perusahaan, tanpa API key), mengecilkan data mentahnya sebelum disimpan di cache, menyaring menurut lokasi dan kata kunci,
 * lalu menormalkan hasilnya ke `JobPosting` (mcp/shared/types.ts), termasuk gaji terstruktur bila perusahaan mencantumkannya. Jenis sumber 'ats'.
 *
 * POSISI DI ALUR APPLIFY
 * - Didaftarkan di services/mcp-registry.ts (`this.register('ashby', new AshbyMCPClient())`); dipanggil oleh services/job-aggregation.service.ts untuk tiap papan di config/job-boards.json, dan oleh mcp/server.ts.
 * - Memanggil: `getOrFetchBoardPayload` (cache 5 menit, mcp/shared/board-cache.ts), `this.fetch` (kelas dasar, mendukung `timeoutMs`), dan `htmlToText`, `matchesKeywords`, `matchesTitleKeywords`, `partitionByLocation`,
 *   `experienceFields`, `workTypeFields`, `normalizeJobType` dari mcp/shared/utils.ts.
 * - Hasil: `JobPosting` yang disimpan ke tabel `jobs` dan tampil di halaman /jobs. Angka `droppedByLocation` ikut dikembalikan agar antarmuka bisa memberi petunjuk "lowongan cocok tetapi di luar lokasi".
 *
 * ANALOGI LARAVEL
 * Layanan pembungkus `Http::timeout(30)->get(...)` dengan `Cache::remember` di depannya, lalu `collect()->filter()->map()`. `slimAshbyJob` setara langkah `->only([...])` yang membuang kolom besar sebelum menyimpan ke cache.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * - "Kenapa papan disusutkan sebelum di-cache?" Ashby tidak punya endpoint per lowongan: satu permintaan membawa seluruh papan beserta deskripsi (menurut komentar kode, 8,6 sampai 18 MB dan sampai 28 detik pada 3 Des 2026).
 *   Membuang `descriptionHtml` memangkas sekitar separuh ukuran, sehingga memori cache dan waktu proses lebih kecil.
 * - "Mengapa penyaring judul/lokasi dijalankan sebelum normalisasi?" Normalisasi (termasuk pembersihan HTML) mahal; menyaring dulu menghindari kerja pada lowongan yang pasti dibuang. Pola sama dipakai Greenhouse.
 * - "Kenapa papan yang lambat tidak menggagalkan pencarian?" Papan punya batas waktu sendiri (`ASHBY_BOARD_TIMEOUT_MS`) dan galatnya dikembalikan sebagai `success: false` untuk papan itu saja; papan lain tetap dipakai oleh agregator.
 */
import { BaseMCPClient, JobPosting, MCPResponse, SearchParams } from '../shared/types.js'
import { getOrFetchBoardPayload } from '../shared/board-cache.js'  // `getOrFetchBoardPayload`: cache 5 menit per papan (mcp/shared/board-cache.ts)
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
 * Ashby public Job Posting API (terdokumentasi, tanpa API key). Menggantikan
 * endpoint GraphQL internal (non-user-graphql) yang dipakai versi sebelumnya.
 *   GET https://api.ashbyhq.com/posting-api/job-board/{board}?includeCompensation=true
 *   -> { jobs: [ { id, title, location, secondaryLocations[{location}], department,
 *                  isRemote, workplaceType, employmentType, descriptionPlain,
 *                  descriptionHtml, publishedAt, jobUrl, applyUrl } ] }
 *
 * Tidak ada endpoint per lowongan dan tidak ada daftar tanpa deskripsi, jadi satu permintaan selalu membawa seluruh papan
 * beserta deskripsinya: airwallex 8,6 MB, openai 14,5 MB, bjakcareer 18 MB / 15-28 detik (3 Des 2026). Karena itu papan
 * disusutkan sebelum masuk cache (slimAshbyJob: descriptionHtml dibuang, sekitar separuh ukuran), disaring menurut lokasi
 * dan judul sebelum dinormalkan, dan diberi batas waktu sendiri (ASHBY_BOARD_TIMEOUT_MS).
 */

// Konstanta batas waktu unduhan satu papan Ashby (30 detik; `30_000` = 30000, garis bawah hanya pemisah ribuan agar mudah dibaca). Dipakai sebagai opsi `timeoutMs` pada `this.fetch` di bawah.
// STATUS UAT-047: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (mcp/__tests__/ashby-discovery.test.ts) | E2E BELUM
/**
 * Batas waktu unduhan satu papan. Lebih longgar daripada daftar ringan Greenhouse (15 detik) karena papan Ashby membawa semua
 * deskripsi; bjakcareer (18 MB) butuh 15-28 detik dari mesin pengembang. Papan yang melewatinya dilaporkan sebagai galat
 * papan itu saja (hasil papan lain tetap dipakai, lihat aggregateJobs).
 */
export const ASHBY_BOARD_TIMEOUT_MS = 30_000  // batas waktu mengunduh satu papan: 30 detik (papan besar bisa belasan MB)

// Menyusutkan satu lowongan mentah menjadi hanya field yang dibaca `normalizeAshbyJob`. Hasil inilah yang disimpan di cache. Parameter `job` bertipe `any` (bentuk mentah dari Ashby).
// Aturan: `descriptionHtml` dibuang bila `descriptionPlain` ada (disimpan hanya sebagai cadangan); kompensasi hanya menyisakan komponen gaji (`summaryComponents`, atau komponen tingkat pertama dari `compensationTiers`); alamat hanya menyisakan negara.
// Operator `?.` = baca properti bila objeknya ada; `x ? a : b` = ternary (seperti PHP).
/**
 * Susutkan satu lowongan mentah menjadi bidang yang dibaca normalizeAshbyJob. descriptionHtml (55% ukuran papan) dibuang
 * selama descriptionPlain ada; kompensasi hanya menyisakan komponen gaji.
 */
export function slimAshbyJob(job: any): any {
  const plain = typeof job.descriptionPlain === 'string' ? job.descriptionPlain : ''  // deskripsi teks polos bila ada, selain itu kosong
  const comp = job.compensation  // blok kompensasi mentah
  const compensation = Array.isArray(comp?.summaryComponents) && comp.summaryComponents.length  // bila ada `summaryComponents` yang tidak kosong, simpan itu saja
    ? { summaryComponents: comp.summaryComponents }  // bentuk ramping: hanya komponen ringkasan
    : Array.isArray(comp?.compensationTiers?.[0]?.components)  // bila tidak, cek komponen tingkat pertama `compensationTiers`
      ? { compensationTiers: [{ components: comp.compensationTiers[0].components }] }  // bentuk ramping: hanya komponen tingkat pertama
      : undefined  // selain itu tidak ada data gaji
  // Objek ramping hasil: hanya field yang dibutuhkan normalisasi dan penyaringan lokasi. `undefined` berarti field tidak disertakan.
  return {
    id: job.id,  // id lowongan
    title: job.title,  // judul
    department: job.department,  // departemen
    employmentType: job.employmentType,  // jenis pekerjaan
    location: job.location,  // lokasi utama
    secondaryLocations: Array.isArray(job.secondaryLocations) ? job.secondaryLocations.map((s: any) => ({ location: s?.location })) : [],  // lokasi tambahan: hanya field `location` yang disimpan, atau daftar kosong
    address: job.address?.postalAddress?.addressCountry ? { postalAddress: { addressCountry: job.address.postalAddress.addressCountry } } : undefined,  // negara alamat (hanya bila ada) untuk melengkapi teks lokasi
    isRemote: job.isRemote,  // penanda remote
    workplaceType: job.workplaceType,  // tipe tempat kerja (Remote/Hybrid/OnSite)
    publishedAt: job.publishedAt,  // tanggal terbit
    jobUrl: job.jobUrl,  // URL halaman lowongan
    applyUrl: job.applyUrl,  // URL formulir lamaran
    descriptionPlain: plain || undefined,  // deskripsi polos bila ada
    descriptionHtml: plain ? undefined : job.descriptionHtml,  // HTML hanya bila deskripsi polos tak ada (mengurangi ukuran cache)
    compensation,  // kompensasi ramping
  }
}

// (Penjelasan tambahan.) Dipakai untuk penyaringan lokasi dan untuk normalisasi. Alur: kumpulkan lokasi utama dan sekunder yang berupa teks tak kosong; tambahkan negara alamat bila belum tercantum di salah satunya (spread `...array` menyalin elemen ke array baru);
// gabung dengan koma; bila kosong, 'Remote' bila `isRemote` benar, selain itu 'Unknown'.
/** Teks lokasi satu lowongan: lokasi utama, lokasi sekunder, lalu negara alamat bila belum tercantum. */
export function ashbyLocationText(job: any): string {
  const locs = [job.location, ...(Array.isArray(job.secondaryLocations) ? job.secondaryLocations.map((s: any) => s?.location) : [])]  // daftar lokasi: utama lalu semua lokasi sekunder (`?.` aman bila elemen kosong)
    .filter((l: any) => typeof l === 'string' && l.trim())  // buang yang bukan teks atau kosong
  const country = job.address?.postalAddress?.addressCountry  // negara dari alamat pos
  if (country && !locs.some((l: string) => l.includes(country))) locs.push(country)  // tambahkan negara bila belum tersebut di salah satu lokasi
  return locs.join(', ') || (job.isRemote ? 'Remote' : 'Unknown')  // gabungkan dengan koma; bila kosong "Remote" untuk lowongan remote, selain itu "Unknown"
}
// Mengambil gaji terstruktur dari objek kompensasi Ashby. Nilai kembali: objek dengan `salary_min`, `salary_max`, `salary_currency` (semua opsional), atau objek kosong `{}` bila tidak ada data.
// Catatan: periode gaji (bulan/tahun) tidak diambil di sini. Hanya angka positif yang terhingga yang diterima (`Number.isFinite`), dibulatkan dengan `Math.round`; mata uang dijadikan huruf besar dan hanya disimpan bila minimal satu angka ada.
export function extractAshbyCompensation(comp: any): { salary_min?: number; salary_max?: number; salary_currency?: string } {
  if (!comp || typeof comp !== 'object') return {}  // tanpa objek kompensasi: tidak ada gaji
  // Daftar komponen kompensasi: pakai `summaryComponents`; bila tidak ada, pakai komponen tingkat pertama `compensationTiers`; selain itu array kosong. Ternary bersarang dibaca dari atas ke bawah.
  const comps: any[] = Array.isArray(comp.summaryComponents)  // daftar komponen: `summaryComponents`, atau komponen tingkat pertama `compensationTiers`, atau kosong
    ? comp.summaryComponents  // pilihan pertama
    : Array.isArray(comp.compensationTiers?.[0]?.components)  // pilihan kedua
      ? comp.compensationTiers[0].components  // ambil komponen tingkat pertama
      : []  // selain itu larik kosong
  // Pilih komponen yang jenisnya memuat kata "salary" (regex tanpa beda huruf besar-kecil); bila tidak ada, ambil komponen pertama. `??` = pakai nilai kanan hanya bila kiri null/undefined.
  const salaryComp = comps.find((c) => /salary/i.test(String(c?.compensationType ?? ''))) ?? comps[0]  // komponen gaji (jenisnya memuat "salary"), cadangan komponen pertama
  if (!salaryComp) return {}  // tak ada komponen: tidak ada gaji
  const min = Number(salaryComp.minValue)  // batas bawah sebagai angka (NaN bila bukan angka)
  const max = Number(salaryComp.maxValue)  // batas atas sebagai angka
  const currency = typeof salaryComp.currencyCode === 'string' && salaryComp.currencyCode.trim() ? salaryComp.currencyCode.trim().toUpperCase() : undefined  // kode mata uang huruf besar, atau undefined
  const out: { salary_min?: number; salary_max?: number; salary_currency?: string } = {}  // hasil kosong lebih dulu
  if (Number.isFinite(min) && min > 0) out.salary_min = Math.round(min)  // simpan batas bawah hanya bila angka positif terhingga, dibulatkan
  if (Number.isFinite(max) && max > 0) out.salary_max = Math.round(max)  // simpan batas atas dengan syarat sama
  if (currency && (out.salary_min || out.salary_max)) out.salary_currency = currency  // simpan mata uang hanya bila ada angka gaji
  return out  // kembalikan objek gaji
}

// Mengubah satu lowongan (bisa yang sudah disusutkan oleh `slimAshbyJob`) menjadi `JobPosting`; `null` bila bukan objek atau tanpa judul. Fungsi murni. Perhatikan bahwa `searchJobs` memanggilnya tanpa `companyName`, jadi `company` berisi slug papan.
export function normalizeAshbyJob(job: any, board: string, companyName?: string): JobPosting | null {
  if (!job || typeof job !== 'object' || !job.title) return null  // bukan objek atau tanpa judul: null
  const location = ashbyLocationText(job)  // teks lokasi gabungan
  const description = job.descriptionPlain || htmlToText(job.descriptionHtml)  // deskripsi polos bila ada, selain itu dari HTML
  const salary = extractAshbyCompensation(job.compensation)  // gaji terstruktur dari kompensasi
  // Objek hasil bentuk `JobPosting`. `url` dan `apply_url` saling menjadi cadangan. Tipe kerja dibaca dari `workplaceType`; bila kosong tetapi `isRemote === true`, dianggap remote. `...salary` menyalin kolom gaji bila ada. `raw_data` menyimpan id dan departemen.
  return {
    id: String(job.id),  // id lowongan (teks)
    title: String(job.title).trim(),  // judul dipangkas
    company: companyName || board,  // nama perusahaan bila diberikan, selain itu slug papan
    location,  // lokasi
    description,  // deskripsi
    url: job.jobUrl || job.applyUrl,  // URL lowongan, cadangan URL lamaran
    apply_url: job.applyUrl || job.jobUrl,  // URL lamaran, cadangan URL lowongan
    posted_at: job.publishedAt,  // tanggal terbit
    ...experienceFields(job.title, description),  // sebar `experience_level` dan `experience_level_known`
    job_type: normalizeJobType(job.employmentType),  // jenis kerja
    ...workTypeFields(job.workplaceType, job.isRemote === true && !job.workplaceType ? 'remote' : ''),  // sebar tipe kerja; `isRemote` dipakai hanya bila `workplaceType` kosong
    ...salary,  // sebar `salary_min`, `salary_max`, `salary_currency`
    platform: 'ashby',  // penanda asal
    board,  // slug papan
    raw_data: { id: job.id, department: job.department ?? null },  // data mentah ringkas: id dan departemen
  }
}

// Klien Ashby. Mewarisi `BaseMCPClient`; `kind = 'ats' as const`; `requiresCompany = true` (wajib slug papan).
export class AshbyMCPClient extends BaseMCPClient {
  name = 'ashby'  // nama pendek sumber
  baseUrl = 'https://api.ashbyhq.com/posting-api/job-board'  // alamat dasar API Ashby; slug ditambahkan di belakangnya
  displayName = 'Ashby'  // nama tampilan
  kind = 'ats' as const  // 'ats' = API papan karier per perusahaan
  requiresCompany = true  // butuh slug papan

  // Mencari lowongan satu papan. Alur: (1) ambil papan dari cache atau unduh (`ashby:<slug>`), buang lowongan tanpa judul atau yang `isListed === false`, susutkan; (2) bila mode 'title', saring judul lebih dulu; (3) saring lokasi dengan `partitionByLocation`;
  // (4) normalisasi dan saring akhir dengan `matchesKeywords`; (5) kembalikan jumlah dan statistik penyaringan. Galat ditangkap dan dikembalikan sebagai `success: false`.
  // STATUS UAT-047: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (mcp/__tests__/ashby-discovery.test.ts) | E2E BELUM
  async searchJobs(params: SearchParams): Promise<MCPResponse> {
    const { company, keywords, keywordMode, location } = params  // ambil parameter pencarian lewat destructuring
    if (!company) return { success: false, error: 'ashby: parameter company (slug papan) wajib diisi' }  // tanpa slug papan: gagal
    try {  // galat jaringan ditangkap di `catch`
      // Cache menyimpan papan yang sudah disusutkan (slimAshbyJob), bukan respons mentah 8-18 MB.
      const listing = await getOrFetchBoardPayload<any[]>(`ashby:${company}`, async () => {
        const data = await this.fetch(`${this.baseUrl}/${encodeURIComponent(company)}?includeCompensation=true`, { timeoutMs: ASHBY_BOARD_TIMEOUT_MS })  // GET `<baseUrl>/<slug>?includeCompensation=true` lewat `this.fetch` (timeout 30 detik); jawaban `{ jobs: [ { id, title, location, isListed, ... } ] }`
        return (Array.isArray(data?.jobs) ? data.jobs : []).filter((j: any) => j && j.title && j.isListed !== false).map(slimAshbyJob)  // ambil larik `jobs` (kosong bila bentuk salah), buang yang tanpa judul atau `isListed === false`, lalu susutkan sebelum masuk cache
      })
      // Mode kata kunci bawaan 'title' (semua kata jabatan harus ada di judul). Mode 'relevance' lebih longgar (cocok di deskripsi pun lolos). Lihat `matchesKeywords` di utils.ts.
      const mode = keywordMode ?? 'title'  // mode kata kunci; bawaan 'title'
      // Tahap prasaring judul. Pada mode 'relevance' semua lowongan dibiarkan lewat karena deskripsi sudah tersedia dan dinilai nanti.
      // Lokasi dan judul disaring sebelum dinormalkan (seperti tahap 1 Greenhouse). Prasaring judul hanya untuk mode 'title':
      // di mode 'relevance' lowongan yang cocok lewat deskripsi tetap lolos, dan deskripsi Ashby sudah ada di tangan.
      // Hitungan "cocok judul tetapi di luar lokasi" hanya dilaporkan di mode 'title' (di mode 'relevance' kecocokan ditentukan
      // deskripsi, jadi lowongan yang dibuang lokasi belum tentu cocok kata kunci).
      const titleMatched = listing.filter((j) => mode === 'relevance' || matchesTitleKeywords(j.title, keywords, 'title'))  // prasaring judul (hanya mode 'title'; mode 'relevance' meloloskan semua)
      // Penyaringan lokasi: `kept` = yang lolos, `dropped` = jumlah yang dibuang, `samples` = contoh lokasi yang dibuang. `(j) => ashbyLocationText(j)` adalah fungsi panah (arrow function, seperti `fn($j) => ...` di PHP) yang mengambil teks lokasi tiap lowongan.
      // STATUS UAT-022: SELESAI | unit+integrasi LOLOS (mcp/__tests__/search-relevance-g6.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru: "QA intern" Dealls 5 dari 5 kartu QA; "QA Engineer" Remote Greenhouse 0 hasil dengan petunjuk lokasi, bukti vault 51) | BEKU: jangan ubah
      // Lowongan yang cocok kata kunci tetapi dibuang lokasi dihitung dan dilaporkan (data.droppedByLocation) untuk petunjuk pencarian.
      const byLocation = partitionByLocation(titleMatched, (j) => ashbyLocationText(j), location)  // saring lokasi; teks lokasi tiap lowongan dari `ashbyLocationText`
      // Normalisasi lowongan yang lolos lokasi, lalu saring ulang dengan `matchesKeywords` (membuang `null` dan yang tidak cocok kata kunci). Type predicate `j is JobPosting` memberi tahu kompiler bahwa hasilnya pasti `JobPosting`.
      const jobs = byLocation.kept  // lowongan lolos lokasi
        .map((j) => normalizeAshbyJob(j, company))  // normalkan ke `JobPosting`
        // STATUS UAT-038: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (mcp/__tests__/greenhouse-discovery.test.ts) | E2E BELUM
        .filter((j: JobPosting | null): j is JobPosting => !!j && matchesKeywords(j, keywords, mode))  // saring ulang dengan kata kunci; type guard membuang null
      // Statistik "dibuang karena lokasi" hanya dilaporkan di mode 'title'; di mode 'relevance' dilaporkan nol karena lowongan yang dibuang lokasi belum tentu cocok kata kunci (lihat komentar di atas). `as string[]` = penegasan tipe untuk array kosong.
      const reported = mode === 'title' ? byLocation : { dropped: 0, samples: [] as string[] }  // statistik "dibuang lokasi" hanya untuk mode 'title'
      // Jawaban sukses: `jobs` (hasil), `total` (jumlah hasil), `totalOnBoard` (jumlah lowongan terdaftar di papan), `droppedByLocation` dan `droppedLocationSamples` (untuk petunjuk pencarian di antarmuka).
      return { success: true, data: { jobs, total: jobs.length, totalOnBoard: listing.length, droppedByLocation: reported.dropped, droppedLocationSamples: reported.samples } }
    } catch (error: any) {  // galat apa pun ditangkap
      return { success: false, error: `ashby(${company}): ${error.message}` }  // jawaban gagal dengan slug papan
    }
  }

  // Awalan `_` pada `_jobId` menandai parameter yang sengaja tidak dipakai. Ashby tidak punya endpoint per lowongan, jadi selalu mengembalikan `success: false` dengan penjelasan.
  async getJobDetails(_jobId: string): Promise<MCPResponse> {
    return { success: false, error: 'ashby: detail sudah disertakan pada hasil pencarian papan' }  // Ashby tidak punya endpoint per lowongan: selalu gagal dengan penjelasan
  }
}
