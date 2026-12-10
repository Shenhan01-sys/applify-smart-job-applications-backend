/**
 * services/automation.service.ts: layanan pencarian lowongan lintas portal ("Cari lowongan baru" di halaman /jobs) beserta pencatatan aksinya.
 *
 * PERAN FILE
 * `AutomationService.searchJobs` adalah otak pencarian lowongan. Langkahnya: membaca Pengaturan Otomasi dan skill pengguna, menentukan kata kunci dan lokasi (dari permintaan, pengaturan, atau diturunkan dari profil), meminta `aggregateJobs` mengambil lowongan dari banyak portal,
 * membuang yang kena daftar hitam dan filter pengguna, menyimpan hasilnya ke tabel `jobs` (`ingestJobs`), lalu menjadwalkan pelengkapan detail lowongan di latar, dan mencatat satu baris log "scan".
 * Berkas ini juga memuat fungsi murni untuk menurunkan kata kunci dari profil (`cleanDerivedTitle`, `deriveKeywordsFromProfile`, `deriveProfileSearchTerms`) bagi pengguna baru yang belum mengisi kata kunci.
 * Berkas ini memuat beberapa penanda BEKU (hasil uji end-to-end 4 Des 2026): jangan ubah perilakunya kecuali tugas menyebut berkas ini.
 *
 * POSISI DI ALUR APPLIFY
 * - Dipanggil api/routes/automation.ts pada POST /api/automation/search (`automationService.searchJobs`); `SearchInputError` dijawab 400 (masukan kurang), galat lain 500.
 * - Memanggil services/job-aggregation.service.ts (`aggregateJobs`, `buildSearchHints`), services/job-ingest.service.ts (`ingestJobs`), services/job-detail-ingest.service.ts (`enqueueDetailEnrichment`), services/profile-search-terms.ts, services/profile-relevance.ts, dan mcp/shared/utils.ts (`DEFAULT_SEARCH_LOCATION`).
 * - Klien Supabase dimuat malas dari api/index.ts agar berkas ini bisa diimpor tanpa menyalakan server; tes menyuntikkan klien sendiri.
 *
 * ANALOGI LARAVEL
 * Mirip Service class `JobSearchService` yang membaca model pengaturan pengguna, memanggil beberapa klien HTTP (portal lowongan), menyaring koleksi hasil dengan `->filter()`, menyimpan lewat `upsert`, dan menulis audit log (seperti `activity()->log(...)`).
 *
 * DAFTAR ISI
 * - SearchParams, SearchInputError, KEYWORDS_REQUIRED_MESSAGE: masukan dan galat.
 * - MAX_DERIVED_TITLE_LENGTH, MAX_DERIVED_TITLE_WORDS, DERIVED_SKILL_COUNT, cleanDerivedTitle: pembersih jabatan.
 * - CleanSkill, cleanSkillRows, rankedProfileSkills, deriveKeywordsFromProfile, deriveProfileSearchTerms: penurunan kata kunci dari profil.
 * - DetailEnrichFn, AutomationService (constructor, detailEnrichFn, db, searchJobs, logAction), automationService: kelas layanan dan instans bersama.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Dari mana kata kunci pencarian berasal? Urutannya: yang diketik pengguna, lalu Pengaturan Otomasi, lalu diturunkan dari profil (jabatan sekarang atau terbaru, ditambah skill teratas). Bila semuanya kosong, pencarian ditolak (400), karena pencarian tanpa kata kunci hanya menghasilkan lowongan acak.
 * 2. Kenapa ada dua mode kata kunci, "title" dan "relevance"? Kata kunci ketikan pengguna harus cocok di judul lowongan (mode title). Kueri turunan profil biasanya tidak muncul utuh di judul, jadi dipakai mode relevansi (cukup satu token cocok).
 * 3. Kenapa filter tipe kerja dan level hanya berlaku bila nilainya DIKETAHUI? Nilai bawaan untuk lowongan tanpa petunjuk bukan data nyata; memakainya akan membuang lowongan remote atau hybrid yang sebenarnya cocok.
 * 4. Apakah kegagalan menulis log membatalkan pencarian? Tidak. `logAction` menelan galatnya dan hanya mencatat kode galat singkat.
 */
// Tipe klien Supabase; `import type` berarti hanya untuk pemeriksaan tipe (tidak ada kode yang dimuat saat dijalankan).
import type { SupabaseClient } from '@supabase/supabase-js'  // tipe `SupabaseClient`: bentuk klien Supabase (hanya tipe, hilang saat kompilasi)
// Dari job-aggregation.service.ts: `aggregateJobs` (mengambil dan menggabungkan lowongan dari banyak portal), tipe `AggregateResult` (hasil gabungan), `buildSearchHints` (petunjuk bila hasil sedikit atau kosong).
import { aggregateJobs, AggregateResult, buildSearchHints } from './job-aggregation.service.js'  // agregator pencarian lintas portal (services/job-aggregation.service.ts)
// `DEFAULT_SEARCH_LOCATION`: lokasi bawaan pencarian ("Indonesia, Remote") bila pengguna dan pengaturan tidak mengisi lokasi.
import { DEFAULT_SEARCH_LOCATION } from '../mcp/shared/utils.js'  // lokasi bawaan pencarian bila tak diisi siapa pun (mcp/shared/utils.ts)
// Dari job-ingest.service.ts: `ingestJobs` (menyimpan hasil ke tabel `jobs` dan menghitung skor kecocokan), tipe `IngestSummary` (ringkasan: baru, ganda, gagal, dst.).
import { ingestJobs, IngestSummary } from './job-ingest.service.js'  // penyimpan lowongan ke tabel `jobs` dan ringkasannya (services/job-ingest.service.ts)
// Dari job-detail-ingest.service.ts: `enqueueDetailEnrichment` (melengkapi deskripsi dan syarat lowongan dari halaman portal, di latar) dan tipe `DetailEnrichSummary`.
// STATUS BL-005: SELESAI | unit+integrasi LOLOS (tests/job-detail-ingest-bl005.test.ts, tests/integration/detail-ingest-bl005.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Dealls Dexa QA 0%->80% (4/5), SEVIMA -> 57% (4/7), detail-enrich 11/11 dilengkapi, bukti vault 51) | BEKU: jangan ubah
import { enqueueDetailEnrichment, type DetailEnrichSummary } from './job-detail-ingest.service.js'  // pelengkap detail lowongan di latar (services/job-detail-ingest.service.ts)
// Dari profile-search-terms.ts: `searchableSkillName` (membersihkan nama skill; kosong bila tidak layak dicari) dan `isSearchableSkill` (apakah nama itu teknologi atau perkakas yang dikenal).
import { isSearchableSkill, searchableSkillName } from './profile-search-terms.js'  // penyaring skill yang layak dicari (services/profile-search-terms.ts)
// Dari profile-relevance.ts: `titleSkillPriority` (peringkat skill yang lazim muncul di judul lowongan; angka kecil = lebih lazim) dan tipe `ProfileSearchTerms` (jabatan dan daftar skill pencarian).
import { titleSkillPriority, type ProfileSearchTerms } from './profile-relevance.js'  // peringkat skill di judul lowongan dan tipe istilah pencarian profil (services/profile-relevance.ts)

/**
 * SearchParams: parameter pencarian. `userId` wajib; `keywords`, `location`, `platforms`, `companies` opsional (bila kosong dipakai pengaturan pengguna); `persist` (bawaan true: simpan ke tabel jobs); `limitPerSource` dan `pages` membatasi hasil per portal.
 */
export interface SearchParams {
  keywords?: string  // kata kunci pencarian (opsional)
  location?: string  // lokasi pencarian (opsional)
  platforms?: string[]  // daftar portal yang dicari (kosong = bawaan)
  companies?: Record<string, string[]>  // slug perusahaan per portal ATS: `{ greenhouse: ['gitlab'] }`
  userId: string  // id pengguna pencari (wajib)
  /** Simpan hasil ke tabel jobs (default true). */
  persist?: boolean
  limitPerSource?: number  // jumlah maksimal lowongan per sumber
  /** Halaman hasil per sumber portal (default 1, maksimum 5). */
  pages?: number
}

// SearchInputError: galat masukan pencarian (jawaban HTTP 400). `readonly statusCode = 400` nilai tetap; `readonly code` pada parameter konstruktor otomatis menjadi properti (singkatan TypeScript). `this.name` memberi nama galat yang jelas di log.
/** Permintaan pencarian tidak bisa dijalankan karena masukan pengguna kurang (jawaban HTTP 400). */
export class SearchInputError extends Error {
  readonly statusCode = 400  // status HTTP 400 untuk galat masukan
  constructor(  // konstruktor menerima pesan dan kode galat
    message: string,  // pesan galat yang ditampilkan ke pengguna
    readonly code: string  // kode galat mesin (`readonly` pada parameter otomatis menjadi properti kelas)
  ) {
    super(message)  // panggil konstruktor `Error` dengan pesan
    this.name = 'SearchInputError'  // nama galat untuk log
  }
}

/**
 * KEYWORDS_REQUIRED_MESSAGE: pesan bagi pengguna bila kata kunci tidak ada di permintaan, pengaturan, maupun profil.
 */
export const KEYWORDS_REQUIRED_MESSAGE =
  'Kata kunci pencarian belum ada. Isi jabatan di profil atau kata kunci di Pengaturan Otomasi, lalu coba lagi.'  // pesan bagi pengguna bila kata kunci tak ada di mana pun

// MAX_DERIVED_TITLE_LENGTH = 60 karakter: jabatan lebih panjang dianggap bukan jabatan.
const MAX_DERIVED_TITLE_LENGTH = 60  // jabatan lebih dari 60 karakter dianggap bukan jabatan
/** Jabatan lebih dari ini hampir pasti nama proyek atau kalimat ("Keamanan Pengembang Sistem Deteksi Phishing"), bukan jabatan. */
const MAX_DERIVED_TITLE_WORDS = 4  // jabatan lebih dari 4 kata dianggap nama proyek atau kalimat
// DERIVED_SKILL_COUNT = 3: jumlah skill teratas yang ikut kata kunci cadangan.
/** Banyak skill yang ikut kata kunci cadangan. */
const DERIVED_SKILL_COUNT = 3  // 3 skill teratas ikut kata kunci cadangan

// cleanDerivedTitle: mengambil bagian jabatan dari teks yang mungkin berisi keterangan.
//
// Parameter: `raw` (nilai apa saja). Nilai kembali: jabatan bersih atau string kosong.
// Langkah: bukan string = kosong; rapatkan spasi; potong di pemisah pertama (tanda pisah panjang atau pendek atau garis tegak dikelilingi spasi, tanda hubung berspasi, kurung buka, atau koma) lalu ambil bagian pertama; jabatan diterima hanya bila tidak kosong, paling panjang 60 karakter, dan paling banyak 4 kata yang mengandung huruf atau angka.
/**
 * Jabatan yang layak jadi kata kunci: bagian sebelum keterangan ("Fullstack Developer (Magang) — ERP Pantau Dapur"
 * menjadi "Fullstack Developer"). Kosong bila tetap terlalu panjang untuk disebut jabatan.
 */
export function cleanDerivedTitle(raw: unknown): string {
  if (typeof raw !== 'string') return ''  // bukan teks: kosong
  // Regex pemisah memakai alternasi `|`: (a) tanda pisah panjang/pendek/garis tegak yang dikelilingi spasi, (b) tanda hubung berspasi, (c) kurung buka (spasi di depannya boleh), (d) koma. `[0]` mengambil bagian sebelum pemisah pertama.
  const head = raw.replace(/\s+/g, ' ').split(/\s+[—–|]\s+|\s+-\s+|\s*\(|\s*,\s*/)[0].trim()  // ambil bagian depan sebelum pemisah (tanda pisah, tanda hubung berspasi, kurung buka, atau koma)
  // Regex `/[\p{L}\p{N}]/u` = ada huruf atau angka Unicode (flag `u`); kata hanya berisi simbol tidak dihitung. Operator ternary: lolos semua syarat = `head`, kalau tidak string kosong.
  return head.length > 0 && head.length <= MAX_DERIVED_TITLE_LENGTH && head.split(' ').filter((w) => /[\p{L}\p{N}]/u.test(w)).length <= MAX_DERIVED_TITLE_WORDS ? head : ''  // kembalikan jabatan bila panjang dan jumlah katanya wajar, kalau tidak teks kosong
}

// CleanSkill: satu skill yang sudah dibersihkan (`name`), tingkat kemahiran (`level`), apakah teknologi dikenal (`known`), dan urutan asli (`index`). Catatan: komentar di bawah penanda STATUS ini menjelaskan aturan urutan skill yang dipakai `cleanSkillRows` dan `rankedProfileSkills`.
// STATUS UAT-003: SELESAI | unit+integrasi LOLOS (mcp/__tests__/profile-relevance-uat003b.test.ts, tests/integration/search-profile-uat003b.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru kata kunci kosong, Dealls: 17 dari 17 lowongan software, Footwear Developer hilang, bukti vault 51) | BEKU: jangan ubah
/**
 * Skill profil yang bisa dicari, berurutan menurut prioritas: tingkat kemahiran tertinggi dulu, lalu nama teknologi atau perkakas
 * yang dikenal, lalu urutan asli. Hiasan dibersihkan ("SQL Dasar" jadi "SQL"); kemampuan umum, bahasa, dan skill terlalu panjang dibuang.
 * Tingkat tetap yang utama; di data production tingkat 3, 4, dan 5 terpakai, jadi bukan seri semua. Satu kata umum ("flow", "layout",
 * "team") cukup untuk meloloskan ribuan lowongan, sehingga kueri "Staf Admin User-Centered Flow Canva Responsive Layout" dulu
 * memberi hasil yang tidak nyambung dengan profil.
 */
interface CleanSkill {
  name: string  // nama skill bersih
  level: number  // tingkat kemahiran
  known: boolean  // true bila teknologi atau perkakas yang dikenal
  index: number  // urutan asli di tabel
}

/**
 * cleanSkillRows: membersihkan baris `user_skills`. Parameter: `skillRows` (bisa null). Nilai kembali: larik `CleanSkill`. Tiap baris: nama dibersihkan, tingkat = `Number(proficiency_level ?? 0) || 0`, `known` = apakah nama dikenal; baris dengan nama kosong (skill umum, bahasa, atau terlalu panjang) dibuang.
 */
function cleanSkillRows(skillRows: Array<{ name?: unknown; proficiency_level?: unknown }> | null | undefined): CleanSkill[] {
  return (skillRows ?? [])  // baris null dianggap larik kosong
    .map((r, index) => {  // petakan tiap baris, `index` = urutan asli
      const name = searchableSkillName(r?.name)  // bersihkan nama skill
      return { name, level: Number(r?.proficiency_level ?? 0) || 0, known: name ? isSearchableSkill(name) : false, index }  // objek skill bersih: tingkat (0 bila kosong), dikenal atau tidak, urutan
    })
    .filter((r) => r.name)  // buang yang namanya kosong setelah dibersihkan
}

/**
 * rankedProfileSkills: nama skill terurut: tingkat tertinggi dulu, lalu teknologi dikenal dulu (`Number(b.known) - Number(a.known)`), lalu urutan asli. Tanda `||` di komparator berarti "bila seri, pakai kriteria berikutnya".
 */
function rankedProfileSkills(skillRows: Array<{ name?: unknown; proficiency_level?: unknown }> | null | undefined): string[] {
  return cleanSkillRows(skillRows)  // bersihkan baris skill
    .sort((a, b) => b.level - a.level || Number(b.known) - Number(a.known) || a.index - b.index)  // urutkan: tingkat tertinggi, lalu yang dikenal dulu, lalu urutan asli (`||` jatuh ke pembanding berikutnya bila selisih 0)
    .map((r) => r.name)  // ambil namanya saja
}

/**
 * deriveKeywordsFromProfile: kata kunci cadangan dari profil.
 *
 * Parameter: `profile` (berisi `current_title`), `skillRows`, `latestRoleTitle` (jabatan pekerjaan terbaru). Nilai kembali: teks kata kunci yang dipisah spasi; kosong bila profil belum memuat apa-apa.
 * Langkah: jabatan = jabatan sekarang yang dibersihkan, atau jabatan terbaru bila kosong; ambil 3 skill teratas; gabung jabatan dan skill tanpa duplikat (huruf kecil sebagai kunci) dan tanpa elemen kosong.
 */
/**
 * Kata kunci cadangan dari profil untuk pengguna yang belum mengisi kata kunci: jabatan sekarang (`profiles.current_title`),
 * atau jabatan pengalaman kerja terbaru bila kosong, lalu tiga skill dengan tingkat kemahiran tertinggi (nama teknologi atau
 * perkakas didahulukan bila tingkatnya sama; bahasa, kemampuan umum, dan skill terlalu panjang dilewati; lihat profile-search-terms.ts).
 * Kosong bila profil belum memuat salah satunya.
 */
export function deriveKeywordsFromProfile(
  profile: { current_title?: unknown } | null | undefined,  // profil jabatan saat ini (opsional)
  skillRows: Array<{ name?: unknown; proficiency_level?: unknown }> | null | undefined,  // baris skill pengguna
  latestRoleTitle?: unknown  // jabatan pengalaman kerja terbaru (cadangan)
): string {  // hasil: teks kata kunci
  const title = cleanDerivedTitle(profile?.current_title) || cleanDerivedTitle(latestRoleTitle)  // jabatan dari profil, cadangan dari pengalaman kerja terbaru
  const topSkills = rankedProfileSkills(skillRows).slice(0, DERIVED_SKILL_COUNT)  // ambil 3 skill teratas
  const seen = new Set<string>()  // himpunan huruf kecil untuk membuang duplikat
  const parts: string[] = []  // bagian kata kunci terpilih
  for (const part of [title, ...topSkills]) {  // jabatan lalu skill, berurutan
    const key = part.toLowerCase()  // kunci pembanding huruf kecil
    if (!part || seen.has(key)) continue  // lewati yang kosong atau sudah ada
    seen.add(key)  // catat sudah dipakai
    parts.push(part)  // tambahkan ke hasil
  }
  return parts.join(' ')  // gabungkan dengan spasi
}

/**
 * deriveProfileSearchTerms: bentuk lengkap dari kata kunci profil: jabatan dan SEMUA skill yang bisa dicari (tanpa duplikat), untuk pencarian turunan profil. Berbeda dari `deriveKeywordsFromProfile`: urutan memakai `titleSkillPriority` sebagai pembeda kedua setelah tingkat.
 * Nilai kembali: `{ title, skills }`. Fungsi murni.
 */
// STATUS UAT-003: SELESAI | unit+integrasi LOLOS (mcp/__tests__/profile-relevance-uat003b.test.ts, tests/integration/search-profile-uat003b.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru kata kunci kosong, Dealls: 17 dari 17 lowongan software, Footwear Developer hilang, bukti vault 51) | BEKU: jangan ubah
/**
 * Jabatan dan skill profil yang sama dengan yang membentuk deriveKeywordsFromProfile, tetapi terpisah dan lengkap (semua skill yang bisa
 * dicari, tanpa duplikat). Dipakai pencarian turunan profil: portal dicari per jabatan dan per skill, dan lowongan disaring dengan
 * skill lengkap (lihat services/profile-relevance.ts).
 */
export function deriveProfileSearchTerms(
  profile: { current_title?: unknown } | null | undefined,  // profil jabatan saat ini (opsional)
  skillRows: Array<{ name?: unknown; proficiency_level?: unknown }> | null | undefined,  // baris skill pengguna
  latestRoleTitle?: unknown  // jabatan pengalaman kerja terbaru (cadangan)
): ProfileSearchTerms {  // hasil: jabatan dan daftar skill
  const title = cleanDerivedTitle(profile?.current_title) || cleanDerivedTitle(latestRoleTitle)  // jabatan dari profil, cadangan dari pengalaman kerja terbaru
  const seen = new Set<string>()  // himpunan huruf kecil untuk membuang duplikat
  const skills: string[] = []  // daftar skill hasil
  // Tingkat kemahiran tetap yang utama. Sesama tingkat, skill yang lazim ada di judul lowongan (Java, PHP, Golang) didahulukan
  // karena portal mencari di judul; baru nama teknologi yang dikenal, lalu urutan asli. Kata kunci cadangan (deriveKeywordsFromProfile)
  // tidak memakai urutan ini.
  // Urutan: tingkat tertinggi dulu; sama tingkat, skill yang lazim muncul di judul lowongan (angka prioritas kecil) dulu; lalu teknologi dikenal; lalu urutan asli. `{ ...r, priority }` menyalin objek sambil menambah properti.
  const ranked = cleanSkillRows(skillRows)  // bersihkan baris skill
    .map((r) => ({ ...r, priority: titleSkillPriority(r.name) }))  // tambahkan prioritas skill di judul lowongan (angka kecil = lebih lazim di judul)
    .sort((a, b) => b.level - a.level || a.priority - b.priority || Number(b.known) - Number(a.known) || a.index - b.index)  // urutkan: tingkat, lalu prioritas judul, lalu yang dikenal, lalu urutan asli
  for (const { name } of ranked) {  // proses tiap skill terurut
    const key = name.toLowerCase()  // kunci huruf kecil
    if (seen.has(key)) continue  // lewati duplikat
    seen.add(key)  // catat sudah dipakai
    skills.push(name)  // tambahkan nama skill
  }
  return { title, skills }  // kembalikan jabatan dan skill
}

/**
 * DetailEnrichFn: bentuk fungsi pelengkap detail lowongan (menerima klien database dan daftar lowongan, mengembalikan ringkasan) yang harus langsung kembali (kerja berat dijalankan di latar).
 */
// STATUS BL-005: SELESAI | unit+integrasi LOLOS (tests/job-detail-ingest-bl005.test.ts, tests/integration/detail-ingest-bl005.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Dealls Dexa QA 0%->80% (4/5), SEVIMA -> 57% (4/7), detail-enrich 11/11 dilengkapi, bukti vault 51) | BEKU: jangan ubah
/** Pelengkap detail lowongan ringkasan sesudah penyimpanan (lihat job-detail-ingest.service.ts). Harus langsung kembali. */
export type DetailEnrichFn = (db: SupabaseClient, jobs: Array<{ platform?: string; url?: string; apply_url?: string }>) => Promise<DetailEnrichSummary>  // fungsi: terima klien database dan daftar lowongan, kembalikan ringkasan pelengkapan

/**
 * AutomationService: kelas layanan pencarian. Klien database dan pelengkap detail bisa disuntikkan lewat konstruktor (dipakai tes), sedangkan produksi memakai instans bersama `automationService` di akhir berkas.
 */
export class AutomationService {
  // Konstruktor: `private readonly client?` dan `private readonly opts` pada daftar parameter adalah singkatan TypeScript yang sekaligus mendeklarasikan properti kelas. Bagian `{}` kosong di akhir berarti konstruktor tidak memiliki isi tambahan.
  // STATUS BL-005: SELESAI | unit+integrasi LOLOS (tests/job-detail-ingest-bl005.test.ts, tests/integration/detail-ingest-bl005.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Dealls Dexa QA 0%->80% (4/5), SEVIMA -> 57% (4/7), detail-enrich 11/11 dilengkapi, bukti vault 51) | BEKU: jangan ubah
  /**
   * `client` hanya diisi di tes. Tanpa itu, klien Supabase milik server dimuat saat pertama dipakai
   * (bukan saat modul di-import, supaya modul ini bisa di-import tanpa menyalakan server).
   *
   * `opts.detailEnrich`: pelengkap detail lowongan ringkasan di latar (BL-005). Tanpa isian, aktif di server sungguhan dan
   * mati bila `client` diisi (tes tidak boleh membuka halaman portal); `null` mematikannya; fungsi sendiri dipakai tes yang mengujinya.
   */
  constructor(
    private readonly client?: SupabaseClient,  // klien Supabase suntikan (hanya tes); produksi memakai klien server
    private readonly opts: { detailEnrich?: DetailEnrichFn | null } = {},  // opsi: fungsi pelengkap detail (null = dimatikan)
  ) {}  // badan konstruktor kosong; parameter sudah jadi properti

  // detailEnrichFn: memilih pelengkap detail. Bila opsi diberikan (termasuk null) pakai itu; bila tidak ada klien suntikan (server sungguhan) pakai `enqueueDetailEnrichment`; bila ada klien suntikan (tes) nonaktif, supaya tes tidak membuka halaman portal.
  private detailEnrichFn(): DetailEnrichFn | null {
    if (this.opts.detailEnrich !== undefined) return this.opts.detailEnrich  // opsi diberikan (termasuk null): pakai itu
    return this.client ? null : enqueueDetailEnrichment  // tanpa klien suntikan (server sungguhan) pakai pelengkap asli; dengan klien suntikan (tes) tidak ada
  }

  // db: mengembalikan klien Supabase. `import('../api/index.js')` adalah impor dinamis: modul server baru dimuat saat dibutuhkan, bukan saat berkas ini diimpor.
  private async db(): Promise<SupabaseClient> {
    return this.client ?? ((await import('../api/index.js')).supabase as SupabaseClient)  // klien suntikan, atau klien server dimuat malas lewat impor dinamis
  }

  // searchJobs: mencari lowongan, menyaringnya, dan menyimpannya.
  //
  // Parameter: `params` (SearchParams). Nilai kembali: `AggregateResult` ditambah `ingest` (ringkasan penyimpanan; null bila `persist` false). Melempar `SearchInputError` bila kata kunci kosong.
  // Langkah kerja:
  // 1. Baca paralel `user_automation_settings` (satu baris) dan `user_skills` (nama dan tingkat).
  // 2. Tentukan kata kunci: permintaan, lalu pengaturan, lalu turunan profil (baca `profiles.current_title` dan 5 pengalaman kerja terbaru). Tetap kosong = `SearchInputError`.
  // 3. Tentukan lokasi: permintaan, pengaturan, lalu bawaan "Indonesia, Remote". Tentukan mode kata kunci: ketikan pengguna = `title`, selain itu `relevance`.
  // 4. `aggregateJobs` mengambil dan memeringkat lowongan dari portal.
  // 5. Buang lowongan yang perusahaannya atau katanya masuk daftar hitam, serta yang tipe kerja atau levelnya tidak sesuai (hanya bila nilainya diketahui). Hitung ulang jumlah dan petunjuk.
  // 6. Simpan ke `jobs` bila `persist` bukan false; jadwalkan pelengkapan detail di latar (galatnya hanya dicatat).
  // 7. Catat log aksi "scan" lalu kembalikan hasil.
  // Efek samping: membaca banyak tabel, memanggil portal eksternal, menulis `jobs` dan `application_logs`.
  /**
   * Cari lowongan lintas sumber (klien MCP), terapkan preferensi pengguna
   * (blacklist, tipe kerja), peringkat relevansi terhadap kata kunci + skill
   * pengguna, lalu (opsional) simpan ke tabel jobs. Skill profil (`user_skills`) dibaca di sini, tempat yang
   * sama dengan penyimpanan, dan dipakai untuk skor `match_score` tiap lowongan yang disimpan
   * (lihat job-ingest.service.ts dan relevanceScore di mcp/shared/utils.ts).
   */
  async searchJobs(params: SearchParams): Promise<AggregateResult & { ingest: IngestSummary | null }> {
    // Destrukturisasi: mengambil `userId` dari `params`.
    const { userId } = params  // ambil id pengguna
    const supabase = await this.db()  // klien database

    // Dua query paralel (`Promise.all`). SQL: `SELECT * FROM user_automation_settings WHERE user_id = ? LIMIT 1` dan `SELECT name, proficiency_level FROM user_skills WHERE user_id = ?`. Hasil didestruktur langsung ke `settings` dan `skillRows`.
    const [{ data: settings }, { data: skillRows }] = await Promise.all([  // jalankan dua query sekaligus: pengaturan otomasi dan skill pengguna
      supabase.from('user_automation_settings').select('*').eq('user_id', userId).maybeSingle(),  // SELECT * FROM user_automation_settings WHERE user_id = ? LIMIT 1
      supabase.from('user_skills').select('name, proficiency_level').eq('user_id', userId),  // SELECT name, proficiency_level FROM user_skills WHERE user_id = ?
    ])

    // Kata kunci: dari permintaan, lalu Pengaturan Otomasi, lalu (pengguna baru) dari profil. Kosong semua = 400,
    // karena pencarian tanpa kata kunci hanya menghasilkan lowongan acak yang tidak relevan.
    // Tiga sumber kata kunci: `fromRequest` (ketikan, dipangkas), `fromSettings` (larik `search_keywords` dari pengaturan, hanya string tak kosong, digabung spasi). Yang pertama tidak kosong dipakai (`||`).
    const fromRequest = typeof params.keywords === 'string' ? params.keywords.trim() : ''  // kata kunci dari permintaan (dipangkas), kosong bila bukan teks
    const fromSettings = Array.isArray(settings?.search_keywords)  // kata kunci dari pengaturan: larik `search_keywords` disaring ke teks tak kosong lalu digabung spasi
      ? settings.search_keywords.filter((k: unknown) => typeof k === 'string' && k.trim()).join(' ').trim()  // ambil teks tak kosong lalu gabung dengan spasi
      : ''  // bukan larik: kosong
    let keywords = fromRequest || fromSettings  // permintaan didahulukan, cadangan pengaturan
    // Sumber kata kunci dicatat untuk log dan penentuan mode. Nilai awal 'request' atau 'settings'; menjadi 'profile' bila turunan profil dipakai.
    let keywordsSource: 'request' | 'settings' | 'profile' = fromRequest ? 'request' : 'settings'  // catat asal kata kunci
    // Hanya terisi untuk kueri turunan profil: portal dicari per jabatan dan skill, hasil disaring dengan bidang profil.
    let profileQuery: ProfileSearchTerms | undefined  // istilah pencarian profil (hanya untuk kueri turunan profil)
    // Jalur cadangan untuk pengguna yang belum mengisi kata kunci: turunkan dari profil. SQL: `SELECT current_title FROM profiles WHERE id = ?` dan `SELECT role_title, is_current, start_date FROM work_experiences WHERE user_id = ? ORDER BY start_date DESC LIMIT 5`.
    if (!keywords) {  // kata kunci tetap kosong: turunkan dari profil
      // Hanya kolom yang ada: `profiles` tidak punya `headline`. Memilihnya membuat kueri gagal, `data` null, dan jabatan
      // tidak pernah ikut kata kunci (log scan production sampai 1 Des 2026 hanya memuat skill).
      const [{ data: profile, error: profileError }, { data: roles }] = await Promise.all([  // dua query sekaligus: jabatan profil dan pengalaman kerja terbaru
        supabase.from('profiles').select('current_title').eq('id', userId).maybeSingle(),  // SELECT current_title FROM profiles WHERE id = ? LIMIT 1
        supabase  // query pengalaman kerja:
          .from('work_experiences')  // tabel pengalaman kerja
          .select('role_title, is_current, start_date')  // kolom yang diambil
          .eq('user_id', userId)  // hanya milik pengguna ini
          .order('start_date', { ascending: false })  // terbaru dulu menurut tanggal mulai
          .limit(5),  // ambil 5 saja
      ])
      // Galat membaca profil hanya diperingatkan di log; pencarian lanjut tanpa jabatan.
      if (profileError) console.warn('[search] profil tidak terbaca untuk kata kunci:', profileError.message)
      const roleRows = (roles ?? []) as Array<{ role_title?: unknown; is_current?: unknown }>  // baris pengalaman kerja (kosong bila null)
      // Jabatan pengalaman kerja terbaru: yang berstatus sedang berjalan (`is_current === true`) bila ada, kalau tidak yang paling baru menurut tanggal mulai (elemen pertama).
      const latestRole = (roleRows.find((r) => r.is_current === true) ?? roleRows[0])?.role_title  // jabatan yang sedang berjalan, cadangan yang paling baru
      keywords = deriveKeywordsFromProfile(profile, skillRows, latestRole)  // susun kata kunci dari jabatan dan skill teratas
      keywordsSource = 'profile'  // catat asal kata kunci: profil
      // Kueri turunan profil (`profileQuery`): jabatan dan seluruh skill untuk pencarian per portal dan penyaringan hasil.
      // STATUS UAT-003: SELESAI | unit+integrasi LOLOS (mcp/__tests__/profile-relevance-uat003b.test.ts, tests/integration/search-profile-uat003b.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru kata kunci kosong, Dealls: 17 dari 17 lowongan software, Footwear Developer hilang, bukti vault 51) | BEKU: jangan ubah
      profileQuery = deriveProfileSearchTerms(profile, skillRows, latestRole)  // susun istilah pencarian profil
    }
    // Tetap kosong sesudah semua jalur: lempar galat masukan (rute menjawab 400 dengan pesan yang bisa ditindaklanjuti).
    if (!keywords) throw new SearchInputError(KEYWORDS_REQUIRED_MESSAGE, 'keywords_required')
    // Penentuan lokasi di bawah (UAT-040): `fromRequestLocation`, `fromSettingsLocation`, lalu `DEFAULT_SEARCH_LOCATION`; `locationSource` dicatat untuk log.
    // STATUS UAT-040: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (mcp/__tests__/location-default-remote.test.ts, tests/location-default-service.test.ts) | E2E BELUM
    // Lokasi: isian permintaan, lalu Pengaturan Agen, lalu bawaan "Indonesia, Remote" (Indonesia atau remote yang tidak dibatasi
    // ke negara lain). Isian kosong atau spasi dianggap tidak diisi: dulu string kosong lolos operator `??`, berarti "tanpa filter"
    // di satu jalur dan "Indonesia saja" di jalur lain, dan pengguna tidak diberi tahu keduanya. "any" tetap tanpa filter.
    const fromRequestLocation = typeof params.location === 'string' ? params.location.trim() : ''
    const fromSettingsLocation = typeof settings?.search_location === 'string' ? settings.search_location.trim() : ''  // lokasi dari pengaturan
    const location = fromRequestLocation || fromSettingsLocation || DEFAULT_SEARCH_LOCATION  // urutan prioritas: permintaan, pengaturan, bawaan
    const locationSource: 'request' | 'settings' | 'default' = fromRequestLocation ? 'request' : fromSettingsLocation ? 'settings' : 'default'  // catat asal lokasi
    // Daftar nama skill untuk pemeringkatan; `filter(Boolean)` membuang nama kosong. `(s: any)` melepas pengecekan tipe karena bentuk baris Supabase tidak diketik.
    const skills = (skillRows ?? []).map((s: any) => s.name).filter(Boolean)  // nama-nama skill tanpa yang kosong
    // Daftar hitam dalam huruf kecil untuk perbandingan tak peka huruf: perusahaan (cocok persis), kata (cocok di judul atau deskripsi), serta filter tipe kerja dan level pengalaman dari pengaturan.
    const blacklistCompanies = (settings?.blacklist_companies ?? []).map((c: string) => c.toLowerCase())  // perusahaan terlarang huruf kecil
    const blacklistWords = (settings?.blacklist_words ?? []).map((w: string) => w.toLowerCase())  // kata terlarang huruf kecil
    const workTypes: string[] = settings?.work_type_filter ?? []  // filter tipe kerja pengguna
    const levels: string[] = settings?.experience_level_filter ?? []  // filter tingkat pengalaman pengguna

    // Mode kata kunci (UAT-038): `title` bila sumbernya ketikan pengguna, selain itu `relevance`.
    // STATUS UAT-038: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (mcp/__tests__/greenhouse-discovery.test.ts) | E2E BELUM
    // Kata kunci ketikan pengguna harus cocok di judul lowongan ATS. Kueri turunan profil/Pengaturan Otomasi (jabatan + skill)
    // jarang muncul utuh di judul, jadi tetap memakai mode relevansi (cukup satu token), seperti perbaikan 1 Des 2026.
    const keywordMode = keywordsSource === 'request' ? 'title' : 'relevance'  // ketikan pengguna: 'title' (ketat); selain itu 'relevance' (longgar)
    // Pemanggilan agregator: gabungan parameter pencarian, profil, dan pengaturan (gaji dan lama pengalaman diteruskan untuk penilaian relevansi). Hasilnya berisi lowongan, statistik per portal, dan petunjuk.
    const result = await aggregateJobs({
      keywords,  // kata kunci
      keywordMode,  // mode kata kunci
      profileQuery,  // istilah pencarian profil
      location,  // lokasi
      platforms: params.platforms,  // portal yang dicari
      companies: params.companies,  // slug perusahaan per portal
      skills,  // skill untuk penilaian relevansi
      workTypes,  // filter tipe kerja
      experienceLevels: levels,  // filter tingkat pengalaman
      desiredSalary: typeof settings?.desired_salary === 'number' ? settings.desired_salary : null,  // gaji yang diinginkan (hanya bila angka)
      yearsOfExperience: settings?.years_of_experience ?? null,  // lama pengalaman dari pengaturan
      limitPerSource: params.limitPerSource,  // batas per sumber
      pages: params.pages,  // jumlah halaman per sumber
    })

    // Penyaringan hasil: perusahaan dan kata terlarang membuang lowongan; filter tipe kerja dan level hanya berlaku bila nilainya diketahui dari sumber.
    result.jobs = result.jobs.filter((j) => {
      if (blacklistCompanies.includes((j.company ?? '').toLowerCase())) return false  // perusahaan terlarang: buang lowongan
      const text = `${j.title} ${j.description}`.toLowerCase()  // teks judul dan deskripsi huruf kecil
      if (blacklistWords.some((w: string) => text.includes(w))) return false  // memuat kata terlarang: buang
      // Tipe kerja dan level hanya dipakai membuang lowongan bila nilainya DIKETAHUI dari sumber. Nilai bawaan
      // ('on-site', 'mid') untuk lowongan tanpa petunjuk tidak boleh membuang lowongan dari filter remote/hybrid.
      // Penanda kosong (klien lama) dianggap diketahui.
      if (workTypes.length && j.work_type && j.work_type_known !== false && !workTypes.includes(j.work_type)) return false  // filter tipe kerja hanya berlaku bila tipe lowongan dikenal dari sumber
      if (levels.length && j.experience_level && j.experience_level_known !== false && !levels.includes(j.experience_level)) return false  // filter tingkat pengalaman dengan syarat sama
      return true  // lolos semua filter
    })
    // Jumlah hasil dihitung ulang setelah penyaringan.
    result.total = result.jobs.length  // hitung ulang jumlah hasil
    // Petunjuk dihitung ulang sesudah blacklist dan filter pengguna, supaya jumlah hasil yang dipakai sama dengan yang tampil.
    result.hints = buildSearchHints({  // hitung petunjuk pencarian dari hasil akhir
      keywords,  // kata kunci
      locFilter: result.query.location === 'any' ? '' : result.query.location,  // lokasi filter; 'any' berarti tanpa filter
      jobsKept: result.jobs.length,  // jumlah lowongan yang tersisa
      stats: result.stats,  // statistik per portal
      profileTitle: profileQuery?.title,  // jabatan profil
    })

    // Penyimpanan ke tabel `jobs` (bila `persist` bukan false); hasilnya ringkasan: baru, ganda, gagal, dilengkapi ulang.
    const ingest = params.persist === false ? null : await ingestJobs(supabase, result.jobs)  // simpan hasil ke tabel jobs kecuali `persist` false
    // Pelengkapan detail lowongan dijadwalkan sesudah penyimpanan dan dijalankan di latar; kegagalan menjadwalkannya hanya dicatat (peringatan, dipotong 160 karakter) dan tidak menggagalkan pencarian.
    // STATUS BL-005: SELESAI | unit+integrasi LOLOS (tests/job-detail-ingest-bl005.test.ts, tests/integration/detail-ingest-bl005.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Dealls Dexa QA 0%->80% (4/5), SEVIMA -> 57% (4/7), detail-enrich 11/11 dilengkapi, bukti vault 51) | BEKU: jangan ubah
    // Jawaban pencarian menunggu pemilihan kandidat yang dibatasi waktunya. Detail dari portal menyusul di latar.
    const detailEnrich = ingest ? this.detailEnrichFn() : null  // siapkan pelengkap detail bila ada hasil simpan
    if (ingest && detailEnrich) {  // jalankan pelengkap detail hanya bila tersedia
      try {  // galat pelengkap detail tidak boleh menggagalkan pencarian
        ingest.detail = await detailEnrich(supabase, result.jobs)  // lengkapi detail lowongan dan simpan ringkasannya
      } catch (err) {  // gagal dijadwalkan: hanya peringatan
        console.warn('[search] pelengkapan detail lowongan gagal dijadwalkan:', String((err as any)?.message ?? err).slice(0, 160))  // log peringatan (dipotong 160 karakter)
      }
    }

    // Satu baris log "scan" ke `application_logs` untuk audit dan statistik: kata kunci, sumber kata kunci, lokasi, portal, jumlah hasil, kode petunjuk, statistik per portal, dan ringkasan penyimpanan. Tidak ada data rahasia di dalamnya.
    await this.logAction(userId, 'scan', 'multiple', '', '', 'success', {  // tulis log aksi 'scan' ke application_logs
      keywords,  // kata kunci
      keywords_source: keywordsSource,  // asal kata kunci
      location,  // lokasi
      location_source: locationSource,  // asal lokasi
      platforms: result.query.platforms,  // portal yang dicari
      // 'title': kata kunci ketikan harus cocok di judul ATS. 'relevance': kueri profil, cocok sebagian lolos.
      keyword_mode: keywordMode,
      // Portal yang kueri utuhnya kosong sehingga pencarian diulang per kata.
      token_fallback: result.stats.filter((s) => s.tokenFallback).map((s) => s.platform),  // portal yang pencariannya diulang per kata
      results_count: result.total,  // jumlah hasil
      hints: result.hints.map((h) => h.code),  // kode petunjuk
      stats: result.stats.map((s) => ({ platform: s.platform, fetched: s.fetched, kept: s.afterFilter, errors: s.errors.length, ...(s.queries ? { queries: s.queries } : {}), ...(s.droppedByProfile ? { dropped_profile: s.droppedByProfile } : {}) })),  // statistik ringkas per portal
      // Ringkasan penyimpanan untuk log: `...(kondisi ? {...} : {})` menambahkan properti `detail` hanya bila ada.
      // STATUS BL-005: SELESAI | unit+integrasi LOLOS (tests/job-detail-ingest-bl005.test.ts, tests/integration/detail-ingest-bl005.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Dealls Dexa QA 0%->80% (4/5), SEVIMA -> 57% (4/7), detail-enrich 11/11 dilengkapi, bukti vault 51) | BEKU: jangan ubah
      ingest: ingest  // ringkasan penyimpanan untuk log
        ? {  // ada ringkasan: ...
            inserted: ingest.inserted,  // ... jumlah baru
            duplicates: ingest.duplicates,  // ... jumlah duplikat
            failed: ingest.failed,  // ... jumlah gagal
            backfilled: ingest.backfilled,  // ... jumlah dilengkapi dari data lama
            enriched: ingest.enriched,  // ... jumlah diperkaya
            ...(ingest.detail ? { detail: ingest.detail } : {}),  // ... ringkasan detail hanya bila ada
          }
        : null,  // tanpa penyimpanan: null
    })

    // Mengembalikan hasil agregasi ditambah ringkasan penyimpanan.
    return { ...result, ingest }  // kembalikan hasil agregasi plus ringkasan penyimpanan
  }

  /**
   * logAction: menulis satu baris ke `application_logs`.
   *
   * Parameter: `userId`, `action`, `platform`, `jobId`, `jobTitle`, `status`, `details` (opsional, JSON). Nilai kembali: tidak ada (`Promise<void>`). Padanan SQL: `INSERT INTO application_logs (user_id, action, platform, job_id, job_title, status, details) VALUES (...)`.
   * Galat apa pun ditelan: hanya kode atau pesan galat singkat (dipotong 120 karakter) yang dicatat di log server, supaya kegagalan pencatatan tidak membatalkan pencarian.
   */
  async logAction(
    userId: string,  // id pengguna
    action: string,  // jenis aksi (mis. 'scan')
    platform: string,  // platform
    jobId: string,  // id lowongan
    jobTitle: string,  // judul lowongan
    status: string,  // status (mis. 'success')
    details?: any  // rincian tambahan (JSON)
  ) {
    try {  // galat tidak boleh menjatuhkan pemanggil
      const supabase = await this.db()  // klien database
      await supabase.from('application_logs').insert({  // INSERT INTO application_logs (user_id, action, platform, job_id, job_title, status, details) VALUES (...)
        user_id: userId,  // pemilik log
        action,  // jenis aksi
        platform,  // platform
        job_id: jobId,  // id lowongan
        job_title: jobTitle,  // judul lowongan
        status,  // status
        details,  // rincian JSON
      })
    } catch (error) {  // gagal menulis log: hanya dicatat di konsol
      console.error('Failed to log action:', String((error as any)?.code ?? (error as any)?.message ?? 'db_error').slice(0, 120))  // cetak kode galat saja (dipotong 120 karakter)
    }
  }
}

// Instans bersama (singleton) yang dipakai rute; tanpa klien suntikan, sehingga klien Supabase server dimuat saat pertama dipakai.
export const automationService = new AutomationService()
