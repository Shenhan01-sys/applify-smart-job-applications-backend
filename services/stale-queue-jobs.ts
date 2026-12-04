/**
 * Tugas antrean `processing` yang sudah mati tidak boleh menahan tindakan pengguna di kartu Persetujuan.
 *
 * Gejalanya (BL-001, audit ekstensi): ekstensi atau worker berhenti di tengah tugas, barisnya tetap `processing`, dan
 * semua tindakan kartu ("Coba lagi", "Sudah terkirim", "Belum terkirim, ulangi", "Tutup", "Lanjutkan di ekstensi")
 * dijawab 409 "Agent is already working on this application" sampai sapuan antrean menutup barisnya. Kartu di
 * layar sudah berhenti menyebut tugas itu bekerja (isExtensionJobStale di frontend memakai 5 menit tanpa heartbeat),
 * jadi pengguna melihat tombol yang ditolak server.
 *
 * Tugas dianggap mati bila TIDAK ADA tanda hidup lebih lama dari batasnya:
 *   - `extension_apply`: heartbeat_at, lalu processed_at, lalu created_at, lebih tua dari 5 menit. Angka yang sama dengan
 *     RPC klaim dan sapuan (extension-sweep.ts): sesudah itu ekstensi lain boleh mengambil alih tugasnya.
 *   - `apply` (worker): worker tidak mengirim heartbeat; batasnya jendela reclaimStale worker (WORKER_STALE_MS, 30 menit).
 *     Handler apply selalu selesai jauh di dalam jendela itu (worker/src/handlers/apply.ts).
 * Baris tanpa tanda waktu yang terbaca dianggap hidup (gagal tertutup): tidak pernah dimatikan karena data rusak.
 *
 * Yang dilakukan: baris itu ditandai `failed`, hanya bila masih `processing` dan tanda waktunya belum berubah sejak dibaca
 * (heartbeat yang tiba di antaranya menyelamatkan barisnya). Kunci kirim (`approval_submit_claims`) tidak disentuh, jadi
 * pengaman satu-persetujuan-satu-kiriman tetap utuh: ekstensi yang sempat menekan Submit tetap meninggalkan klaim.
 */
import type { GuardDb } from './queue-guard.js'
import { EXTENSION_STALE_MS } from './extension-sweep.js'

/** Sama dengan EXTENSION_STALE_MS dan `claim_extension_apply_job`: heartbeat lebih tua dari ini = tugas ekstensi tidak aktif. */
export const EXTENSION_PROCESSING_STALE_MS = EXTENSION_STALE_MS
/** Sama dengan bawaan WORKER_STALE_MS di worker (reclaimStaleJobs). */
export const WORKER_PROCESSING_STALE_MS = 30 * 60 * 1000

export const STALE_EXTENSION_MESSAGE =
  'Ekstensi tidak merespons lebih dari 5 menit, jadi tugas ini dihentikan saat kamu memakai tombol di halaman Persetujuan.'
export const STALE_WORKER_MESSAGE =
  'Agen tidak merespons lebih dari 30 menit, jadi tugas ini dihentikan saat kamu memakai tombol di halaman Persetujuan.'

export interface ProcessingJobRow {
  id?: string | null
  job_type?: string | null
  status?: string | null
  processed_at?: string | null
  heartbeat_at?: string | null
  created_at?: string | null
}

function parseMs(raw: unknown): number | null {
  if (typeof raw !== 'string' || !raw) return null
  const t = Date.parse(raw)
  return Number.isFinite(t) ? t : null
}

/** Tanda hidup terakhir: heartbeat_at, lalu processed_at, lalu created_at. null bila tidak satu pun terbaca. */
export function lastSignOfLifeMs(row: ProcessingJobRow): number | null {
  return parseMs(row.heartbeat_at) ?? parseMs(row.processed_at) ?? parseMs(row.created_at)
}

export function staleLimitMs(jobType: string | null | undefined): number {
  return jobType === 'extension_apply' ? EXTENSION_PROCESSING_STALE_MS : WORKER_PROCESSING_STALE_MS
}

/** Tugas `processing` tanpa tanda hidup lebih lama dari batas jenisnya. Selain `processing` selalu false. */
export function isStaleProcessingJob(row: ProcessingJobRow, nowMs: number): boolean {
  if (row.status !== 'processing') return false
  const last = lastSignOfLifeMs(row)
  if (last === null) return false
  return nowMs - last > staleLimitMs(row.job_type)
}

const isMissingHeartbeatColumn = (err: { code?: string; message?: string } | null | undefined): boolean =>
  !!err && (err.code === '42703' || err.code === 'PGRST204' || /heartbeat_at/i.test(String(err.message ?? '')))

/**
 * Tandai `failed` semua tugas apply/extension_apply `processing` milik pengguna untuk persetujuan ini yang sudah mati.
 * Mengembalikan jumlah baris yang benar-benar ditutup. Melempar galat database; pemanggil memakai
 * `retireStaleApprovalJobsSafe` bila galat tidak boleh menggagalkan permintaan.
 */
export async function retireStaleApprovalJobs(
  db: GuardDb,
  userId: string,
  approvalId: string,
  now: Date = new Date()
): Promise<number> {
  const read = (columns: string) =>
    db
      .from('automation_queue')
      .select(columns)
      .eq('user_id', userId)
      .in('job_type', ['apply', 'extension_apply'])
      .eq('status', 'processing')
      .eq('payload->>approval_request_id', approvalId)
  let hasHeartbeatColumn = true
  let res = await read('id, job_type, status, processed_at, heartbeat_at, created_at')
  if (res.error && isMissingHeartbeatColumn(res.error)) {
    hasHeartbeatColumn = false
    res = await read('id, job_type, status, processed_at, created_at')
  }
  if (res.error) throw new Error(`stale job lookup failed: ${res.error.message}`)
  const rows: ProcessingJobRow[] = Array.isArray(res.data) ? res.data : []
  const stale = rows.filter((r) => r.id && isStaleProcessingJob(r, now.getTime()))
  if (stale.length === 0) return 0

  const iso = now.toISOString()
  let retired = 0
  for (const row of stale) {
    // Tanpa updated_at: kolom itu tidak ada di automation_queue production (dicek 2 Des 2026).
    const patch = {
      status: 'failed',
      completed_at: iso,
      error_message: row.job_type === 'extension_apply' ? STALE_EXTENSION_MESSAGE : STALE_WORKER_MESSAGE,
    }
    let q = db
      .from('automation_queue')
      .update(patch)
      .eq('id', row.id)
      .eq('user_id', userId)
      .eq('status', 'processing')
    // Tanda waktu yang berubah sejak dibaca berarti tugasnya hidup lagi (heartbeat) atau direklaim: jangan dimatikan.
    q = row.processed_at ? q.eq('processed_at', row.processed_at) : q.is('processed_at', null)
    if (hasHeartbeatColumn) q = row.heartbeat_at ? q.eq('heartbeat_at', row.heartbeat_at) : q.is('heartbeat_at', null)
    const done = await q.select('id')
    if (done.error) throw new Error(`stale job update failed: ${done.error.message}`)
    if (Array.isArray(done.data) && done.data.length > 0) retired++
  }
  return retired
}

/** Seperti retireStaleApprovalJobs, tetapi galat hanya dicatat: tindakan pengguna lalu diputuskan penjaganya seperti sebelumnya. */
export async function retireStaleApprovalJobsSafe(
  db: GuardDb,
  userId: string,
  approvalId: string,
  now: Date = new Date()
): Promise<number> {
  try {
    return await retireStaleApprovalJobs(db, userId, approvalId, now)
  } catch (err: any) {
    console.warn('[stale-jobs] tugas mati belum bisa ditutup:', String(err?.message ?? err))
    return 0
  }
}
