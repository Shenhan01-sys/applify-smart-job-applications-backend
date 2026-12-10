// KONSEP MCP singkat: server MCP (mcp/server.ts) memajang tool yang bisa dipanggil klien MCP (agen AI atau worker). File
// ini adalah adapter satu portal di balik tool itu: ia yang melakukan fetch ke API portal, menormalkan jawabannya ke
// `JobPosting`, dan mengembalikan `MCPResponse` (success/data/error). Penjelasan konsep lengkap ada di
// mcp/shared/types.ts. Khusus Kalibrr: sumbernya endpoint pencarian job board `GET
// https://www.kalibrr.com/kjs/job_board/search?limit=..&offset=..&text=..&country=Indonesia` yang mengembalikan `{ jobs:
// [...], count }`, tanpa API key.
/*
 * KLIEN KALIBRR (mcp/kalibrr/index.ts)
 *
 * PERAN FILE
 * Mengambil lowongan dari endpoint JSON publik Kalibrr (portal lowongan Asia Tenggara, mayoritas Indonesia) dan menormalkannya ke `JobPosting` (mcp/shared/types.ts). Jenis sumber 'board' (pencarian kata kunci, `requiresCompany = false`).
 * Hasil pencarian Kalibrr menyertakan deskripsi dan kualifikasi, sehingga tidak perlu tahap detail.
 *
 * POSISI DI ALUR APPLIFY
 * - Didaftarkan di services/mcp-registry.ts; dipanggil oleh services/job-aggregation.service.ts dan mcp/server.ts.
 * - Memanggil: `this.fetch` (kelas dasar), `searchWithTokenFallback` (mcp/shared/token-fallback.ts), dan `experienceFields`, `htmlToText`, `normalizeJobType`, `workTypeFields` (mcp/shared/utils.ts).
 * - Hasil: `JobPosting` yang disimpan ke tabel `jobs` dan tampil di halaman /jobs, termasuk gaji terstruktur bila Kalibrr mencantumkannya.
 *
 * ANALOGI LARAVEL
 * Layanan pembungkus `Http::get()` + API Resource (`normalizeKalibrrJob`).
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * - "Kenapa parameter `country=Indonesia` dikirim?" Menurut komentar kode, Kalibrr melokalisasi hasil berdasarkan IP peminta; dari server Railway hasilnya Filipina. Dengan `country=Indonesia` hasil terkunci ke lowongan Indonesia (diverifikasi 2026-11-19: dari 57 hasil dengan 7 Filipina menjadi 50 hasil semuanya Indonesia).
 * - "Bagaimana lamaran ke Kalibrr dikerjakan?" Butuh akun Kalibrr; worker memakai sesi pengguna dan berhenti sebelum submit untuk persetujuan manusia (HITL), menurut komentar kode.
 */
import { BaseMCPClient, JobPosting, MCPResponse, SearchParams } from '../shared/types.js'
import { experienceFields, htmlToText, normalizeJobType, workTypeFields } from '../shared/utils.js'  // `experienceFields`: tebak pengalaman; `htmlToText`: HTML jadi teks; `normalizeJobType`: standarkan jenis kerja; `workTypeFields`: tebak tipe kerja
import { searchWithTokenFallback } from '../shared/token-fallback.js'  // `searchWithTokenFallback`: bila kueri utuh kosong, coba per kata (mcp/shared/token-fallback.ts)

// `KALIBRR_API` = endpoint pencarian job board Kalibrr; `SITE` di bawahnya = alamat dasar situs. Bentuk respons dijelaskan pada komentar di bawah.
/**
 * Kalibrr (kalibrr.com) — portal lowongan Asia Tenggara, mayoritas lowongan Indonesia.
 *
 * Sumber data: endpoint JSON publik tanpa autentikasi yang dipakai halaman
 * job board Kalibrr sendiri:
 *   GET https://www.kalibrr.com/kjs/job_board/search?limit=&offset=&text=
 *   -> { jobs: [...], count: <total match> }
 * Bentuk respons diverifikasi 2026-10-01 (id, name, slug, company{name,code},
 * google_location.address_components{city,region,country}, activation_date,
 * is_work_from_home, description). Referensi pola: provider Kalibrr pada
 * career-ops (MIT, career-ops-hq/career-ops PR #4420).
 *
 * Otomasi lamaran: melamar di Kalibrr butuh akun Kalibrr -> dijalankan worker
 * (agent-browser) memakai sesi pengguna, tetap berhenti sebelum submit (HITL).
 */
export const KALIBRR_API = 'https://www.kalibrr.com/kjs/job_board/search'  // alamat endpoint pencarian
// Alamat dasar situs Kalibrr, dipakai untuk membentuk URL lowongan dan header `Referer`.
const SITE = 'https://www.kalibrr.com'  // alamat dasar situs

// Mengubah satu lowongan mentah Kalibrr menjadi `JobPosting`; `null` bila bukan objek atau tanpa nama/id. Fungsi murni.
export function normalizeKalibrrJob(job: any): JobPosting | null {
  if (!job || typeof job !== 'object') return null  // bukan objek: null
  const title = typeof job.name === 'string' ? job.name.trim() : ''  // judul dari `name`
  const id = job.id != null ? String(job.id) : ''  // id dalam bentuk teks
  if (!title || !id) return null  // tanpa judul atau id: buang

  // URL lowongan Kalibrr berbentuk `/c/<kode perusahaan>/jobs/<id>[/<slug>]`; bila kode perusahaan kosong dipakai '-'.
  const code = typeof job.company?.code === 'string' && job.company.code.trim() ? job.company.code.trim() : '-'
  const slug = typeof job.slug === 'string' ? job.slug.trim() : ''  // slug judul untuk URL (kosong bila tak ada)
  const url = `${SITE}/c/${encodeURIComponent(code)}/jobs/${encodeURIComponent(id)}${slug ? `/${encodeURIComponent(slug)}` : ''}`  // URL lowongan: `<situs>/c/<kode perusahaan>/jobs/<id>[/<slug>]`; semua bagian di-encode

  // Lokasi disusun dari kota, wilayah, dan negara pada `address_components` (tanpa duplikat), ditambah 'Remote' bila `is_work_from_home` benar; kosong -> 'Indonesia'. `?? {}` = objek kosong bila datanya tidak ada.
  const addr = job.google_location?.address_components ?? {}  // komponen alamat (kota, wilayah, negara); objek kosong bila tak ada
  const parts: string[] = []  // potongan lokasi tanpa duplikat
  for (const key of ['city', 'region', 'country']) {  // urutan kota, wilayah, negara
    const v = typeof addr[key] === 'string' ? addr[key].trim() : ''  // ambil teks bila berupa string
    if (v && !parts.includes(v)) parts.push(v)  // tambah bila tak kosong dan belum ada
  }
  if (job.is_work_from_home === true) parts.push('Remote')  // lowongan kerja dari rumah: tambah "Remote"

  // Deskripsi = deskripsi ditambah kualifikasi, dibersihkan dari HTML.
  const description = htmlToText([job.description, job.qualifications].filter(Boolean).join('\n'))
  const company = (job.company?.name || job.company_name || '').trim() || 'Unknown'  // perusahaan: nama, cadangan `company_name`, cadangan "Unknown"
  // Gaji dibaca dari `base_salary` dan `maximum_salary` bila `salary_shown` tidak bernilai false (artinya Kalibrr tidak menyembunyikan gaji). Hanya angka positif yang terhingga yang dipakai, dibulatkan; mata uang bawaan 'IDR' bila tidak disebut.
  // Nilai yang tidak ada menjadi `undefined` sehingga kolom gaji tidak disisipkan (lihat spread bersyarat pada objek hasil).
  // 47.3 P2-03: parse gaji bila Kalibrr menyertakan base_salary / maximum_salary (bukan tersembunyi).
  const rawMin = Number(job.base_salary)
  const rawMax = Number(job.maximum_salary)  // gaji maksimum sebagai angka
  const salaryShown = job.salary_shown !== false  // gaji disembunyikan hanya bila `salary_shown` bernilai persis false
  const salary_min = salaryShown && Number.isFinite(rawMin) && rawMin > 0 ? Math.round(rawMin) : undefined  // gaji minimum: hanya angka positif terhingga dan tidak disembunyikan, dibulatkan
  const salary_max = salaryShown && Number.isFinite(rawMax) && rawMax > 0 ? Math.round(rawMax) : undefined  // gaji maksimum dengan syarat sama
  const salary_currency =  // mata uang hanya bila ada angka gaji
    salary_min || salary_max  // ada gaji: ...
      ? typeof job.salary_currency === 'string' && job.salary_currency.trim()  // ... gunakan kode mata uang dari data bila berupa teks ...
        ? job.salary_currency.trim().toUpperCase()  // ... huruf besar ...
        : 'IDR'  // ... selain itu bawaan IDR
      : undefined  // tanpa gaji: undefined

  // Objek hasil bentuk `JobPosting`. `...(salary_min ? { salary_min } : {})` menyisipkan kolom hanya bila ada nilainya. Tipe kerja: 'remote' bila `is_work_from_home`, ditambah petunjuk `work_setup`.
  return {
    id,  // id lowongan
    title,  // judul
    company,  // perusahaan
    location: parts.join(', ') || 'Indonesia',  // lokasi gabungan; bila kosong "Indonesia"
    description,  // deskripsi
    url,  // URL lowongan
    posted_at: job.activation_date || job.created_at || undefined,  // tanggal aktif atau dibuat
    ...experienceFields(title, description),  // sebar `experience_level` dan `experience_level_known`
    job_type: normalizeJobType(job.tenure || job.employment_type),  // jenis kerja dari `tenure` atau `employment_type`
    ...workTypeFields(job.is_work_from_home === true ? 'remote' : '', job.work_setup),  // sebar tipe kerja dari penanda kerja dari rumah dan `work_setup`
    ...(salary_min ? { salary_min } : {}),  // sisipkan gaji minimum hanya bila ada
    ...(salary_max ? { salary_max } : {}),  // sisipkan gaji maksimum hanya bila ada
    ...(salary_currency ? { salary_currency } : {}),  // sisipkan mata uang hanya bila ada
    platform: 'kalibrr',  // penanda asal
    raw_data: { id: job.id, company_code: code, country: addr.country ?? null },  // data mentah ringkas: id, kode perusahaan, negara
  }
}

// Klien Kalibrr. Mewarisi `BaseMCPClient`; `kind = 'board' as const`; `requiresCompany = false`.
export class KalibrrMCPClient extends BaseMCPClient {
  name = 'kalibrr'  // nama pendek sumber
  baseUrl = KALIBRR_API  // alamat dasar = endpoint pencarian
  displayName = 'Kalibrr'  // nama tampilan
  kind = 'board' as const  // 'board' = portal dengan endpoint pencarian publik
  requiresCompany = false  // tidak butuh slug perusahaan

  // Mencari lowongan Kalibrr. Alur: hitung `pageSize` dan `page`, bangun `fetchOnce(kueri)` (SATU permintaan), lalu `searchWithTokenFallback` menjalankan kueri utuh dan (bila kosong) pencarian per kata. Galat ditangkap dan dikembalikan sebagai `success: false`.
  async searchJobs(params: SearchParams): Promise<MCPResponse> {
    try {  // galat apa pun ditangkap di `catch` bawah
      // Jumlah per halaman dijepit antara 1 dan 100 (bawaan 50). `??` memakai nilai kanan bila `limit` tidak diisi. Penomoran halaman: `offset = (page - 1) * pageSize`.
      const pageSize = Math.min(Math.max(params.limit ?? 50, 1), 100)  // jumlah per halaman dijepit 1 sampai 100
      const page = Math.max(params.page ?? 1, 1)  // nomor halaman minimal 1
      let totalAvailable: number | null = null  // total lowongan di portal (diisi dari kueri utuh)
      // Satu permintaan ke Kalibrr dengan parameter `limit`, `offset`, `text` (bila ada kueri), dan `country=Indonesia` (lihat penjelasan di header file).
      const fetchOnce = async (query: string | undefined): Promise<JobPosting[]> => {
        const url = new URL(KALIBRR_API)  // URL permintaan dibangun dari endpoint
        url.searchParams.set('limit', String(pageSize))  // `limit` = jumlah per halaman
        url.searchParams.set('offset', String((page - 1) * pageSize))  // `offset` = (halaman - 1) * jumlah per halaman
        if (query) url.searchParams.set('text', query)  // `text` = kata kunci, hanya bila ada
        // Kalibrr melokalisasi hasil berdasarkan IP peminta (dari Railway hasilnya Filipina).
        // country=Indonesia mengunci hasil ke lowongan Indonesia: dari IP Indonesia 57 hasil dengan 7 Filipina
        // menjadi 50 hasil semuanya Indonesia (diverifikasi 2026-11-19). country_code=ID tidak berpengaruh.
        url.searchParams.set('country', 'Indonesia')  // kunci hasil ke lowongan Indonesia (Kalibrr melokalisasi menurut IP peminta)

        // Bila respons tidak memuat array `jobs`, dilempar galat berisi nama kunci respons. Total (`count`) hanya dicatat dari kueri utuh.
        const data = await this.fetch(url.href, { headers: { Referer: `${SITE}/job-board` } })  // GET lewat `this.fetch` dengan header `Referer`; jawaban `{ jobs: [...], count }`
        if (!data || !Array.isArray(data.jobs)) {  // jawaban tanpa larik `jobs`
          throw new Error(`respons Kalibrr tidak berisi array jobs (keys: ${Object.keys(data ?? {}).join(',')})`)  // lempar galat berisi nama kunci jawaban agar mudah dilacak
        }
        // Total dari kueri utuh (panggilan pertama) saja; total per kata tidak mewakili pencarian pengguna.
        if (query === params.keywords) totalAvailable = data.count ?? null  // simpan total hanya dari kueri utuh
        // Normalisasi tiap item, buang `null`, lalu tegaskan tipe hasil (`as JobPosting[]`).
        return data.jobs.map(normalizeKalibrrJob).filter(Boolean) as JobPosting[]  // normalkan tiap item, buang null
      }
      // Pencarian dengan cadangan per kata; argumen ketiga bernilai false bila pemanggil memberi `tokenFallback: false`.
      // Kueri utuh kosong -> ulangi per kata (maks. 3 permintaan tambahan), lihat searchWithTokenFallback.
      // STATUS UAT-003: SELESAI | unit+integrasi LOLOS (mcp/__tests__/profile-relevance-uat003b.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru kata kunci kosong, Dealls: 17 dari 17 lowongan software, Footwear Developer hilang, bukti vault 51) | BEKU: jangan ubah
      // tokenFallback=false: pencarian turunan profil mengirim kueri per jabatan dan skill sendiri, tanpa pencarian ulang per kata umum.
      const { jobs, mode } = await searchWithTokenFallback(params.keywords, fetchOnce, () => params.tokenFallback !== false)  // jalankan kueri utuh, lalu per kata bila kosong dan pemanggil tidak melarang
      // `totalAvailable` hanya diisi pada mode 'full'.
      return { success: true, data: { jobs, total: jobs.length, totalAvailable: mode === 'full' ? totalAvailable : null, keywordMode: mode } }  // jawaban sukses: lowongan, jumlah, total di portal (hanya mode 'full'), mode kata kunci
    } catch (error: any) {  // galat ditangkap
      return { success: false, error: `kalibrr: ${error.message}` }  // jawaban gagal
    }
  }

  // Awalan `_` menandai parameter yang sengaja tidak dipakai. Detail sudah ada pada hasil pencarian.
  async getJobDetails(_jobId: string): Promise<MCPResponse> {
    return { success: false, error: 'kalibrr: detail diambil dari hasil pencarian (deskripsi sudah disertakan)' }  // detail sudah ada di hasil pencarian: jawaban gagal dengan penjelasan
  }
}
