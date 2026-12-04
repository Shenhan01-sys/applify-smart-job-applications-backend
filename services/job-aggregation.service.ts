import { mcpRegistry, BoardEntry } from './mcp-registry.js'
import { JobPosting, MCPResponse, type BaseMCPClient, type SearchParams as ClientSearchParams } from '../mcp/shared/types.js'
import { DEFAULT_SEARCH_LOCATION, compareKeywordScore, keywordScore, keywordTokens, mapWithConcurrency, matchScoreOf, matchesKeywords, matchesLocation, matchesPortalKeywords, relevanceScore, requiredKeywordTokens, splitLocations, type KeywordMode } from '../mcp/shared/utils.js'
import { rankJobC1, type RankBreakdown } from './job-ranking.service.js'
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

export interface AggregateParams {
  keywords?: string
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

export const MAX_PAGES = 5
/**
 * Batas papan per sumber ATS dan konkurensinya. Greenhouse kini punya 28 papan (config/job-boards.json); dengan batas 8
 * lama, hanya delapan papan pertama yang dipindai. Tiap papan Greenhouse memakai satu permintaan daftar ringan ditambah
 * paling banyak 10 permintaan detail, jadi enam papan serentak berarti sampai sekitar 30 permintaan serentak.
 */
export const DEFAULT_MAX_BOARDS = 30
export const ATS_BOARD_CONCURRENCY = 6
/**
 * Setelah selisih waktu ini sejak sumber ATS mulai, papan yang belum dimulai dilewati dan dicatat sebagai galat sumber
 * (hasil papan lain tetap dipakai). Menjaga pencarian tetap selesai walau API satu perusahaan lambat.
 */
export const ATS_SOURCE_DEADLINE_MS = 45_000
/** Jeda antarhalaman pada sumber yang sama (ms). Diubah lewat env supaya tes tidak menunggu. */
const rawPageDelay = Number(process.env.SEARCH_PAGE_DELAY_MS)
const PAGE_DELAY_MS = Number.isFinite(rawPageDelay) && rawPageDelay >= 0 ? rawPageDelay : 800
const sleep = (ms: number) => (ms > 0 ? new Promise<void>((r) => setTimeout(r, ms)) : Promise.resolve())

export interface RankedJob extends JobPosting {
  platform: string
  relevance: number
  /** Skor peringkat hybrid C1 (0..100), atau null bila tidak ada dasar kecocokan. */
  rank_score?: number | null
  /** Alasan skor C1 yang mudah diaudit pengguna (camelCase & snake_case untuk kompatibilitas UI/API). */
  score_reasons?: string[]
  scoreReasons?: string[]
  score_breakdown?: RankBreakdown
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
  matchedKeywords: string[]
  matchedSkills: string[]
}

export interface SourceStat {
  platform: string
  displayName: string
  kind: string
  boards: string[]
  fetched: number
  afterFilter: number
  errors: string[]
  ms: number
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
 * Petunjuk untuk pengguna saat hasilnya sedikit atau kosong, dihitung dari statistik penyaringan. Pesannya sudah berbahasa
 * Indonesia dan siap ditampilkan; `code` untuk logika tampilan.
 *  - location_filtered: ada lowongan yang cocok dengan kata kunci tetapi lokasinya di luar saringan.
 *  - keywords_no_title_match: sumber mengirim lowongan, tetapi tidak satu pun memuat kata jabatan di judulnya.
 *  - profile_no_fit: pencarian dari profil membuang lowongan yang hanya cocok lewat kata jabatan umum ("Developer"); sarannya mengetik nama jabatan.
 */
export interface SearchHint {
  code: 'location_filtered' | 'keywords_no_title_match' | 'profile_no_fit'
  message: string
  /** Jumlah lowongan yang terdampak (dibuang saringan lokasi atau kata kunci). */
  count: number
  samples?: string[]
}

export interface AggregateResult {
  query: { keywords: string; location: string; platforms: string[] }
  jobs: RankedJob[]
  total: number
  stats: SourceStat[]
  /** Petunjuk cara melonggarkan pencarian bila hasilnya sedikit (kosong = tidak ada yang perlu disarankan). */
  hints: SearchHint[]
  startedAt: string
  durationMs: number
}

const timeOf = (s?: string) => {
  const t = Date.parse(s ?? '')
  return Number.isNaN(t) ? 0 : t
}
const numericRank = (job: RankedJob): number | null =>
  typeof job.rank_score === 'number' && Number.isFinite(job.rank_score) ? job.rank_score : null

/**
 * Urutan stabil: lowongan dengan skor hybrid C1 numerik selalu di atas yang berskor null, lalu skor menurun,
 * lalu relevansi legacy, lalu tanggal terbit terbaru. Tidak ada NaN dari perbandingan null.
 */
export const byRelevanceThenDate = (a: RankedJob, b: RankedJob) => {
  const ar = numericRank(a)
  const br = numericRank(b)
  if (ar !== null && br !== null) return br - ar || b.relevance - a.relevance || timeOf(b.posted_at) - timeOf(a.posted_at)
  if (ar !== null) return -1
  if (br !== null) return 1
  return b.relevance - a.relevance || timeOf(b.posted_at) - timeOf(a.posted_at)
}

/**
 * Urutan hasil pencarian: lowongan yang bisa diambil dari Indonesia lebih dulu bila pengguna memilih "any" (location_eligible),
 * lalu kecocokan kata kunci (cocok semua token, lalu skor judul > deskripsi), baru urutan lama (skor C1, relevansi legacy, tanggal) sebagai penentu bila kecocokan kata kunci sama.
 */
export const byKeywordThenRelevance = (a: RankedJob, b: RankedJob) =>
  Number(a.location_eligible === false) - Number(b.location_eligible === false) ||
  compareKeywordScore(
    { all: a.keyword_all_matched ?? true, score: a.keyword_score ?? 0 },
    { all: b.keyword_all_matched ?? true, score: b.keyword_score ?? 0 },
  ) || byRelevanceThenDate(a, b)

// STATUS UAT-003: SELESAI | unit+integrasi LOLOS (mcp/__tests__/profile-relevance-uat003b.test.ts, tests/integration/search-profile-uat003b.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru kata kunci kosong, Dealls: 17 dari 17 lowongan software, Footwear Developer hilang, bukti vault 51) | BEKU: jangan ubah
/**
 * Urutan hasil pencarian turunan profil: lowongan yang bisa diambil dari Indonesia lebih dulu, lalu kecocokan dengan skill dan jabatan
 * profil (profile_fit, makin besar makin atas), baru urutan kata kunci biasa sebagai penentu.
 */
export const byProfileFitThenKeyword = (a: RankedJob, b: RankedJob) =>
  Number(a.location_eligible === false) - Number(b.location_eligible === false) ||
  (b.profile_fit ?? 0) - (a.profile_fit ?? 0) ||
  byKeywordThenRelevance(a, b)

/**
 * Batas lowongan satu papan pada hasil satu sumber ATS: seperlima batas sumber, paling sedikit 3. Tanpa batas ini
 * satu papan besar mengisi seluruh 25 slot dan perusahaan lain tidak pernah muncul (UAT-047: bjakcareer 157 judul
 * "software engineer" menutup Airwallex 56 dan Kong 23 saat lokasi dikosongkan).
 */
export const perBoardCap = (limit: number): number => Math.max(3, Math.ceil(limit / 5))

/**
 * Ambil sampai `limit` lowongan dari daftar yang sudah terurut peringkat, paling banyak `perBoard` per papan. Slot yang
 * tersisa (hanya sedikit papan punya hasil) diisi dari kelebihan menurut urutan peringkat, jadi satu papan saja tetap
 * mendapat seluruh `limit`. Urutan keluaran mengikuti peringkat masukan.
 */
export function capPerBoard<T extends { board?: string }>(ranked: T[], limit: number, perBoard: number): T[] {
  const taken = new Map<string, number>()
  const chosen = new Set<T>()
  for (const j of ranked) {
    if (chosen.size >= limit) break
    const key = j.board ?? ''
    const n = taken.get(key) ?? 0
    if (n >= perBoard) continue
    taken.set(key, n + 1)
    chosen.add(j)
  }
  for (const j of ranked) {
    if (chosen.size >= limit) break
    chosen.add(j)
  }
  return ranked.filter((j) => chosen.has(j))
}

// Ketikan lokasi yang berarti "remote": petunjuk tidak perlu menyarankan Remote lagi bila sudah dicoba.
const REMOTE_TYPED = new Set(['remote', 'remote only', 'fully remote', 'wfh', 'work from home'])

/** Sampai berapa hasil sebuah pencarian dianggap sedikit sehingga petunjuk pelonggaran layak ditampilkan. */
export const FEW_RESULTS = 5

/**
 * Susun petunjuk dari statistik penyaringan per sumber (murni, bisa diuji tanpa jaringan). Hanya muncul bila hasil sedikit:
 * pengguna yang sudah mendapat banyak lowongan tidak perlu diberi tahu tentang yang dibuang.
 */
export function buildSearchHints(input: {
  keywords: string
  locFilter: string
  jobsKept: number
  stats: readonly SourceStat[]
  /** Jabatan profil, hanya pada pencarian turunan profil; dipakai sebagai contoh kata kunci pada petunjuk profile_no_fit. */
  profileTitle?: string
}): SearchHint[] {
  const { keywords, locFilter, jobsKept, stats, profileTitle } = input
  const hints: SearchHint[] = []
  if (jobsKept >= FEW_RESULTS) return hints

  const dropped = stats.reduce((n, s) => n + (s.droppedByLocation ?? 0), 0)
  if (dropped > 0 && locFilter) {
    const samples = [...new Set(stats.flatMap((s) => s.droppedLocationSamples ?? []))].slice(0, 4)
    const isDefault = locFilter === DEFAULT_SEARCH_LOCATION
    const scope = isDefault ? 'di Indonesia atau remote yang bisa diambil dari Indonesia' : `di lokasi "${locFilter}"`
    const wantsRemote = splitLocations(locFilter).some((p) => REMOTE_TYPED.has(p))
    const advice =
      isDefault || wantsRemote
        ? 'Ketik any di kolom lokasi untuk melihat semuanya.'
        : 'Tambahkan Remote (mis. "' + locFilter + ', Remote") atau ketik any di kolom lokasi untuk melihat semuanya.'
    hints.push({
      code: 'location_filtered',
      count: dropped,
      samples,
      message: `${dropped} lowongan cocok dengan kata kunci ditemukan, tetapi tidak ${scope}${samples.length ? ` (contoh: ${samples.join(' / ')})` : ''}. ${advice}`,
    })
  }

  const fetched = stats.reduce((n, s) => n + s.fetched, 0)
  const droppedByKeywords = stats.reduce((n, s) => n + (s.droppedByKeywords ?? 0), 0)
  const role = requiredKeywordTokens(keywordTokens(keywords))
  // STATUS UAT-003: SELESAI | unit+integrasi LOLOS (mcp/__tests__/profile-relevance-uat003b.test.ts, tests/integration/search-profile-uat003b.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru kata kunci kosong, Dealls: 17 dari 17 lowongan software, Footwear Developer hilang, bukti vault 51) | BEKU: jangan ubah
  // Pencarian turunan profil yang membuang lowongan tanpa penanda bidang: bila hasil sedikit, pengguna perlu tahu dan diberi jalan keluar.
  const droppedByProfile = stats.reduce((n, s) => n + (s.droppedByProfile ?? 0), 0)
  if (droppedByProfile > 0) {
    const samples = [...new Set(stats.flatMap((s) => s.droppedProfileSamples ?? []))].slice(0, 3)
    const example = profileTitle && profileTitle.trim() ? ` (misalnya "${profileTitle.trim()}")` : ''
    hints.push({
      code: 'profile_no_fit',
      count: droppedByProfile,
      samples,
      message: `${droppedByProfile} lowongan dari pencarian berdasarkan profil dibuang karena hanya cocok lewat kata jabatan umum seperti "Developer" dan tidak memuat bidang atau skill Anda${samples.length ? ` (contoh: ${samples.join(' / ')})` : ''}. Ketik nama jabatan yang Anda cari di kolom kata kunci${example} untuk hasil yang lebih luas.`,
    })
  }
  if (jobsKept === 0 && dropped === 0 && droppedByProfile === 0 && fetched > 0 && droppedByKeywords > 0 && role.length > 0) {
    hints.push({
      code: 'keywords_no_title_match',
      count: droppedByKeywords,
      message: `Sumber mengirim ${fetched} lowongan, tetapi tidak satu pun cocok dengan "${role.join(' ')}". Coba kata jabatan yang lebih umum, misalnya satu nama jabatan saja.`,
    })
  }
  return hints
}

// STATUS UAT-003: SELESAI | unit+integrasi LOLOS (mcp/__tests__/profile-relevance-uat003b.test.ts, tests/integration/search-profile-uat003b.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru kata kunci kosong, Dealls: 17 dari 17 lowongan software, Footwear Developer hilang, bukti vault 51) | BEKU: jangan ubah
/**
 * Satu halaman pencarian sumber portal. Tanpa rencana (pencarian biasa) atau dengan satu kueri: satu panggilan klien apa adanya,
 * termasuk pencarian ulang per kata milik klien. Dengan beberapa kueri (pencarian turunan profil: jabatan, padanannya, tiap
 * skill): satu panggilan per kueri secara berurutan, pencarian ulang per kata dimatikan (tokenFallback=false), hasilnya digabung
 * tanpa duplikat menurut URL (cadangan: id). Kueri yang gagal diabaikan selama ada kueri lain yang berhasil; bila semua gagal,
 * galat pertama dikembalikan supaya tampil di statistik sumber.
 */
export async function searchPortalPage(
  client: Pick<BaseMCPClient, 'searchJobs'>,
  base: ClientSearchParams,
  plan: readonly string[],
): Promise<MCPResponse> {
  if (plan.length <= 1) return client.searchJobs(plan.length === 1 ? { ...base, keywords: plan[0] } : base)
  const merged: JobPosting[] = []
  const seen = new Set<string>()
  let failures = 0
  let firstError: string | undefined
  for (const keywords of plan) {
    const res = await client.searchJobs({ ...base, keywords, tokenFallback: false })
    if (!res.success) {
      failures++
      firstError ??= res.error || 'gagal'
      continue
    }
    for (const job of (res.data?.jobs ?? []) as JobPosting[]) {
      const key = String(job.url || job.id || '').toLowerCase()
      if (key && seen.has(key)) continue
      if (key) seen.add(key)
      merged.push(job)
    }
  }
  if (failures === plan.length) return { success: false, error: firstError }
  return { success: true, data: { jobs: merged, total: merged.length, keywordMode: 'full', queries: plan.length } }
}

export async function aggregateJobs(params: AggregateParams): Promise<AggregateResult> {
  const t0 = Date.now()
  const keywords = (params.keywords ?? '').trim()
  // STATUS UAT-040: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (mcp/__tests__/location-default-remote.test.ts, tests/location-default-service.test.ts) | E2E BELUM
  // Tanpa lokasi: Indonesia ATAU remote yang tidak dibatasi ke negara lain (DEFAULT_SEARCH_LOCATION), bukan lagi Indonesia saja.
  // String kosong tetap berarti tanpa filter bagi pemanggil langsung; lapisan layanan sudah mengubah kolom kosong menjadi bawaan.
  const location = (params.location ?? DEFAULT_SEARCH_LOCATION).trim()
  const locFilter = /^(any|all|semua|)$/i.test(location) ? '' : location
  // Sumber portal (Jobstreet, LinkedIn) memakai lokasi sebagai parameter pencarian di situsnya; "Indonesia, Remote" bukan
  // nama tempat bagi mereka. Hasilnya tetap disaring matchesLocation di bawah memakai locFilter utuh.
  const portalLocation = locFilter === DEFAULT_SEARCH_LOCATION ? 'Indonesia' : locFilter
  const limit = params.limitPerSource ?? 25
  const maxBoards = params.maxBoardsPerSource ?? DEFAULT_MAX_BOARDS
  const keywordMode: KeywordMode = params.keywordMode ?? 'title'
  const sourceDeadlineMs = params.sourceDeadlineMs ?? ATS_SOURCE_DEADLINE_MS
  const pages = Math.min(Math.max(Math.floor(params.pages ?? 1), 1), MAX_PAGES)
  // STATUS UAT-003: SELESAI | unit+integrasi LOLOS (mcp/__tests__/profile-relevance-uat003b.test.ts, tests/integration/search-profile-uat003b.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru kata kunci kosong, Dealls: 17 dari 17 lowongan software, Footwear Developer hilang, bukti vault 51) | BEKU: jangan ubah
  // Pencarian turunan profil: saringan bidang (dipakai semua sumber) dan rencana kueri portal. Tanpa profileQuery keduanya kosong.
  const profileFilter = params.profileQuery ? buildProfileFilter(params.profileQuery) : null
  const profileScope = profileFilter?.active ? profileFilter : null
  const rankOrder = profileScope ? byProfileFitThenKeyword : byKeywordThenRelevance

  const available = mcpRegistry.describe()
  const requested = params.platforms?.length
    ? params.platforms.map((p) => p.toLowerCase())
    : available.filter((s) => s.kind !== 'browser').map((s) => s.name)
  const platforms = requested.filter((p) => mcpRegistry.get(p))

  const stats: SourceStat[] = []
  const collected: RankedJob[] = []

  await mapWithConcurrency(platforms, 4, async (platform) => {
    const client = mcpRegistry.get(platform)!
    const s0 = Date.now()
    const stat: SourceStat = {
      platform,
      displayName: client.displayName || platform,
      kind: client.kind,
      boards: [],
      fetched: 0,
      afterFilter: 0,
      errors: [],
      ms: 0,
    }
    const raw: JobPosting[] = []
    // Klien ATS menyaring lokasi sendiri (di daftar ringan, sebelum mengunduh deskripsi) dan melaporkan berapa lowongan yang cocok
    // kata kunci tetapi dibuang lokasi; jumlah itu dijumlahkan di sini bersama yang dibuang saringan lokasi di aggregator.
    let clientDroppedByLocation = 0
    const clientLocationSamples = new Set<string>()

    if (client.requiresCompany) {
      const override = params.companies?.[platform]
      const boards: BoardEntry[] = (override?.length ? override.map((slug) => ({ slug })) : mcpRegistry.boardsFor(platform)).slice(0, maxBoards)
      stat.boards = boards.map((b) => b.slug)
      if (boards.length === 0) stat.errors.push('tidak ada papan (company) terdaftar untuk sumber ini')
      await mapWithConcurrency(boards, ATS_BOARD_CONCURRENCY, async (board) => {
        if (Date.now() - s0 > sourceDeadlineMs) {
          stat.errors.push(`${board.slug}: dilewati, batas waktu pemindaian ${Math.round(sourceDeadlineMs / 1000)} detik terlampaui`)
          return
        }
        const res = await client.searchJobs({ keywords, keywordMode, company: board.slug, location: locFilter, limit: 50 })
        if (!res.success) {
          stat.errors.push(res.error || `gagal: ${board.slug}`)
          return
        }
        for (const j of (res.data?.jobs ?? []) as JobPosting[]) {
          raw.push({ ...j, board: board.slug, company: board.name && j.company === board.slug ? board.name : j.company })
        }
        if (typeof res.data?.droppedByLocation === 'number') clientDroppedByLocation += res.data.droppedByLocation
        for (const sample of (res.data?.droppedLocationSamples ?? []) as string[]) clientLocationSamples.add(sample)
      })
    } else {
      // Jalur browser (Glints, LinkedIn) mahal: satu kueri saja (jabatan profil), bukan satu permintaan per skill.
      const portalPlan = profileScope && params.profileQuery ? buildProfileQueryPlan(params.profileQuery, client.kind === 'board' && client.name !== 'glints' ? MAX_PROFILE_QUERIES : 1) : []
      if (portalPlan.length > 1) stat.queries = portalPlan.length
      // Halaman 1..pages; berhenti bila halaman kosong atau gagal. Jeda antarhalaman supaya tidak membanjiri portal.
      for (let page = 1; page <= pages; page++) {
        if (page > 1) await sleep(PAGE_DELAY_MS)
        const res = await searchPortalPage(client, { keywords, location: portalLocation, limit: Math.max(limit, 30), page }, portalPlan)
        if (!res.success) {
          stat.errors.push(res.error || 'gagal')
          break
        }
        const got = (res.data?.jobs ?? []) as JobPosting[]
        if (res.data?.keywordMode === 'tokens') stat.tokenFallback = true
        raw.push(...got)
        if (got.length === 0) break
      }
    }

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
      client.kind === 'ats' || platform === 'glints' || keywordMode === 'title' || stat.tokenFallback === true
    const matchKeywords = client.kind === 'ats' || platform === 'glints' ? matchesKeywords : matchesPortalKeywords
    const keywordKept = filterKeywordsLocally ? raw.filter((j) => matchKeywords(j, keywords, keywordMode)) : raw
    stat.droppedByKeywords = raw.length - keywordKept.length
    // STATUS UAT-003: SELESAI | unit+integrasi LOLOS (mcp/__tests__/profile-relevance-uat003b.test.ts, tests/integration/search-profile-uat003b.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru kata kunci kosong, Dealls: 17 dari 17 lowongan software, Footwear Developer hilang, bukti vault 51) | BEKU: jangan ubah
    // Pencarian turunan profil: kata jabatan umum ("Developer") tidak cukup. Saringan ini sebelum lokasi supaya petunjuk lokasi
    // hanya menghitung lowongan yang memang cocok dengan profil.
    const profileKept = profileScope ? keywordKept.filter((j) => profileScope.fit(j).pass) : keywordKept
    if (profileScope) {
      stat.droppedByProfile = keywordKept.length - profileKept.length
      stat.droppedProfileSamples = keywordKept.filter((j) => !profileScope.fit(j).pass).slice(0, 3).map((j) => j.title)
    }
    const located = profileKept.filter((j) => matchesLocation(j.location, locFilter))
    stat.droppedByLocation = clientDroppedByLocation + (profileKept.length - located.length)
    if (stat.droppedByLocation > 0) {
      const samples = new Set<string>(clientLocationSamples)
      for (const j of profileKept) {
        if (samples.size >= 4) break
        const loc = (j.location ?? '').trim()
        if (loc && !matchesLocation(loc, locFilter)) samples.add(loc)
      }
      stat.droppedLocationSamples = [...samples].slice(0, 4)
    }
    const ranked = located
      .map((j) => {
        const kw = keywordScore(j, keywords)
        const legacy = relevanceScore(j, keywords, params.skills ?? [])
        const c1 = rankJobC1(j, {
          keywords,
          skills: params.skills ?? [],
          // "any": tanpa saringan, tetapi pelamar di Indonesia melihat lowongan yang bisa diambilnya lebih dulu (preferensi lunak).
          location: locFilter || DEFAULT_SEARCH_LOCATION,
          softLocation: !locFilter,
          workTypes: params.workTypes,
          experienceLevels: params.experienceLevels,
          desiredSalary: params.desiredSalary,
          yearsOfExperience: params.yearsOfExperience,
          nowMs: params.nowMs ?? t0,
        })
        return {
          ...j,
          platform,
          relevance: legacy.score,
          rank_score: c1.score,
          score_reasons: c1.reasons,
          scoreReasons: c1.reasons,
          score_breakdown: c1.breakdown,
          match_score: matchScoreOf(legacy),
          keyword_score: kw.score,
          keyword_all_matched: kw.all,
          ...(profileScope ? { profile_fit: profileScope.fit(j).score } : {}),
          ...(locFilter ? {} : { location_eligible: (j.location ?? '').trim() ? matchesLocation(j.location, DEFAULT_SEARCH_LOCATION) : null }),
          matchedKeywords: c1.matchedKeywords,
          matchedSkills: c1.matchedSkills,
        }
      })
      // Peringkat dulu, baru dipotong, supaya yang tersisa adalah lowongan paling relevan per sumber.
      .sort(rankOrder)
    // STATUS UAT-047: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (mcp/__tests__/ashby-discovery.test.ts) | E2E BELUM
    // Sumber ATS: satu papan besar (bjakcareer, 157 judul "software engineer") tidak boleh mengisi seluruh batas per sumber.
    const kept = client.requiresCompany ? capPerBoard(ranked, limit, perBoardCap(limit)) : ranked.slice(0, limit * pages)
    stat.afterFilter = kept.length
    stat.ms = Date.now() - s0
    collected.push(...kept)
    stats.push(stat)
  })

  // Deduplikasi lintas sumber berdasarkan URL (fallback: judul+perusahaan).
  const seen = new Set<string>()
  const jobs = collected
    .filter((j) => {
      const key = (j.url || `${j.title}|${j.company}`).toLowerCase()
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .sort(rankOrder)

  stats.sort((a, b) => platforms.indexOf(a.platform) - platforms.indexOf(b.platform))
  return {
    query: { keywords, location: locFilter || 'any', platforms },
    jobs,
    total: jobs.length,
    stats,
    hints: buildSearchHints({ keywords, locFilter, jobsKept: jobs.length, stats, profileTitle: params.profileQuery?.title }),
    startedAt: new Date(t0).toISOString(),
    durationMs: Date.now() - t0,
  }
}
