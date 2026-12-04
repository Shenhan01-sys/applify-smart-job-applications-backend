/**
 * Sapu tugas `extension_apply` yang tidak akan pernah selesai.
 *
 * Backend menyapu tugas pada awal klaim ekstensi. RPC lama menutup tugas dengan persetujuan
 * kedaluwarsa dan tugas processing yang macet serta kehabisan jatah. Sapuan Node juga menutup tugas
 * pending yang macet setelah gagal, dan tugas dengan persetujuan yang sudah ditutup atau dipakai.
 * Worker masih memakai RPC lama secara mandiri.
 */
import type { GuardDb } from './queue-guard.js'
import { isUuid } from './uuid.js'
import { RESOLVED_UNSENT_REASONS } from './approval-shared.js'
import { cleanReleaseText, parsePermissionRequired } from './extension-wait-reason.js'

export const EXTENSION_SWEEP_RPC = 'sweep_extension_apply_jobs'
export const EXTENSION_STALE_MS = 5 * 60 * 1000
const SWEEP_BATCH = 200

export const EXHAUSTED_MESSAGE =
  'Ekstensi berhenti merespons dan jatah percobaan sudah habis. Jalankan ulang lamaran dari halaman Persetujuan.'
export const EXPIRED_MESSAGE =
  'Persetujuan sudah tidak berlaku (kedaluwarsa) sebelum ekstensi selesai mengerjakannya. Setujui lowongan ini lagi.'
// STATUS BL-008: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/extension-sweep.test.ts, tests/stale-queue-jobs.test.ts, tests/integration/approvals.test.ts) | E2E BELUM
export const RESOLVED_MESSAGE =
  'Persetujuan ini sudah diproses atau ditutup sebelumnya.'
export const MISSING_APPROVAL_MESSAGE =
  'Tugas ekstensi tidak memiliki persetujuan yang sah. Ajukan ulang dari halaman Lowongan.'
export const USER_STOPPED_ERROR = 'user_stopped'

export interface SweepResult {
  failed: number
  via: 'rpc' | 'node'
}

const isMissingFunction = (err: { code?: string; message?: string } | null | undefined): boolean =>
  err?.code === '42883' || err?.code === 'PGRST202' || /sweep_extension_apply_jobs/i.test(String(err?.message ?? ''))

// STATUS BL-008: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/extension-sweep.test.ts, tests/stale-queue-jobs.test.ts, tests/integration/approvals.test.ts) | E2E BELUM
/** Alasan jeda/menunggu yang memang mengharuskan baris tetap `pending`, bukan galat eksekusi ekstensi. */
export function isWaitOrPauseReleaseError(raw: unknown): boolean {
  const text = cleanReleaseText(raw)
  if (!text) return true
  if (parsePermissionRequired(text) !== null) return true
  return text === USER_STOPPED_ERROR
}

/** true bila `error_message` berisi galat eksekusi nyata (mis. "Gagal membuka tab."), bukan alasan jeda/izin. */
export function isFailureReleaseError(raw: unknown): boolean {
  return cleanReleaseText(raw) !== null && !isWaitOrPauseReleaseError(raw)
}

/** Waktu jatuh tempo tugas `pending` (`scheduled_at`, cadangan `created_at`), atau null bila tidak terbaca. */
export function pendingDueMs(row: Record<string, any>): number | null {
  for (const col of ['scheduled_at', 'created_at']) {
    const raw = row?.[col]
    if (typeof raw === 'string' && raw) {
      const t = Date.parse(raw)
      if (Number.isFinite(t)) return t
    }
  }
  return null
}

/**
 * Tugas `extension_apply` berstatus `pending` yang sudah mati/usang:
 *   1. jatah percobaan habis (`retry_count >= max_retries`), atau
 *   2. dilepas karena galat eksekusi (mis. "Gagal membuka tab.") dan jadwal ulangnya lewat lebih dari `staleMs`.
 * Baris `pending` segar tanpa galat (atau menunggu izin/jeda pengguna) dibiarkan agar ekstensi sempat menyambung ulang.
 */
export function isStalePendingExtensionJob(
  row: Record<string, any> | null | undefined,
  nowMs: number,
  staleMs: number = EXTENSION_STALE_MS
): boolean {
  if (!row || row.job_type !== 'extension_apply' || row.status !== 'pending') return false
  if (Number(row.retry_count ?? 0) >= Number(row.max_retries ?? 3)) return true
  if (!isFailureReleaseError(row.error_message)) return false
  const due = pendingDueMs(row)
  return due !== null && nowMs - due > staleMs
}

export function stalePendingExtensionMessage(row: Record<string, any> | null | undefined): string {
  if (Number(row?.retry_count ?? 0) >= Number(row?.max_retries ?? 3)) return EXHAUSTED_MESSAGE
  const reason = cleanReleaseText(row?.error_message)
  return reason
    ? `Tugas ekstensi gagal (${reason}) dan terhenti saat antre ulang. Jalankan ulang lamaran dari halaman Persetujuan.`
    : EXHAUSTED_MESSAGE
}

// STATUS BL-008: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/extension-sweep.test.ts, tests/stale-queue-jobs.test.ts, tests/integration/approvals.test.ts) | E2E BELUM
function lastBeatMs(row: Record<string, any>): number {
  for (const col of ['heartbeat_at', 'processed_at', 'created_at']) {
    const raw = row?.[col]
    if (typeof raw === 'string' && raw) {
      const t = Date.parse(raw)
      if (Number.isFinite(t)) return t
    }
  }
  return 0
}

// STATUS BL-008: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/extension-sweep.test.ts, tests/stale-queue-jobs.test.ts, tests/integration/approvals.test.ts) | E2E BELUM
const PENDING_SNAPSHOT_COLUMNS = ['scheduled_at', 'error_message', 'retry_count', 'max_retries'] as const

/** Pertahankan status antre ulang bila jadwal, galat, atau jatah berubah sejak pembacaan. */
export function matchPendingExtensionSnapshot(
  query: ReturnType<GuardDb['from']>,
  row: Partial<Record<(typeof PENDING_SNAPSHOT_COLUMNS)[number], unknown>>
) {
  for (const col of PENDING_SNAPSHOT_COLUMNS) {
    query = row[col] == null ? query.is(col, null) : query.eq(col, row[col])
  }
  return query
}

export async function failExtensionQueueRow(db: GuardDb, row: Record<string, any>, message: string, iso: string): Promise<boolean> {
  // production tidak punya automation_queue.updated_at.
  let q = db
    .from('automation_queue')
    .update({ status: 'failed', completed_at: iso, error_message: message.slice(0, 240) })
    .eq('id', row.id)
    .eq('user_id', row.user_id)
    .eq('job_type', 'extension_apply')
    .eq('status', row.status)
  if (row.status === 'pending') {
    q = matchPendingExtensionSnapshot(q, row)
  } else {
    q = row.processed_at == null ? q.is('processed_at', null) : q.eq('processed_at', row.processed_at)
    if ('heartbeat_at' in row) {
      q = row.heartbeat_at == null ? q.is('heartbeat_at', null) : q.eq('heartbeat_at', row.heartbeat_at)
    }
  }
  const res = await q.select('id')
  return !res.error && Array.isArray(res.data) && res.data.length > 0
}

// STATUS BL-008: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/extension-sweep.test.ts, tests/stale-queue-jobs.test.ts, tests/integration/approvals.test.ts) | E2E BELUM
/** Sapuan Node melengkapi RPC, atau menjalankan seluruh pemeriksaan bila RPC belum tersedia. */
export async function sweepExtensionJobsNode(
  db: GuardDb,
  opts: { userId?: string | null; now?: Date; staleAfterMs?: number } = {}
): Promise<number> {
  const now = opts.now ?? new Date()
  const iso = now.toISOString()
  const staleMs = Math.max(60_000, opts.staleAfterMs ?? EXTENSION_STALE_MS)

  let q = db
    .from('automation_queue')
    .select('*')
    .eq('job_type', 'extension_apply')
    .in('status', ['pending', 'processing'])
    .order('scheduled_at', { ascending: true })
    .limit(SWEEP_BATCH)
  if (opts.userId) q = q.eq('user_id', opts.userId)
  const { data, error } = await q
  if (error) throw new Error(`extension sweep lookup failed: ${error.message}`)
  const rows: Array<Record<string, any>> = Array.isArray(data) ? data : []
  if (rows.length === 0) return 0

  const failedIds = new Set<string>()
  let failed = 0

  // Persetujuan tidak sah, kedaluwarsa, atau sudah selesai diproses lebih dulu agar pesannya akurat.
  const approvalIdOf = (row: Record<string, any>): string | null => {
    const id = row.payload?.approval_request_id
    return isUuid(id) ? id.toLowerCase() : null
  }
  const approvalKey = (userId: string, approvalId: string) => `${userId}/${approvalId}`
  const withApproval = rows.flatMap((row) => {
    const id = approvalIdOf(row)
    return id ? [{ row, id, key: approvalKey(row.user_id, id) }] : []
  })
  for (const row of rows) {
    if (!approvalIdOf(row) && await failExtensionQueueRow(db, row, MISSING_APPROVAL_MESSAGE, iso)) {
      failedIds.add(String(row.id))
      failed++
    }
  }

  // Batasi panjang URL PostgREST saat membaca ID persetujuan sekaligus.
  const approvalIds = [...new Set(withApproval.map(({ id }) => id))]
  for (let start = 0; start < approvalIds.length; start += 50) {
    const ids = approvalIds.slice(start, start + 50)
    let aq = db.from('approval_requests').select('id, user_id, status, expires_at').in('id', ids)
    if (opts.userId) aq = aq.eq('user_id', opts.userId)
    const { data: approvals, error: approvalError } = await aq
    if (approvalError) continue

    const valid = new Set<string>()
    const validIds: string[] = []
    for (const approval of Array.isArray(approvals) ? approvals : []) {
      if (approval.status !== 'approved' || !(Date.parse(approval.expires_at) > now.getTime())) continue
      valid.add(approvalKey(approval.user_id, approval.id))
      validIds.push(approval.id)
    }
    const resolved = new Set<string>()
    const claimed = new Set<string>()
    if (validIds.length > 0) {
      let lq = db.from('application_logs')
        .select('user_id, status, details')
        .in('status', ['success', 'submit_unverified', 'incomplete'])
        .in('details->>approval_request_id', validIds)
      let cq = db.from('approval_submit_claims').select('user_id, approval_request_id').in('approval_request_id', validIds)
      if (opts.userId) {
        lq = lq.eq('user_id', opts.userId)
        cq = cq.eq('user_id', opts.userId)
      }
      const [logRes, claimRes] = await Promise.all([lq, cq])
      if (!logRes.error && Array.isArray(logRes.data)) {
        for (const log of logRes.data) {
          if (log.status === 'incomplete' && !RESOLVED_UNSENT_REASONS.has(log.details?.reason)) continue
          resolved.add(approvalKey(log.user_id, log.details?.approval_request_id))
        }
      }
      if (!claimRes.error && Array.isArray(claimRes.data)) {
        for (const claim of claimRes.data) claimed.add(approvalKey(claim.user_id, claim.approval_request_id))
      }
    }

    const batch = new Set(ids)
    for (const { row, id, key } of withApproval) {
      if (!batch.has(id)) continue
      const message = !valid.has(key) ? EXPIRED_MESSAGE :
        resolved.has(key) || (row.status === 'pending' && claimed.has(key)) ? RESOLVED_MESSAGE : null
      if (message && await failExtensionQueueRow(db, row, message, iso)) {
        failedIds.add(String(row.id))
        failed++
      }
    }
  }

  // 2. Tugas macet: `processing` heartbeat basi + jatah habis, atau `pending` usang karena galat / jatah habis.
  for (const row of rows) {
    if (failedIds.has(String(row.id))) continue
    if (row.status === 'processing') {
      if (lastBeatMs(row) >= now.getTime() - staleMs) continue
      if (Number(row.retry_count ?? 0) < Number(row.max_retries ?? 3)) continue
      if (await failExtensionQueueRow(db, row, EXHAUSTED_MESSAGE, iso)) {
        failedIds.add(String(row.id))
        failed++
      }
    } else if (row.status === 'pending' && isStalePendingExtensionJob(row, now.getTime(), staleMs)) {
      if (await failExtensionQueueRow(db, row, stalePendingExtensionMessage(row), iso)) {
        failedIds.add(String(row.id))
        failed++
      }
    }
  }

  return failed
}

// STATUS BL-008: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/extension-sweep.test.ts, tests/stale-queue-jobs.test.ts, tests/integration/approvals.test.ts) | E2E BELUM
/**
 * RPC lama tidak mencakup semua kondisi BL-008. Setelah RPC berhasil, lanjutkan sapuan Node;
 * bila RPC belum ada, jalankan sapuan Node saja. userId kosong hanya untuk klien service-role.
 */
export async function sweepExtensionJobs(
  db: GuardDb,
  opts: { userId?: string | null; now?: Date; staleAfterMs?: number } = {}
): Promise<SweepResult> {
  const staleMs = Math.max(60_000, opts.staleAfterMs ?? EXTENSION_STALE_MS)
  if (typeof (db as any).rpc === 'function') {
    const res = await (db as any).rpc(EXTENSION_SWEEP_RPC, {
      p_user_id: opts.userId ?? null,
      p_stale_after_seconds: Math.round(staleMs / 1000),
    })
    if (!res?.error) {
      const failed = (Number(res?.data ?? 0) || 0) + await sweepExtensionJobsNode(db, opts)
      return { failed, via: 'rpc' }
    }
    if (!isMissingFunction(res.error)) throw new Error(`extension sweep rpc failed: ${res.error.message}`)
  }
  return { failed: await sweepExtensionJobsNode(db, opts), via: 'node' }
}
