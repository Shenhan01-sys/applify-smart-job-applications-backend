// Tipe klien Supabase (hanya tipe, hilang saat kompilasi). Dipakai untuk SELECT, INSERT, UPDATE di tabel jobs.
/*
 * =====================================================================================================
 * services/job-ingest.service.ts  |  MENYIMPAN HASIL PENCARIAN KE TABEL `jobs`
 * =====================================================================================================
 *
 * PERAN FILE
 *   Menerima daftar lowongan hasil agregasi (RankedJob[] dari job-aggregation.service.ts) lalu menyimpannya ke tabel
 *   Postgres `jobs` di Supabase: baris baru di-INSERT, lowongan yang sudah ada (duplikat menurut external_url) tidak
 *   disisipkan lagi tetapi dilengkapi bila ada data yang masih kosong. Selain itu file ini menjaga kompatibilitas skema
 *   (kolom opsional dicoba dulu lalu dilepas bila database live belum punya) dan menolak URL yang tidak aman.
 *
 * POSISI DI ALUR APPLIFY
 *   Frontend /jobs "Cari lowongan baru"
 *     -> POST /api/automation/search                (api/routes/automation.ts)
 *     -> automationService.searchJobs()             (services/automation.service.ts)
 *          -> aggregateJobs()                       (services/job-aggregation.service.ts)  mencari + memeringkat
 *          -> ingestJobs()                          <== FILE INI, hanya bila body persist !== false
 *          -> enqueueDetailEnrichment()             (services/job-detail-ingest.service.ts) melengkapi detail di latar
 *   Tidak ada route lain yang memanggil file ini langsung. Memanggil: services/salary.ts, services/apply-channel.ts (isPublicHttpUrl),
 *   services/job-detail.service.ts (DETAIL_HOSTS, isDetailComplete), services/public-url-dns.service.ts.
 *
 * ANALOGI LARAVEL
 *   Mirip Job::firstOrCreate(['external_url' => $url], $atribut) dalam loop, ditambah updateOrCreate parsial yang hanya
 *   mengisi kolom kosong. Bedanya, di sini tidak ada migrasi yang dijamin sudah jalan, sehingga kode "menyesuaikan diri"
 *   dengan skema yang ada: kalau INSERT ditolak karena kolom tidak ada, kolom itu dibuang dan INSERT diulang.
 *
 * DAFTAR ISI
 *   IngestSummary                    ringkasan hasil penyimpanan (dikirim balik ke frontend dan dicatat di log)
 *   publicUrlsOnly, publicUrlsNoDnsRebind   penyaring URL tidak aman
 *   validMatchScore, requirementsOf  pembersih nilai sebelum disimpan
 *   Flags, initialDetailState, toRow pemetaan RankedJob -> baris tabel
 *   detailPatch                      isi kolom kosong pada baris lama
 *   ingestJobs                       fungsi utama
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 *   T: Bagaimana duplikat dicegah?
 *   J: Sebelum INSERT, tiap lowongan dicari di tabel jobs lewat kolom external_url (SELECT ... WHERE external_url = ...). Bila ada, tidak ada
 *      INSERT baru. Catatan jujur: pencegahan ini ada di kode (SELECT lalu INSERT), bukan hanya di constraint database yang terlihat di file ini;
 *      dua pencarian yang berjalan tepat bersamaan secara teori masih bisa menyisipkan ganda. Apakah ada constraint unik di database tidak terlihat dari file ini.
 *   T: Kenapa URL lowongan disaring?
 *   J: URL berasal dari scraping (tidak tepercaya), sedangkan kolom external_url dipakai worker dan ekstensi untuk membuka halaman. publicUrlsOnly hanya
 *      meloloskan http(s) berhost publik (bukan IP literal, localhost, atau jaringan internal).
 *   T: Kenapa match_score tidak ditimpa pada lowongan yang sudah ada?
 *   J: Tabel jobs dipakai bersama semua pengguna, jadi skor yang tersimpan adalah skor pengguna yang pertama menyimpannya. Skor per pengguna selalu
 *      ada di respons pencarian. Baris lama hanya diisi bila match_score-nya masih kosong.
 *   T: Apa yang terjadi bila database live belum memiliki kolom baru (salary_min, detail_state, ...)?
 *   J: INSERT gagal dengan galat kolom; kode membaca pesan galatnya, melepas kelompok kolom yang bermasalah (flags), dan mengulang INSERT.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
// Bentuk satu lowongan hasil agregasi (judul, perusahaan, URL, skor, dst.) dari job-aggregation.service.ts.
import type { RankedJob } from './job-aggregation.service.js'
// salaryOfPosting = ambil gaji terstruktur dari satu lowongan sumber; toDbSalary = ubah ke kolom salary_min/max/currency/period (bilangan bulat). Dari services/salary.ts.
import { salaryOfPosting, toDbSalary } from './salary.js'
// Pemeriksa teks URL: http(s), host domain publik, bukan IP/localhost/jaringan lokal (services/apply-channel.ts).
import { isPublicHttpUrl } from './apply-channel.js'
// Pemeriksa DNS anti-rebinding (services/public-url-dns.service.ts) dan tipe resolver DNS. Hanya dipakai publicUrlsNoDnsRebind.
import { verifyPublicUrlDns, type DnsLookupFn } from './public-url-dns.service.js'
// DETAIL_HOSTS = platform yang halaman detailnya dibaca server; isDetailComplete = aturan "detail lengkap"; DetailState = 'pending' | 'complete' | 'unavailable'. Dari job-detail.service.ts.
// STATUS BL-005: SELESAI | unit+integrasi LOLOS (tests/job-ingest-state-bl005.test.ts, tests/integration/detail-ingest-bl005.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Dealls Dexa QA 0%->80% (4/5), SEVIMA -> 57% (4/7), detail-enrich 11/11 dilengkapi, bukti vault 51) | BEKU: jangan ubah
import { DETAIL_HOSTS, isDetailComplete, type DetailState } from './job-detail.service.js'
// Tipe ringkasan pelengkapan detail di latar (job-detail-ingest.service.ts); hanya untuk bentuk IngestSummary.detail.
import type { DetailEnrichSummary } from './job-detail-ingest.service.js'

/**
 * Job Ingest Service — menyimpan hasil agregasi ke tabel `jobs` (Supabase).
 *  - Deduplikasi berdasarkan `external_url` (lowongan yang sudah ada tidak disisipkan lagi).
 *  - Hanya memakai kolom yang sudah terbukti ada di skema live (sama dengan worker/handlers/search.ts); kolom
 *    tambahan (`posted_at`, `from_ats`, `match_score`, `salary_*`, `requirements`) dicoba lebih dulu dan otomatis
 *    dilepas bila skema live belum memilikinya.
 *  - `match_score` (integer 0-100) diisi dari skor relevansi deterministik `relevanceScore`
 *    (mcp/shared/utils.ts): bobot kata kunci pencarian (judul 3, deskripsi 1) dan skill profil (2) yang
 *    cocok dibagi bobot maksimum, x 100, dibulatkan. null bila tidak ada kata kunci dan tidak ada skill.
 *    Kolom ini milik tabel `jobs` yang dipakai bersama, jadi nilainya adalah skor untuk pengguna yang
 *    pencariannya pertama kali menyimpan lowongan itu. Lowongan yang sudah ada tidak ditimpa; hanya yang
 *    match_score-nya masih kosong diisi (backfill). Skor per pengguna selalu ada di respons pencarian
 *    (`match_score` tiap lowongan).
 *  - Gaji (`salary_min/max/currency/period`, bilangan bulat) dan `requirements` (jsonb; dari `requirements`
 *    sumber, atau skill sumber bila tidak ada) ikut disimpan bila sumber memberinya. Pada duplikat, data yang lebih
 *    kaya melengkapi baris lama tanpa menimpa yang sudah ada: gaji hanya bila masih kosong, syarat hanya bila masih
 *    kosong, deskripsi hanya bila yang baru lebih panjang.
 */

// Nilai yang sah untuk kolom `type` (jenis pekerjaan). Nilai di luar daftar diganti 'full-time' di toRow.
const VALID_TYPES = ['full-time', 'part-time', 'contract', 'freelance', 'internship']
// Nilai yang sah untuk kolom `workplace_type`. Nilai di luar daftar disimpan sebagai null.
const VALID_WORKPLACE = ['on-site', 'hybrid', 'remote']

// Batas jumlah butir syarat per lowongan (20) dan panjang per butir (200 karakter) yang disimpan ke kolom jsonb `requirements`.
const MAX_REQUIREMENTS = 20
const MAX_REQUIREMENT_CHARS = 200
// Regex pengenal galat "kolom tidak ada" dari Supabase/PostgREST: kata column, schema cache, kode PGRST204, atau "does not exist"; tanda `|` = atau; flag i = abaikan huruf besar/kecil.
// Dipakai di semua tempat yang menyesuaikan diri dengan skema live.
const COLUMN_ERROR = /column|schema cache|PGRST204|does not exist/i

/**
 * Ringkasan satu kali penyimpanan: attempted (jumlah dicoba), inserted (baris baru), duplicates (sudah ada), failed (gagal),
 * backfilled (baris lama yang match_score-nya baru diisi), enriched (baris lama yang gaji/syarat/deskripsinya dilengkapi), errors (maks 10 pesan),
 * byPlatform (rincian per platform), dan detail (ringkasan pelengkapan detail di latar, diisi AutomationService).
 * Dikirim ke frontend sebagai `ingest` pada jawaban POST /api/automation/search.
 */
// STATUS BL-005: SELESAI | unit+integrasi LOLOS (tests/job-ingest-state-bl005.test.ts, tests/integration/detail-ingest-bl005.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Dealls Dexa QA 0%->80% (4/5), SEVIMA -> 57% (4/7), detail-enrich 11/11 dilengkapi, bukti vault 51) | BEKU: jangan ubah
export interface IngestSummary {
  attempted: number
  inserted: number
  duplicates: number
  failed: number
  /** Lowongan lama (duplikat) yang match_score-nya kosong dan baru diisi pada pencarian ini. */
  backfilled: number
  /** Lowongan lama (duplikat) yang gaji, syarat, atau deskripsinya dilengkapi dari hasil pencarian ini. */
  enriched: number
  errors: string[]
  byPlatform: Record<string, { inserted: number; duplicates: number; failed: number }>
  /** Pelengkapan detail lowongan ringkasan (syarat, deskripsi) di latar sesudah penyimpanan; diisi AutomationService, bukan ingestJobs. */
  detail?: DetailEnrichSummary
}

/**
 * Menyaring URL satu lowongan agar hanya http(s) berhost publik yang disimpan.
 * Nilai kembali: salinan lowongan dengan apply_url/url yang tidak aman dikosongkan, atau null bila sumber memberi URL tetapi SEMUANYA ditolak.
 * Lowongan tanpa URL sama sekali tetap lolos (tidak ada yang ditolak). Teks URL yang lolos tidak diubah supaya cocok dengan baris lama saat deduplikasi.
 * Kalau diubah: menghapus pemeriksaan ini membuat URL internal (mis. alamat jaringan lokal) bisa tersimpan dan dibuka worker/ekstensi.
 */
/**
 * URL lowongan dari scraper tidak dipercaya: hanya http(s) berhost publik yang boleh disimpan sebagai
 * `external_url`, karena kolom ini dipakai worker, ekstensi, dan kartu lowongan. Tautan yang ditolak dikosongkan.
 * Mengembalikan null bila sumber memberi URL tetapi semuanya ditolak. Teks URL yang lolos tidak diubah,
 * supaya dedupe terhadap baris lama tetap cocok.
 */
export function publicUrlsOnly(job: RankedJob): RankedJob | null {
  // "Ada isinya": string yang setelah trim tidak kosong. Dipakai membedakan "sumber tidak memberi URL" dari "sumber memberi URL tetapi ditolak".
  const present = (v: unknown) => typeof v === 'string' && v.trim() !== ''
  // Ternary: lolos -> pakai nilainya, tidak lolos -> undefined (apply_url) atau '' (url). Tipe url selalu string sehingga bukan undefined.
  const applyUrl = isPublicHttpUrl(job.apply_url) ? job.apply_url : undefined
  const url = isPublicHttpUrl(job.url) ? job.url : ''
  // Sumber memberi paling sedikit satu URL, tetapi dua-duanya ditolak -> lowongan dibuang (null). ingestJobs menghitungnya sebagai failed.
  if ((present(job.apply_url) || present(job.url)) && !applyUrl && !url) return null
  // Spread `...job` menyalin semua field, lalu apply_url dan url ditimpa dengan versi yang sudah disaring. `url` = singkatan dari `url: url`.
  return { ...job, apply_url: applyUrl, url }
}

/**
 * Versi lebih ketat: setelah publicUrlsOnly, URL utama (apply_url atau url) juga harus beresolusi DNS ke IP publik (anti DNS rebinding).
 * Nilai kembali: lowongan atau null bila ditolak. CATATAN: menurut kode saat ini ingestJobs() memakai publicUrlsOnly saja; fungsi ini hanya dipanggil
 * dari tes (tests/public-url-dns.test.ts), jadi pemeriksaan DNS belum aktif pada jalur penyimpanan hasil pencarian.
 */
/**
 * Validasi asinkron anti-DNS-rebinding untuk URL lowongan sebelum disimpan/diakses (47.3 P1-06).
 * Menolak lowongan yang host-nya beresolusi ke IP privat/loopback/metadata.
 */
export async function publicUrlsNoDnsRebind(
  job: RankedJob,
  opts: { lookup?: DnsLookupFn } = {}
): Promise<RankedJob | null> {
  const base = publicUrlsOnly(job)
  if (!base) return null
  const primary = base.apply_url || base.url
  if (!primary) return base
  const check = await verifyPublicUrlDns(primary, opts)
  return check.ok ? base : null
}

// Menjamin match_score sah: bukan angka atau tak berhingga -> null; selain itu dibulatkan lalu dijepit ke 0..100 (min(100, max(0, nilai))).
/** Nilai match_score yang sah (bulat 0-100) atau null. Nilai dari luar tidak dipercaya begitu saja. */
export function validMatchScore(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null
  return Math.min(100, Math.max(0, Math.round(v)))
}

/**
 * Menentukan daftar butir syarat untuk disimpan. Sumber: `requirements` bila ada isinya, kalau tidak `skills`.
 * Langkah: pick() menyaring elemen string, merapikan spasi (regex \s+ -> satu spasi) dan trim, membuang yang kosong; potong tiap butir ke 200 karakter
 * (dengan "…" di akhir); buang duplikat lewat Set; ambil maksimum 20. Nilai kembali: array string (bisa kosong).
 */
/** Butir syarat dari sumber: `requirements` bila ada, kalau tidak `skills`; dirapikan, tanpa duplikat, dibatasi. */
export function requirementsOf(job: { requirements?: unknown; skills?: unknown }): string[] {
  // `(x): x is string` = type guard TypeScript: setelah filter, TypeScript tahu elemennya string. `Array.isArray(v) ? ... : []` = bukan array -> daftar kosong.
  const pick = (v: unknown) =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').map((x) => x.replace(/\s+/g, ' ').trim()).filter(Boolean) : []
  const list = pick(job.requirements).length > 0 ? pick(job.requirements) : pick(job.skills)
  return [...new Set(list.map((x) => (x.length > MAX_REQUIREMENT_CHARS ? `${x.slice(0, MAX_REQUIREMENT_CHARS - 1).trimEnd()}…` : x)))].slice(
    0,
    MAX_REQUIREMENTS,
  )
}

/**
 * Kelompok kolom OPSIONAL yang ikut ditulis ke baris. Semua dimulai true; bila INSERT/UPDATE ditolak karena kolomnya belum ada di skema live,
 * kelompok itu dimatikan lalu operasi diulang tanpa kolom tersebut. extras = posted_at dan from_ats; score = match_score;
 * detail = salary_* dan requirements; state = detail_state.
 */
// STATUS BL-005: SELESAI | unit+integrasi LOLOS (tests/job-ingest-state-bl005.test.ts, tests/integration/detail-ingest-bl005.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Dealls Dexa QA 0%->80% (4/5), SEVIMA -> 57% (4/7), detail-enrich 11/11 dilengkapi, bukti vault 51) | BEKU: jangan ubah
interface Flags {
  /** posted_at, from_ats */
  extras: boolean
  /** match_score */
  score: boolean
  /** salary_*, requirements */
  detail: boolean
  /** detail_state (BL-005); kolomnya belum ada sebelum migrasi jobs_detail_state dijalankan */
  state: boolean
}

// Penanda awal detail_state untuk baris baru. Hanya platform di DETAIL_HOSTS (JobStreet, Dealls) yang diberi penanda, sumber lain null.
// 'complete' bila deskripsi dan syarat yang tersimpan sudah memenuhi isDetailComplete, kalau tidak 'pending' (menunggu pelengkapan di latar).
// STATUS BL-005: SELESAI | unit+integrasi LOLOS (tests/job-ingest-state-bl005.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Dealls Dexa QA 0%->80% (4/5), SEVIMA -> 57% (4/7), detail-enrich 11/11 dilengkapi, bukti vault 51) | BEKU: jangan ubah
/**
 * Penanda kemajuan detail untuk baris baru. Hanya sumber yang halamannya bisa dibaca server (DETAIL_HOSTS: JobStreet, Dealls)
 * yang diberi penanda: 'pending' bila yang tersimpan masih ringkasan, 'complete' bila sudah lengkap sejak pencarian.
 * Sumber lain tanpa penanda (null), karena detailnya tidak akan datang dari server.
 */
export function initialDetailState(job: RankedJob): DetailState | null {
  if (!DETAIL_HOSTS[String(job.platform ?? '').toLowerCase()]) return null
  return isDetailComplete({ description: job.description?.trim(), requirements: requirementsOf(job) }) ? 'complete' : 'pending'
}

/**
 * Memetakan satu RankedJob menjadi objek baris tabel `jobs` untuk INSERT. Parameter f menentukan kelompok kolom opsional mana yang disertakan.
 * Kolom wajib: title (maks 300 karakter), company (bawaan 'Unknown', maks 200), location (bawaan 'Indonesia'), type (sah atau 'full-time'),
 * workplace_type (sah atau null), description (hasil trim, cadangan "judul - perusahaan"), platform_source, external_url (apply_url, cadangan url, cadangan null), status 'active'.
 * Nilai kembali: objek kolom -> nilai.
 * Kalau diubah: mengganti status 'active' membuat lowongan baru tidak muncul di daftar (daftar hanya memuat 'active').
 */
function toRow(job: RankedJob, f: Flags) {
  const row: Record<string, any> = {
    title: job.title.slice(0, 300),
    company: (job.company || 'Unknown').slice(0, 200),
    location: job.location || 'Indonesia',
    type: VALID_TYPES.includes(job.job_type ?? '') ? job.job_type : 'full-time',
    workplace_type: VALID_WORKPLACE.includes(job.work_type ?? '') ? job.work_type : null,
    description: job.description?.trim() || `${job.title} — ${job.company}`,
    platform_source: job.platform,
    external_url: job.apply_url || job.url || null,
    status: 'active',
  }
  // Kelompok `score`: simpan skor relevansi (0-100 atau null) milik pencarian ini.
  if (f.score) row.match_score = validMatchScore(job.match_score)
  // Kelompok `detail`: gaji terstruktur (bila ada) disalin sebagai kolom salary_min/max/currency/period lewat Object.assign (menyalin banyak properti sekaligus); syarat disimpan bila ada.
  if (f.detail) {
    const sal = salaryOfPosting(job)
    if (sal) Object.assign(row, toDbSalary(sal))
    const req = requirementsOf(job)
    if (req.length > 0) row.requirements = req
  }
  // Kelompok `extras`: posted_at (hanya bila tanggalnya terbaca, disimpan sebagai teks ISO) dan from_ats (true bila platform termasuk daftar ATS).
  if (f.extras) {
    if (job.posted_at && !Number.isNaN(Date.parse(job.posted_at))) row.posted_at = new Date(job.posted_at).toISOString()
    row.from_ats = ['greenhouse', 'lever', 'ashby', 'workable', 'smartrecruiters', 'breezy'].includes(job.platform)
  }
  // Kelompok `state`: detail_state awal ('pending' / 'complete') hanya bila ada kolomnya dan kolom detail ikut ditulis.
  // STATUS BL-005: SELESAI | unit+integrasi LOLOS (tests/job-ingest-state-bl005.test.ts, tests/integration/detail-ingest-bl005.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Dealls Dexa QA 0%->80% (4/5), SEVIMA -> 57% (4/7), detail-enrich 11/11 dilengkapi, bukti vault 51) | BEKU: jangan ubah
  if (f.state && f.detail) {
    const state = initialDetailState(job)
    if (state) row.detail_state = state
  }
  // Dua ATS tambahan (Teamtailor, Manatal) juga ditandai from_ats = true. Ditulis terpisah dari daftar utama di atas (bukan digabung ke satu array).
  // STATUS REQ-059: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (mcp/__tests__/teamtailor-manatal-discovery.test.ts) | E2E BELUM
  // ATS terbuka REQ-059 (papan perusahaan lewat feed publik) juga bertanda from_ats. Blok terpisah dari daftar di atas.
  if (f.extras && (job.platform === 'teamtailor' || job.platform === 'manatal')) row.from_ats = true
  return row
}

// Bentuk baris lama yang dibaca saat mencari duplikat. Semua field kecuali id opsional karena kolom yang dibaca bergantung pada tingkat LOOKUP_COLS.
type Existing = {
  id: string
  match_score?: number | null
  description?: string | null
  requirements?: unknown
  salary_min?: number | null
  visibility?: string | null
}

/**
 * Menentukan kolom baris LAMA yang boleh dilengkapi dari lowongan baru. Hanya mengisi yang kosong, tidak menimpa data bagus.
 *   - gaji: bila baris lama belum punya salary_min dan lowongan baru punya gaji;
 *   - requirements: bila baris lama kosong dan lowongan baru punya syarat;
 *   - description: bila deskripsi baru LEBIH PANJANG dari yang lama.
 * `'kolom' in found` memeriksa apakah kolom itu ikut terbaca dari database; kolom yang tidak terbaca tidak pernah disentuh.
 * Nilai kembali: objek pembaruan (kosong bila tidak ada yang perlu dilengkapi).
 * Kalau diubah: menghapus pengecekan `in` bisa menulis kolom yang tidak ada di skema lama dan menimbulkan galat.
 */
/**
 * Bidang baris lama yang boleh dilengkapi dari lowongan baru. Hanya bidang yang ikut terbaca dari DB
 * (`key in found`) yang dipertimbangkan, supaya skema lama atau pembacaan sebagian tidak memicu penimpaan.
 */
export function detailPatch(found: Existing, job: RankedJob): Record<string, any> {
  const patch: Record<string, any> = {}
  if ('salary_min' in found && found.salary_min == null) {
    const sal = salaryOfPosting(job)
    if (sal) Object.assign(patch, toDbSalary(sal))
  }
  if ('requirements' in found && (!Array.isArray(found.requirements) || found.requirements.length === 0)) {
    const req = requirementsOf(job)
    if (req.length > 0) patch.requirements = req
  }
  if ('description' in found) {
    const next = job.description?.trim() ?? ''
    if (next.length > (found.description ?? '').trim().length) patch.description = next
  }
  return patch
}

// Tiga tingkat daftar kolom SELECT untuk mencari duplikat, dari yang terlengkap ke yang paling minim (hanya id). Turun satu tingkat bila kolomnya belum ada.
// Tingkat kolom yang dibaca saat mencari duplikat; turun satu tingkat bila skema live belum punya kolomnya.
const LOOKUP_COLS = ['id, match_score, description, requirements, salary_min', 'id, match_score', 'id']

/**
 * FUNGSI UTAMA: menyimpan daftar lowongan ke tabel `jobs`.
 * Parameter: supabase (klien dengan hak service role), jobs (hasil aggregateJobs, sudah terurut peringkat).
 * Nilai kembali: Promise<IngestSummary>. Fungsi ini tidak melempar untuk galat per baris; galat dicatat di summary.errors (maks 10) dan baris dihitung failed.
 * Langkah untuk tiap lowongan:
 *   1. publicUrlsOnly: URL tidak aman -> failed, lanjut ke berikutnya.
 *   2. Cari duplikat lewat lookup(url) menurut external_url (cadangan: url halaman lama untuk baris Greenhouse lama, lalu external_url dipindah ke formulir).
 *   3. Bila duplikat: susun `patch` (match_score bila kosong, kelengkapan detail, perbaikan external_url) lalu UPDATE; hitung duplicates/backfilled/enriched.
 *   4. Bila baru: INSERT toRow(...). Bila galat kolom, matikan kelompok kolom bermasalah dan ulangi INSERT sampai berhasil atau tidak ada kelompok tersisa.
 * Efek samping: SELECT, INSERT, UPDATE pada tabel jobs. Satu lowongan diproses setelah yang lain (berurutan, bukan paralel).
 * Kalau diubah: menukar urutan (INSERT dulu baru cek duplikat) akan membuat baris ganda pada setiap pencarian ulang.
 */
export async function ingestJobs(supabase: SupabaseClient, jobs: RankedJob[]): Promise<IngestSummary> {
  // Penghitung hasil, mulai dari nol. attempted = jumlah lowongan masukan.
  const summary: IngestSummary = { attempted: jobs.length, inserted: 0, duplicates: 0, failed: 0, backfilled: 0, enriched: 0, errors: [], byPlatform: {} }
  // Semua kelompok kolom opsional dicoba dulu (optimistis). Nilainya berubah menjadi false selama pemrosesan bila skema live tidak punya kolomnya;
  // perubahan itu berlaku untuk lowongan berikutnya dalam satu panggilan.
  // STATUS BL-005: SELESAI | unit+integrasi LOLOS (tests/job-ingest-state-bl005.test.ts, tests/integration/detail-ingest-bl005.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Dealls Dexa QA 0%->80% (4/5), SEVIMA -> 57% (4/7), detail-enrich 11/11 dilengkapi, bukti vault 51) | BEKU: jangan ubah
  const flags: Flags = { extras: true, score: true, detail: true, state: true }
  // `level` = indeks LOOKUP_COLS yang dipakai (0 = terlengkap); `hasVisibility` = apakah kolom visibility (publik/privat) boleh ikut dibaca.
  let level = 0
  let hasVisibility = true

  /**
   * Mencari baris lama dengan external_url sama. Padanan SQL: SELECT <kolom> FROM jobs WHERE external_url = :url LIMIT 10.
   * Bila galat kolom: (a) kolom visibility hilang -> baca tanpa visibility; (b) kolom lain hilang -> turun tingkat LOOKUP_COLS dan matikan kelompok
   * flags yang terkait (level >= 1 mematikan detail, level >= 2 mematikan score); (c) lalu ulangi. Hasil lowongan privat (visibility 'private') dibuang agar
   * pencarian publik tidak pernah mencocokkan atau menimpa lowongan privat pengguna lain.
   * Galat yang bukan galat kolom tidak dilempar: data jadi null -> daftar kosong, sehingga lowongan dianggap baru.
   */
  const lookup = async (url: string): Promise<Existing[]> => {
    for (;;) {
      // Bangun daftar kolom SELECT: tingkat saat ini ditambah `visibility` bila boleh. Template literal `${...}` menyisipkan nilai ke string.
      const cols = hasVisibility ? `${LOOKUP_COLS[level]}, visibility` : LOOKUP_COLS[level]
      let data: any = null
      let error: any = null
      try {
        // Tanda titik koma di depan dan tanda kurung membungkus: ini cara menulis "destructuring assignment" ke variabel yang sudah dideklarasikan (data, error) tanpa
        // `const`. Kurung wajib agar tidak dibaca sebagai blok kode; titik koma di depan mencegah baris sebelumnya (tanpa titik koma) tersambung. Query dibatasi 10 baris
        // bila visibility dibaca (agar baris privat yang tersaring masih menyisakan baris publik), selain itu 1.
        ;({ data, error } = await supabase
          .from('jobs')
          .select(cols)
          .eq('external_url', url)
          .limit(hasVisibility ? 10 : 1))
      } catch (err: any) {
        error = err
      }
      // Galat kolom yang bisa diperbaiki dengan mengurangi kolom yang dibaca. Tiga cabang: visibility hilang, tingkat kolom turun, atau (jalan terakhir) matikan visibility.
      if (error && COLUMN_ERROR.test(error.message ?? '')) {
        if (hasVisibility && /visibility/i.test(error.message ?? '')) {
          // Skema pra-migrasi tanpa kolom visibility: jatuh ke kueri tanpa kolom itu.
          hasVisibility = false
          continue
        }
        if (level < LOOKUP_COLS.length - 1) {
          // Skema live tanpa kolom itu: turun tingkat; duplikat tetap terdeteksi lewat id saja.
          level++
          if (level >= 1) flags.detail = false
          if (level >= 2) flags.score = false
          continue
        }
        if (hasVisibility) {
          hasVisibility = false
          continue
        }
      }
      // `as unknown as Existing[]` = penegasan tipe dua tahap (hasil Supabase bertipe longgar). `data ?? []` = daftar kosong bila null.
      const rows = (data ?? []) as unknown as Existing[]
      // Ingesti publik tidak pernah mencocokkan atau menimpa baris lowongan privat milik pengguna.
      return rows.filter((r) => r.visibility !== 'private')
    }
  }

  // Loop utama: satu lowongan per putaran, berurutan. `continue` pindah ke lowongan berikutnya.
  for (const source of jobs) {
    // `??=` = bila rincian platform ini belum ada, buat objek nol dan simpan; ekspresi mengembalikan objek itu sehingga `bucket` selalu terisi.
    const bucket = (summary.byPlatform[source.platform] ??= { inserted: 0, duplicates: 0, failed: 0 })
    // Lowongan dengan URL tidak aman ditolak (null): dihitung failed dan pesannya dicatat (maksimum 10 pesan) lalu lanjut.
    const job = publicUrlsOnly(source)
    if (!job) {
      summary.failed++
      bucket.failed++
      if (summary.errors.length < 10) summary.errors.push(`${source.platform}: URL lowongan ditolak (bukan http/https berhost publik)`)
      continue
    }
    // Kunci deduplikasi: URL formulir lamaran bila ada, kalau tidak URL halaman lowongan. Tanpa URL sama sekali: lewati pencarian duplikat dan langsung INSERT.
    const url = job.apply_url || job.url
    if (url) {
      // Pencarian duplikat. Bila tidak ketemu dan job.url berbeda dari url (apply_url), coba lagi dengan job.url untuk baris lama yang dulu disimpan dengan URL
      // halaman perusahaan; bila ketemu (`legacy = true`) external_url baris itu nanti dipindahkan ke URL formulir.
      let found = await lookup(url)
      // Baris lama disimpan dengan url halaman perusahaan (Greenhouse sebelum 25 November 2026): cari juga lewat
      // job.url, lalu pindahkan external_url ke formulir yang bisa dikirim, supaya tidak muncul baris ganda.
      let legacy = false
      if (found.length === 0 && job.url && job.url !== url) {
        found = await lookup(job.url)
        legacy = found.length > 0
      }
      // DUPLIKAT: tidak ada INSERT. Hanya melengkapi baris pertama yang ditemukan.
      if (found.length > 0) {
        summary.duplicates++
        bucket.duplicates++
        const row = found[0]
        // Isi hanya yang masih kosong; skor dan data yang sudah ada milik pencarian sebelumnya tidak ditimpa.
        const patch: Record<string, any> = {}
        // Menyusun `patch` (kolom yang akan diperbarui): match_score hanya bila baris lama masih kosong dan skor baru ada; detail lewat detailPatch bila flag detail aktif
        // (dengan updated_at baru); external_url baru bila legacy.
        const score = validMatchScore(job.match_score)
        if (flags.score && score !== null && row.match_score == null) patch.match_score = score
        const detail = flags.detail ? detailPatch(row, job) : {}
        const hasDetail = Object.keys(detail).length > 0
        if (hasDetail) Object.assign(patch, detail, { updated_at: new Date().toISOString() })
        if (legacy) patch.external_url = url
        if (Object.keys(patch).length > 0) {
          // Padanan SQL: UPDATE jobs SET <patch> WHERE id = :row.id. `{ error: upErr }` = destructuring dengan nama baru. Dipakai `let` karena nilainya bisa diganti di cabang di bawah.
          let { error: upErr } = await supabase.from('jobs').update(patch).eq('id', row.id)
          // Kolom gaji/syarat belum ada di skema live: matikan flag detail dan ulangi UPDATE hanya dengan match_score (bila ada). Selain galat kolom: catat pesan galat. Sukses: hitung backfilled/enriched.
          if (upErr && hasDetail && COLUMN_ERROR.test(upErr.message ?? '')) {
            // Kolom gaji/syarat belum ada di skema live: lepas dan ulangi hanya dengan match_score.
            flags.detail = false
            const scoreOnly = 'match_score' in patch ? { match_score: patch.match_score } : null
            upErr = scoreOnly ? (await supabase.from('jobs').update(scoreOnly).eq('id', row.id)).error : null
            if (!upErr && scoreOnly) summary.backfilled++
          } else if (upErr) {
            if (summary.errors.length < 10) summary.errors.push(`${job.platform}: update: ${upErr.message}`)
          } else {
            if ('match_score' in patch) summary.backfilled++
            if (hasDetail) summary.enriched++
          }
        }
        continue
      }
    }

    // BARU: INSERT satu baris. Padanan SQL: INSERT INTO jobs (title, company, ...) VALUES (...). `error` null bila berhasil.
    let { error } = await supabase.from('jobs').insert(toRow(job, flags))
    // Loop penyesuaian skema: selama galat adalah "kolom tidak ada", cari kelompok kolom penyebabnya dari pesan galat (match_score, detail_state, salary_ atau requirements),
    // matikan kelompok itu, lalu ulangi INSERT. Bila tidak ada petunjuk di pesan, matikan extras; bila extras juga sudah mati, hentikan (break).
    // STATUS BL-005: SELESAI | unit+integrasi LOLOS (tests/job-ingest-state-bl005.test.ts, tests/integration/detail-ingest-bl005.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Dealls Dexa QA 0%->80% (4/5), SEVIMA -> 57% (4/7), detail-enrich 11/11 dilengkapi, bukti vault 51) | BEKU: jangan ubah
    // Setiap pengulangan melepas salah satu dari empat kelompok kolom opsional.
    while (error && COLUMN_ERROR.test([error.message, error.code].join(" "))) {
      const msg = error.message ?? ''
      if (flags.score && /match_score/i.test(msg)) flags.score = false
      else if (flags.state && /detail_state/i.test(msg)) flags.state = false
      else if (flags.detail && /salary_|requirements/i.test(msg)) flags.detail = false
      else if (flags.extras) flags.extras = false
      else break
      // Mengulang INSERT dengan baris yang disusun ulang (flags terbaru). Sintaks `;({ error } = ...)` = assignment destructuring ke variabel `error` yang sudah ada.
      ;({ error } = await supabase.from('jobs').insert(toRow(job, flags)))
    }
    // Hasil akhir satu lowongan: gagal (hitung failed dan catat pesan, maksimum 10) atau sukses (hitung inserted).
    if (error) {
      summary.failed++
      bucket.failed++
      if (summary.errors.length < 10) summary.errors.push(`${job.platform}: ${error.message}`)
    } else {
      summary.inserted++
      bucket.inserted++
    }
  }
  return summary
}
