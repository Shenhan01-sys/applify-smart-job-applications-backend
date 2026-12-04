import type { SupabaseClient } from '@supabase/supabase-js'
import { CLOSED_JOB_STATUS, DETAIL_HOSTS, enrichJob, isDetailComplete, type EnrichResult } from './job-detail.service.js'

// STATUS BL-005: SELESAI | unit+integrasi LOLOS (tests/job-detail-ingest-bl005.test.ts, tests/integration/detail-ingest-bl005.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Dealls Dexa QA 0%->80% (4/5), SEVIMA -> 57% (4/7), detail-enrich 11/11 dilengkapi, bukti vault 51) | BEKU: jangan ubah
// STATUS BL-022: SELESAI | unit+integrasi LOLOS (tests/job-detail-state-bl005.test.ts, tests/integration/detail-ingest-bl005.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Dealls Dexa QA 0%->80% (4/5), SEVIMA -> 57% (4/7), detail-enrich 11/11 dilengkapi, bukti vault 51) | BEKU: jangan ubah
/**
 * Melengkapi lowongan ringkasan SESUDAH hasil pencarian disimpan (BL-005, BL-022).
 *
 * Latar: Dealls dan JobStreet mengembalikan ringkasan (judul, perusahaan, kota, kadang tag skill) tanpa syarat. Kartu /jobs
 * menghitung skor dari deskripsi dan syarat, jadi kartu baru tampil "-" atau skor perkiraan yang bergeser sesudah pengguna
 * membuka detailnya (POST /api/jobs/:id/enrich). Di sini lowongan ringkasan dari pencarian yang baru selesai dilengkapi lewat
 * enrichJob yang sama dengan tombol detail (tanpa salinan logikanya), tetapi di latar dan dengan batas:
 *
 *  - Jawaban pencarian tidak menunggu halaman portal. Pemilihan lowongan ringkasan dari DB dibatasi 500 ms.
 *  - Paling banyak DETAIL_ENRICH_MAX_PER_SCAN lowongan per pemindaian, urut sesuai peringkat hasil (kartu teratas lebih dulu).
 *  - Satu antrean untuk seluruh proses: DETAIL_ENRICH_CONCURRENCY halaman serentak, jeda DETAIL_ENRICH_SPACING_MS antarhalaman
 *    pada satu jalur, antrean maksimum DETAIL_ENRICH_MAX_QUEUE, dan batas waktu per gelombang. Yang tidak sempat tetap
 *    `detail_state = 'pending'` dan dilengkapi pada pemindaian berikutnya atau saat kartunya dibuka.
 *  - Lowongan yang gagal dibaca tidak dicoba lagi selama DETAIL_ENRICH_RETRY_AFTER_MS (di memori), supaya satu halaman
 *    rusak tidak menghabiskan jatah tiap pemindaian.
 *  - Galat apa pun di sini tidak pernah menggagalkan pencarian.
 *
 * Saklar (env): DETAIL_ENRICH_ON_INGEST=false mematikan seluruhnya. DETAIL_ENRICH_MAX_PER_SCAN mengubah batas per pemindaian.
 * DETAIL_ENRICH_PLATFORMS (mis. "dealls") membatasi sumbernya; kosong = semua sumber yang halamannya bisa dibaca (DETAIL_HOSTS).
 */

export const DETAIL_ENRICH_MAX_PER_SCAN = 30
export const DETAIL_ENRICH_CONCURRENCY = 2
export const DETAIL_ENRICH_SPACING_MS = 700
export const DETAIL_ENRICH_BATCH_DEADLINE_MS = 120_000
export const DETAIL_ENRICH_MAX_QUEUE = 120
export const DETAIL_ENRICH_FETCH_TIMEOUT_MS = 10_000
export const DETAIL_ENRICH_RETRY_AFTER_MS = 6 * 60 * 60 * 1000
const MAX_TRIED_REMEMBERED = 5_000
const LOOKUP_CHUNK = 25
const LOOKUP_TIMEOUT_MS = 4_000

export interface DetailEnrichSettings {
  concurrency: number
  spacingMs: number
  maxQueue: number
  batchDeadlineMs: number
  retryAfterMs: number
  timeoutMs: number
  /** Hanya tes yang mengisinya (tanpa jaringan). Produksi memakai fetch global. */
  fetchImpl?: typeof fetch
}

/** Pengaturan antrean proses ini. Nilainya dibaca saat dipakai, jadi tes boleh mengubahnya. */
export const detailEnrichSettings: DetailEnrichSettings = {
  concurrency: DETAIL_ENRICH_CONCURRENCY,
  spacingMs: DETAIL_ENRICH_SPACING_MS,
  maxQueue: DETAIL_ENRICH_MAX_QUEUE,
  batchDeadlineMs: DETAIL_ENRICH_BATCH_DEADLINE_MS,
  retryAfterMs: DETAIL_ENRICH_RETRY_AFTER_MS,
  timeoutMs: DETAIL_ENRICH_FETCH_TIMEOUT_MS,
}

/** Ringkasan untuk jawaban pencarian (`ingest.detail`) dan log pemindaian. */
export interface DetailEnrichSummary {
  enabled: boolean
  /** Lowongan hasil pencarian ini yang masih ringkasan dan bisa dilengkapi dari situs asalnya. */
  thin: number
  /** Yang dijadwalkan dilengkapi di latar. */
  queued: number
  /** Yang belum dijadwalkan (melebihi batas per pemindaian, antrean penuh, sedang dikerjakan, atau baru dicoba). Tetap pending. */
  deferred: number
  /** Pesan singkat bila pemilihan lowongan gagal; pencarian tetap berhasil. */
  error?: string
}

// ---------------------------------------------------------------------------------------------------------
// Pemilihan lowongan ringkasan
// ---------------------------------------------------------------------------------------------------------

const COLUMN_ERROR = /column|schema cache|PGRST204|does not exist/i
const LOOKUP_COLS = [
  'id, external_url, status, visibility, description, requirements, detail_state',
  'id, external_url, status, visibility, description, requirements',
  'id, external_url, status, description, requirements',
]

type Row = Record<string, any>

/** Bisa dilengkapi dari situsnya: publik, belum ditutup, masih ringkasan, dan belum pernah dibaca atau ditandai tak tersedia. */
function needsDetail(r: Row): boolean {
  if (r.visibility === 'private') return false
  if (r.status === CLOSED_JOB_STATUS) return false
  if (r.detail_state === 'complete' || r.detail_state === 'unavailable') return false
  return !isDetailComplete(r)
}

/**
 * id baris `jobs` dari hasil pencarian yang masih ringkasan, urut seperti `jobs` (peringkat hasil). Hanya sumber yang
 * halamannya bisa dibaca server (DETAIL_HOSTS). Mencari lewat external_url, jadi tidak perlu id dari proses penyimpanan.
 */
export async function selectThinJobIds(
  db: Pick<SupabaseClient, 'from'>,
  jobs: Array<{ platform?: string; url?: string; apply_url?: string }>,
  platforms: readonly string[] = Object.keys(DETAIL_HOSTS),
  signal?: AbortSignal,
): Promise<string[]> {
  const urls: string[] = []
  const seen = new Set<string>()
  for (const j of jobs) {
    const platform = String(j.platform ?? '').toLowerCase()
    if (!DETAIL_HOSTS[platform] || !platforms.includes(platform)) continue
    const url = j.apply_url || j.url
    if (!url || seen.has(url)) continue
    seen.add(url)
    urls.push(url)
  }
  if (urls.length === 0) return []

  let level = 0
  const byUrl = new Map<string, Row>()
  for (let i = 0; i < urls.length; i += LOOKUP_CHUNK) {
    const chunk = urls.slice(i, i + LOOKUP_CHUNK)
    for (;;) {
      signal?.throwIfAborted()
      const query = db.from('jobs').select(LOOKUP_COLS[level]).in('external_url', chunk)
      const { data, error } = await (signal ? (query.abortSignal?.(signal) ?? query) : query)
      signal?.throwIfAborted()
      if (error) {
        // Skema live tanpa kolom detail_state (sebelum migrasi) atau visibility: turun satu tingkat dan ulangi.
        if (COLUMN_ERROR.test(error.message ?? '') && level < LOOKUP_COLS.length - 1) {
          level++
          continue
        }
        throw new Error(error.message ?? 'gagal membaca lowongan')
      }
      for (const r of (data ?? []) as Row[]) {
        if (typeof r.external_url !== 'string' || byUrl.has(r.external_url) || r.visibility === 'private') continue
        byUrl.set(r.external_url, r)
      }
      break
    }
  }
  return urls.flatMap((u) => {
    const r = byUrl.get(u)
    return r && needsDetail(r) ? [String(r.id)] : []
  })
}

// ---------------------------------------------------------------------------------------------------------
// Antrean latar
// ---------------------------------------------------------------------------------------------------------

type Enrich = (db: SupabaseClient, id: string) => Promise<EnrichResult>

export interface DetailQueueHooks {
  /** Default enrichJob (logika yang sama dengan POST /api/jobs/:id/enrich). */
  enrich?: Enrich
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  log?: (message: string) => void
}

export interface EnqueueResult {
  queued: number
  /** Sudah antre atau sedang dikerjakan. */
  duplicate: number
  /** Antrean penuh. */
  overflow: number
  /** Baru dicoba dan belum waktunya mencoba lagi. */
  recent: number
}

interface Item {
  id: string
  db: SupabaseClient
  deadlineAt: number
}

export function createDetailEnrichQueue(settings: DetailEnrichSettings = detailEnrichSettings, hooks: DetailQueueHooks = {}) {
  const now = hooks.now ?? Date.now
  const sleep = hooks.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const enrich: Enrich = hooks.enrich ?? ((db, id) => enrichJob(db, id, { fetchImpl: settings.fetchImpl, timeoutMs: settings.timeoutMs }))
  const log = hooks.log ?? ((m: string) => console.info(m))

  const waiting: Item[] = []
  /** id yang antre atau sedang dikerjakan. */
  const known = new Set<string>()
  /** id -> waktu percobaan terakhir; Map menjaga urutan sisip, jadi yang tertua dibuang lebih dulu. */
  const tried = new Map<string, number>()
  const total = { enriched: 0, unchanged: 0, failed: 0, expired: 0 }
  let wave = { enriched: 0, unchanged: 0, failed: 0, expired: 0 }
  let lanes = 0
  let idleWaiters: Array<() => void> = []

  const remember = (id: string) => {
    tried.delete(id)
    tried.set(id, now())
    if (tried.size > MAX_TRIED_REMEMBERED) tried.delete(tried.keys().next().value as string)
  }
  const triedRecently = (id: string) => {
    const t = tried.get(id)
    return t !== undefined && now() - t < settings.retryAfterMs
  }
  const count = (kind: keyof typeof total) => {
    total[kind]++
    wave[kind]++
  }

  async function lane(): Promise<void> {
    try {
      for (;;) {
        const item = waiting.shift()
        if (!item) break
        if (now() > item.deadlineAt) {
          // Melewati batas waktu gelombang: tidak dikerjakan, tetap pending untuk pemindaian berikutnya.
          count('expired')
          known.delete(item.id)
          continue
        }
        remember(item.id)
        try {
          const r = await enrich(item.db, item.id)
          if (r.enriched) count('enriched')
          else if (r.status !== 'ok' || /gagal/.test(r.reason)) count('failed')
          else count('unchanged')
        } catch {
          count('failed')
        }
        known.delete(item.id)
        if (waiting.length > 0) await sleep(settings.spacingMs)
      }
    } finally {
      lanes--
      if (lanes === 0) {
        const w = wave
        wave = { enriched: 0, unchanged: 0, failed: 0, expired: 0 }
        if (w.enriched + w.unchanged + w.failed + w.expired > 0) {
          log(`[detail-enrich] gelombang selesai: dilengkapi=${w.enriched} tanpa perubahan=${w.unchanged} gagal=${w.failed} lewat batas=${w.expired}`)
        }
        const waiters = idleWaiters
        idleWaiters = []
        for (const done of waiters) done()
      }
    }
  }

  return {
    /** Jadwalkan id (urut = prioritas). Tidak menunggu pengerjaan. */
    enqueue(db: SupabaseClient, ids: string[], max = ids.length): EnqueueResult {
      const out: EnqueueResult = { queued: 0, duplicate: 0, overflow: 0, recent: 0 }
      const deadlineAt = now() + settings.batchDeadlineMs
      for (const id of ids) {
        if (out.queued >= max) break
        if (known.has(id)) out.duplicate++
        else if (triedRecently(id)) out.recent++
        else if (waiting.length >= settings.maxQueue) out.overflow++
        else {
          waiting.push({ id, db, deadlineAt })
          known.add(id)
          out.queued++
        }
      }
      while (lanes < settings.concurrency && waiting.length > 0) {
        lanes++
        void lane()
      }
      return out
    },
    /** Selesai bila tidak ada jalur yang bekerja. Untuk tes dan penutupan proses. */
    idle(): Promise<void> {
      return lanes === 0 ? Promise.resolve() : new Promise<void>((r) => idleWaiters.push(r))
    },
    /** Jumlah id yang antre atau sedang dikerjakan. */
    size: () => known.size,
    stats: () => ({ ...total }),
    /** Hanya untuk tes: lupakan percobaan sebelumnya. */
    forgetTried: () => tried.clear(),
  }
}

export type DetailEnrichQueue = ReturnType<typeof createDetailEnrichQueue>

/** Antrean tunggal proses ini: semua pemindaian dan semua pengguna berbagi batas konkurensi dan jeda yang sama. */
export const detailEnrichQueue: DetailEnrichQueue = createDetailEnrichQueue()

// ---------------------------------------------------------------------------------------------------------
// Pintu masuk dari pemindaian
// ---------------------------------------------------------------------------------------------------------

export function isDetailEnrichEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return !/^(0|false|off|no)$/i.test((env.DETAIL_ENRICH_ON_INGEST ?? '').trim())
}

export function detailEnrichMaxPerScan(env: Record<string, string | undefined> = process.env): number {
  const raw = (env.DETAIL_ENRICH_MAX_PER_SCAN ?? '').trim()
  if (raw === '') return DETAIL_ENRICH_MAX_PER_SCAN
  const n = Number(raw)
  return Number.isInteger(n) && n >= 0 && n <= 100 ? n : DETAIL_ENRICH_MAX_PER_SCAN
}

/** Sumber yang dilengkapi: env DETAIL_ENRICH_PLATFORMS (dipisah koma, hanya yang ada di DETAIL_HOSTS), atau semuanya bila kosong. */
export function detailEnrichPlatforms(env: Record<string, string | undefined> = process.env): string[] {
  const all = Object.keys(DETAIL_HOSTS)
  const wanted = (env.DETAIL_ENRICH_PLATFORMS ?? '').split(',').map((p) => p.trim().toLowerCase()).filter(Boolean)
  return wanted.length === 0 ? all : all.filter((p) => wanted.includes(p))
}

/**
 * Dipanggil AutomationService sesudah hasil pencarian disimpan. Menjadwalkan pelengkapan detail di latar dan langsung kembali.
 * Tidak pernah melempar: galat dilaporkan di `error` dan pencarian tetap berhasil.
 */
export async function enqueueDetailEnrichment(
  db: SupabaseClient,
  jobs: Array<{ platform?: string; url?: string; apply_url?: string }>,
  opts: { queue?: DetailEnrichQueue; max?: number; env?: Record<string, string | undefined>; lookupTimeoutMs?: number } = {},
): Promise<DetailEnrichSummary> {
  const env = opts.env ?? process.env
  if (!isDetailEnrichEnabled(env)) return { enabled: false, thin: 0, queued: 0, deferred: 0 }
  const lookup = new AbortController()
  const timeoutError = new Error('batas waktu pemilihan lowongan ringkasan terlewati')
  const timeoutMs = Number.isFinite(opts.lookupTimeoutMs) && (opts.lookupTimeoutMs as number) > 0 ? (opts.lookupTimeoutMs as number) : LOOKUP_TIMEOUT_MS
  const timer = setTimeout(() => lookup.abort(), timeoutMs)
  try {
    const deadline = new Promise<never>((_, reject) => {
      lookup.signal.addEventListener('abort', () => reject(timeoutError), { once: true })
    })
    const ids = await Promise.race([selectThinJobIds(db, jobs, detailEnrichPlatforms(env), lookup.signal), deadline])
    const max = opts.max ?? detailEnrichMaxPerScan(env)
    const r = (opts.queue ?? detailEnrichQueue).enqueue(db, ids, max)
    return { enabled: true, thin: ids.length, queued: r.queued, deferred: ids.length - r.queued }
  } catch (err: any) {
    const message = String(err?.message ?? err).slice(0, 160)
    console.warn('[detail-enrich] pemilihan lowongan ringkasan gagal:', message)
    return { enabled: true, thin: 0, queued: 0, deferred: 0, error: message }
  } finally {
    clearTimeout(timer)
  }
}
