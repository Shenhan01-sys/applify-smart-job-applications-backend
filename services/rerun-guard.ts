/**
 * Rerun of an approved application (POST /api/approvals/:id/rerun).
 *
 * The worker stops without sending when a form has required questions the profile cannot answer. The user
 * answers them in the app and asks the agent to try again. A rerun queues the SAME approved apply job once
 * more, so the worker needs no new approval. Consent still has to be live and unused, and a user cannot
 * flood the queue, so every rule lives in decideRerun (pure, tested without a database) and the route only
 * fetches the facts (fetchRerunFacts) and enqueues.
 *
 * The worker repeats its own checks before it sends anything (worker/src/lib/approval.ts verifyApproval),
 * so this guard only keeps useless or abusive jobs out of the queue.
 */
import { resolveApplyChannel, routesToExtension } from './apply-channel.js'
import { clientErrorReply, type GuardDb } from './queue-guard.js'
import { RESOLVED_UNSENT_REASONS } from './approval-shared.js'
import { duplicateReplyForApproval } from './duplicate-application-guard.js'
import { retireStaleApprovalJobsSafe } from './stale-queue-jobs.js'

/** One original run plus nineteen reruns so multi-wave user answers do not hit 429. */
export const MAX_RUNS_PER_APPROVAL = 20

export interface RerunApproval {
  status?: string | null
  expires_at?: string | null
  job_id?: string | null
  apply_channel?: string | null
  /** Dipakai pemeriksaan lamaran ganda. */
  application_id?: string | null
  company?: string | null
}

export interface RerunFacts {
  /** The approval row of this user, or null when there is none. */
  approval: RerunApproval | null
  now: Date
  /** application_logs rows of this approval with status success or submit_unverified. */
  usedCount: number
  /** automation_queue apply/extension_apply rows of this approval that are pending or processing. */
  activeCount: number
  /** automation_queue apply/extension_apply rows of this approval in any status (original run and earlier reruns). */
  totalCount: number
  /** Saluran tugas sebelumnya bila terbaca (`extension_apply` -> extension). */
  existingJobType?: string | null
  /** Log 'incomplete' yang menyatakan pengguna menutup persetujuan ini atau menggantinya dengan persetujuan baru. */
  resolvedCount?: number
}

export type RerunVerdict =
  | { ok: true }
  | { ok: false; status: 404 | 409 | 410 | 422 | 429; error: string }

/** First rule that fails wins, in the order of the HTTP statuses the route answers. */
export function decideRerun(facts: RerunFacts): RerunVerdict {
  const { approval, now, usedCount, activeCount, totalCount } = facts
  if (!approval) return { ok: false, status: 404, error: 'Approval request not found' }
  if (approval.status !== 'approved') return { ok: false, status: 409, error: 'Approval is not approved' }

  // Same rule as the worker: a missing or unparsable expiry counts as expired. The row is left as it is.
  const expires = approval.expires_at ? new Date(approval.expires_at).getTime() : NaN
  if (!Number.isFinite(expires) || expires <= now.getTime()) {
    return { ok: false, status: 410, error: 'Approval request has expired' }
  }

  if (!approval.job_id) {
    return { ok: false, status: 422, error: 'Approval request has no job_id; cannot queue submission' }
  }
  if (usedCount > 0) {
    return { ok: false, status: 409, error: 'Application was already sent for this approval' }
  }
  if (activeCount > 0) {
    return { ok: false, status: 409, error: 'Agent is already working on this application' }
  }
  // The user closed this approval or asked for a new one: running it again could send the application twice.
  if ((facts.resolvedCount ?? 0) > 0) {
    return { ok: false, status: 409, error: 'Approval was closed or replaced by a new approval' }
  }
  if (totalCount >= MAX_RUNS_PER_APPROVAL) {
    return { ok: false, status: 429, error: 'Too many reruns for this approval' }
  }
  return { ok: true }
}

export type RerunDb = GuardDb

/** Read the facts decideRerun needs. Throws on a database error (the route answers 500). */
export async function fetchRerunFacts(
  db: RerunDb,
  userId: string,
  approvalId: string,
  now: Date = new Date()
): Promise<RerunFacts> {
  let appRes = await db
    .from('approval_requests')
    .select('id, user_id, job_id, application_id, job_title, company, status, expires_at, apply_channel')
    .eq('id', approvalId)
    .eq('user_id', userId)
    .maybeSingle()
  if (appRes.error && (appRes.error.code === '42703' || appRes.error.code === 'PGRST204' || /apply_channel/i.test(String(appRes.error.message ?? '')))) {
    appRes = await db
      .from('approval_requests')
      .select('id, user_id, job_id, application_id, job_title, company, status, expires_at')
      .eq('id', approvalId)
      .eq('user_id', userId)
      .maybeSingle()
  }
  const { data: approval, error: approvalErr } = appRes
  if (approvalErr) throw new Error(`approval lookup failed: ${approvalErr.message}`)
  if (!approval) return { approval: null, now, usedCount: 0, activeCount: 0, totalCount: 0 }

  // Same filter as the worker's one-approval-one-submission check.
  const { data: used, error: usedErr } = await db
    .from('application_logs')
    .select('id')
    .eq('user_id', userId)
    .in('status', ['success', 'submit_unverified'])
    .contains('details', { approval_request_id: approvalId })
    .limit(1)
  if (usedErr) throw new Error(`application log lookup failed: ${usedErr.message}`)

  const { data: resolvedLogs, error: resolvedErr } = await db
    .from('application_logs')
    .select('id, details')
    .eq('user_id', userId)
    .eq('status', 'incomplete')
    .contains('details', { approval_request_id: approvalId })
  if (resolvedErr) throw new Error(`resolution log lookup failed: ${resolvedErr.message}`)
  const resolvedCount = ((resolvedLogs ?? []) as Array<{ details?: { reason?: unknown } | null }>).filter(
    (r) => typeof r.details?.reason === 'string' && RESOLVED_UNSENT_REASONS.has(r.details.reason)
  ).length

  const { data: runs, error: runsErr } = await db
    .from('automation_queue')
    .select('id, status, job_type')
    .eq('user_id', userId)
    .in('job_type', ['apply', 'extension_apply'])
    .eq('payload->>approval_request_id', approvalId)
  if (runsErr) throw new Error(`queue lookup failed: ${runsErr.message}`)
  const rows: Array<{ status?: string; job_type?: string }> = runs ?? []

  return {
    approval,
    now,
    usedCount: used?.length ?? 0,
    activeCount: rows.filter((r) => r.status === 'pending' || r.status === 'processing').length,
    totalCount: rows.length,
    resolvedCount,
    existingJobType: rows.find((r) => r.job_type === 'extension_apply' || r.job_type === 'apply')?.job_type ?? null,
  }
}

export interface RerunQueue {
  addApprovedApplyJob(userId: string, approvalId: string): Promise<{ id: string }>
  addApprovedExtensionApplyJob?(userId: string, approvalId: string): Promise<{ id: string }>
}

export interface RerunReply {
  status: number
  body: Record<string, unknown>
}

/** Whole rerun flow behind the route: facts, decision, enqueue. Returns the HTTP status and body to send. */
export async function rerunApproval(
  db: RerunDb,
  queue: RerunQueue,
  userId: string,
  approvalId: string,
  now: Date = new Date()
): Promise<RerunReply> {
  try {
    // STATUS BL-001: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/stale-queue-jobs.test.ts, tests/approval-rerun.test.ts) | E2E BELUM
    // Tugas `processing` yang sudah mati (ekstensi tanpa heartbeat > 5 menit, worker > 30 menit) ditutup dulu, supaya "Coba lagi"
    // tidak dijawab 409 "Agent is already working" sampai sapuan antrean berikutnya. Aturan: services/stale-queue-jobs.ts.
    await retireStaleApprovalJobsSafe(db, userId, approvalId, now)
    const facts = await fetchRerunFacts(db, userId, approvalId, now)
    const verdict = decideRerun(facts)
    if ('error' in verdict) return { status: verdict.status, body: { error: verdict.error } }

    // Lamaran ganda: sama dengan `approve` dan `authorize-submit`. Pengguna yang sudah mengirim ke lowongan atau perusahaan
    // yang sama tidak boleh mengantrekan lagi lewat rerun (fail closed bila pemeriksaan gagal).
    const duplicate = await duplicateReplyForApproval(db, userId, facts.approval ?? {})
    if (duplicate) return { status: duplicate.status, body: duplicate.body }

    let useExtension = facts.approval?.apply_channel === 'extension' || facts.existingJobType === 'extension_apply'
    if (!useExtension && facts.approval?.apply_channel !== 'worker' && !facts.existingJobType && facts.approval?.job_id) {
      try {
        const ch = await resolveApplyChannel(db, facts.approval.job_id)
        if (routesToExtension(ch)) useExtension = true
      } catch {
        // biarkan fallback ke jalur worker bila lookup jobs tidak tersedia (mis. FakeDb minimal)
      }
    }

    const queued =
      useExtension && typeof queue.addApprovedExtensionApplyJob === 'function'
        ? await queue.addApprovedExtensionApplyJob(userId, approvalId)
        : await queue.addApprovedApplyJob(userId, approvalId)
    return { status: 200, body: { success: true, queue_job_id: queued.id } }
  } catch (err: any) {
    // Consent that lapsed between the checks above and the enqueue is a client-side condition (403).
    const client = clientErrorReply(err)
    if (client) return { status: client.statusCode, body: client.body }
    // The database or queue message goes to the server log only, never to the client.
    console.error('[rerun] failed to queue rerun:', String(err?.message ?? err))
    return { status: 500, body: { error: 'Failed to queue rerun', code: 'rerun_failed' } }
  }
}
