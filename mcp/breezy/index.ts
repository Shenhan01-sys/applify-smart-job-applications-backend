// KONSEP MCP singkat: server MCP (mcp/server.ts) memajang tool yang bisa dipanggil klien MCP (agen AI atau worker). File
// ini adalah adapter satu portal di balik tool itu: ia yang melakukan fetch ke API portal, menormalkan jawabannya ke
// `JobPosting`, dan mengembalikan `MCPResponse` (success/data/error). Penjelasan konsep lengkap ada di
// mcp/shared/types.ts. Khusus Breezy HR: sumbernya `GET https://<slug>.breezy.hr/json` (daftar lowongan satu perusahaan,
// tanpa API key) dan halaman HTML tiap lowongan untuk deskripsi.
/*
 * KLIEN BREEZY HR (mcp/breezy/index.ts)
 *
 * PERAN FILE
 * Mengambil lowongan dari feed JSON publik Breezy HR (`https://<slug>.breezy.hr/json`, tanpa API key), menyaring menurut judul dan lokasi, lalu mengunduh halaman HTML lowongan hanya untuk kandidat teratas guna mengambil deskripsi
 * (dengan Cheerio, pustaka pengurai HTML mirip jQuery). Hasil dinormalkan ke `JobPosting` (mcp/shared/types.ts). Jenis sumber 'ats'; pola dua tahap yang sama dengan Greenhouse.
 *
 * POSISI DI ALUR APPLIFY
 * - Didaftarkan di services/mcp-registry.ts; dipanggil oleh services/job-aggregation.service.ts untuk tiap papan, dan oleh mcp/server.ts.
 * - Memanggil: `getOrFetchBoardPayload` (cache, mcp/shared/board-cache.ts), `this.fetch` (kelas dasar), `fetch` global untuk halaman HTML, dan fungsi bantu mcp/shared/utils.ts.
 * - Hasil: `JobPosting` yang disimpan ke tabel `jobs`; `apply_url` = `<url lowongan>/apply` yang diisi worker (formulir satu halaman tanpa login menurut komentar kode).
 *
 * ANALOGI LARAVEL
 * Seperti layanan yang memanggil `Http::get()` untuk daftar, lalu memakai `Symfony\DomCrawler` (di sini Cheerio) untuk menyedot teks dari halaman HTML tiap lowongan.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * - "Mengapa slug dan URL divalidasi ketat?" Slug menjadi nama host (`<slug>.breezy.hr`); tanpa validasi, nilai seperti `evil.com/x` bisa membuat server meminta host lain (SSRF, Server-Side Request Forgery).
 *   `SLUG_RE` hanya mengizinkan satu label DNS, dan `breezyJobUrl` hanya menerima https, host tepat `<slug>.breezy.hr`, tanpa kredensial dan port, serta jalur berawalan `/p/`.
 * - "Kenapa pengalihan (redirect) tidak diikuti saat mengunduh halaman?" Menurut komentar kode, lowongan yang sudah tutup dialihkan ke beranda papan; mengikutinya akan mengambil deskripsi yang salah.
 * - "Mengapa lowongan '[DO NOT APPLY]' dibuang?" Papan nyata (kredivo-group, 3 Des 2026) memuat lowongan percobaan milik perusahaan yang tidak boleh dilamar.
 */
import { load } from 'cheerio'  // Cheerio: pustaka pengurai HTML dengan selektor CSS seperti jQuery; `load(html)` mengembalikan fungsi `$`
import { BROWSER_LIKE_USER_AGENT, BaseMCPClient, JobPosting, MCPResponse, SearchParams } from '../shared/types.js'  // `BROWSER_LIKE_USER_AGENT`: UA mirip Chrome; `BaseMCPClient` kelas dasar; sisanya tipe bersama (mcp/shared/types.ts)
import { getOrFetchBoardPayload } from '../shared/board-cache.js'  // cache 5 menit per papan (mcp/shared/board-cache.ts)
import {
  compareKeywordScore,  // `compareKeywordScore`: pembanding urutan skor
  experienceFields,  // `experienceFields`: tebak tingkat pengalaman
  htmlToText,  // `htmlToText`: ubah HTML jadi teks polos
  keywordScore,  // `keywordScore`: skor kecocokan kata kunci
  mapWithConcurrency,  // `mapWithConcurrency`: jalankan tugas async dengan batas jumlah bersamaan
  matchesKeywords,  // `matchesKeywords`: saring judul+deskripsi
  matchesTitleKeywords,  // `matchesTitleKeywords`: saring hanya judul
  partitionByLocation,  // `partitionByLocation`: pisah lolos dan dibuang menurut lokasi
  normalizeJobType,  // `normalizeJobType`: standarkan jenis kerja
  workTypeFields,  // `workTypeFields`: tebak tipe kerja
} from '../shared/utils.js'

/**
 * Breezy HR (publik, tanpa API key).
 *   GET https://{slug}.breezy.hr/json
 *   -> [ { id, friendly_id, name, url, published_date, type{id,name}, location{name,country{name},is_remote,remote_details{value}},
 *          locations[...], department, salary, company{name} } ]   (tanpa deskripsi)
 *   GET {url}   -> halaman HTML lowongan; deskripsi ada di `div.description`, dan sebagian halaman juga memuat ld+json JobPosting.
 * Formulir lamaran: {url}/apply, satu halaman, tanpa login (diperiksa 3 Des 2026). Formulirnya memuat isian jebakan `hp_7f2b`
 * di dalam pembungkus aria-hidden; penjaganya extension/tests/breezyHoneypot.test.ts.
 *
 * Dua tahap seperti Greenhouse: daftar disaring menurut judul dan lokasi, deskripsi hanya diunduh untuk kandidat teratas.
 */

// Konstanta pembatas: batas waktu unduhan daftar (15 detik) dan detail (10 detik), jumlah maksimum lowongan per papan yang deskripsinya diunduh (10), dan jumlah unduhan detail bersamaan (5). Garis bawah pada angka hanya pemisah ribuan.
export const BREEZY_LIST_TIMEOUT_MS = 15_000  // batas waktu membaca daftar: 15 detik
export const BREEZY_DETAIL_TIMEOUT_MS = 10_000  // batas waktu membaca halaman lowongan: 10 detik
export const BREEZY_DETAILS_PER_BOARD = 10  // deskripsi diunduh hanya untuk 10 kandidat teratas per papan
const DETAIL_CONCURRENCY = 5  // maksimal 5 unduhan deskripsi berjalan bersamaan

// Regex satu label DNS: diawali dan diakhiri huruf atau angka, di tengah boleh tanda hubung, panjang total sampai 63 karakter. `^` dan `$` = awal dan akhir teks; flag `i` = abaikan besar-kecil huruf.
/** Slug menjadi nama host, jadi hanya satu label DNS yang boleh lewat (mencegah permintaan ke host lain). */
const SLUG_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i

// Memeriksa dan merapikan URL lowongan dari feed. Nilai kembali: URL bersih tanpa garis miring di akhir, atau `null` bila tidak memenuhi aturan (slug tidak sah, bukan teks, bukan URL sah, protokol bukan https, host bukan `<slug>.breezy.hr`, ada user/password/port, atau jalur tidak berawalan `/p/`).
// `try/catch` menangkap galat `new URL(...)` untuk teks yang bukan URL.
/** URL lowongan dari feed hanya diikuti bila https dan tepat di host papan itu sendiri. */
export function breezyJobUrl(slug: string, raw: unknown): string | null {
  if (!SLUG_RE.test(slug) || typeof raw !== 'string') return null  // slug tak sah atau URL bukan teks: tolak
  try {  // `new URL` bisa melempar galat; ditangkap di `catch`
    const u = new URL(raw)  // pecah URL jadi bagian-bagian
    if (u.protocol !== 'https:' || u.hostname !== `${slug.toLowerCase()}.breezy.hr` || u.username || u.password || u.port) return null  // tolak bila bukan https, host bukan tepat `<slug>.breezy.hr`, atau memuat user, password, atau port
    if (!u.pathname.startsWith('/p/')) return null  // path lowongan Breezy selalu diawali `/p/`
    return `${u.origin}${u.pathname.replace(/\/+$/, '')}`  // kembalikan URL bersih tanpa garis miring akhir
  } catch {
    return null  // URL rusak: null
  }
}

// Daftar lokasi satu lowongan: pakai array `locations` bila ada isinya; selain itu bungkus `location` tunggal dalam array; selain itu array kosong.
const locationList = (job: any): any[] => (Array.isArray(job?.locations) && job.locations.length ? job.locations : job?.location ? [job.location] : [])

// (Penjelasan tambahan.) Menyusun teks lokasi dari nama lokasi, nama negara, lalu penanda 'Remote' atau 'Hybrid' (dari `breezyWorkHint`), tanpa duplikat. Fungsi dalam `add` (closure) menambah teks hanya bila tidak kosong dan belum ada. Kosong -> 'Unknown'.
/** Teks lokasi: nama tiap lokasi, nama negaranya ("Jakarta, ID" tidak memuat kata Indonesia), lalu penanda Remote/Hybrid. */
export function breezyLocationText(job: any): string {
  const parts: string[] = []  // potongan teks lokasi
  const add = (s: unknown) => {  // fungsi kecil: tambahkan teks bila berupa string tak kosong dan belum ada
    if (typeof s === 'string' && s.trim() && !parts.includes(s.trim())) parts.push(s.trim())  // tambah teks yang sudah dirapikan
  }
  const list = locationList(job)  // daftar lokasi lowongan
  for (const l of list) {  // proses tiap lokasi
    add(l?.name)  // nama lokasi (mis. "Jakarta")
    add(l?.country?.name)  // nama negara (mis. "Indonesia")
  }
  const mode = breezyWorkHint(job)  // petunjuk tipe kerja: remote, hybrid, atau kosong
  if (mode === 'remote') add('Remote')  // tambahkan penanda "Remote"
  if (mode === 'hybrid') add('Hybrid')  // tambahkan penanda "Hybrid"
  return parts.join(', ') || 'Unknown'  // gabungkan dengan koma; bila kosong "Unknown"
}

// Petunjuk tipe kerja dari data lokasi: 'hybrid' bila ada lokasi dengan `remote_details.value === 'hybrid'`; 'remote' bila ada lokasi `is_remote === true`; selain itu string kosong (tidak diketahui). Tipe kembalian berupa gabungan literal (hanya tiga nilai itu yang sah).
export function breezyWorkHint(job: any): 'remote' | 'hybrid' | '' {
  const list = locationList(job)  // daftar lokasi lowongan
  if (list.some((l) => l?.remote_details?.value === 'hybrid')) return 'hybrid'  // ada lokasi bertanda hybrid: 'hybrid'
  return list.some((l) => l?.is_remote === true) ? 'remote' : ''  // ada lokasi remote: 'remote'; selain itu string kosong (tidak diketahui)
}

// (Penjelasan tambahan.) `load(html)` dari Cheerio mengurai HTML menjadi objek `$` yang dipakai seperti selektor CSS. Prioritas: isi `div.description` pertama; bila kosong, cari blok JSON-LD (`script` bertipe application/ld+json) berjenis JobPosting dan ambil `description`-nya. Tidak ada keduanya -> string kosong.
/** Deskripsi dari halaman lowongan: `div.description`, cadangan ld+json JobPosting. */
export function extractBreezyDescription(html: string): string {
  const $ = load(html)  // urai HTML halaman lowongan menjadi pohon `$` yang bisa diquery
  // Ambil HTML dari elemen `div` berkelas `description` pertama; bila ada isinya, bersihkan dengan `htmlToText`.
  const block = $('div.description').first().html()
  if (block && block.trim()) return htmlToText(block)  // bila ada isi `div.description`, bersihkan jadi teks lalu kembalikan
  // Cadangan: periksa tiap blok JSON-LD. Karakter kontrol (kode 0 sampai 31) diganti spasi sebelum `JSON.parse` karena membuat JSON tidak sah; blok rusak dilewati oleh `catch`.
  for (const el of $('script[type="application/ld+json"]').toArray()) {  // cadangan: periksa tiap blok JSON-LD (data terstruktur schema.org di dalam `<script>`)
    try {  // blok rusak ditangkap di `catch`
      const data = JSON.parse($(el).text().replace(/[\u0000-\u001f]+/g, ' '))  // ubah isi blok jadi objek; karakter kontrol diganti spasi supaya JSON sah
      if (data?.['@type'] === 'JobPosting' && typeof data.description === 'string') return htmlToText(data.description)  // bila tipenya JobPosting dan punya deskripsi teks, kembalikan hasil bersihnya
    } catch {
      // blok ld+json rusak: coba blok berikutnya
      // blok ld+json rusak: coba blok berikutnya
    }
  }  // akhir loop blok
  return ''  // tidak ada deskripsi: teks kosong
}

// Mengubah satu lowongan feed menjadi `JobPosting`. `description` bernilai bawaan '' (parameter berbawaan: dipakai bila pemanggil tidak mengisinya). `null` bila bukan objek, tanpa `name`/`id`, atau URL lowongan tidak lolos `breezyJobUrl`.
// Perusahaan diambil dari `company.name`, cadangan slug. Gaji hanya disimpan sebagai teks `salary_range` (tidak dipecah jadi angka).
export function normalizeBreezyJob(job: any, slug: string, description = ''): JobPosting | null {
  if (!job || typeof job !== 'object' || !job.name || !job.id) return null  // bukan objek atau tanpa nama/id: null
  const url = breezyJobUrl(slug, job.url)  // URL lowongan yang divalidasi domain dan path-nya
  if (!url) return null  // URL tak sah: buang lowongan
  const title = String(job.name).trim()  // judul dipangkas
  const company = typeof job.company?.name === 'string' && job.company.name.trim() ? job.company.name.trim() : slug  // nama perusahaan dari data, cadangan slug
  const salary = typeof job.salary === 'string' ? job.salary.trim() : ''  // teks gaji bila berupa string
  // Objek hasil bentuk `JobPosting`. `apply_url` = URL lowongan + `/apply`. Tipe pekerjaan dari `type.id` (seragam) lebih dulu, cadangan `type.name` (bisa berbahasa lain). `...(salary ? { salary_range: salary } : {})` menyalin `salary_range` hanya bila ada gaji (spread objek kosong tidak menambah apa pun).
  return {
    id: String(job.id),  // id lowongan (teks)
    title,  // judul
    company,  // perusahaan
    location: breezyLocationText(job),  // lokasi tersusun
    description,  // deskripsi dari halaman lowongan (kosong bila belum diunduh)
    url,  // URL lowongan
    apply_url: `${url}/apply`,  // URL formulir lamaran: `<URL lowongan>/apply`
    posted_at: job.published_date,  // tanggal terbit dari feed
    ...experienceFields(title, description),  // sebar `experience_level` dan `experience_level_known`
    job_type: normalizeJobType(job.type?.id ?? job.type?.name), // id seragam; name ikut bahasa papan ("A tiempo completo")
    ...workTypeFields(breezyWorkHint(job)),  // sebar tipe kerja dari petunjuk lokasi
    ...(salary ? { salary_range: salary } : {}),  // gaji hanya sebagai teks, ditambahkan bila ada
    platform: 'breezy',  // penanda asal
    board: slug,  // slug papan
    raw_data: { id: job.id, department: job.department || null },  // data mentah ringkas: id dan departemen
  }
}

// Mengubah `published_date` menjadi milidetik untuk pengurutan "terbaru dulu"; tanggal tak terbaca menjadi 0.
const publishedMs = (j: any): number => {
  const t = Date.parse(j?.published_date ?? '')  // `Date.parse` mengembalikan milidetik (NaN bila tak terbaca)
  return Number.isNaN(t) ? 0 : t  // NaN jadi 0 supaya tetap bisa diurutkan
}

// Klien Breezy. Mewarisi `BaseMCPClient`; `kind = 'ats' as const`; `requiresCompany = true`. `baseUrl` berisi pola `{company}` hanya sebagai penanda; URL sebenarnya dibangun dari slug di tiap metode.
export class BreezyMCPClient extends BaseMCPClient {
  name = 'breezy'  // nama pendek sumber
  baseUrl = 'https://{company}.breezy.hr'  // alamat dasar berpola `{company}` (hanya penanda; URL asli dari slug)
  displayName = 'Breezy HR'  // nama tampilan
  kind = 'ats' as const  // 'ats' = API papan karier per perusahaan
  requiresCompany = true  // butuh slug papan

  // (Penjelasan tambahan.) `protected` = hanya bisa dipanggil dari kelas ini dan turunannya (seperti PHP). Memakai `fetch` global karena `this.fetch` di kelas dasar membaca JSON, sedangkan di sini yang dibutuhkan teks HTML. `redirect: 'manual'` = tidak mengikuti pengalihan;
  // tanggapan 3xx membuat `res.ok` salah sehingga dilempar galat `HTTP <kode>`. Header `User-Agent` memakai `BROWSER_LIKE_USER_AGENT`.
  /** Halaman HTML lowongan. Pengalihan tidak diikuti: lowongan tutup dialihkan ke beranda papan. */
  protected async fetchText(url: string): Promise<string> {
    const res = await fetch(url, {  // GET halaman HTML lowongan lewat `fetch` global
      redirect: 'manual',  // jangan ikuti pengalihan (3xx); lowongan tutup dialihkan ke beranda
      signal: AbortSignal.timeout(BREEZY_DETAIL_TIMEOUT_MS),  // batalkan bila lewat 10 detik
      headers: { Accept: 'text/html', 'User-Agent': BROWSER_LIKE_USER_AGENT },  // minta HTML dengan User-Agent mirip browser
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)  // status bukan 2xx (termasuk 3xx karena tidak diikuti): lempar galat
    return res.text()  // kembalikan isi halaman sebagai teks
  }

  // Mengambil feed `/json` papan lewat cache (kunci `breezy:list:<slug>`), menolak jawaban yang bukan array, dan membuang lowongan tanpa nama/id serta yang bertanda "do not apply". `private` = hanya dipakai di kelas ini.
  private async listing(slug: string): Promise<any[]> {
    return getOrFetchBoardPayload<any[]>(`breezy:list:${slug}`, async () => {  // ambil lewat cache dengan kunci `breezy:list:<slug>`
      const data = await this.fetch(`https://${slug}.breezy.hr/json`, { timeoutMs: BREEZY_LIST_TIMEOUT_MS })  // GET `https://<slug>.breezy.hr/json` lewat `this.fetch` (timeout 15 detik); jawaban berupa larik lowongan `[ { id, name, url, locations, ... } ]`
      if (!Array.isArray(data)) throw new Error('jawaban /json bukan daftar lowongan')  // bukan larik: lempar galat
      // Papan nyata memuat lowongan percobaan milik perusahaan ("[DO NOT APPLY] Test Eel", kredivo-group, 3 Des 2026).
      return data.filter((j: any) => j && j.name && j.id && !/\bdo not apply\b/i.test(j.name))  // buang lowongan tanpa nama/id dan yang bertanda "do not apply" (lowongan percobaan)
    })
  }

  // Deskripsi satu lowongan: bila URL tidak lolos validasi kembalikan ''; selain itu unduh halaman, ekstrak deskripsi, dan cache per lowongan (`breezy:job:<slug>:<id>`).
  private async description(slug: string, job: any): Promise<string> {
    const url = breezyJobUrl(slug, job.url)  // URL lowongan yang divalidasi
    if (!url) return ''  // URL tak sah: deskripsi kosong
    return getOrFetchBoardPayload<string>(`breezy:job:${slug}:${job.id}`, async () => extractBreezyDescription(await this.fetchText(url)))  // ambil dari cache per lowongan (`breezy:job:<slug>:<id>`), isi dengan unduhan halaman lalu `extractBreezyDescription`
  }

  // Mencari lowongan satu papan dalam dua tahap: (1) daftar disaring judul dan lokasi; (2) deskripsi diunduh untuk kandidat teratas lalu disaring ulang dengan `matchesKeywords`. Slug divalidasi `SLUG_RE` dan dijadikan huruf kecil. Galat ditangkap dan dikembalikan sebagai `success: false`.
  // STATUS REQ-059: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (mcp/__tests__/breezy-discovery.test.ts) | E2E BELUM
  async searchJobs(params: SearchParams): Promise<MCPResponse> {
    const { company, keywords, keywordMode, location } = params  // ambil parameter pencarian lewat destructuring
    if (!company) return { success: false, error: 'breezy: parameter company (slug papan) wajib diisi' }  // tanpa slug: gagal
    if (!SLUG_RE.test(company)) return { success: false, error: 'breezy: slug papan tidak sah' }  // slug bukan label DNS sah: gagal
    const slug = company.toLowerCase()  // slug huruf kecil
    try {  // galat jaringan ditangkap di `catch`
      // Ambil daftar ringan papan (dari cache bila masih segar).
      const listing = await this.listing(slug)
      // Prasaring judul dengan aturan kata kunci yang dipilih `keywordMode`.
      const titleMatched = listing.filter((j) => matchesTitleKeywords(j.name, keywords, keywordMode))  // prasaring judul
      // Penyaringan lokasi: `kept` lolos, `dropped` jumlah yang dibuang, `samples` contoh lokasi yang dibuang. Fungsi panah `(j) => breezyLocationText(j)` mengambil teks lokasi tiap lowongan.
      // STATUS UAT-022: SELESAI | unit+integrasi LOLOS (mcp/__tests__/search-relevance-g6.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru: "QA intern" Dealls 5 dari 5 kartu QA; "QA Engineer" Remote Greenhouse 0 hasil dengan petunjuk lokasi, bukti vault 51) | BEKU: jangan ubah
      // Lowongan yang cocok kata kunci tetapi dibuang lokasi dihitung dan dilaporkan (data.droppedByLocation) untuk petunjuk pencarian.
      const byLocation = partitionByLocation(titleMatched, (j) => breezyLocationText(j), location)  // saring lokasi lowongan
      // Urutkan kandidat menurut skor judul (`compareKeywordScore`) lalu yang terbaru dulu (operator `||` jatuh ke pembanding kedua bila yang pertama 0), ambil `BREEZY_DETAILS_PER_BOARD` teratas, kembalikan hanya lowongannya (`c.j`).
      const candidates = byLocation.kept
        .map((j) => ({ j, k: keywordScore({ title: j.name }, keywords) }))  // beri skor judul tiap kandidat
        .sort((a, b) => compareKeywordScore(a.k, b.k) || publishedMs(b.j) - publishedMs(a.j))  // urutkan menurut skor, lalu yang terbaru dulu
        .slice(0, BREEZY_DETAILS_PER_BOARD)  // ambil 10 teratas
        .map((c) => c.j)  // ambil objek lowongannya saja

      // Tahap 2: unduh deskripsi kandidat (paling banyak `DETAIL_CONCURRENCY` bersamaan), normalisasi, lalu saring ulang dengan `matchesKeywords`. `.catch(() => '')` menelan galat unduhan dan memakai deskripsi kosong.
      // Gagal mengunduh satu deskripsi tidak membuang lowongannya.
      const jobs = (
        await mapWithConcurrency(candidates, DETAIL_CONCURRENCY, async (j) =>  // unduh deskripsi kandidat (maks. 5 bersamaan)
          normalizeBreezyJob(j, slug, await this.description(slug, j).catch(() => '')),  // normalkan; galat unduh deskripsi menjadi teks kosong sehingga lowongan tidak dibuang
        )
      ).filter((j: JobPosting | null): j is JobPosting => !!j && matchesKeywords(j, keywords, keywordMode))  // saring ulang dengan deskripsi; type guard membuang null
      // Jawaban sukses: hasil, jumlahnya, jumlah lowongan di papan, dan statistik lowongan yang dibuang karena lokasi (untuk petunjuk pencarian di antarmuka).
      return { success: true, data: { jobs, total: jobs.length, totalOnBoard: listing.length, droppedByLocation: byLocation.dropped, droppedLocationSamples: byLocation.samples } }
    } catch (error: any) {  // galat apa pun ditangkap
      return { success: false, error: `breezy(${slug}): ${error.message}` }  // jawaban gagal dengan slug papan
    }
  }

  // Mengambil satu lowongan berdasarkan id dari daftar papan (bukan endpoint terpisah), lalu mengunduh deskripsinya. Berbeda dengan pencarian, galat unduhan deskripsi di sini membuat jawaban `success: false`.
  async getJobDetails(jobId: string, company?: string): Promise<MCPResponse> {
    if (!company || !SLUG_RE.test(company)) return { success: false, error: 'breezy: company (slug papan) wajib untuk detail' }  // butuh slug sah
    const slug = company.toLowerCase()  // slug huruf kecil
    try {  // galat ditangkap di `catch`
      const job = (await this.listing(slug)).find((j) => String(j.id) === jobId)  // cari lowongan dengan id sama di daftar papan
      if (!job) return { success: false, error: `breezy(${slug}): lowongan ${jobId} tidak ada di papan` }  // tidak ketemu: gagal
      return { success: true, data: normalizeBreezyJob(job, slug, await this.description(slug, job)) }  // jawaban sukses; di sini galat unduh deskripsi tidak ditelan (ditangkap di bawah)
    } catch (error: any) {  // galat ditangkap
      return { success: false, error: `breezy(${slug}): ${error.message}` }  // jawaban gagal dengan slug papan
    }
  }
}
