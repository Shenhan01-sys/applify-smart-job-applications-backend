import type { GuardDb } from './queue-guard.js'
import { approvalDispatchTarget, classifyJobChannel } from './apply-channel.js'
import {
  DuplicateCheckError,
  formatIndonesianDate,
  loadSentApplications,
  loadSentJobInfo,
  matchSentSameCompany,
  matchSentSameJob,
  matchSentSamePosition,
  type SentRow,
} from './duplicate-application-guard.js'
import { isJobAccessibleToUser, isMissingVisibilityColumnError } from './private-job-access.js'

// STATUS UAT-065: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/applied-status.test.ts, tests/applied-status-route.test.ts, tests/integration/applied-status.test.ts) | E2E BELUM
// Sebelumnya UAT-023 BEKU; dibuka atas izin Hans 4 Des 2026 (REQ-072): posisi berbeda di perusahaan sama tidak memblokir kirim (`blocks_apply` hanya true untuk `same_job`).
// Dicatat juga sebagai REQ-038 (celah 1, 2, dan 4: /jobs tidak menandai lowongan atau perusahaan yang sudah dilamar).
/**
 * Penanda "sudah dilamar" untuk daftar lowongan (/jobs). Satu panggilan untuk banyak lowongan, tanpa kueri per lowongan.
 *
 * Aturannya BUKAN aturan baru: lamaran terkirim dibaca oleh `loadSentApplications` dan dicocokkan oleh `matchSentSameJob` dan
 * `matchSentSameCompany`, fungsi yang sama yang dipakai penjaga lamaran ganda saat Setujui (409 `already_applied`). Nama
 * perusahaan dinormalkan oleh `normalizeCompanyName` yang sama, jadi "Cermati" = "Cermati.com" dan "amarbank" = "Amar Bank".
 *
 * Tiga penanda per lowongan:
 *   1. `sent.kind = 'same_job'`     : lowongan ini sudah terkirim.
 *   2. `sent.kind = 'same_company'` : lowongan lain di perusahaan yang sama sudah terkirim.
 *   3. `in_progress`                : ada draf atau persetujuan yang belum selesai untuk lowongan ini.
 *
 * `blocks_apply` = tombol "Lamar dengan AI" sebaiknya dinonaktifkan, karena drafnya pasti berujung penolakan dan kuota AI
 * sudah terpakai. Lowongan sama selalu memblokir (satu lowongan satu lamaran aktif). Perusahaan sama memblokir hanya bila
 * penjaga memang menolak kirim di kanal lowongan itu: penjaga dipasang di jalur worker dan ekstensi (`approve`,
 * `authorize-submit`), tidak di jalur email langsung dan manual (LinkedIn). Untuk kedua kanal itu penanda tetap tampil
 * sebagai peringatan, tombolnya tidak dinonaktifkan.
 *
 * Data per pengguna: semua kueri tabel milik pengguna (`ai_applications`, `approval_requests`) disaring `user_id`; lowongan
 * privat milik orang lain tidak pernah dibaca (`isJobAccessibleToUser`).
 */

/** Batas id lowongan per panggilan (halaman /jobs memuat paling banyak 200). */
export const MAX_APPLIED_STATUS_IDS = 300
const CHUNK = 100
/** `ai_applications.job_id` bertipe uuid: id lain membuat Postgres menolak seluruh kueri (22P02). */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface AppliedSentMarker {
  kind: 'same_job' | 'same_company'
  /** Waktu kirim (ISO), null bila tidak diketahui. */
  submitted_at: string | null
  /** Tanggal WIB berbahasa Indonesia ("29 November 2026"), kosong bila tanggal tidak terbaca. */
  date_label: string
  /** Nama perusahaan pada lowongan yang dilihat pengguna (sama dengan pesan penjaga). */
  company: string
  /** Hanya `same_company`: nama dan judul lowongan yang sudah dilamar, bila penulisannya berbeda. */
  prior_company: string | null
  prior_title: string | null
  application_id: string
}

export interface AppliedProgressMarker {
  /** pending_approval = menunggu Setujui di /approvals; ready = disetujui atau terisi, belum terkirim; draft = baru draf. */
  stage: 'pending_approval' | 'ready' | 'draft'
  application_id: string | null
  approval_id: string | null
  /** Hanya `pending_approval`. */
  expires_at: string | null
}

export interface JobAppliedStatus {
  sent: AppliedSentMarker | null
  in_progress: AppliedProgressMarker | null
  blocks_apply: boolean
  /** Penjaga kirim berlaku di kanal lowongan ini (worker atau ekstensi). null = tidak dinilai (tidak ada lamaran terkirim). */
  guard_applies: boolean | null
}

export class AppliedStatusError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AppliedStatusError'
  }
}

interface JobRow {
  id: string
  title?: string | null
  company?: string | null
  platform_source?: string | null
  external_url?: string | null
  visibility?: unknown
  created_by?: unknown
}

// Tanpa `description` (bisa puluhan KB per baris): deskripsi hanya dibaca untuk lowongan yang bertanda terkirim (loadDescriptions).
const JOB_COLS = 'id, title, company, platform_source, external_url'

const chunks = <T>(items: readonly T[], size: number): T[][] => {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

/** Id yang sah dan unik, urutan masukan dipertahankan. */
export function cleanJobIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const v of raw) {
    if (typeof v !== 'string') continue
    const id = v.trim().toLowerCase()
    if (UUID_RE.test(id) && !seen.has(id)) {
      seen.add(id)
      out.push(id)
    }
  }
  return out
}

/** Baris `jobs` untuk id yang diminta, termasuk `visibility` dan `created_by` bila kolomnya ada (sebelum migrasi privat tidak ada). */
async function loadJobs(db: GuardDb, ids: readonly string[]): Promise<JobRow[]> {
  const rows: JobRow[] = []
  for (const chunk of chunks(ids, CHUNK)) {
    let res = await db.from('jobs').select(`${JOB_COLS}, visibility, created_by`).in('id', chunk)
    if (res?.error && isMissingVisibilityColumnError(res.error)) res = await db.from('jobs').select(JOB_COLS).in('id', chunk)
    if (res?.error) throw new AppliedStatusError(`jobs lookup failed: ${res.error.message ?? res.error.code ?? 'unknown'}`)
    rows.push(...((res?.data ?? []) as JobRow[]))
  }
  return rows
}

/** Deskripsi lowongan untuk klasifikasi kanal (tautan ATS atau email di dalam teks). Satu kueri per 100 id yang dibutuhkan. */
async function loadDescriptions(db: GuardDb, ids: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  for (const chunk of chunks(ids, CHUNK)) {
    const res = await db.from('jobs').select('id, description').in('id', chunk)
    if (res?.error) throw new AppliedStatusError(`jobs description lookup failed: ${res.error.message ?? res.error.code ?? 'unknown'}`)
    for (const r of (res?.data ?? []) as Array<{ id: string; description?: string | null }>) {
      if (r?.id) out.set(String(r.id), typeof r.description === 'string' ? r.description : '')
    }
  }
  return out
}

interface ProgressRows {
  applications: Array<{ id: string; job_id: string; status: string; created_at?: string | null; updated_at?: string | null }>
  approvals: Array<{ id: string; job_id: string; application_id?: string | null; expires_at?: string | null }>
}

/** Draf (`draft`, `ready`) dan persetujuan `pending` milik pengguna untuk lowongan yang diminta. Dua kueri per 100 id. */
async function loadProgress(db: GuardDb, userId: string, ids: readonly string[]): Promise<ProgressRows> {
  const out: ProgressRows = { applications: [], approvals: [] }
  for (const chunk of chunks(ids, CHUNK)) {
    const [apps, approvals] = await Promise.all([
      db
        .from('ai_applications')
        .select('id, job_id, status, created_at, updated_at')
        .eq('user_id', userId)
        .in('status', ['draft', 'ready'])
        .in('job_id', chunk),
      db
        .from('approval_requests')
        .select('id, job_id, application_id, expires_at')
        .eq('user_id', userId)
        .eq('status', 'pending')
        .in('job_id', chunk),
    ])
    if (apps?.error) throw new AppliedStatusError(`ai_applications lookup failed: ${apps.error.message ?? apps.error.code ?? 'unknown'}`)
    if (approvals?.error) throw new AppliedStatusError(`approval_requests lookup failed: ${approvals.error.message ?? approvals.error.code ?? 'unknown'}`)
    out.applications.push(...((apps?.data ?? []) as ProgressRows['applications']))
    out.approvals.push(...((approvals?.data ?? []) as ProgressRows['approvals']))
  }
  return out
}

const stamp = (r: { created_at?: string | null; updated_at?: string | null }): number => {
  const t = Date.parse(String(r.updated_at ?? r.created_at ?? ''))
  return Number.isFinite(t) ? t : 0
}

/** Penjaga kirim berlaku bila lowongan dikerjakan worker atau ekstensi (sama dengan `approve`). Galat klasifikasi = berlaku. */
function guardAppliesTo(job: JobRow, description: string): boolean {
  try {
    const target = approvalDispatchTarget(classifyJobChannel({ ...job, description } as any))
    return target === 'worker' || target === 'extension'
  } catch {
    return true
  }
}

/**
 * Penanda sudah dilamar untuk `jobIds` milik `userId`. Hanya lowongan yang punya penanda yang ada di hasil. Melempar
 * `AppliedStatusError` atau `DuplicateCheckError` bila database gagal dibaca (pemanggil menjawab 500).
 */
export async function appliedStatusForJobs(
  db: GuardDb,
  userId: string,
  jobIds: readonly string[],
  now: number = Date.now()
): Promise<Record<string, JobAppliedStatus>> {
  const ids = cleanJobIds(jobIds).slice(0, MAX_APPLIED_STATUS_IDS)
  if (ids.length === 0) return {}

  const [sentRows, jobs, progress] = await Promise.all([
    loadSentApplications(db, userId) as Promise<SentRow[]>,
    loadJobs(db, ids),
    loadProgress(db, userId, ids),
  ])
  const sentInfo = sentRows.length > 0 ? await loadSentJobInfo(db, sentRows) : new Map()

  const appByJob = new Map<string, ProgressRows['applications'][number]>()
  for (const a of progress.applications) {
    const cur = appByJob.get(String(a.job_id))
    if (!cur || stamp(a) > stamp(cur)) appByJob.set(String(a.job_id), a)
  }
  const approvalByJob = new Map<string, ProgressRows['approvals'][number]>()
  for (const a of progress.approvals) {
    // Persetujuan pending yang lewat `expires_at` tidak lagi menunggu apa pun (tampil "Kedaluwarsa" di /approvals).
    const exp = a.expires_at ? Date.parse(String(a.expires_at)) : Number.NaN
    if (Number.isFinite(exp) && exp <= now) continue
    const key = String(a.job_id)
    const cur = approvalByJob.get(key)
    if (!cur || Date.parse(String(a.expires_at ?? '')) > Date.parse(String(cur.expires_at ?? ''))) approvalByJob.set(key, a)
  }

  const staged: Array<{ job: JobRow; jobId: string; sent: AppliedSentMarker | null; inProgress: AppliedProgressMarker | null }> = []
  for (const job of jobs) {
    if (!job?.id || !isJobAccessibleToUser(job, userId)) continue
    const jobId = String(job.id).toLowerCase()
    const company = typeof job.company === 'string' ? job.company : ''

    let sent: AppliedSentMarker | null = null
    const sameJob = matchSentSameJob(sentRows, jobId) ?? matchSentSamePosition(sentRows, sentInfo, company, job.title)
    if (sameJob) {
      sent = {
        kind: 'same_job',
        submitted_at: sameJob.submittedAt,
        date_label: formatIndonesianDate(sameJob.submittedAt),
        company,
        prior_company: null,
        prior_title: null,
        application_id: sameJob.applicationId,
      }
    } else {
      const sameCompany = matchSentSameCompany(sentRows, sentInfo, company)
      if (sameCompany) {
        sent = {
          kind: 'same_company',
          submitted_at: sameCompany.submittedAt,
          date_label: formatIndonesianDate(sameCompany.submittedAt),
          company,
          prior_company: sameCompany.company,
          prior_title: sameCompany.jobTitle,
          application_id: sameCompany.applicationId,
        }
      }
    }

    // Lowongan yang sudah terkirim tidak "sedang diproses" lagi; sisa draf lama tidak ditampilkan.
    let inProgress: AppliedProgressMarker | null = null
    if (sent?.kind !== 'same_job') {
      const approval = approvalByJob.get(jobId)
      const app = appByJob.get(jobId)
      if (approval) {
        inProgress = {
          stage: 'pending_approval',
          application_id: approval.application_id ? String(approval.application_id) : app ? String(app.id) : null,
          approval_id: String(approval.id),
          expires_at: approval.expires_at ?? null,
        }
      } else if (app) {
        inProgress = {
          stage: app.status === 'ready' ? 'ready' : 'draft',
          application_id: String(app.id),
          approval_id: null,
          expires_at: null,
        }
      }
    }

    if (sent || inProgress) staged.push({ job, jobId, sent, inProgress })
  }

  const descriptions = await loadDescriptions(db, staged.filter((r) => r.sent).map((r) => r.jobId))
  const result: Record<string, JobAppliedStatus> = {}
  for (const { job, jobId, sent, inProgress } of staged) {
    const guardApplies = sent ? guardAppliesTo(job, descriptions.get(jobId) ?? '') : null
    // STATUS UAT-065: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/applied-status.test.ts, tests/integration/applied-status.test.ts) | E2E BELUM
    // Hanya lowongan/posisi yang sama (`same_job`) yang memblokir tombol Lamar; posisi lain di perusahaan sama tampil sebagai info saja.
    result[jobId] = {
      sent,
      in_progress: inProgress,
      blocks_apply: sent?.kind === 'same_job',
      guard_applies: guardApplies,
    }
  }
  return result
}

export { DuplicateCheckError }
