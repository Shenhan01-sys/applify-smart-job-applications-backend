// mcpRegistry = objek tunggal (singleton) berisi semua klien sumber lowongan (Greenhouse, Dealls, dst.),
// mirip service container Laravel yang menyimpan banyak driver. BoardEntry = tipe satu papan ATS
// ({ slug, name?, source? }). Keduanya dari services/mcp-registry.ts.
/*
 * =====================================================================================================
 * services/job-aggregation.service.ts  |  AGREGATOR PENCARIAN LOWONGAN LINTAS SUMBER
 * =====================================================================================================
 *
 * PERAN FILE
 *   Inti fitur "Cari lowongan baru" di Applify. Satu panggilan aggregateJobs() menanyakan banyak sumber
 *   lowongan sekaligus (portal seperti Dealls, Kalibrr, JobStreet, Glints, LinkedIn, dan papan karier
 *   perusahaan lewat ATS seperti Greenhouse, Lever, Ashby), menyeragamkan hasilnya, menyaring (kata
 *   kunci, bidang profil, lokasi), memberi skor, mengurutkan, membuang duplikat antarsumber, lalu
 *   mengembalikan satu daftar terurut + statistik per sumber + petunjuk (hints) bila hasilnya sedikit.
 *   File ini MURNI: tidak membaca/menulis database dan tidak memakai LLM. Penyimpanan ke tabel `jobs`
 *   adalah tugas services/job-ingest.service.ts.
 *
 *   ATS = Applicant Tracking System, yaitu sistem rekrutmen perusahaan yang punya API publik daftar
 *   lowongan per perusahaan (satu "papan" / board per perusahaan). Portal = situs agregator lowongan
 *   (Dealls, Kalibrr, dst.) yang dicari lewat endpoint pencariannya.
 *
 * POSISI DI ALUR APPLIFY
 *   Frontend /jobs, tombol "Cari lowongan baru"
 *     -> POST /api/automation/search          (api/routes/automation.ts, handler app.post('/search'))
 *     -> automationService.searchJobs()       (services/automation.service.ts)
 *     -> aggregateJobs()                      <== FILE INI
 *          -> mcpRegistry.get(nama)           (services/mcp-registry.ts) menghasilkan klien tiap sumber
 *          -> client.searchJobs(...)          (mcp/<sumber>/index.ts, HTTP ke portal / API ATS)
 *          -> rankJobC1()                     (services/job-ranking.service.ts) skor hybrid C1
 *          -> buildProfileFilter / buildProfileQueryPlan (services/profile-relevance.ts)
 *     -> ingestJobs()                         (services/job-ingest.service.ts) simpan ke tabel jobs
 *   Selain lewat route itu, file ini juga dipanggil oleh MCP server (mcp/server.ts) dan skrip smoke test
 *   (mcp/smoke-portals.ts). Tidak ada route lain yang memanggilnya langsung.
 *
 * ANALOGI LARAVEL
 *   Mirip satu Service class (app/Services/JobAggregator.php) yang memanggil banyak API eksternal lewat
 *   HTTP client, menggabungkan hasilnya jadi satu Collection, lalu mengurutkannya. Bedanya, di sini
 *   tidak ada Eloquent/DB sama sekali; Controller-nya adalah api/routes/automation.ts.
 *
 * DAFTAR ISI
 *   AggregateParams        masukan aggregateJobs (kata kunci, lokasi, platform, skill, ...)
 *   MAX_PAGES, DEFAULT_MAX_BOARDS, ATS_BOARD_CONCURRENCY, ATS_SOURCE_DEADLINE_MS, PAGE_DELAY_MS  batas
 *   RankedJob / SourceStat / SearchHint / AggregateResult   bentuk data keluaran
 *   byRelevanceThenDate, byKeywordThenRelevance, byProfileFitThenKeyword   tiga pembanding urutan
 *   perBoardCap, capPerBoard   pembatas agar satu papan besar tidak memenuhi seluruh hasil
 *   buildSearchHints       pesan saran untuk pengguna saat hasil sedikit
 *   searchPortalPage       satu halaman pencarian portal (bisa multi-kueri untuk pencarian dari profil)
 *   aggregateJobs          fungsi utama
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 *   T: Apakah peringkat lowongan memakai AI?
 *   J: Tidak. Skornya deterministik (hitung kecocokan kata kunci di judul bobot 3 dan deskripsi bobot 1,
 *      plus skor hybrid C1 di job-ranking.service.ts). Siapa pun bisa menghitung ulang dari data yang
 *      sama dan hasilnya sama. LLM baru dipakai di tahap lain (menyusun lamaran), bukan di sini.
 *   T: Kalau satu sumber error atau lambat, apakah seluruh pencarian gagal?
 *   J: Tidak. Galat satu sumber dicatat di stat.errors sumber itu dan sumber lain tetap jalan. Untuk
 *      ATS ada batas waktu 45 detik (ATS_SOURCE_DEADLINE_MS): papan yang belum sempat dimulai dilewati.
 *   T: Kenapa tiap papan ATS dibatasi jumlah hasilnya (perBoardCap)?
 *   J: Tanpa batas, satu papan besar (kasus nyata: satu papan dengan 157 judul "software engineer")
 *      mengisi seluruh slot sehingga perusahaan lain tidak pernah muncul.
 *   T: Mengapa lowongan yang location_eligible === false tidak dibuang?
 *   J: Hanya diurutkan paling bawah. Pengguna yang memilih "any" tetap boleh melihat semuanya.
 */
import { mcpRegistry, BoardEntry } from './mcp-registry.js'
// Tipe dari mcp/shared/types.ts. JobPosting = bentuk satu lowongan yang sudah diseragamkan. MCPResponse =
// amplop jawaban klien { success, data?, error? }. BaseMCPClient = kelas dasar klien sumber.
// `type` di depan nama berarti impor khusus tipe (dihapus saat kompilasi, tidak ada di JavaScript akhir).
// ClientSearchParams = alias dari SearchParams milik klien, diberi alias supaya tidak bentrok nama.
import { JobPosting, MCPResponse, type BaseMCPClient, type SearchParams as ClientSearchParams } from '../mcp/shared/types.js'
// Pembantu murni di mcp/shared/utils.ts: lokasi bawaan, pembanding skor kata kunci, penghitung skor
// kata kunci/relevansi, pemecah kata kunci jadi token, penyaring kata kunci dan lokasi, serta
// mapWithConcurrency (menjalankan tugas async dengan batas jumlah serentak). KeywordMode = 'title' | 'relevance'.
import { DEFAULT_SEARCH_LOCATION, compareKeywordScore, keywordScore, keywordTokens, mapWithConcurrency, matchScoreOf, matchesKeywords, matchesLocation, matchesPortalKeywords, relevanceScore, requiredKeywordTokens, splitLocations, type KeywordMode } from '../mcp/shared/utils.js'
// rankJobC1 = penghitung skor peringkat hybrid "C1" (0..100) per lowongan; RankBreakdown = rincian skornya.
// Dari services/job-ranking.service.ts.
import { rankJobC1, type RankBreakdown } from './job-ranking.service.js'
// Pencarian turunan profil (services/profile-relevance.ts): batas jumlah kueri portal, pembuat saringan
// bidang profil, pembuat rencana kueri (jabatan, padanan, skill), dan tipe istilah pencarian profil.
// STATUS UAT-003: SELESAI | unit+integrasi LOLOS (mcp/__tests__/profile-relevance-uat003b.test.ts, tests/integration/search-profile-uat003b.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru kata kunci kosong, Dealls: 17 dari 17 lowongan software, Footwear Developer hilang, bukti vault 51) | BEKU: jangan ubah
import { MAX_PROFILE_QUERIES, buildProfileFilter, buildProfileQueryPlan, type ProfileSearchTerms } from './profile-relevance.js'

/**
 * Job Aggregation Service — mengagregasi lowongan lintas sumber (klien MCP),
 * menormalkan, memfilter lokasi/kata kunci, menghapus duplikat, dan
 * memeringkat dengan skor relevansi deterministik (weighted keyword overlap).
 * Kata kunci bersifat relevansi, bukan AND: lowongan yang cocok sebagian tetap lolos, dan yang cocok dengan semua
 * token diurutkan paling atas (lihat keywordScore dan byKeywordThenRelevance).
 *
 * Murni (tanpa akses DB) supaya bisa dipakai oleh API Fastify, MCP server,
 * worker, maupun skrip smoke test. Penyimpanan ke tabel `jobs` ada di
 * job-ingest.service.ts.
 */

/**
 * Masukan untuk aggregateJobs(). Semua field opsional; yang kosong memakai bawaan yang dijelaskan di
 * komentar tiap field. Dibuat oleh AutomationService.searchJobs (kata kunci/lokasi dari permintaan atau
 * Pengaturan Otomasi pengguna, skill dari tabel user_skills), atau langsung oleh MCP server.
 * Analogi Laravel: seperti array hasil $request->validated() yang dikirim ke sebuah Service.
 */
export interface AggregateParams {
  keywords?: string  // kata kunci jabatan yang diketik pengguna
  /** Default 'Indonesia'. Isi 'any' untuk tanpa filter lokasi. */
  location?: string
  /** Default: semua sumber non-browser (LinkedIn butuh sesi sehingga opt-in). */
  platforms?: string[]
  /** Override papan ATS per sumber, mis. { greenhouse: ['acommerce'] }. */
  companies?: Record<string, string[]>
  /** Skill kandidat untuk pembobotan relevansi. */
  skills?: string[]
  /** Preferensi tipe kerja (remote/hybrid/on-site) untuk peringkat C1. */
  workTypes?: string[]
  /** Preferensi level pengalaman untuk penalti seniority mismatch C1. */
  experienceLevels?: string[]
  /** Target gaji kandidat (opsional). */
  desiredSalary?: number | null
  /** Tahun pengalaman kandidat untuk deteksi level senioritas. */
  yearsOfExperience?: number | string | null
  /** Timestamp acuan (ms) untuk determinisme freshness dalam pengujian. */
  nowMs?: number
  /** Batas lowongan per sumber setelah filter (default 25). Sumber ATS: paling banyak perBoardCap(limit) per papan (UAT-047). */
  limitPerSource?: number
  /** Batas papan per sumber ATS (default DEFAULT_MAX_BOARDS = 30; semula 8, sehingga papan ke-9 dan seterusnya tidak pernah dipindai). */
  maxBoardsPerSource?: number
  /**
   * Cara sumber ATS menyaring `keywords` (lihat matchesKeywords). Default 'title': kata kunci yang diketik pengguna harus
   * cocok di judul. 'relevance' untuk kueri turunan profil atau Pengaturan Otomasi (cukup satu token cocok).
   */
  keywordMode?: KeywordMode
  /** Batas waktu (ms) memulai papan baru pada satu sumber ATS (default ATS_SOURCE_DEADLINE_MS). Papan yang belum mulai dilewati. */
  sourceDeadlineMs?: number
  /** Jumlah halaman hasil per sumber portal (default 1, maksimum MAX_PAGES). Sumber ATS tidak memakainya. */
  pages?: number
  // STATUS UAT-003: SELESAI | unit+integrasi LOLOS (mcp/__tests__/profile-relevance-uat003b.test.ts, tests/integration/search-profile-uat003b.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru kata kunci kosong, Dealls: 17 dari 17 lowongan software, Footwear Developer hilang, bukti vault 51) | BEKU: jangan ubah
  /**
   * Diisi hanya bila `keywords` diturunkan dari profil (bukan diketik pengguna): jabatan dan skill profil. Portal dicari dengan
   * beberapa kueri (jabatan, padanannya, tiap skill teratas) dan lowongan yang hanya cocok lewat kata jabatan umum ('Developer')
   * dibuang (lihat services/profile-relevance.ts). Kosong = perilaku lama.
   */
  profileQuery?: ProfileSearchTerms
}

// Batas keras jumlah halaman hasil per sumber portal (route /search juga membatasi pages maksimum 5).
// Kalau diubah: angka lebih besar berarti pencarian lebih lama dan lebih banyak permintaan ke portal.
export const MAX_PAGES = 5
/**
 * Batas papan per sumber ATS dan konkurensinya. Greenhouse kini punya 28 papan (config/job-boards.json); dengan batas 8
 * lama, hanya delapan papan pertama yang dipindai. Tiap papan Greenhouse memakai satu permintaan daftar ringan ditambah
 * paling banyak 10 permintaan detail, jadi enam papan serentak berarti sampai sekitar 30 permintaan serentak.
 */
export const DEFAULT_MAX_BOARDS = 30
// Jumlah papan ATS yang dipindai serentak per sumber (dipakai sebagai argumen mapWithConcurrency di aggregateJobs).
export const ATS_BOARD_CONCURRENCY = 6
// 45_000 = 45.000 ms (garis bawah hanya pemisah ribuan agar mudah dibaca). Kalau diubah: lebih kecil berarti lebih banyak papan dilewati, lebih besar berarti pencarian bisa lebih lama.
/**
 * Setelah selisih waktu ini sejak sumber ATS mulai, papan yang belum dimulai dilewati dan dicatat sebagai galat sumber
 * (hasil papan lain tetap dipakai). Menjaga pencarian tetap selesai walau API satu perusahaan lambat.
 */
export const ATS_SOURCE_DEADLINE_MS = 45_000
// Number(undefined) = NaN, jadi bila env SEARCH_PAGE_DELAY_MS tidak diisi hasilnya NaN dan bawaan 800 ms dipakai.
// Nilai negatif atau bukan angka juga ditolak. Tes menyetelnya ke 0 supaya tidak menunggu.
/** Jeda antarhalaman pada sumber yang sama (ms). Diubah lewat env supaya tes tidak menunggu. */
const rawPageDelay = Number(process.env.SEARCH_PAGE_DELAY_MS)
// Jeda (ms) antarhalaman pada portal yang sama supaya tidak membanjiri portal dengan permintaan beruntun.
const PAGE_DELAY_MS = Number.isFinite(rawPageDelay) && rawPageDelay >= 0 ? rawPageDelay : 800
// Menunggu `ms` milidetik. Bila ms <= 0, langsung mengembalikan Promise yang sudah selesai (tanpa timer).
// `new Promise<void>(...)` = Promise yang tidak membawa nilai; setTimeout memanggil resolve `r` setelah jeda.
// Catatan: ada juga `sleep` di mcp/shared/utils.ts, tetapi yang ini sengaja lokal (tidak diimpor) karena memperlakukan 0 secara khusus.
const sleep = (ms: number) => (ms > 0 ? new Promise<void>((r) => setTimeout(r, ms)) : Promise.resolve())

/**
 * Satu lowongan hasil agregasi: semua field JobPosting (judul, perusahaan, lokasi, dst.) ditambah
 * field skor dan penanda yang dihitung di sini. Bentuk inilah yang dikirim ke frontend lewat
 * POST /api/automation/search dan disimpan ke tabel `jobs` oleh job-ingest.service.ts.
 * `extends` = pewarisan tipe TypeScript (interface baru memuat semua field interface induk).
 */
export interface RankedJob extends JobPosting {
  platform: string  // nama sumber (jobstreet, dealls, dan seterusnya)
  relevance: number  // skor relevansi lama (kata kunci ditambah skill)
  /** Skor peringkat hybrid C1 (0..100), atau null bila tidak ada dasar kecocokan. */
  rank_score?: number | null
  /** Alasan skor C1 yang mudah diaudit pengguna (camelCase & snake_case untuk kompatibilitas UI/API). */
  score_reasons?: string[]
  scoreReasons?: string[]  // salinan score_reasons dengan nama camelCase untuk frontend
  score_breakdown?: RankBreakdown  // rincian skor C1 per komponen
  /**
   * Nilai untuk kolom `jobs.match_score`: relevance bulat 0-100, atau null bila pencarian tidak punya kata
   * kunci dan pengguna tidak punya skill (tidak ada yang dibandingkan). Disimpan oleh job-ingest.service.ts.
   */
  match_score: number | null
  /** Skor kata kunci 0-100 (token di judul berbobot 3, di deskripsi 1), dasar urutan utama hasil pencarian. */
  keyword_score?: number
  /** True bila semua token kata kunci cocok (atau tanpa kata kunci). Lowongan seperti ini diurutkan paling atas. */
  keyword_all_matched?: boolean
  /**
   * Hanya terisi saat pengguna memilih "any" (tanpa penyaring lokasi): true bila lokasi lowongan berada di Indonesia atau remote
   * yang tidak dibatasi ke negara lain, false bila di luar itu, null bila lokasinya kosong. Lowongan yang false diurutkan
   * sesudah yang lain (lihat byKeywordThenRelevance); tidak ada yang dibuang.
   */
  location_eligible?: boolean | null
  /** Hanya pada pencarian turunan profil: skor kecocokan dengan jabatan dan skill profil (lihat ProfileFit). Dasar urutan utama. */
  profile_fit?: number
  matchedKeywords: string[]  // kata kunci pencarian yang ditemukan di lowongan
  matchedSkills: string[]  // skill profil yang ditemukan di lowongan
}

/**
 * Statistik satu sumber (satu portal/ATS) dalam satu pencarian. Menjawab pertanyaan "mengapa sumber X
 * hanya memberi sedikit hasil?" : berapa yang diambil (fetched), berapa yang lolos semua saringan
 * (afterFilter), berapa yang dibuang tiap saringan, dan galat apa yang terjadi. Bahan utama
 * buildSearchHints dan log pencarian di AutomationService.
 */
export interface SourceStat {
  platform: string  // kode sumber
  displayName: string  // nama sumber yang ditampilkan
  kind: string  // jenis sumber: ats, board, atau browser
  boards: string[]  // daftar papan perusahaan yang dipindai (hanya sumber ATS)
  fetched: number  // jumlah lowongan yang diterima dari sumber
  afterFilter: number  // jumlah yang tersisa setelah semua saringan
  errors: string[]  // pesan galat selama pengambilan
  ms: number  // lama pengambilan dalam milidetik
  /** True bila kueri utuh kosong di portal ini sehingga pencarian diulang per kata (lihat token-fallback.ts). */
  tokenFallback?: boolean
  /** Lowongan yang lolos saringan kata kunci tetapi dibuang saringan lokasi (dasar petunjuk `location_filtered`). */
  droppedByLocation?: number
  /** Contoh lokasi lowongan yang dibuang saringan lokasi (paling banyak 4, tanpa duplikat). */
  droppedLocationSamples?: string[]
  /** Lowongan yang dibuang saringan kata kunci lokal (judul tidak memuat kata jabatan yang diketik). */
  droppedByKeywords?: number
  // STATUS UAT-003: SELESAI | unit+integrasi LOLOS (mcp/__tests__/profile-relevance-uat003b.test.ts, tests/integration/search-profile-uat003b.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru kata kunci kosong, Dealls: 17 dari 17 lowongan software, Footwear Developer hilang, bukti vault 51) | BEKU: jangan ubah
  /** Pencarian turunan profil: banyak kueri portal per halaman (satu permintaan per kueri). */
  queries?: number
  /** Pencarian turunan profil: lowongan yang lolos kata kunci tetapi tanpa penanda bidang profil (hanya kata jabatan umum). */
  droppedByProfile?: number
  /** Contoh judul lowongan yang dibuang saringan profil (paling banyak 3). */
  droppedProfileSamples?: string[]
}

/**
 * Satu saran untuk pengguna (hint). `code` dipakai UI untuk memilih tampilan, `message` teks Indonesia siap tampil,
 * `count` jumlah lowongan yang terdampak, `samples` contoh (lokasi atau judul) yang dibuang. Dibuat buildSearchHints().
 */
/**
 * Petunjuk untuk pengguna saat hasilnya sedikit atau kosong, dihitung dari statistik penyaringan. Pesannya sudah berbahasa
 * Indonesia dan siap ditampilkan; `code` untuk logika tampilan.
 *  - location_filtered: ada lowongan yang cocok dengan kata kunci tetapi lokasinya di luar saringan.
 *  - keywords_no_title_match: sumber mengirim lowongan, tetapi tidak satu pun memuat kata jabatan di judulnya.
 *  - profile_no_fit: pencarian dari profil membuang lowongan yang hanya cocok lewat kata jabatan umum ("Developer"); sarannya mengetik nama jabatan.
 */
export interface SearchHint {
  code: 'location_filtered' | 'keywords_no_title_match' | 'profile_no_fit'  // jenis petunjuk
  message: string  // teks petunjuk dalam bahasa Indonesia untuk pengguna
  /** Jumlah lowongan yang terdampak (dibuang saringan lokasi atau kata kunci). */
  count: number
  samples?: string[]  // contoh lokasi atau judul yang dibuang
}

/**
 * Hasil akhir aggregateJobs(): daftar lowongan terurut, jumlahnya, statistik per sumber, petunjuk,
 * serta waktu mulai dan durasi. `query` memuat kata kunci/lokasi/platform yang benar-benar dipakai
 * (lokasi 'any' berarti tanpa saringan lokasi).
 */
export interface AggregateResult {
  query: { keywords: string; location: string; platforms: string[] }  // kueri yang dipakai
  jobs: RankedJob[]  // daftar lowongan hasil, sudah diurutkan
  total: number  // jumlah lowongan
  stats: SourceStat[]  // statistik per sumber
  /** Petunjuk cara melonggarkan pencarian bila hasilnya sedikit (kosong = tidak ada yang perlu disarankan). */
  hints: SearchHint[]
  startedAt: string  // waktu mulai pencarian (ISO)
  durationMs: number  // lama pencarian, milidetik
}

// Ubah teks tanggal ISO menjadi milidetik (angka) agar bisa diurutkan. Tanggal kosong/rusak jadi 0 (dianggap paling lama).
// Date.parse(undefined ?? '') = NaN, jadi `Number.isNaN` menangkap kedua kasus itu.
const timeOf = (s?: string) => {
  // Ubah teks tanggal ke milidetik
  const t = Date.parse(s ?? '')
  // Tanggal tidak terbaca dihitung 0 (dianggap paling lama)
  return Number.isNaN(t) ? 0 : t
}
// Ambil rank_score hanya bila angka sah (bukan null/undefined/NaN/Infinity), selain itu null.
// Dipakai pembanding urutan agar membandingkan "null" tidak menghasilkan NaN.
const numericRank = (job: RankedJob): number | null =>
  typeof job.rank_score === 'number' && Number.isFinite(job.rank_score) ? job.rank_score : null  // skor C1 hanya dipakai bila angka terbatas

/**
 * PEMBANDING URUTAN dasar (comparator untuk Array.prototype.sort).
 * Aturan sort JavaScript: fungsi mengembalikan angka negatif bila a harus di depan b, positif bila a di
 * belakang b, 0 bila setara. Analogi Laravel: seperti closure di $collection->sortBy(...)/sort(...).
 * Langkah (mana yang lebih menentukan didahulukan, dihubungkan dengan `||` yang berpindah ke kriteria
 * berikutnya hanya bila hasil sebelumnya 0):
 *   1. Dua-duanya punya rank_score angka: urutkan menurun (br - ar), lalu relevansi legacy menurun, lalu tanggal terbit terbaru.
 *   2. Hanya a yang punya skor angka: a di depan (-1). Hanya b yang punya: b di depan (1).
 *   3. Dua-duanya tidak punya skor: relevansi legacy menurun, lalu tanggal terbaru.
 * Kalau diubah: menukar `br - ar` menjadi `ar - br` membalik jadi urutan menaik (lowongan terburuk di atas).
 */
/**
 * Urutan stabil: lowongan dengan skor hybrid C1 numerik selalu di atas yang berskor null, lalu skor menurun,
 * lalu relevansi legacy, lalu tanggal terbit terbaru. Tidak ada NaN dari perbandingan null.
 */
export const byRelevanceThenDate = (a: RankedJob, b: RankedJob) => {
  // Skor C1 lowongan a
  const ar = numericRank(a)
  // Skor C1 lowongan b
  const br = numericRank(b)
  // Keduanya punya skor: yang skornya lebih tinggi lebih dulu; bila seri, relevansi lama, lalu tanggal terbaru
  if (ar !== null && br !== null) return br - ar || b.relevance - a.relevance || timeOf(b.posted_at) - timeOf(a.posted_at)
  // Hanya a punya skor: a lebih dulu
  if (ar !== null) return -1
  // Hanya b punya skor: b lebih dulu
  if (br !== null) return 1
  // Keduanya tanpa skor: urutkan dengan relevansi lama lalu tanggal terbaru
  return b.relevance - a.relevance || timeOf(b.posted_at) - timeOf(a.posted_at)
}

/**
 * PEMBANDING hasil pencarian biasa (kata kunci diketik pengguna atau dari Pengaturan Otomasi).
 * Urutan kriteria (dari yang terkuat):
 *   1. Lokasi: `Number(a.location_eligible === false)` bernilai 1 bila lowongan itu ditandai tidak bisa
 *      diambil dari Indonesia, selain itu 0. Selisihnya membuat yang bertanda false jatuh ke bawah.
 *   2. compareKeywordScore: lowongan yang cocok SEMUA token kata kunci dulu, lalu skor kata kunci tertinggi.
 *      `?? true` dan `?? 0` = nilai bawaan bila field belum diisi (tanpa kata kunci semua dianggap cocok).
 *   3. byRelevanceThenDate sebagai penentu terakhir.
 * Kalau diubah: menghapus baris lokasi membuat lowongan luar negeri bercampur di atas saat pengguna memilih "any".
 */
/**
 * Urutan hasil pencarian: lowongan yang bisa diambil dari Indonesia lebih dulu bila pengguna memilih "any" (location_eligible),
 * lalu kecocokan kata kunci (cocok semua token, lalu skor judul > deskripsi), baru urutan lama (skor C1, relevansi legacy, tanggal) sebagai penentu bila kecocokan kata kunci sama.
 */
export const byKeywordThenRelevance = (a: RankedJob, b: RankedJob) =>
  Number(a.location_eligible === false) - Number(b.location_eligible === false) ||  // lokasi yang memenuhi syarat didahulukan dari yang tidak
  compareKeywordScore(  // lalu bandingkan skor kata kunci
    { all: a.keyword_all_matched ?? true, score: a.keyword_score ?? 0 },  // lowongan a: semua kata kunci cocok dan skornya
    { all: b.keyword_all_matched ?? true, score: b.keyword_score ?? 0 },  // lowongan b: semua kata kunci cocok dan skornya
  ) || byRelevanceThenDate(a, b)  // bila seri, pakai urutan relevansi lalu tanggal

/**
 * PEMBANDING hasil pencarian turunan profil (kata kunci kosong, jabatan dan skill diambil dari profil pengguna).
 * Kriteria berurutan: (1) lokasi seperti di byKeywordThenRelevance, (2) profile_fit menurun lewat
 * `(b.profile_fit ?? 0) - (a.profile_fit ?? 0)` (`?? 0` = nilai 0 bila field kosong), (3) bila setara, jatuh ke
 * byKeywordThenRelevance. Dipakai hanya bila saringan profil aktif (lihat rankOrder di aggregateJobs).
 * Kalau diubah: menghapus baris profile_fit membuat lowongan yang paling sesuai profil tidak lagi di atas.
 */
// STATUS UAT-003: SELESAI | unit+integrasi LOLOS (mcp/__tests__/profile-relevance-uat003b.test.ts, tests/integration/search-profile-uat003b.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru kata kunci kosong, Dealls: 17 dari 17 lowongan software, Footwear Developer hilang, bukti vault 51) | BEKU: jangan ubah
/**
 * Urutan hasil pencarian turunan profil: lowongan yang bisa diambil dari Indonesia lebih dulu, lalu kecocokan dengan skill dan jabatan
 * profil (profile_fit, makin besar makin atas), baru urutan kata kunci biasa sebagai penentu.
 */
export const byProfileFitThenKeyword = (a: RankedJob, b: RankedJob) =>
  Number(a.location_eligible === false) - Number(b.location_eligible === false) ||  // lokasi yang memenuhi syarat didahulukan dari yang tidak
  (b.profile_fit ?? 0) - (a.profile_fit ?? 0) ||  // lalu kecocokan dengan profil, yang tertinggi lebih dulu
  byKeywordThenRelevance(a, b)  // bila seri, pakai urutan kata kunci

// Rumus: max(3, ceil(limit / 5)). Contoh limit 25 -> ceil(5) = 5 per papan; limit 10 -> ceil(2) = 2 tetapi minimal 3.
// Kalau diubah: pembagi 5 lebih kecil berarti satu papan boleh mengisi porsi lebih besar dari hasil.
/**
 * Batas lowongan satu papan pada hasil satu sumber ATS: seperlima batas sumber, paling sedikit 3. Tanpa batas ini
 * satu papan besar mengisi seluruh 25 slot dan perusahaan lain tidak pernah muncul (UAT-047: bjakcareer 157 judul
 * "software engineer" menutup Airwallex 56 dan Kong 23 saat lokasi dikosongkan).
 */
export const perBoardCap = (limit: number): number => Math.max(3, Math.ceil(limit / 5))

/**
 * Memilih sampai `limit` lowongan dari daftar yang SUDAH terurut peringkat, paling banyak `perBoard` per papan ATS,
 * supaya hasil beragam perusahaan. Parameter: ranked (daftar terurut), limit (batas total), perBoard (batas per papan).
 * Nilai kembali: subset ranked dengan urutan peringkat asli. Murni (tanpa efek samping).
 * Sintaks generics: `<T extends { board?: string }>` = fungsi ini menerima daftar objek jenis apa saja (T)
 * asalkan punya (atau boleh tak punya) field `board`. Tipe keluarannya sama dengan masukannya (T[]).
 * Cara kerja dua putaran:
 *   Putaran 1: jalan menurut urutan peringkat, ambil lowongan sampai `limit` total, tetapi paling banyak `perBoard` per papan.
 *   Putaran 2: sisa slot diisi dari lowongan yang tadi terlewat (urutan peringkat), supaya bila hanya satu papan punya hasil, ia tetap bisa mengisi `limit` penuh.
 * `chosen` adalah Set (himpunan, tanpa duplikat), jadi `chosen.add(j)` pada putaran 2 tidak menggandakan yang sudah terpilih.
 * Baris terakhir `ranked.filter(...)` mengembalikan hasil dalam urutan peringkat masukan, bukan urutan pemilihan.
 */
/**
 * Ambil sampai `limit` lowongan dari daftar yang sudah terurut peringkat, paling banyak `perBoard` per papan. Slot yang
 * tersisa (hanya sedikit papan punya hasil) diisi dari kelebihan menurut urutan peringkat, jadi satu papan saja tetap
 * mendapat seluruh `limit`. Urutan keluaran mengikuti peringkat masukan.
 */
export function capPerBoard<T extends { board?: string }>(ranked: T[], limit: number, perBoard: number): T[] {
  // Jumlah lowongan yang sudah diambil per papan
  const taken = new Map<string, number>()
  // Lowongan terpilih
  const chosen = new Set<T>()
  // Putaran pertama: ambil dari urutan teratas, batasi per papan
  for (const j of ranked) {
    // Berhenti bila sudah mencapai batas total
    if (chosen.size >= limit) break
    // Nama papan (kosong bila tidak ada)
    const key = j.board ?? ''
    // Jumlah yang sudah diambil dari papan ini
    const n = taken.get(key) ?? 0
    // Papan ini sudah penuh: lewati
    if (n >= perBoard) continue
    // Tambah hitungan papan
    taken.set(key, n + 1)
    // Pilih lowongan
    chosen.add(j)
  }
  // Putaran kedua: sisa slot diisi dari urutan teratas tanpa batas per papan
  for (const j of ranked) {
    // Berhenti bila sudah mencapai batas total
    if (chosen.size >= limit) break
    // Pilih lowongan
    chosen.add(j)
  }
  // Kembalikan dengan urutan semula, hanya yang terpilih
  return ranked.filter((j) => chosen.has(j))
}

// Himpunan ketikan lokasi yang bermakna "remote". Dipakai buildSearchHints agar tidak menyarankan "Tambahkan Remote" kepada pengguna yang sudah mengetiknya.
// Ketikan lokasi yang berarti "remote": petunjuk tidak perlu menyarankan Remote lagi bila sudah dicoba.
const REMOTE_TYPED = new Set(['remote', 'remote only', 'fully remote', 'wfh', 'work from home'])

// Ambang "hasil sedikit": di bawah 5 lowongan yang bertahan, petunjuk pelonggaran pencarian dibuat. 5 atau lebih: tidak ada petunjuk.
/** Sampai berapa hasil sebuah pencarian dianggap sedikit sehingga petunjuk pelonggaran layak ditampilkan. */
export const FEW_RESULTS = 5

/**
 * Menyusun petunjuk (hints) untuk pengguna dari statistik penyaringan tiap sumber.
 * Parameter `input`: kata kunci, filter lokasi yang dipakai, jumlah lowongan yang bertahan (jobsKept),
 * statistik sumber (stats), dan jabatan profil (opsional, untuk contoh pesan).
 * Nilai kembali: array SearchHint (kosong bila tidak ada saran).
 * Langkah kerja:
 *   1. Bila hasil sudah >= FEW_RESULTS, kembalikan kosong.
 *   2. Hint `location_filtered`: ada lowongan yang cocok kata kunci tetapi dibuang saringan lokasi.
 *   3. Hint `profile_no_fit`: pencarian dari profil membuang lowongan yang hanya cocok lewat kata jabatan umum.
 *   4. Hint `keywords_no_title_match`: tidak ada hasil sama sekali padahal sumber mengirim lowongan, dan
 *      penyebabnya saringan kata kunci di judul (bukan lokasi atau profil).
 * Tidak ada efek samping (fungsi murni). Pesan sudah berbahasa Indonesia dan siap tampil di UI.
 * Kalau diubah: menghapus pengecekan `jobsKept >= FEW_RESULTS` membuat petunjuk muncul bahkan saat hasil banyak.
 */
/**
 * Susun petunjuk dari statistik penyaringan per sumber (murni, bisa diuji tanpa jaringan). Hanya muncul bila hasil sedikit:
 * pengguna yang sudah mendapat banyak lowongan tidak perlu diberi tahu tentang yang dibuang.
 */
export function buildSearchHints(input: {
  keywords: string  // kata kunci pencarian
  locFilter: string  // saringan lokasi (kosong berarti semua lokasi)
  jobsKept: number  // jumlah lowongan yang lolos saringan
  stats: readonly SourceStat[]  // statistik per sumber
  /** Jabatan profil, hanya pada pencarian turunan profil; dipakai sebagai contoh kata kunci pada petunjuk profile_no_fit. */
  profileTitle?: string
}): SearchHint[] {  // daftar petunjuk untuk pengguna
  // Destructuring: mengambil lima properti dari objek `input` menjadi lima variabel lokal sekaligus.
  const { keywords, locFilter, jobsKept, stats, profileTitle } = input
  // Daftar petunjuk yang akan dikembalikan
  const hints: SearchHint[] = []
  // Hasil sudah cukup banyak: tidak perlu petunjuk
  if (jobsKept >= FEW_RESULTS) return hints

  // reduce = menjumlahkan: mulai dari 0, tambahkan droppedByLocation tiap sumber (`?? 0` bila belum diisi).
  // Padanan SQL: SELECT SUM(COALESCE(dropped_by_location, 0)) FROM stats.
  const dropped = stats.reduce((n, s) => n + (s.droppedByLocation ?? 0), 0)
  if (dropped > 0 && locFilter) {  // ada lowongan yang dibuang karena lokasi
    // flatMap = meratakan contoh lokasi dari semua sumber jadi satu array; `new Set` membuang duplikat;
    // `[...set]` mengubah Set kembali jadi array; slice(0, 4) mengambil paling banyak 4 contoh.
    const samples = [...new Set(stats.flatMap((s) => s.droppedLocationSamples ?? []))].slice(0, 4)
    // Bila lokasi yang dipakai adalah bawaan ("Indonesia, Remote"), pesan menyebut "di Indonesia atau remote ...",
    // bukan nama lokasi mentah. Bila pengguna sudah mengetik remote atau memakai bawaan, saran "tambahkan Remote" ditiadakan.
    const isDefault = locFilter === DEFAULT_SEARCH_LOCATION
    // Kalimat lingkup lokasi untuk pengguna
    const scope = isDefault ? 'di Indonesia atau remote yang bisa diambil dari Indonesia' : `di lokasi "${locFilter}"`
    // Pengguna sudah mengetik remote atau sejenisnya di kolom lokasi
    const wantsRemote = splitLocations(locFilter).some((p) => REMOTE_TYPED.has(p))
    // Saran bagi pengguna agar hasil lebih banyak
    const advice =
      isDefault || wantsRemote  // lokasi bawaan atau sudah ada remote: sarankan mengetik any
        ? 'Ketik any di kolom lokasi untuk melihat semuanya.'  // saran jika lokasi bawaan atau sudah ada remote
        : 'Tambahkan Remote (mis. "' + locFilter + ', Remote") atau ketik any di kolom lokasi untuk melihat semuanya.'  // saran untuk menambahkan Remote atau mengetik any
    // Tambah petunjuk lokasi
    hints.push({
      code: 'location_filtered',  // jenis petunjuk
      count: dropped,  // jumlah yang dibuang
      samples,  // contoh lokasi
      message: `${dropped} lowongan cocok dengan kata kunci ditemukan, tetapi tidak ${scope}${samples.length ? ` (contoh: ${samples.join(' / ')})` : ''}. ${advice}`,  // pesan untuk pengguna
    })
  }

  // Total lowongan mentah dari semua sumber (sebelum saringan apa pun).
  const fetched = stats.reduce((n, s) => n + s.fetched, 0)
  // Jumlah yang dibuang karena kata kunci tidak ada di judul
  const droppedByKeywords = stats.reduce((n, s) => n + (s.droppedByKeywords ?? 0), 0)
  // keywordTokens memecah kata kunci jadi token (tanpa stopword/duplikat); requiredKeywordTokens membuang
  // kata penentu jenjang (intern, junior, ...) sehingga tersisa kata jabatan yang wajib cocok di judul. Dipakai untuk isi pesan.
  const role = requiredKeywordTokens(keywordTokens(keywords))
  // STATUS UAT-003: SELESAI | unit+integrasi LOLOS (mcp/__tests__/profile-relevance-uat003b.test.ts, tests/integration/search-profile-uat003b.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru kata kunci kosong, Dealls: 17 dari 17 lowongan software, Footwear Developer hilang, bukti vault 51) | BEKU: jangan ubah
  // Pencarian turunan profil yang membuang lowongan tanpa penanda bidang: bila hasil sedikit, pengguna perlu tahu dan diberi jalan keluar.
  const droppedByProfile = stats.reduce((n, s) => n + (s.droppedByProfile ?? 0), 0)
  if (droppedByProfile > 0) {  // ada lowongan dibuang karena hanya cocok lewat kata jabatan umum
    // Contoh judul yang dibuang
    const samples = [...new Set(stats.flatMap((s) => s.droppedProfileSamples ?? []))].slice(0, 3)
    // Contoh profil untuk pesan
    const example = profileTitle && profileTitle.trim() ? ` (misalnya "${profileTitle.trim()}")` : ''
    // Tambah petunjuk profil
    hints.push({
      code: 'profile_no_fit',  // jenis petunjuk
      count: droppedByProfile,  // jumlah yang dibuang
      samples,  // contoh judul
      message: `${droppedByProfile} lowongan dari pencarian berdasarkan profil dibuang karena hanya cocok lewat kata jabatan umum seperti "Developer" dan tidak memuat bidang atau skill Anda${samples.length ? ` (contoh: ${samples.join(' / ')})` : ''}. Ketik nama jabatan yang Anda cari di kolom kata kunci${example} untuk hasil yang lebih luas.`,  // pesan untuk pengguna
    })
  }
  // Hint ketiga hanya bila: tidak ada hasil, tidak ada yang dibuang lokasi/profil, sumber memang mengirim
  // lowongan (fetched > 0), ada yang dibuang saringan kata kunci, dan masih ada kata jabatan untuk disebut.
  if (jobsKept === 0 && dropped === 0 && droppedByProfile === 0 && fetched > 0 && droppedByKeywords > 0 && role.length > 0) {
    // Tambah petunjuk judul tidak cocok
    hints.push({
      code: 'keywords_no_title_match',  // jenis petunjuk
      count: droppedByKeywords,  // jumlah yang dibuang
      message: `Sumber mengirim ${fetched} lowongan, tetapi tidak satu pun cocok dengan "${role.join(' ')}". Coba kata jabatan yang lebih umum, misalnya satu nama jabatan saja.`,  // pesan untuk pengguna
    })
  }
  // Kembalikan semua petunjuk
  return hints
}

/**
 * Mengambil SATU halaman hasil dari satu sumber portal.
 * Parameter:
 *   client : klien sumber; hanya method searchJobs yang dipakai (`Pick<...>` = ambil sebagian anggota tipe).
 *   base   : parameter pencarian dasar (kata kunci, lokasi, limit, nomor halaman).
 *   plan   : daftar kueri portal. Kosong atau 1 elemen = pencarian biasa; lebih dari 1 = pencarian turunan profil.
 * Nilai kembali: MCPResponse { success, data: { jobs, total, keywordMode, queries } } atau { success:false, error }.
 * Langkah kerja:
 *   1. plan <= 1: satu panggilan klien apa adanya (kueri tunggal menimpa keywords bila ada). Berhenti.
 *   2. plan > 1: panggil klien satu per satu per kueri (berurutan, tidak serentak) dengan tokenFallback=false.
 *   3. Gabungkan hasil, buang duplikat menurut URL huruf kecil (cadangan: id).
 *   4. Kueri yang gagal diabaikan selama masih ada yang berhasil; bila SEMUA gagal, kembalikan galat pertama.
 * Efek samping: permintaan jaringan ke portal.
 * Kalau diubah: menukar `failures === plan.length` menjadi `failures > 0` membuat satu kueri gagal menggagalkan seluruh halaman.
 */
// STATUS UAT-003: SELESAI | unit+integrasi LOLOS (mcp/__tests__/profile-relevance-uat003b.test.ts, tests/integration/search-profile-uat003b.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru kata kunci kosong, Dealls: 17 dari 17 lowongan software, Footwear Developer hilang, bukti vault 51) | BEKU: jangan ubah
/**
 * Satu halaman pencarian sumber portal. Tanpa rencana (pencarian biasa) atau dengan satu kueri: satu panggilan klien apa adanya,
 * termasuk pencarian ulang per kata milik klien. Dengan beberapa kueri (pencarian turunan profil: jabatan, padanannya, tiap
 * skill): satu panggilan per kueri secara berurutan, pencarian ulang per kata dimatikan (tokenFallback=false), hasilnya digabung
 * tanpa duplikat menurut URL (cadangan: id). Kueri yang gagal diabaikan selama ada kueri lain yang berhasil; bila semua gagal,
 * galat pertama dikembalikan supaya tampil di statistik sumber.
 */
export async function searchPortalPage(
  client: Pick<BaseMCPClient, 'searchJobs'>,  // klien portal (hanya fungsi searchJobs yang dipakai)
  base: ClientSearchParams,  // parameter dasar pencarian
  plan: readonly string[],  // daftar kueri; kosong atau satu berarti satu panggilan biasa
): Promise<MCPResponse> {  // hasil gabungan seperti satu panggilan biasa
  if (plan.length <= 1) return client.searchJobs(plan.length === 1 ? { ...base, keywords: plan[0] } : base)  // rencana kosong atau satu kueri: satu panggilan biasa
  // `merged` = penampung hasil gabungan semua kueri; `seen` = kunci (url/id) yang sudah masuk; `failures` = jumlah kueri gagal.
  // Gabungan lowongan dari semua kueri
  const merged: JobPosting[] = []
  // Kunci untuk membuang duplikat
  const seen = new Set<string>()
  // Jumlah kueri yang gagal
  let failures = 0
  // Galat pertama
  let firstError: string | undefined
  for (const keywords of plan) {  // jalankan tiap kueri berurutan
    // Cari dengan kueri ini; tanpa fallback per kata
    const res = await client.searchJobs({ ...base, keywords, tokenFallback: false })
    if (!res.success) {  // kueri ini gagal
      // Hitung kegagalan
      failures++
      // `??=` = isi hanya bila firstError masih undefined/null (simpan galat PERTAMA saja). `||` = bila res.error kosong, pakai teks 'gagal'.
      firstError ??= res.error || 'gagal'
      // Lanjut ke kueri berikutnya
      continue
    }
    // `res.data?.jobs` = akses aman (undefined bila data tidak ada); `?? []` = daftar kosong sebagai cadangan;
    // `as JobPosting[]` = penegasan tipe (data dari klien bertipe any).
    for (const job of (res.data?.jobs ?? []) as JobPosting[]) {
      // Kunci dedup: URL (huruf kecil) bila ada, kalau tidak id. Tanpa keduanya kunci kosong dan lowongan itu tidak dideduplikasi.
      const key = String(job.url || job.id || '').toLowerCase()
      // Lowongan duplikat (URL atau id sama) dilewati
      if (key && seen.has(key)) continue
      // Catat kunci
      if (key) seen.add(key)
      // Masukkan ke hasil
      merged.push(job)
    }
  }
  // Semua kueri gagal: gagal
  if (failures === plan.length) return { success: false, error: firstError }
  // Sebagian atau semua berhasil: kembalikan gabungan
  return { success: true, data: { jobs: merged, total: merged.length, keywordMode: 'full', queries: plan.length } }
}

/**
 * FUNGSI UTAMA: mengagregasi lowongan dari banyak sumber.
 * Parameter: params (AggregateParams). Nilai kembali: Promise<AggregateResult>. `async` = fungsi ini
 * mengembalikan Promise dan memakai `await` untuk menunggu operasi jaringan.
 * Langkah kerja (nomor sama dengan komentar di dalam fungsi):
 *   1. Normalisasi parameter: kata kunci, lokasi (kosong/any = tanpa saringan), batas, jumlah halaman (1..5).
 *   2. Siapkan saringan profil bila pencarian diturunkan dari profil, dan pilih pembanding urutan.
 *   3. Tentukan daftar platform yang valid (semua sumber non-browser bila tidak diminta).
 *   4. Untuk tiap platform (maksimal 4 sekaligus): ambil mentah (jalur ATS per papan atau jalur portal per halaman).
 *   5. Saring: kata kunci -> profil -> lokasi. Catat jumlah yang dibuang di SourceStat.
 *   6. Beri skor tiap lowongan (kata kunci, relevansi legacy, skor C1), urutkan, lalu potong ke batas per sumber.
 *   7. Gabungkan semua sumber, buang duplikat (URL, cadangan judul+perusahaan), urutkan lagi, buat petunjuk.
 * Kasus tepi: platform yang tidak terdaftar dibuang diam-diam; sumber tanpa papan terdaftar mencatat galat
 * di statistiknya; satu sumber yang gagal tidak menghentikan sumber lain.
 * Efek samping: permintaan jaringan ke sumber lowongan (tidak ada tulis DB).
 */
export async function aggregateJobs(params: AggregateParams): Promise<AggregateResult> {
  // t0 = penanda waktu mulai (ms sejak 1970). Dipakai untuk durationMs, startedAt, dan sebagai nowMs bawaan skor freshness.
  const t0 = Date.now()
  // LANGKAH 1: normalisasi. `?? ''` menggantikan undefined/null dengan string kosong; trim() membuang spasi di pinggir.
  const keywords = (params.keywords ?? '').trim()
  // STATUS UAT-040: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (mcp/__tests__/location-default-remote.test.ts, tests/location-default-service.test.ts) | E2E BELUM
  // Tanpa lokasi: Indonesia ATAU remote yang tidak dibatasi ke negara lain (DEFAULT_SEARCH_LOCATION), bukan lagi Indonesia saja.
  // String kosong tetap berarti tanpa filter bagi pemanggil langsung; lapisan layanan sudah mengubah kolom kosong menjadi bawaan.
  const location = (params.location ?? DEFAULT_SEARCH_LOCATION).trim()
  // Regex: ^ awal teks, $ akhir teks, (any|all|semua|) = salah satu kata itu ATAU string kosong (alternatif kosong
  // sebelum tanda kurung tutup), flag i = tak peduli huruf besar/kecil. Jadi "any", "ALL", "Semua", atau "" berarti
  // "tanpa saringan lokasi" dan locFilter menjadi ''. Lokasi lain dipakai apa adanya.
  const locFilter = /^(any|all|semua|)$/i.test(location) ? '' : location
  // Sumber portal (Jobstreet, LinkedIn) memakai lokasi sebagai parameter pencarian di situsnya; "Indonesia, Remote" bukan
  // nama tempat bagi mereka. Hasilnya tetap disaring matchesLocation di bawah memakai locFilter utuh.
  const portalLocation = locFilter === DEFAULT_SEARCH_LOCATION ? 'Indonesia' : locFilter
  // `limit` = batas lowongan per sumber SETELAH disaring (bawaan 25). `maxBoards` di bawahnya = batas papan ATS per sumber.
  const limit = params.limitPerSource ?? 25
  // Batas papan per sumber ATS
  const maxBoards = params.maxBoardsPerSource ?? DEFAULT_MAX_BOARDS
  // Mode kata kunci: title (judul harus cocok) atau relevance
  const keywordMode: KeywordMode = params.keywordMode ?? 'title'
  // Batas waktu satu sumber ATS
  const sourceDeadlineMs = params.sourceDeadlineMs ?? ATS_SOURCE_DEADLINE_MS
  // Penjepit (clamp) jumlah halaman ke rentang 1..MAX_PAGES: floor membulatkan ke bawah, max(...,1) mencegah < 1, min(...,5) mencegah > 5.
  const pages = Math.min(Math.max(Math.floor(params.pages ?? 1), 1), MAX_PAGES)
  // LANGKAH 2. profileFilter = objek saringan bidang profil (atau null). profileScope hanya terisi bila saringan itu `active`
  // (profil punya istilah yang cukup). rankOrder = pembanding urutan yang dipilih: urutan "profile fit" bila pencarian dari
  // profil, selain itu urutan kata kunci biasa. `profileFilter?.active` memakai optional chaining (aman bila profileFilter null).
  // STATUS UAT-003: SELESAI | unit+integrasi LOLOS (mcp/__tests__/profile-relevance-uat003b.test.ts, tests/integration/search-profile-uat003b.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru kata kunci kosong, Dealls: 17 dari 17 lowongan software, Footwear Developer hilang, bukti vault 51) | BEKU: jangan ubah
  // Pencarian turunan profil: saringan bidang (dipakai semua sumber) dan rencana kueri portal. Tanpa profileQuery keduanya kosong.
  const profileFilter = params.profileQuery ? buildProfileFilter(params.profileQuery) : null
  // Saringan profil aktif bila ada kueri profil yang bermakna
  const profileScope = profileFilter?.active ? profileFilter : null
  // Urutan hasil: kecocokan profil lebih dulu bila ada profil, kalau tidak urutan kata kunci
  const rankOrder = profileScope ? byProfileFitThenKeyword : byKeywordThenRelevance

  // LANGKAH 3. describe() = daftar metadata semua sumber terdaftar ({ name, kind, ... }).
  // Bila pemanggil menyebut platforms, pakai itu (huruf kecil); bila tidak, semua sumber yang kind-nya bukan 'browser'
  // (LinkedIn butuh sesi browser, sehingga harus diminta eksplisit/opt-in). `params.platforms?.length` bernilai undefined bila array tidak ada.
  const available = mcpRegistry.describe()
  // Sumber yang diminta: dari parameter bila ada
  const requested = params.platforms?.length
    ? params.platforms.map((p) => p.toLowerCase())  // dari parameter, huruf kecil
    : available.filter((s) => s.kind !== 'browser').map((s) => s.name)  // bila tidak ada, semua sumber selain jenis browser
  // Buang nama platform yang tidak terdaftar (get() mengembalikan undefined = falsy sehingga tersaring).
  const platforms = requested.filter((p) => mcpRegistry.get(p))

  // Dua penampung bersama yang diisi dari dalam callback tiap platform. Aman tanpa kunci (lock) karena JavaScript
  // berjalan satu utas; urutan pengisiannya acak sehingga `stats` diurutkan ulang di akhir.
  const stats: SourceStat[] = []
  // Lowongan terkumpul dari semua sumber
  const collected: RankedJob[] = []

  // LANGKAH 4. Jalankan callback untuk setiap platform dengan paling banyak 4 sekaligus (pool pekerja di
  // mcp/shared/utils.ts). `await` menunggu semuanya selesai. Padanan Laravel: Http::pool() dengan batas paralel.
  await mapWithConcurrency(platforms, 4, async (platform) => {
    // Tanda `!` (non-null assertion) = janji ke TypeScript bahwa hasilnya tidak undefined; aman karena `platforms` sudah disaring di atas.
    const client = mcpRegistry.get(platform)!
    // Waktu mulai sumber
    const s0 = Date.now()
    // Rekaman statistik awal untuk sumber ini; field lain diisi bertahap di bawah.
    const stat: SourceStat = {
      platform,  // kode sumber
      displayName: client.displayName || platform,  // nama tampilan
      kind: client.kind,  // jenis sumber
      boards: [],  // papan perusahaan (diisi untuk sumber ATS)
      fetched: 0,  // jumlah diterima
      afterFilter: 0,  // jumlah lolos saringan
      errors: [],  // galat
      ms: 0,  // lama, milidetik
    }
    // `raw` = lowongan mentah dari sumber ini sebelum disaring.
    const raw: JobPosting[] = []
    // Klien ATS menyaring lokasi sendiri (di daftar ringan, sebelum mengunduh deskripsi) dan melaporkan berapa lowongan yang cocok
    // kata kunci tetapi dibuang lokasi; jumlah itu dijumlahkan di sini bersama yang dibuang saringan lokasi di aggregator.
    let clientDroppedByLocation = 0
    // Contoh lokasi yang dibuang oleh klien
    const clientLocationSamples = new Set<string>()

    // JALUR ATS (Greenhouse, Lever, Ashby, dst.): API-nya per perusahaan, jadi yang dipindai adalah daftar "papan"
    // (company slug). Papan dari override pemanggil (params.companies[platform]) bila ada, kalau tidak dari
    // config/job-boards.json lewat mcpRegistry.boardsFor(). Dipotong ke maxBoards.
    if (client.requiresCompany) {
      // Daftar slug dari parameter
      const override = params.companies?.[platform]
      // Daftar papan: dari parameter atau dari registri, dipotong sesuai batas
      const boards: BoardEntry[] = (override?.length ? override.map((slug) => ({ slug })) : mcpRegistry.boardsFor(platform)).slice(0, maxBoards)
      // Catat papan yang dipindai
      stat.boards = boards.map((b) => b.slug)
      if (boards.length === 0) stat.errors.push('tidak ada papan (company) terdaftar untuk sumber ini')  // tidak ada papan: catat galat
      // Pindai papan paling banyak ATS_BOARD_CONCURRENCY (6) sekaligus. Papan yang belum mulai setelah melewati batas waktu sumber dilewati.
      await mapWithConcurrency(boards, ATS_BOARD_CONCURRENCY, async (board) => {
        if (Date.now() - s0 > sourceDeadlineMs) {  // batas waktu sumber terlampaui
          stat.errors.push(`${board.slug}: dilewati, batas waktu pemindaian ${Math.round(sourceDeadlineMs / 1000)} detik terlampaui`)  // catat galat batas waktu
          // Lewati papan ini
          return
        }
        // Satu permintaan ke API papan. Klien ATS menyaring kata kunci dan lokasi sendiri; limit 50 per papan sebelum dipotong capPerBoard.
        // Jawaban berbentuk amplop { success, data, error }: galat dicatat di stat.errors, bukan dilempar.
        const res = await client.searchJobs({ keywords, keywordMode, company: board.slug, location: locFilter, limit: 50 })
        if (!res.success) {  // pencarian papan gagal
          // Catat galat
          stat.errors.push(res.error || `gagal: ${board.slug}`)
          // Lewati papan ini
          return
        }
        for (const j of (res.data?.jobs ?? []) as JobPosting[]) {  // tiap lowongan dari papan ini
          // Spread `...j` menyalin semua field lowongan, lalu menimpa `board` (penanda asal papan, dipakai capPerBoard) dan
          // `company`: bila klien hanya mengisi slug sebagai nama perusahaan, ganti dengan nama cantik dari konfigurasi papan.
          raw.push({ ...j, board: board.slug, company: board.name && j.company === board.slug ? board.name : j.company })
        }
        if (typeof res.data?.droppedByLocation === 'number') clientDroppedByLocation += res.data.droppedByLocation  // klien melaporkan lowongan dibuang karena lokasi
        for (const sample of (res.data?.droppedLocationSamples ?? []) as string[]) clientLocationSamples.add(sample)  // catat contoh lokasi yang dibuang
      })
    } else {  // jalur portal
      // JALUR PORTAL (Dealls, Kalibrr, JobStreet, Glints, LinkedIn): satu pencarian per halaman. (Komentar lama di bawah
      // menyebut "Jalur browser (Glints, LinkedIn)"; menurut kode, hanya LinkedIn bertipe 'browser', Glints bertipe 'board'
      // tetapi memang dibatasi satu kueri lewat pengecekan nama `client.name !== 'glints'`.)
      // Jalur browser (Glints, LinkedIn) mahal: satu kueri saja (jabatan profil), bukan satu permintaan per skill.
      // Rencana kueri: kosong [] untuk pencarian biasa (satu panggilan apa adanya). Untuk pencarian dari profil: sampai
      // MAX_PROFILE_QUERIES kueri bila sumbernya bertipe 'board' selain Glints, selain itu hanya 1 kueri (jabatan profil).
      const portalPlan = profileScope && params.profileQuery ? buildProfileQueryPlan(params.profileQuery, client.kind === 'board' && client.name !== 'glints' ? MAX_PROFILE_QUERIES : 1) : []
      if (portalPlan.length > 1) stat.queries = portalPlan.length  // lebih dari satu kueri: catat jumlahnya
      // Loop halaman 1..pages. Berhenti (break) bila galat atau halaman kosong; ada jeda PAGE_DELAY_MS sebelum halaman berikutnya.
      // `res.data?.keywordMode === 'tokens'` berarti klien jatuh ke pencarian per kata (token fallback); dicatat di stat.
      // Halaman 1..pages; berhenti bila halaman kosong atau gagal. Jeda antarhalaman supaya tidak membanjiri portal.
      for (let page = 1; page <= pages; page++) {
        if (page > 1) await sleep(PAGE_DELAY_MS)  // jeda sebelum halaman berikutnya
        // Cari satu halaman (dengan banyak kueri bila ada)
        const res = await searchPortalPage(client, { keywords, location: portalLocation, limit: Math.max(limit, 30), page }, portalPlan)
        if (!res.success) {  // gagal
          // Catat galat
          stat.errors.push(res.error || 'gagal')
          // Hentikan halaman berikutnya
          break
        }
        // Lowongan dari halaman ini
        const got = (res.data?.jobs ?? []) as JobPosting[]
        // Klien jatuh ke pencarian per kata: catat
        if (res.data?.keywordMode === 'tokens') stat.tokenFallback = true
        // Tambahkan ke daftar mentah
        raw.push(...got)
        // Halaman kosong: berhenti
        if (got.length === 0) break
      }
    }

    // LANGKAH 5: penyaringan bertahap. fetched = jumlah mentah. Setiap tahap di bawah mengurangi daftar dan mencatat yang dibuang.
    stat.fetched = raw.length
    // Saringan kata kunci lokal. ATS (seluruh isi papan) dan Glints (fallback browser sering melonggarkan kata kunci, audit
    // 47.3 P1-02) selalu disaring. Portal lain (Dealls, Kalibrr, JobStreet, LinkedIn) mencocokkan kueri di server secara longgar
    // ("intern" cocok dengan "internal" dan "internasional"; uji langsung 4 Des 2026: "QA intern" di Kalibrr membawa Internal
    // Audit Manager dan Accounting Intern), jadi kata kunci ketikan (mode 'title') juga disaring di sini, dan kueri turunan
    // profil hanya bila portal sudah jatuh ke pencarian per kata (hasilnya cocok satu kata saja menurut desain).
    // Mode 'title': kata jabatan harus ada di judul. Mode 'relevance': satu token di mana saja (judul atau deskripsi).
    // STATUS UAT-038: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (mcp/__tests__/greenhouse-discovery.test.ts) | E2E BELUM
    // STATUS UAT-022: SELESAI | unit+integrasi LOLOS (mcp/__tests__/search-relevance-g6.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru: "QA intern" Dealls 5 dari 5 kartu QA; "QA Engineer" Remote Greenhouse 0 hasil dengan petunjuk lokasi, bukti vault 51) | BEKU: jangan ubah
    const filterKeywordsLocally =
      client.kind === 'ats' || platform === 'glints' || keywordMode === 'title' || stat.tokenFallback === true  // ATS, Glints, mode title, atau pencarian per kata: saring di sini
    // Pencocok kata kunci: ketat untuk ATS dan Glints, longgar untuk portal lain
    const matchKeywords = client.kind === 'ats' || platform === 'glints' ? matchesKeywords : matchesPortalKeywords
    // Padanan SQL kasarnya: WHERE title/description cocok kata kunci. matchKeywords dipilih: ATS dan Glints pakai matchesKeywords,
    // portal lain matchesPortalKeywords (lebih longgar pada lowongan tanpa judul dan deskripsi). Bila saringan lokal tidak berlaku, semua lolos.
    const keywordKept = filterKeywordsLocally ? raw.filter((j) => matchKeywords(j, keywords, keywordMode)) : raw
    // Catat jumlah yang dibuang
    stat.droppedByKeywords = raw.length - keywordKept.length
    // Hanya untuk pencarian dari profil: buang lowongan yang tidak punya penanda bidang profil (hanya cocok lewat kata jabatan umum).
    // `fit(j)` mengembalikan { pass, score }. Contoh judul yang dibuang disimpan (maks 3) untuk petunjuk.
    // STATUS UAT-003: SELESAI | unit+integrasi LOLOS (mcp/__tests__/profile-relevance-uat003b.test.ts, tests/integration/search-profile-uat003b.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru kata kunci kosong, Dealls: 17 dari 17 lowongan software, Footwear Developer hilang, bukti vault 51) | BEKU: jangan ubah
    // Pencarian turunan profil: kata jabatan umum ("Developer") tidak cukup. Saringan ini sebelum lokasi supaya petunjuk lokasi
    // hanya menghitung lowongan yang memang cocok dengan profil.
    const profileKept = profileScope ? keywordKept.filter((j) => profileScope.fit(j).pass) : keywordKept
    if (profileScope) {  // ada saringan profil
      // Catat jumlah yang dibuang
      stat.droppedByProfile = keywordKept.length - profileKept.length
      // Catat contoh judul
      stat.droppedProfileSamples = keywordKept.filter((j) => !profileScope.fit(j).pass).slice(0, 3).map((j) => j.title)
    }
    // Saringan lokasi: matchesLocation membandingkan lokasi lowongan dengan locFilter ('' = lolos semua).
    // Jumlah dibuang = yang dibuang klien ATS (clientDroppedByLocation) + yang dibuang di sini. Hingga 4 contoh lokasi disimpan (Set = tanpa duplikat).
    const located = profileKept.filter((j) => matchesLocation(j.location, locFilter))
    // Jumlah dibuang karena lokasi: dari klien ditambah saringan di sini
    stat.droppedByLocation = clientDroppedByLocation + (profileKept.length - located.length)
    if (stat.droppedByLocation > 0) {  // ada yang dibuang
      // Contoh lokasi, dimulai dari contoh klien
      const samples = new Set<string>(clientLocationSamples)
      // Cari contoh dari lowongan yang dibuang
      for (const j of profileKept) {
        // Cukup 4 contoh
        if (samples.size >= 4) break
        // Lokasi lowongan
        const loc = (j.location ?? '').trim()
        // Simpan lokasi yang tidak cocok
        if (loc && !matchesLocation(loc, locFilter)) samples.add(loc)
      }
      // Simpan paling banyak 4 contoh
      stat.droppedLocationSamples = [...samples].slice(0, 4)
    }
    // LANGKAH 6: beri skor lalu urutkan. Untuk setiap lowongan: kw = skor kata kunci, legacy = skor relevansi lama
    // (kata kunci + skill), c1 = skor hybrid C1 (job-ranking.service.ts). Hasilnya objek RankedJob baru (spread `...j`
    // menyalin lowongan, field skor ditambahkan). Dua spread bersyarat `...(kondisi ? {...} : {})` menambah field hanya bila
    // kondisinya benar (profile_fit hanya saat pencarian profil, location_eligible hanya saat lokasi 'any').
    // Catatan: `softLocation: !locFilter` berarti saat 'any' lokasi hanya menjadi preferensi lunak untuk skor C1, bukan saringan.
    const ranked = located
      .map((j) => {  // beri skor tiap lowongan
        // Skor kata kunci
        const kw = keywordScore(j, keywords)
        // Skor relevansi lama
        const legacy = relevanceScore(j, keywords, params.skills ?? [])
        // Skor hybrid C1
        const c1 = rankJobC1(j, {
          keywords,  // kata kunci
          skills: params.skills ?? [],  // skill profil
          // "any": tanpa saringan, tetapi pelamar di Indonesia melihat lowongan yang bisa diambilnya lebih dulu (preferensi lunak).
          location: locFilter || DEFAULT_SEARCH_LOCATION,
          softLocation: !locFilter,  // lokasi lunak bila tidak ada saringan
          workTypes: params.workTypes,  // tipe kerja pilihan
          experienceLevels: params.experienceLevels,  // tingkat pengalaman pilihan
          desiredSalary: params.desiredSalary,  // gaji harapan
          yearsOfExperience: params.yearsOfExperience,  // lama pengalaman
          nowMs: params.nowMs ?? t0,  // waktu acuan, supaya skor stabil dalam satu pencarian
        })
        // Susun lowongan beserta skor
        return {
          ...j,  // salin semua field lowongan
          platform,  // sumber
          relevance: legacy.score,  // skor relevansi lama
          rank_score: c1.score,  // skor C1
          score_reasons: c1.reasons,  // alasan skor
          scoreReasons: c1.reasons,  // alasan skor, nama camelCase
          score_breakdown: c1.breakdown,  // rincian skor
          match_score: matchScoreOf(legacy),  // skor kecocokan 0 sampai 100 untuk kartu
          keyword_score: kw.score,  // skor kata kunci
          keyword_all_matched: kw.all,  // semua kata kunci cocok
          ...(profileScope ? { profile_fit: profileScope.fit(j).score } : {}),  // kecocokan profil, hanya pada pencarian dari profil
          ...(locFilter ? {} : { location_eligible: (j.location ?? '').trim() ? matchesLocation(j.location, DEFAULT_SEARCH_LOCATION) : null }),  // kelayakan lokasi, hanya saat lokasi any
          matchedKeywords: c1.matchedKeywords,  // kata kunci yang cocok
          matchedSkills: c1.matchedSkills,  // skill yang cocok
        }
      })
      // Peringkat dulu, baru dipotong, supaya yang tersisa adalah lowongan paling relevan per sumber.
      .sort(rankOrder)
    // Potong ke batas per sumber. ATS: capPerBoard (adil antarpapan). Portal: limit * pages (tiap halaman boleh menyumbang sampai `limit`).
    // STATUS UAT-047: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (mcp/__tests__/ashby-discovery.test.ts) | E2E BELUM
    // Sumber ATS: satu papan besar (bjakcareer, 157 judul "software engineer") tidak boleh mengisi seluruh batas per sumber.
    const kept = client.requiresCompany ? capPerBoard(ranked, limit, perBoardCap(limit)) : ranked.slice(0, limit * pages)
    // Catat jumlah akhir
    stat.afterFilter = kept.length
    // Catat lama
    stat.ms = Date.now() - s0
    // `...kept` (spread) memasukkan semua elemen sekaligus ke `collected`; statistik sumber ikut didorong ke `stats`.
    collected.push(...kept)
    // Simpan statistik sumber
    stats.push(stat)
  })

  // LANGKAH 7. Kunci dedup: URL huruf kecil; bila URL kosong, "judul|perusahaan". Set `seen` mengingat kunci yang sudah lewat;
  // filter hanya meloloskan kemunculan pertama. Karena `collected` diisi per sumber, lowongan yang sama di dua portal
  // hanya muncul sekali (yang sumbernya lebih dulu di `collected`; urutan antarsumber tidak dijamin karena pengisiannya paralel).
  // Deduplikasi lintas sumber berdasarkan URL (fallback: judul+perusahaan).
  const seen = new Set<string>()
  const jobs = collected  // gabungkan semua sumber dan buang duplikat
    .filter((j) => {  // saring duplikat
      // Kunci: URL, atau judul dan perusahaan
      const key = (j.url || `${j.title}|${j.company}`).toLowerCase()
      // Sudah ada: buang
      if (seen.has(key)) return false
      // Catat kunci
      seen.add(key)
      // Pertahankan
      return true
    })
    .sort(rankOrder)  // urutkan ulang seluruh hasil

  // Kembalikan urutan statistik sesuai urutan platform yang diminta (karena callback paralel selesai tidak berurutan).
  stats.sort((a, b) => platforms.indexOf(a.platform) - platforms.indexOf(b.platform))
  return {  // hasil akhir
    // Objek hasil yang dikembalikan. `locFilter || 'any'` menampilkan 'any' bila tidak ada saringan lokasi. `hints` dihitung dari stats akhir.
    // Catatan: AutomationService menghitung ulang hints sesudah blacklist/filter pengguna.
    query: { keywords, location: locFilter || 'any', platforms },
    jobs,  // daftar lowongan
    total: jobs.length,  // jumlah
    stats,  // statistik per sumber
    hints: buildSearchHints({ keywords, locFilter, jobsKept: jobs.length, stats, profileTitle: params.profileQuery?.title }),  // petunjuk untuk pengguna
    startedAt: new Date(t0).toISOString(),  // waktu mulai
    durationMs: Date.now() - t0,  // lama pencarian
  }
}
