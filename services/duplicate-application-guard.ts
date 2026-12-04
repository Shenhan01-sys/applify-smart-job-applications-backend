import type { GuardDb } from './queue-guard.js'

/**
 * Penjaga lamaran ganda: satu pengguna tidak boleh mengirim dua lamaran ke lowongan/posisi yang sama
 * (baik berdasarkan `job_id` yang sama, maupun kombinasi perusahaan + judul posisi yang dinormalkan sama).
 * Posisi yang berbeda di perusahaan yang sama DIPERBOLEHKAN (REQ-072 / UAT-065, keputusan Hans 4 Des 2026).
 * Dipakai di titik backend yang mengizinkan kirim sungguhan (`authorize-submit` ekstensi, `POST /api/approvals/:id/approve`,
 * `rerun`, dan `extension-consent`). Sumber kebenarannya baris `ai_applications` milik pengguna yang sudah berstatus
 * terkirim, bukan log, supaya lamaran yang ditandai terkirim manual ikut terhitung.
 *
 * Aturan:
 *   1. Status yang dihitung terkirim: `submitted`, `follow_up`, `responded`, dan `closed` yang punya `submitted_at`
 *      (sama dengan hitungan dashboard di FE). `draft` dan `ready` tidak dihitung.
 *   2. Lowongan/posisi sama = `job_id` sama, ATAU (`normalizeCompanyName` sama DAN `normalizeJobTitle` sama).
 *      Posisi berbeda di perusahaan yang sama TIDAK memblokir kirim (`matchSentSameCompany` hanya untuk info di `/jobs`).
 *   3. Baris `ai_applications` milik persetujuan yang sedang diperiksa dikecualikan.
 *   4. Galat database menolak kirim (fail closed), seperti pemeriksaan kuota.
 *
 * Pembacaan data dan pencocokan dipisah menjadi `loadSentApplications`, `loadSentJobInfo`, `matchSentSameJob`,
 * `matchSentSamePosition`, dan `matchSentSameCompany`, supaya penanda "sudah dilamar" di /jobs (`services/applied-status.ts`)
 * memakai aturan dan data yang sama persis, untuk banyak lowongan sekaligus, tanpa aturan kedua.
 */

/** Status yang pasti berarti lamaran sudah terkirim. `closed` dihitung hanya bila `submitted_at` terisi. */
export const SENT_APPLICATION_STATUSES = ['submitted', 'follow_up', 'responded', 'closed'] as const

/** Batas baris `ai_applications` yang dibaca per pemeriksaan, dan ukuran satu kueri `jobs`. */
const MAX_SENT_ROWS = 1000
const JOB_ID_CHUNK = 100

const DROP_WORDS = new Set(['pt', 'tbk', 'inc', 'ltd', 'group', 'careers', 'career'])
/** Akhiran yang dibuang juga pada nama tersambung ("GoToGroup"). Hanya kata panjang yang aman dibuang tanpa spasi. */
const DROP_SUFFIXES = ['careers', 'career', 'group']
const MIN_STEM = 3

/**
 * Samakan penulisan nama perusahaan: huruf kecil, tanpa aksen, tanpa kata badan usaha (pt, tbk, inc, ltd), tanpa
 * "group", "career", "careers", tanpa ".com", ".id", ".co.id", lalu hanya huruf dan angka.
 * "GoTo Group" = "GoToGroup" = "goto", "Amar Bank" = "amarbank", "Cermati.com" = "cermati".
 * Hasil kosong berarti nama tidak bisa dibandingkan; pemanggil tidak boleh menganggapnya cocok.
 */
export function normalizeCompanyName(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const folded = raw.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
  const compactAll = folded.replace(/[^a-z0-9]+/g, '')
  const noDomain = folded.replace(/\.(?:co\.id|com|id)(?![a-z0-9])/g, '')
  let out = noDomain
    .split(/[^a-z0-9]+/)
    .filter((t) => t && !DROP_WORDS.has(t))
    .join('')
  let stripped = true
  while (stripped) {
    stripped = false
    for (const suffix of DROP_SUFFIXES) {
      if (out.endsWith(suffix) && out.length - suffix.length >= MIN_STEM) {
        out = out.slice(0, -suffix.length)
        stripped = true
      }
    }
  }
  // Nama yang habis dibuang seluruhnya (mis. "Group") tetap bisa dibandingkan memakai bentuk tersambungnya.
  return out || compactAll
}

// STATUS UAT-065: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/duplicate-application-guard.test.ts, tests/applied-status.test.ts, tests/rerun-consent-duplicate.test.ts, tests/integration/applied-status.test.ts) | E2E BELUM
/**
 * Samakan penulisan judul posisi untuk deteksi lowongan kembar antar baris `jobs`: huruf kecil, tanpa aksen,
 * tanda baca menjadi spasi tunggal. Kosong berarti judul tidak bisa dibandingkan.
 */
export function normalizeJobTitle(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return raw
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

export interface DuplicateApplicationMatch {
  kind: 'same_job' | 'same_company'
  applicationId: string
  jobId: string
  /** Nama perusahaan pada lowongan yang sudah dilamar. */
  company: string | null
  /** Waktu kirim (ISO) bila diketahui. */
  submittedAt: string | null
}

export interface DuplicateCheckInput {
  jobId: string | null | undefined
  company: string | null | undefined
  /** Judul posisi yang akan dilamar; dipakai mendeteksi baris lowongan kembar di perusahaan yang sama. */
  jobTitle?: string | null | undefined
  /** `ai_applications.id` milik persetujuan yang sedang diperiksa; tidak dihitung sebagai ganda. */
  excludeApplicationId?: string | null
}

export class DuplicateCheckError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DuplicateCheckError'
  }
}

// STATUS UAT-023: SELESAI | unit+integrasi LOLOS (tests/duplicate-application-guard.test.ts, tests/applied-status.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs: Dexa Group dan Metrodata bertanda sudah dilamar, 7 kartu Dexa lain bertanda perusahaan sama, bukti vault 51) | BEKU: jangan ubah
// Refactor tanpa perubahan perilaku findSubmittedDuplicate: pembacaan dan pencocokan dipecah agar dipakai bersama penanda /jobs.
export interface SentRow {
  id: string
  job_id: string
  status: string
  submitted_at: string | null
  updated_at: string | null
}

const isSent = (r: SentRow): boolean =>
  r.status === 'closed' ? typeof r.submitted_at === 'string' && r.submitted_at.trim() !== '' : r.status !== 'draft' && r.status !== 'ready'

/** Waktu kirim yang dipakai pesan dan penanda: `submitted_at`, cadangannya `updated_at`. */
const whenOf = (r: SentRow): string | null => r.submitted_at || r.updated_at || null

/** Perusahaan (dan judul) lowongan yang sudah dilamar, per `job_id`. */
export type SentJobInfo = Map<string, { company: string; title: string | null }>

/**
 * Baca lamaran terkirim milik pengguna, terbaru dulu. Satu kueri `ai_applications` yang disaring `user_id`. Dipakai bersama
 * oleh `findSubmittedDuplicate` (penjaga kirim) dan `appliedStatusForJobs` (penanda di /jobs), supaya keduanya membaca data
 * dan aturan "terkirim" yang sama. Melempar `DuplicateCheckError` bila database gagal dibaca.
 */
export async function loadSentApplications(db: GuardDb, userId: string, excludeApplicationId?: string | null): Promise<SentRow[]> {
  const { data, error } = await db
    .from('ai_applications')
    .select('id, job_id, status, submitted_at, updated_at')
    .eq('user_id', userId)
    .in('status', [...SENT_APPLICATION_STATUSES])
    .order('updated_at', { ascending: false })
    .limit(MAX_SENT_ROWS)
  if (error) throw new DuplicateCheckError(`ai_applications lookup failed: ${error.message ?? error.code ?? 'unknown'}`)

  const exclude = excludeApplicationId ? String(excludeApplicationId) : ''
  return ((data ?? []) as SentRow[]).filter((r) => r && isSent(r) && String(r.id) !== exclude)
}

/** Nama perusahaan dan judul untuk lowongan-lowongan yang sudah dilamar (kueri `jobs` per 100 id, bukan per baris). */
export async function loadSentJobInfo(db: GuardDb, rows: readonly SentRow[]): Promise<SentJobInfo> {
  const jobIds = [...new Set(rows.map((r) => String(r.job_id)))]
  const info: SentJobInfo = new Map()
  for (let i = 0; i < jobIds.length; i += JOB_ID_CHUNK) {
    const chunk = jobIds.slice(i, i + JOB_ID_CHUNK)
    const { data: jobs, error: jobsErr } = await db.from('jobs').select('id, company, title').in('id', chunk)
    if (jobsErr) throw new DuplicateCheckError(`jobs lookup failed: ${jobsErr.message ?? jobsErr.code ?? 'unknown'}`)
    for (const j of (jobs ?? []) as Array<{ id: string; company: string | null; title?: string | null }>) {
      if (j?.id && typeof j.company === 'string') {
        info.set(String(j.id), { company: j.company, title: typeof j.title === 'string' ? j.title : null })
      }
    }
  }
  return info
}

/** Lowongan sama didahulukan: baris terkirim dengan `job_id` yang sama. Murni, tanpa database. */
export function matchSentSameJob(rows: readonly SentRow[], jobId: string | null | undefined): DuplicateApplicationMatch | null {
  const id = jobId ? String(jobId) : ''
  if (!id) return null
  const sameJob = rows.find((r) => String(r.job_id) === id)
  if (!sameJob) return null
  return { kind: 'same_job', applicationId: String(sameJob.id), jobId: String(sameJob.job_id), company: null, submittedAt: whenOf(sameJob) }
}

// STATUS UAT-065: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/duplicate-application-guard.test.ts, tests/applied-status.test.ts, tests/rerun-consent-duplicate.test.ts, tests/integration/applied-status.test.ts) | E2E BELUM
/**
 * Posisi sama pada baris `jobs` lain (mis. lowongan yang sama ter-scrape dua kali): nama perusahaan yang dinormalkan
 * sama DAN judul posisi yang dinormalkan sama. Posisi berbeda di perusahaan sama tidak cocok. Murni, tanpa database.
 */
export function matchSentSamePosition(
  rows: readonly SentRow[],
  info: SentJobInfo,
  company: string | null | undefined,
  jobTitle: string | null | undefined
): DuplicateApplicationMatch | null {
  const wantedCompany = normalizeCompanyName(company)
  const wantedTitle = normalizeJobTitle(jobTitle)
  if (!wantedCompany || !wantedTitle) return null
  for (const r of rows) {
    const known = info.get(String(r.job_id))
    if (known && normalizeCompanyName(known.company) === wantedCompany && normalizeJobTitle(known.title) === wantedTitle) {
      return {
        kind: 'same_job',
        applicationId: String(r.id),
        jobId: String(r.job_id),
        company: known.company,
        submittedAt: whenOf(r),
      }
    }
  }
  return null
}

/**
 * Perusahaan sama (untuk penanda informatif di /jobs, BUKAN pemblokir kirim): nama yang dinormalkan
 * (`normalizeCompanyName`) sama dengan nama lowongan yang sudah dilamar. `rows` sudah terurut dari yang terbaru,
 * jadi kecocokan pertama = lamaran terakhir ke perusahaan itu. Murni, tanpa database.
 */
export function matchSentSameCompany(
  rows: readonly SentRow[],
  info: SentJobInfo,
  company: string | null | undefined
): (DuplicateApplicationMatch & { jobTitle: string | null }) | null {
  const wanted = normalizeCompanyName(company)
  if (!wanted) return null
  for (const r of rows) {
    const known = info.get(String(r.job_id))
    if (known && normalizeCompanyName(known.company) === wanted) {
      return {
        kind: 'same_company',
        applicationId: String(r.id),
        jobId: String(r.job_id),
        company: known.company,
        submittedAt: whenOf(r),
        jobTitle: known.title,
      }
    }
  }
  return null
}

// STATUS UAT-065: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/duplicate-application-guard.test.ts, tests/applied-status.test.ts, tests/rerun-consent-duplicate.test.ts, tests/integration/applied-status.test.ts) | E2E BELUM
/**
 * Cari lamaran terkirim milik pengguna untuk lowongan atau posisi yang sama (`job_id` sama, atau perusahaan + judul
 * posisi yang dinormalkan sama). Posisi berbeda di perusahaan yang sama diizinkan (mengembalikan null).
 * Melempar `DuplicateCheckError` bila database gagal dibaca (pemanggil menolak kirim).
 */
export async function findSubmittedDuplicate(
  db: GuardDb,
  userId: string,
  input: DuplicateCheckInput
): Promise<DuplicateApplicationMatch | null> {
  const jobId = input.jobId ? String(input.jobId) : ''
  const wantedCompany = normalizeCompanyName(input.company)
  const wantedTitle = normalizeJobTitle(input.jobTitle)
  if (!jobId && (!wantedCompany || !wantedTitle)) return null

  const rows = await loadSentApplications(db, userId, input.excludeApplicationId)
  if (rows.length === 0) return null

  const sameJob = matchSentSameJob(rows, jobId)
  if (sameJob) return { ...sameJob, company: input.company ?? null }
  if (!wantedCompany || !wantedTitle) return null

  return matchSentSamePosition(rows, await loadSentJobInfo(db, rows), input.company, input.jobTitle)
}

const MONTHS_ID = [
  'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember',
]

/** Tanggal Indonesia ("29 November 2026") pada zona waktu WIB. String kosong bila tanggal tidak terbaca. */
export function formatIndonesianDate(iso: string | null | undefined): string {
  if (!iso) return ''
  const t = new Date(iso).getTime()
  if (!Number.isFinite(t)) return ''
  const d = new Date(t + 7 * 60 * 60 * 1000)
  return `${d.getUTCDate()} ${MONTHS_ID[d.getUTCMonth()]} ${d.getUTCFullYear()}`
}

/** Pesan 409 `already_applied` untuk pengguna. `company` = nama yang dilihat pengguna pada persetujuan ini. */
export function duplicateApplicationMessage(match: DuplicateApplicationMatch, company: string | null | undefined): string {
  const name = (company ?? '').trim() || (match.company ?? '').trim() || 'perusahaan ini'
  const date = formatIndonesianDate(match.submittedAt)
  return `Kamu sudah mengirim lamaran ke ${name}${date ? ` pada ${date}` : ' sebelumnya'}. Lamaran tidak dikirim lagi agar tidak dobel.`
}

/** Kode galat 409 yang dibaca ekstensi dan FE. */
export const ALREADY_APPLIED_CODE = 'already_applied'

export interface ApprovalDuplicateRef {
  job_id?: string | null
  application_id?: string | null
  company?: string | null
  job_title?: string | null
}

export interface DuplicateReply {
  status: 409 | 500
  body: { error: string; code: string }
}

// STATUS UAT-065: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/duplicate-application-guard.test.ts, tests/rerun-consent-duplicate.test.ts) | E2E BELUM
/**
 * Pemeriksaan lamaran ganda untuk persetujuan yang SUDAH disetujui dan akan diantrekan lagi (`rerun` dan
 * `extension-consent`), dengan aturan yang sama seperti `approve` dan `authorize-submit`. Mengembalikan jawaban 409
 * `already_applied` bila pengguna sudah mengirim ke lowongan/posisi yang sama, atau 500 `duplicate_check_failed`
 * bila database gagal dibaca (fail closed: tidak ada yang diantrekan). Null berarti boleh lanjut.
 */
export async function duplicateReplyForApproval(
  db: GuardDb,
  userId: string,
  approval: ApprovalDuplicateRef
): Promise<DuplicateReply | null> {
  try {
    const jobId = approval.job_id ? String(approval.job_id) : ''
    let company = typeof approval.company === 'string' ? approval.company : null
    let jobTitle = typeof approval.job_title === 'string' ? approval.job_title : null
    if (jobId) {
      const { data: job, error } = await db.from('jobs').select('id, company, title').eq('id', jobId).maybeSingle()
      if (error) throw new DuplicateCheckError(`jobs lookup failed: ${error.message ?? error.code ?? 'unknown'}`)
      if (typeof job?.company === 'string' && job.company.trim()) company = job.company
      if (typeof job?.title === 'string' && job.title.trim()) jobTitle = job.title
    }
    const duplicate = await findSubmittedDuplicate(db, userId, {
      jobId: jobId || null,
      company,
      jobTitle,
      excludeApplicationId: approval.application_id ?? null,
    })
    if (duplicate) {
      return { status: 409, body: { error: duplicateApplicationMessage(duplicate, company), code: ALREADY_APPLIED_CODE } }
    }
    return null
  } catch (err) {
    if (err instanceof DuplicateCheckError) {
      console.error('[duplicate-guard] pemeriksaan gagal, antrean ditolak:', err.message)
      return {
        status: 500,
        body: { error: 'Gagal memeriksa lamaran sebelumnya. Pengiriman ditolak demi keamanan.', code: 'duplicate_check_failed' },
      }
    }
    throw err
  }
}
