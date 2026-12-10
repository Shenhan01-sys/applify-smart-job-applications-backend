/*
 * KLIEN TEAMTAILOR (mcp/teamtailor/index.ts)
 *
 * PERAN FILE
 * Mengambil lowongan dari feed JSON publik Teamtailor (`https://<slug>.teamtailor.com/jobs.json`, format JSON Feed 1.1, tanpa API key), menyaring menurut kata kunci dan lokasi, dan menormalkannya ke `JobPosting` (mcp/shared/types.ts).
 * Satu permintaan sudah memuat deskripsi lengkap tiap lowongan, jadi tidak ada tahap detail. Jenis sumber 'ats': satu papan = satu perusahaan.
 *
 * POSISI DI ALUR APPLIFY
 * - Didaftarkan di services/mcp-registry.ts; dipanggil oleh services/job-aggregation.service.ts untuk tiap papan di config/job-boards.json (2 papan pada berkas saat ini) dan oleh mcp/server.ts.
 * - Memanggil: `getOrFetchBoardPayload` (cache 5 menit, mcp/shared/board-cache.ts), `this.fetch` (kelas dasar), dan fungsi bantu mcp/shared/utils.ts.
 * - Hasil: `JobPosting` dengan `apply_url` = `<url lowongan>/applications/new` (formulir yang dirender server, tanpa login dan tanpa CAPTCHA terlihat menurut komentar kode, diperiksa 3 Des 2026).
 *
 * ANALOGI LARAVEL
 * Layanan pembungkus `Http::get()` dengan `Cache::remember`, lalu `collect()->filter()->map()`; `normalizeTeamtailorJob` setara API Resource yang menyeragamkan bentuk data.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * - "Kenapa domain kustom ditolak?" Slug menjadi nama host (`<slug>.teamtailor.com`). Agar server tidak diarahkan ke host lain (SSRF, Server-Side Request Forgery), hanya URL https tepat di host papan yang diikuti. Papan dengan domain kustom gagal tertutup dan dilaporkan sebagai galat papan itu saja.
 * - "Kenapa nama negara dikonversi dari kode?" Feed hanya memberi kode dua huruf (mis. 'ID'). Teks lokasi 'ID' tidak memuat kata "Indonesia" sehingga filter lokasi gagal; `teamtailorCountryName` mengubahnya lewat `Intl.DisplayNames`.
 */
import { BaseMCPClient, JobPosting, MCPResponse, SearchParams } from '../shared/types.js'
import { getOrFetchBoardPayload } from '../shared/board-cache.js'
import {
  experienceFields,
  htmlToText,
  matchesKeywords,
  matchesTitleKeywords,
  partitionByLocation,
  normalizeJobType,
  workTypeFields,
} from '../shared/utils.js'

/**
 * Teamtailor (publik, tanpa API key). Riset: Applify-Obsidian/NextRoadMap/54 - Riset Portal ATS Terbuka (2026-12-03).md.
 *   GET https://{slug}.teamtailor.com/jobs.json   (JSON Feed 1.1, Content-Type application/feed+json)
 *   -> { title, home_page_url, feed_url, items: [ { id (UUID), title, url, date_published, content_html,
 *        _jobposting: schema.org JobPosting { identifier.value, employmentType, directApply, jobLocationType,
 *        jobLocation[ { address { addressLocality, addressRegion, addressCountry (ISO 3166-1 alpha-2) } } ] } } ] }
 * Satu permintaan sudah memuat deskripsi lengkap tiap lowongan, jadi tidak ada tahap detail seperti Greenhouse.
 * Halaman lowongan: {url} (= https://{slug}.teamtailor.com/jobs/{id}-{judul}); formulirnya di {url}/applications/new,
 * server-rendered, tanpa login dan tanpa CAPTCHA terlihat (diperiksa 3 Des 2026; fixture DOM asli di mcp/__tests__/fixtures/teamtailor).
 * Halaman lowongan sendiri menunjuk alamat itu lewat atribut job-application-url-value pada <main>.
 */

// Konstanta pembatas: batas waktu unduhan feed (25 detik) dan jumlah maksimum lowongan yang dibaca per papan (500). Garis bawah pada angka hanya pemisah ribuan.
export const TEAMTAILOR_FEED_TIMEOUT_MS = 25_000
/** Batas lowongan yang dibaca dari satu papan (papan nyata terbesar yang dicek: 47). */
export const TEAMTAILOR_MAX_ITEMS = 500

// Regex satu label DNS: diawali dan diakhiri huruf atau angka, di tengah boleh tanda hubung, panjang sampai 63 karakter. `^` dan `$` = awal dan akhir teks; flag `i` = abaikan besar-kecil huruf.
/** Slug menjadi nama host, jadi hanya satu label DNS yang boleh lewat (mencegah permintaan ke host lain). */
const SLUG_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i

// (Penjelasan tambahan.) Aturan: slug sah dan `raw` berupa teks; URL harus https, host tepat `<slug>.teamtailor.com`, tanpa user/password/port; jalur harus berbentuk `/jobs/<angka>[-judul]` (regex). Hasil: URL tanpa garis miring di akhir, atau `null`. `try/catch` menangkap teks yang bukan URL.
/**
 * URL lowongan dari feed hanya diikuti bila https, tepat di host papan itu sendiri, dan berbentuk /jobs/{id}[-judul].
 * Papan yang memakai domain kustom tidak lolos (gagal tertutup); `listing` melaporkannya sebagai galat papan.
 */
export function teamtailorJobUrl(slug: string, raw: unknown): string | null {
  if (!SLUG_RE.test(slug) || typeof raw !== 'string') return null
  try {
    const u = new URL(raw)
    if (u.protocol !== 'https:' || u.hostname !== `${slug.toLowerCase()}.teamtailor.com` || u.username || u.password || u.port) return null
    if (!/^\/jobs\/\d+(?:-[^/]*)?\/?$/.test(u.pathname)) return null
    return `${u.origin}${u.pathname.replace(/\/+$/, '')}`
  } catch {
    return null
  }
}

// Menambahkan `/applications/new` pada URL lowongan (garis miring di akhir dibuang dulu).
/** Alamat formulir lamaran: {url lowongan}/applications/new (sama dengan atribut job-application-url-value di halaman lowongan). */
export function teamtailorApplyUrl(jobUrl: string): string {
  return `${jobUrl.replace(/\/+$/, '')}/applications/new`
}

// Cache modul untuk penerjemah nama wilayah: `undefined` = belum dicoba, `null` = tidak tersedia di lingkungan ini, objek = siap dipakai. Dibuat sekali agar tidak membuat objek baru tiap panggilan.
let regionNames: Intl.DisplayNames | null | undefined

// (Penjelasan tambahan.) Hanya kode dua huruf yang diterjemahkan lewat `Intl.DisplayNames` (bahasa Inggris, tipe 'region'); selain itu dikembalikan apa adanya. Bila terjemahan gagal, kode huruf besar dipakai sehingga teks lokasi tetap terbaca.
/** "ID" -> "Indonesia". Kode yang tidak dikenal dikembalikan apa adanya (teks lokasi tetap terbaca). */
export function teamtailorCountryName(code: unknown): string {
  if (typeof code !== 'string' || !code.trim()) return ''
  const c = code.trim()
  if (!/^[A-Za-z]{2}$/.test(c)) return c
  if (regionNames === undefined) {
    try {
      regionNames = new Intl.DisplayNames(['en'], { type: 'region' })
    } catch {
      regionNames = null
    }
  }
  try {
    return regionNames?.of(c.toUpperCase()) ?? c.toUpperCase()
  } catch {
    return c.toUpperCase()
  }
}

// Jumlah tempat maksimum yang ditampilkan pada teks lokasi satu lowongan.
const MAX_PLACES = 6

// Lowongan remote ditandai `jobLocationType` bernilai 'TELECOMMUTE' (istilah schema.org).
const isRemoteJob = (jp: any): boolean => jp?.jobLocationType === 'TELECOMMUTE'

// (Penjelasan tambahan.) `jp` = data schema.org JobPosting. Tiap tempat disusun "kota, wilayah, negara" tanpa duplikat; tempat dipisah " | " (maksimum 6). Untuk lowongan remote ditambahkan "(Remote)" bila teks belum memuat kata remote. Tanpa tempat: 'Remote' atau 'Unknown'.
/**
 * Teks lokasi: "Kota, Wilayah, Negara" per tempat (negara ditulis namanya, karena "ID" tidak memuat kata Indonesia), tempat
 * dipisah " | ", lalu "(Remote)" bila jobLocationType TELECOMMUTE dan teksnya belum memuat kata Remote (kota "Remote" milik SDG).
 * Tempat tanpa data dilewati; tanpa tempat sama sekali: "Remote"
 * untuk lowongan remote, selain itu "Unknown".
 */
export function teamtailorLocationText(jp: any): string {
  const list: any[] = Array.isArray(jp?.jobLocation) ? jp.jobLocation : jp?.jobLocation ? [jp.jobLocation] : []
  const places: string[] = []
  for (const place of list) {
    const a = place?.address ?? {}
    const parts: string[] = []
    for (const s of [a.addressLocality, a.addressRegion, teamtailorCountryName(a.addressCountry)]) {
      if (typeof s === 'string' && s.trim() && !parts.includes(s.trim())) parts.push(s.trim())
    }
    const text = parts.join(', ')
    if (text && !places.includes(text)) places.push(text)
  }
  const shown = places.slice(0, MAX_PLACES).join(' | ')
  if (isRemoteJob(jp)) return !shown ? 'Remote' : /\bremote\b/i.test(shown) ? shown : `${shown} (Remote)`
  return shown || 'Unknown'
}

// Mengubah satu item feed menjadi `JobPosting`; `null` bila bukan objek, tanpa judul, atau URL tidak lolos `teamtailorJobUrl`. `feedTitle = ''` = parameter berbawaan (judul feed dipakai sebagai nama perusahaan cadangan). Fungsi murni.
// STATUS REQ-059: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (mcp/__tests__/teamtailor-manatal-discovery.test.ts) | E2E BELUM
export function normalizeTeamtailorJob(item: any, slug: string, feedTitle = ''): JobPosting | null {
  if (!item || typeof item !== 'object') return null
  const jp = item._jobposting && typeof item._jobposting === 'object' ? item._jobposting : {}
  const title = String(item.title ?? jp.title ?? '').trim()
  const url = teamtailorJobUrl(slug, item.url)
  if (!title || !url) return null
  // Id angka diambil dari URL lowongan (regex menangkap angka setelah `/jobs/`); dipakai bila feed tidak menyertakan pengenal.
  const urlId = /\/jobs\/(\d+)/.exec(url)?.[1] ?? ''
  const rawId = jp.identifier?.value
  // Id lowongan: pakai `identifier.value` dari feed bila berupa teks atau angka, selain itu id dari URL. Bila tetap kosong, lowongan dibuang.
  const id = String(typeof rawId === 'string' || typeof rawId === 'number' ? rawId : urlId).trim() || urlId
  if (!id) return null
  const description = htmlToText(item.content_html ?? jp.description)
  const location = teamtailorLocationText(jp)
  const orgName = typeof jp.hiringOrganization?.name === 'string' ? jp.hiringOrganization.name.trim() : ''
  // Objek hasil bentuk `JobPosting`. Nama perusahaan: `hiringOrganization.name`, lalu judul feed, lalu slug. `raw_data` menyimpan id, UUID feed, dan penanda lamaran langsung.
  return {
    id,
    title,
    company: orgName || feedTitle.trim() || slug,
    location,
    description,
    url,
    apply_url: teamtailorApplyUrl(url),
    posted_at: item.date_published ?? jp.datePosted ?? undefined,
    ...experienceFields(title, description),
    job_type: normalizeJobType(jp.employmentType),
    ...workTypeFields(isRemoteJob(jp) ? 'remote' : '', location),
    platform: 'teamtailor',
    board: slug,
    raw_data: { id, uuid: item.id ?? null, direct_apply: jp.directApply ?? null },
  }
}

// Klien Teamtailor. Mewarisi `BaseMCPClient`; `kind = 'ats' as const`; `requiresCompany = true`. `baseUrl` berisi pola `{company}` hanya sebagai penanda; URL sebenarnya dibangun dari slug.
export class TeamtailorMCPClient extends BaseMCPClient {
  name = 'teamtailor'
  baseUrl = 'https://{company}.teamtailor.com'
  displayName = 'Teamtailor'
  kind = 'ats' as const
  requiresCompany = true

  // (Penjelasan tambahan.) Dibungkus cache (`teamtailor:list:<slug>`). Menolak jawaban yang bukan JSON Feed, membuang item tanpa judul, dan membatasi `TEAMTAILOR_MAX_ITEMS` item pertama.
  /** Feed papan (JSON Feed). Papan yang tidak ada menjawab 404 dan masuk sebagai galat papan itu saja. */
  private async listing(slug: string): Promise<{ title: string; items: any[] }> {
    return getOrFetchBoardPayload<{ title: string; items: any[] }>(`teamtailor:list:${slug}`, async () => {
      const data = await this.fetch(`https://${slug}.teamtailor.com/jobs.json`, { timeoutMs: TEAMTAILOR_FEED_TIMEOUT_MS })
      if (!data || !Array.isArray(data.items)) throw new Error('jawaban jobs.json bukan JSON Feed Teamtailor')
      const items = data.items.filter((i: any) => i && typeof i === 'object' && i.title).slice(0, TEAMTAILOR_MAX_ITEMS)
      // Pengaman domain kustom: bila ada item tetapi tidak satu pun URL-nya berada di `<slug>.teamtailor.com`, papan dilewati dengan galat (gagal tertutup).
      if (items.length > 0 && !items.some((i: any) => teamtailorJobUrl(slug, i.url))) {
        throw new Error(`URL lowongan tidak di ${slug}.teamtailor.com (domain kustom?), papan dilewati`)
      }
      return { title: typeof data.title === 'string' ? data.title : '', items }
    })
  }

  // Mencari lowongan satu papan. Alur: validasi slug (`SLUG_RE`) dan jadikan huruf kecil, ambil feed (cache), saring judul lalu normalisasi dan saring akhir dengan `matchesKeywords`, kemudian saring lokasi dengan `partitionByLocation`. Galat ditangkap dan dikembalikan sebagai `success: false`.
  // STATUS REQ-059: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (mcp/__tests__/teamtailor-manatal-discovery.test.ts) | E2E BELUM
  async searchJobs(params: SearchParams): Promise<MCPResponse> {
    const { company, keywords, keywordMode, location } = params
    if (!company) return { success: false, error: 'teamtailor: parameter company (slug papan) wajib diisi' }
    if (!SLUG_RE.test(company)) return { success: false, error: 'teamtailor: slug papan tidak sah' }
    const slug = company.toLowerCase()
    try {
      const { title: feedTitle, items } = await this.listing(slug)
      // Urutan penyaringan: judul dulu (murah), normalisasi (membersihkan HTML), lalu saring ulang dengan deskripsi. Type predicate `j is JobPosting` membuang `null`.
      const keywordMatched = items
        .filter((i) => matchesTitleKeywords(i.title, keywords, keywordMode))
        .map((i) => normalizeTeamtailorJob(i, slug, feedTitle))
        .filter((j: JobPosting | null): j is JobPosting => !!j && matchesKeywords(j, keywords, keywordMode))
      // Penyaringan lokasi: `kept` lolos, `dropped` jumlah yang dibuang, `samples` contoh lokasi yang dibuang (untuk petunjuk pencarian di antarmuka).
      // STATUS UAT-022: SELESAI | unit+integrasi LOLOS (mcp/__tests__/search-relevance-g6.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru: "QA intern" Dealls 5 dari 5 kartu QA; "QA Engineer" Remote Greenhouse 0 hasil dengan petunjuk lokasi, bukti vault 51) | BEKU: jangan ubah
      // Lowongan yang cocok kata kunci tetapi dibuang lokasi dihitung dan dilaporkan (data.droppedByLocation) untuk petunjuk pencarian.
      const byLocation = partitionByLocation(keywordMatched, (j) => j.location, location)
      const jobs = byLocation.kept
      return { success: true, data: { jobs, total: jobs.length, totalOnBoard: items.length, droppedByLocation: byLocation.dropped, droppedLocationSamples: byLocation.samples } }
    } catch (error: any) {
      return { success: false, error: `teamtailor(${slug}): ${error.message}` }
    }
  }

  // Mencari satu lowongan di feed yang sudah di-cache berdasarkan id hasil normalisasi (bukan UUID feed). `j?.id` aman terhadap hasil `null`.
  async getJobDetails(jobId: string, company?: string): Promise<MCPResponse> {
    if (!company || !SLUG_RE.test(company)) return { success: false, error: 'teamtailor: company (slug papan) wajib untuk detail' }
    const slug = company.toLowerCase()
    try {
      const { title, items } = await this.listing(slug)
      const job = items.map((i) => normalizeTeamtailorJob(i, slug, title)).find((j) => j?.id === jobId)
      if (!job) return { success: false, error: `teamtailor(${slug}): lowongan ${jobId} tidak ada di papan` }
      return { success: true, data: job }
    } catch (error: any) {
      return { success: false, error: `teamtailor(${slug}): ${error.message}` }
    }
  }
}
