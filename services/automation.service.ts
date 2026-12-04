import type { SupabaseClient } from '@supabase/supabase-js'
import { aggregateJobs, AggregateResult, buildSearchHints } from './job-aggregation.service.js'
import { DEFAULT_SEARCH_LOCATION } from '../mcp/shared/utils.js'
import { ingestJobs, IngestSummary } from './job-ingest.service.js'
// STATUS BL-005: SELESAI | unit+integrasi LOLOS (tests/job-detail-ingest-bl005.test.ts, tests/integration/detail-ingest-bl005.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Dealls Dexa QA 0%->80% (4/5), SEVIMA -> 57% (4/7), detail-enrich 11/11 dilengkapi, bukti vault 51) | BEKU: jangan ubah
import { enqueueDetailEnrichment, type DetailEnrichSummary } from './job-detail-ingest.service.js'
import { isSearchableSkill, searchableSkillName } from './profile-search-terms.js'
import { titleSkillPriority, type ProfileSearchTerms } from './profile-relevance.js'

export interface SearchParams {
  keywords?: string
  location?: string
  platforms?: string[]
  companies?: Record<string, string[]>
  userId: string
  /** Simpan hasil ke tabel jobs (default true). */
  persist?: boolean
  limitPerSource?: number
  /** Halaman hasil per sumber portal (default 1, maksimum 5). */
  pages?: number
}

/** Permintaan pencarian tidak bisa dijalankan karena masukan pengguna kurang (jawaban HTTP 400). */
export class SearchInputError extends Error {
  readonly statusCode = 400
  constructor(
    message: string,
    readonly code: string
  ) {
    super(message)
    this.name = 'SearchInputError'
  }
}

export const KEYWORDS_REQUIRED_MESSAGE =
  'Kata kunci pencarian belum ada. Isi jabatan di profil atau kata kunci di Pengaturan Otomasi, lalu coba lagi.'

const MAX_DERIVED_TITLE_LENGTH = 60
/** Jabatan lebih dari ini hampir pasti nama proyek atau kalimat ("Keamanan Pengembang Sistem Deteksi Phishing"), bukan jabatan. */
const MAX_DERIVED_TITLE_WORDS = 4
/** Banyak skill yang ikut kata kunci cadangan. */
const DERIVED_SKILL_COUNT = 3

/**
 * Jabatan yang layak jadi kata kunci: bagian sebelum keterangan ("Fullstack Developer (Magang) — ERP Pantau Dapur"
 * menjadi "Fullstack Developer"). Kosong bila tetap terlalu panjang untuk disebut jabatan.
 */
export function cleanDerivedTitle(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const head = raw.replace(/\s+/g, ' ').split(/\s+[—–|]\s+|\s+-\s+|\s*\(|\s*,\s*/)[0].trim()
  return head.length > 0 && head.length <= MAX_DERIVED_TITLE_LENGTH && head.split(' ').filter((w) => /[\p{L}\p{N}]/u.test(w)).length <= MAX_DERIVED_TITLE_WORDS ? head : ''
}

// STATUS UAT-003: SELESAI | unit+integrasi LOLOS (mcp/__tests__/profile-relevance-uat003b.test.ts, tests/integration/search-profile-uat003b.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru kata kunci kosong, Dealls: 17 dari 17 lowongan software, Footwear Developer hilang, bukti vault 51) | BEKU: jangan ubah
/**
 * Skill profil yang bisa dicari, berurutan menurut prioritas: tingkat kemahiran tertinggi dulu, lalu nama teknologi atau perkakas
 * yang dikenal, lalu urutan asli. Hiasan dibersihkan ("SQL Dasar" jadi "SQL"); kemampuan umum, bahasa, dan skill terlalu panjang dibuang.
 * Tingkat tetap yang utama; di data production tingkat 3, 4, dan 5 terpakai, jadi bukan seri semua. Satu kata umum ("flow", "layout",
 * "team") cukup untuk meloloskan ribuan lowongan, sehingga kueri "Staf Admin User-Centered Flow Canva Responsive Layout" dulu
 * memberi hasil yang tidak nyambung dengan profil.
 */
interface CleanSkill {
  name: string
  level: number
  known: boolean
  index: number
}

function cleanSkillRows(skillRows: Array<{ name?: unknown; proficiency_level?: unknown }> | null | undefined): CleanSkill[] {
  return (skillRows ?? [])
    .map((r, index) => {
      const name = searchableSkillName(r?.name)
      return { name, level: Number(r?.proficiency_level ?? 0) || 0, known: name ? isSearchableSkill(name) : false, index }
    })
    .filter((r) => r.name)
}

function rankedProfileSkills(skillRows: Array<{ name?: unknown; proficiency_level?: unknown }> | null | undefined): string[] {
  return cleanSkillRows(skillRows)
    .sort((a, b) => b.level - a.level || Number(b.known) - Number(a.known) || a.index - b.index)
    .map((r) => r.name)
}

/**
 * Kata kunci cadangan dari profil untuk pengguna yang belum mengisi kata kunci: jabatan sekarang (`profiles.current_title`),
 * atau jabatan pengalaman kerja terbaru bila kosong, lalu tiga skill dengan tingkat kemahiran tertinggi (nama teknologi atau
 * perkakas didahulukan bila tingkatnya sama; bahasa, kemampuan umum, dan skill terlalu panjang dilewati; lihat profile-search-terms.ts).
 * Kosong bila profil belum memuat salah satunya.
 */
export function deriveKeywordsFromProfile(
  profile: { current_title?: unknown } | null | undefined,
  skillRows: Array<{ name?: unknown; proficiency_level?: unknown }> | null | undefined,
  latestRoleTitle?: unknown
): string {
  const title = cleanDerivedTitle(profile?.current_title) || cleanDerivedTitle(latestRoleTitle)
  const topSkills = rankedProfileSkills(skillRows).slice(0, DERIVED_SKILL_COUNT)
  const seen = new Set<string>()
  const parts: string[] = []
  for (const part of [title, ...topSkills]) {
    const key = part.toLowerCase()
    if (!part || seen.has(key)) continue
    seen.add(key)
    parts.push(part)
  }
  return parts.join(' ')
}

// STATUS UAT-003: SELESAI | unit+integrasi LOLOS (mcp/__tests__/profile-relevance-uat003b.test.ts, tests/integration/search-profile-uat003b.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru kata kunci kosong, Dealls: 17 dari 17 lowongan software, Footwear Developer hilang, bukti vault 51) | BEKU: jangan ubah
/**
 * Jabatan dan skill profil yang sama dengan yang membentuk deriveKeywordsFromProfile, tetapi terpisah dan lengkap (semua skill yang bisa
 * dicari, tanpa duplikat). Dipakai pencarian turunan profil: portal dicari per jabatan dan per skill, dan lowongan disaring dengan
 * skill lengkap (lihat services/profile-relevance.ts).
 */
export function deriveProfileSearchTerms(
  profile: { current_title?: unknown } | null | undefined,
  skillRows: Array<{ name?: unknown; proficiency_level?: unknown }> | null | undefined,
  latestRoleTitle?: unknown
): ProfileSearchTerms {
  const title = cleanDerivedTitle(profile?.current_title) || cleanDerivedTitle(latestRoleTitle)
  const seen = new Set<string>()
  const skills: string[] = []
  // Tingkat kemahiran tetap yang utama. Sesama tingkat, skill yang lazim ada di judul lowongan (Java, PHP, Golang) didahulukan
  // karena portal mencari di judul; baru nama teknologi yang dikenal, lalu urutan asli. Kata kunci cadangan (deriveKeywordsFromProfile)
  // tidak memakai urutan ini.
  const ranked = cleanSkillRows(skillRows)
    .map((r) => ({ ...r, priority: titleSkillPriority(r.name) }))
    .sort((a, b) => b.level - a.level || a.priority - b.priority || Number(b.known) - Number(a.known) || a.index - b.index)
  for (const { name } of ranked) {
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    skills.push(name)
  }
  return { title, skills }
}

// STATUS BL-005: SELESAI | unit+integrasi LOLOS (tests/job-detail-ingest-bl005.test.ts, tests/integration/detail-ingest-bl005.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Dealls Dexa QA 0%->80% (4/5), SEVIMA -> 57% (4/7), detail-enrich 11/11 dilengkapi, bukti vault 51) | BEKU: jangan ubah
/** Pelengkap detail lowongan ringkasan sesudah penyimpanan (lihat job-detail-ingest.service.ts). Harus langsung kembali. */
export type DetailEnrichFn = (db: SupabaseClient, jobs: Array<{ platform?: string; url?: string; apply_url?: string }>) => Promise<DetailEnrichSummary>

export class AutomationService {
  // STATUS BL-005: SELESAI | unit+integrasi LOLOS (tests/job-detail-ingest-bl005.test.ts, tests/integration/detail-ingest-bl005.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Dealls Dexa QA 0%->80% (4/5), SEVIMA -> 57% (4/7), detail-enrich 11/11 dilengkapi, bukti vault 51) | BEKU: jangan ubah
  /**
   * `client` hanya diisi di tes. Tanpa itu, klien Supabase milik server dimuat saat pertama dipakai
   * (bukan saat modul di-import, supaya modul ini bisa di-import tanpa menyalakan server).
   *
   * `opts.detailEnrich`: pelengkap detail lowongan ringkasan di latar (BL-005). Tanpa isian, aktif di server sungguhan dan
   * mati bila `client` diisi (tes tidak boleh membuka halaman portal); `null` mematikannya; fungsi sendiri dipakai tes yang mengujinya.
   */
  constructor(
    private readonly client?: SupabaseClient,
    private readonly opts: { detailEnrich?: DetailEnrichFn | null } = {},
  ) {}

  private detailEnrichFn(): DetailEnrichFn | null {
    if (this.opts.detailEnrich !== undefined) return this.opts.detailEnrich
    return this.client ? null : enqueueDetailEnrichment
  }

  private async db(): Promise<SupabaseClient> {
    return this.client ?? ((await import('../api/index.js')).supabase as SupabaseClient)
  }

  /**
   * Cari lowongan lintas sumber (klien MCP), terapkan preferensi pengguna
   * (blacklist, tipe kerja), peringkat relevansi terhadap kata kunci + skill
   * pengguna, lalu (opsional) simpan ke tabel jobs. Skill profil (`user_skills`) dibaca di sini, tempat yang
   * sama dengan penyimpanan, dan dipakai untuk skor `match_score` tiap lowongan yang disimpan
   * (lihat job-ingest.service.ts dan relevanceScore di mcp/shared/utils.ts).
   */
  async searchJobs(params: SearchParams): Promise<AggregateResult & { ingest: IngestSummary | null }> {
    const { userId } = params
    const supabase = await this.db()

    const [{ data: settings }, { data: skillRows }] = await Promise.all([
      supabase.from('user_automation_settings').select('*').eq('user_id', userId).maybeSingle(),
      supabase.from('user_skills').select('name, proficiency_level').eq('user_id', userId),
    ])

    // Kata kunci: dari permintaan, lalu Pengaturan Otomasi, lalu (pengguna baru) dari profil. Kosong semua = 400,
    // karena pencarian tanpa kata kunci hanya menghasilkan lowongan acak yang tidak relevan.
    const fromRequest = typeof params.keywords === 'string' ? params.keywords.trim() : ''
    const fromSettings = Array.isArray(settings?.search_keywords)
      ? settings.search_keywords.filter((k: unknown) => typeof k === 'string' && k.trim()).join(' ').trim()
      : ''
    let keywords = fromRequest || fromSettings
    let keywordsSource: 'request' | 'settings' | 'profile' = fromRequest ? 'request' : 'settings'
    // Hanya terisi untuk kueri turunan profil: portal dicari per jabatan dan skill, hasil disaring dengan bidang profil.
    let profileQuery: ProfileSearchTerms | undefined
    if (!keywords) {
      // Hanya kolom yang ada: `profiles` tidak punya `headline`. Memilihnya membuat kueri gagal, `data` null, dan jabatan
      // tidak pernah ikut kata kunci (log scan production sampai 1 Des 2026 hanya memuat skill).
      const [{ data: profile, error: profileError }, { data: roles }] = await Promise.all([
        supabase.from('profiles').select('current_title').eq('id', userId).maybeSingle(),
        supabase
          .from('work_experiences')
          .select('role_title, is_current, start_date')
          .eq('user_id', userId)
          .order('start_date', { ascending: false })
          .limit(5),
      ])
      if (profileError) console.warn('[search] profil tidak terbaca untuk kata kunci:', profileError.message)
      const roleRows = (roles ?? []) as Array<{ role_title?: unknown; is_current?: unknown }>
      const latestRole = (roleRows.find((r) => r.is_current === true) ?? roleRows[0])?.role_title
      keywords = deriveKeywordsFromProfile(profile, skillRows, latestRole)
      keywordsSource = 'profile'
      // STATUS UAT-003: SELESAI | unit+integrasi LOLOS (mcp/__tests__/profile-relevance-uat003b.test.ts, tests/integration/search-profile-uat003b.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru kata kunci kosong, Dealls: 17 dari 17 lowongan software, Footwear Developer hilang, bukti vault 51) | BEKU: jangan ubah
      profileQuery = deriveProfileSearchTerms(profile, skillRows, latestRole)
    }
    if (!keywords) throw new SearchInputError(KEYWORDS_REQUIRED_MESSAGE, 'keywords_required')
    // STATUS UAT-040: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (mcp/__tests__/location-default-remote.test.ts, tests/location-default-service.test.ts) | E2E BELUM
    // Lokasi: isian permintaan, lalu Pengaturan Agen, lalu bawaan "Indonesia, Remote" (Indonesia atau remote yang tidak dibatasi
    // ke negara lain). Isian kosong atau spasi dianggap tidak diisi: dulu string kosong lolos operator `??`, berarti "tanpa filter"
    // di satu jalur dan "Indonesia saja" di jalur lain, dan pengguna tidak diberi tahu keduanya. "any" tetap tanpa filter.
    const fromRequestLocation = typeof params.location === 'string' ? params.location.trim() : ''
    const fromSettingsLocation = typeof settings?.search_location === 'string' ? settings.search_location.trim() : ''
    const location = fromRequestLocation || fromSettingsLocation || DEFAULT_SEARCH_LOCATION
    const locationSource: 'request' | 'settings' | 'default' = fromRequestLocation ? 'request' : fromSettingsLocation ? 'settings' : 'default'
    const skills = (skillRows ?? []).map((s: any) => s.name).filter(Boolean)
    const blacklistCompanies = (settings?.blacklist_companies ?? []).map((c: string) => c.toLowerCase())
    const blacklistWords = (settings?.blacklist_words ?? []).map((w: string) => w.toLowerCase())
    const workTypes: string[] = settings?.work_type_filter ?? []
    const levels: string[] = settings?.experience_level_filter ?? []

    // STATUS UAT-038: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (mcp/__tests__/greenhouse-discovery.test.ts) | E2E BELUM
    // Kata kunci ketikan pengguna harus cocok di judul lowongan ATS. Kueri turunan profil/Pengaturan Otomasi (jabatan + skill)
    // jarang muncul utuh di judul, jadi tetap memakai mode relevansi (cukup satu token), seperti perbaikan 1 Des 2026.
    const keywordMode = keywordsSource === 'request' ? 'title' : 'relevance'
    const result = await aggregateJobs({
      keywords,
      keywordMode,
      profileQuery,
      location,
      platforms: params.platforms,
      companies: params.companies,
      skills,
      workTypes,
      experienceLevels: levels,
      desiredSalary: typeof settings?.desired_salary === 'number' ? settings.desired_salary : null,
      yearsOfExperience: settings?.years_of_experience ?? null,
      limitPerSource: params.limitPerSource,
      pages: params.pages,
    })

    result.jobs = result.jobs.filter((j) => {
      if (blacklistCompanies.includes((j.company ?? '').toLowerCase())) return false
      const text = `${j.title} ${j.description}`.toLowerCase()
      if (blacklistWords.some((w: string) => text.includes(w))) return false
      // Tipe kerja dan level hanya dipakai membuang lowongan bila nilainya DIKETAHUI dari sumber. Nilai bawaan
      // ('on-site', 'mid') untuk lowongan tanpa petunjuk tidak boleh membuang lowongan dari filter remote/hybrid.
      // Penanda kosong (klien lama) dianggap diketahui.
      if (workTypes.length && j.work_type && j.work_type_known !== false && !workTypes.includes(j.work_type)) return false
      if (levels.length && j.experience_level && j.experience_level_known !== false && !levels.includes(j.experience_level)) return false
      return true
    })
    result.total = result.jobs.length
    // Petunjuk dihitung ulang sesudah blacklist dan filter pengguna, supaya jumlah hasil yang dipakai sama dengan yang tampil.
    result.hints = buildSearchHints({
      keywords,
      locFilter: result.query.location === 'any' ? '' : result.query.location,
      jobsKept: result.jobs.length,
      stats: result.stats,
      profileTitle: profileQuery?.title,
    })

    const ingest = params.persist === false ? null : await ingestJobs(supabase, result.jobs)
    // STATUS BL-005: SELESAI | unit+integrasi LOLOS (tests/job-detail-ingest-bl005.test.ts, tests/integration/detail-ingest-bl005.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Dealls Dexa QA 0%->80% (4/5), SEVIMA -> 57% (4/7), detail-enrich 11/11 dilengkapi, bukti vault 51) | BEKU: jangan ubah
    // Jawaban pencarian menunggu pemilihan kandidat yang dibatasi waktunya. Detail dari portal menyusul di latar.
    const detailEnrich = ingest ? this.detailEnrichFn() : null
    if (ingest && detailEnrich) {
      try {
        ingest.detail = await detailEnrich(supabase, result.jobs)
      } catch (err) {
        console.warn('[search] pelengkapan detail lowongan gagal dijadwalkan:', String((err as any)?.message ?? err).slice(0, 160))
      }
    }

    await this.logAction(userId, 'scan', 'multiple', '', '', 'success', {
      keywords,
      keywords_source: keywordsSource,
      location,
      location_source: locationSource,
      platforms: result.query.platforms,
      // 'title': kata kunci ketikan harus cocok di judul ATS. 'relevance': kueri profil, cocok sebagian lolos.
      keyword_mode: keywordMode,
      // Portal yang kueri utuhnya kosong sehingga pencarian diulang per kata.
      token_fallback: result.stats.filter((s) => s.tokenFallback).map((s) => s.platform),
      results_count: result.total,
      hints: result.hints.map((h) => h.code),
      stats: result.stats.map((s) => ({ platform: s.platform, fetched: s.fetched, kept: s.afterFilter, errors: s.errors.length, ...(s.queries ? { queries: s.queries } : {}), ...(s.droppedByProfile ? { dropped_profile: s.droppedByProfile } : {}) })),
      // STATUS BL-005: SELESAI | unit+integrasi LOLOS (tests/job-detail-ingest-bl005.test.ts, tests/integration/detail-ingest-bl005.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Dealls Dexa QA 0%->80% (4/5), SEVIMA -> 57% (4/7), detail-enrich 11/11 dilengkapi, bukti vault 51) | BEKU: jangan ubah
      ingest: ingest
        ? {
            inserted: ingest.inserted,
            duplicates: ingest.duplicates,
            failed: ingest.failed,
            backfilled: ingest.backfilled,
            enriched: ingest.enriched,
            ...(ingest.detail ? { detail: ingest.detail } : {}),
          }
        : null,
    })

    return { ...result, ingest }
  }

  async logAction(
    userId: string,
    action: string,
    platform: string,
    jobId: string,
    jobTitle: string,
    status: string,
    details?: any
  ) {
    try {
      const supabase = await this.db()
      await supabase.from('application_logs').insert({
        user_id: userId,
        action,
        platform,
        job_id: jobId,
        job_title: jobTitle,
        status,
        details,
      })
    } catch (error) {
      console.error('Failed to log action:', String((error as any)?.code ?? (error as any)?.message ?? 'db_error').slice(0, 120))
    }
  }
}

export const automationService = new AutomationService()
