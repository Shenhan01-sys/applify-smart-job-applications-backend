import { FastifyInstance, FastifyPluginOptions, FastifyReply, FastifyRequest } from 'fastify'
import type { SupabaseClient } from '@supabase/supabase-js'
import { authMiddleware } from '../middleware/auth.js'
import { afterReplyFor, runAfterReplyTasks } from '../../services/after-reply.js'
import {
  createExtensionToken,
  ExtensionTokenConfigError,
  extractBearerToken,
  verifyExtensionToken,
} from '../../services/extension-token.js'
import {
  extensionPlanner,
  ExtensionPlanRateLimitError,
  ExtensionPlanner,
} from '../../services/extension-planner.js'
import {
  authorizeExtensionSubmit,
  ExtensionRunnerError,
  getUserMinTokenVersion,
  isUuid,
  listPendingExtensionApprovals,
  REPORT_RUN_BODY_LIMIT,
  recordAutoSubmitStop,
  reportExtensionRun,
  revokeAllExtensionTokens,
  verifyExtensionApproval,
} from '../../services/extension-runner.js'
import { isExtDocumentKind, loadExtensionDocument } from '../../services/extension-documents.js'
import { saveExtensionAnswers } from '../../services/extension-answers.js'
import { editedInterestAnswer } from '../../services/approval-answer-edit.js'
import { claimNextExtensionJob, heartbeatExtensionJob, releaseExtensionJob } from '../../services/extension-queue.js'
import { recordExtensionSeen } from '../../services/extension-presence.js'
import { aiGuardService } from '../../services/ai-guard.service.js'
import {
  clampSubmitText,
  createSubmitClassifier,
  type SubmitClassifier,
  type SubmitSignals,
} from '../../services/submit-classifier.service.js'

export interface ExtensionRoutesOptions extends FastifyPluginOptions {
  /** Injeksi tes offline (DB tiruan). */
  db?: SupabaseClient
  /** Injeksi autentikasi JWT primer untuk POST /token di tes. */
  authenticatePrimary?: (request: FastifyRequest, reply: FastifyReply) => Promise<void>
  /** Injeksi planner tiruan di tes. */
  planner?: ExtensionPlanner
  /** Jam tiruan di tes. */
  now?: () => number
  /** Env tiruan di tes (untuk EXTENSION_TOKEN_SECRET / SESSION_ENCRYPTION_KEY). */
  env?: Record<string, string | undefined>
  /** Penggolong hasil kirim tiruan di tes (bawaan: AI produksi dengan batas laju ai-guard). */
  submitClassifier?: SubmitClassifier
}

/** `signals` kiriman ekstensi: hanya bentuk yang dikenal; nilai lain jadi netral (`null` / `none`). Dipakai untuk log. */
function parseSubmitSignals(raw: unknown): SubmitSignals {
  const rec = (typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>
  const net = rec.network
  return {
    controlPresent: typeof rec.controlPresent === 'boolean' ? rec.controlPresent : null,
    urlChanged: typeof rec.urlChanged === 'boolean' ? rec.urlChanged : null,
    network: net === 'accepted' || net === 'rejected' ? net : 'none',
  }
}

export async function extensionRoutes(app: FastifyInstance, opts: ExtensionRoutesOptions) {
  const now = opts.now ?? Date.now
  const planner = opts.planner ?? extensionPlanner
  const env = opts.env ?? process.env
  const getDb = async (): Promise<SupabaseClient> => opts.db ?? ((await import('../index.js')).supabase as SupabaseClient)
  const primaryAuth = opts.authenticatePrimary ?? authMiddleware
  const submitClassifier = opts.submitClassifier ?? createSubmitClassifier({ guard: aiGuardService })

  async function requireExtensionUser(request: FastifyRequest, reply: FastifyReply): Promise<string | null> {
    const bearer = extractBearerToken(request.headers.authorization)
    if (!bearer) {
      reply.status(401).send({ error: 'Token ekstensi diperlukan' })
      return null
    }
    try {
      const verified = verifyExtensionToken(bearer, { now: new Date(now()), env })
      if ('reason' in verified) {
        reply.status(401).send({ error: 'Token ekstensi tidak sah atau sudah kedaluwarsa', code: verified.reason })
        return null
      }
      const minVer = await getUserMinTokenVersion(await getDb(), verified.userId)
      if (verified.tokenVersion < minVer) {
        reply.status(401).send({
          error: 'Token ekstensi sudah dicabut dari Pengaturan. Buat token baru untuk menghubungkan ulang.',
          code: 'token_revoked',
        })
        return null
      }
      return verified.userId
    } catch (err: any) {
      if (err instanceof ExtensionTokenConfigError) {
        reply.status(503).send({ error: err.message, code: err.code })
        return null
      }
      if (err instanceof ExtensionRunnerError) {
        reply.status(err.statusCode).send({ error: err.message, code: err.code })
        return null
      }
      throw err
    }
  }

  // 1. Terbitkan token scoped `extension:apply` hanya untuk pengguna yang terautentikasi JWT Supabase utama.
  app.post('/token', { preHandler: [primaryAuth] }, async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })
    const rawTtl = (request.body as any)?.ttlSeconds
    try {
      const ver = await getUserMinTokenVersion(await getDb(), userId)
      return createExtensionToken(userId, {
        ttlSec: typeof rawTtl === 'number' ? rawTtl : undefined,
        ver,
        now: new Date(now()),
        env,
      })
    } catch (err: any) {
      if (err instanceof ExtensionTokenConfigError) {
        return reply.status(503).send({ error: err.message, code: err.code })
      }
      if (err instanceof ExtensionRunnerError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })
      }
      return reply.status(400).send({ error: err?.message ?? 'Gagal membuat token ekstensi' })
    }
  })

  // 1b. Cabut seluruh token ekstensi lama ("Putuskan semua perangkat"), wajib JWT utama.
  app.post('/revoke-all', { preHandler: [primaryAuth] }, async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })
    try {
      return await revokeAllExtensionTokens(await getDb(), userId, new Date(now()))
    } catch (err: any) {
      if (err instanceof ExtensionRunnerError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })
      }
      return reply.status(500).send({ error: err?.message ?? 'Gagal mencabut token ekstensi' })
    }
  })

  // 2. Daftar persetujuan aktif (`approved`, belum dipakai submit, bukan LinkedIn).
  app.get('/pending-approvals', async (request, reply) => {
    const userId = await requireExtensionUser(request, reply)
    if (!userId) return reply
    try {
      const items = await listPendingExtensionApprovals(await getDb(), userId, new Date(now()))
      return { items }
    } catch (err: any) {
      if (err instanceof ExtensionRunnerError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })
      }
      return reply.status(500).send({ error: err?.message ?? 'Gagal mengambil daftar persetujuan' })
    }
  })

  // 3. Rencanakan isian formulir dari kontrol terstruktur tab aktif (tanpa raw HTML / cookie).
  app.post('/plan-form', async (request, reply) => {
    const userId = await requireExtensionUser(request, reply)
    if (!userId) return reply
    const body = (request.body ?? {}) as Record<string, unknown>
    const approvalId = typeof body.approvalId === 'string' ? body.approvalId : ''
    const pageUrl = typeof body.pageUrl === 'string' ? body.pageUrl : ''
    if (!approvalId || !pageUrl) {
      return reply.status(400).send({ error: 'approvalId dan pageUrl wajib diisi' })
    }

    try {
      const db = await getDb()
      const approvalCheck = await verifyExtensionApproval(db, {
        userId,
        approvalId,
        jobId: typeof body.jobId === 'string' ? body.jobId : undefined,
        now: new Date(now()),
      })
      if ('code' in approvalCheck) {
        return reply.status(approvalCheck.statusCode).send({ error: approvalCheck.error, code: approvalCheck.code })
      }

      const authEmail = await (async () => {
        try {
          const admin = (db as any)?.auth?.admin
          if (admin && typeof admin.getUserById === 'function') {
            const res = await admin.getUserById(userId)
            return typeof res?.data?.user?.email === 'string' ? res.data.user.email : undefined
          }
        } catch {
          // Abaikan bila mock DB tidak menyertakan auth.admin
        }
        return undefined
      })()

      return await planner.planForm({
        db,
        userId,
        userEmail: authEmail,
        jobId: approvalCheck.row.job_id,
        approvalId,
        approvalCreatedAt: typeof approvalCheck.row.created_at === 'string' ? approvalCheck.row.created_at : null,
        coverLetter: approvalCheck.row.cover_letter ?? null,
        // STATUS UAT-062: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/extension-planner-edited-interest.test.ts) | E2E BELUM
        // Jawaban "mengapa tertarik" yang disunting pengguna di kartu persetujuan dipakai apa adanya di kolom yang menanyakannya.
        editedInterestAnswer: editedInterestAnswer(approvalCheck.row.answers),
        pageUrl,
        noticeText: typeof body.noticeText === 'string' ? body.noticeText : '',
        hasPasswordInput: Boolean(body.hasPasswordInput),
        hasCaptchaIframe: Boolean(body.hasCaptchaIframe),
        ...(typeof body.hasOpeningCta === 'boolean' ? { hasOpeningCta: body.hasOpeningCta } : {}),
        ...(typeof body.formRootFound === 'boolean' ? { formRootFound: body.formRootFound } : {}),
        sectionHeadings: body.sectionHeadings,
        validationErrors: body.validationErrors,
        repeatableSections: body.repeatableSections,
        rawControls: body.controls,
        retryHints: body.retryHints,
      })
    } catch (err: any) {
      if (err instanceof ExtensionPlanRateLimitError) {
        reply.header('Retry-After', String(err.retryAfterSec))
        return reply.status(429).send({ error: err.message, code: err.code, retryAfterSec: err.retryAfterSec })
      }
      const status = typeof err?.statusCode === 'number' ? err.statusCode : 400
      return reply.status(status).send({ error: err?.message ?? 'Gagal merencanakan pengisian', ...(err?.code ? { code: err.code } : {}) })
    }
  })

  // 3b. Berkas lamaran (CV, surat lamaran PDF, transkrip, portofolio) untuk dipasang ekstensi ke kontrol file.
  //     Lewat backend supaya ekstensi tidak butuh izin host Supabase. Hanya milik pemilik persetujuan yang sudah disetujui.
  app.get('/documents/:approvalId/:kind', async (request, reply) => {
    const userId = await requireExtensionUser(request, reply)
    if (!userId) return reply
    const { approvalId, kind } = request.params as { approvalId: string; kind: string }
    if (!isUuid(approvalId)) {
      return reply.status(400).send({ error: 'approvalId tidak valid', code: 'invalid_id' })
    }
    if (!isExtDocumentKind(kind)) {
      return reply.status(400).send({ error: 'Jenis berkas tidak dikenal. Pilih resume, cover_letter, transcript, atau portfolio.', code: 'invalid_kind' })
    }
    try {
      const db = await getDb()
      const check = await verifyExtensionApproval(db, { userId, approvalId, now: new Date(now()) })
      if ('code' in check) {
        // Persetujuan milik pengguna lain tampil sama dengan berkas yang tidak ada (404), tanpa membocorkan keberadaannya.
        if (check.code === 'approval_not_found') {
          return reply.status(404).send({ error: 'Berkas tidak ditemukan', code: 'document_not_found' })
        }
        if (check.code === 'approval_not_approved') {
          return reply.status(409).send({ error: check.error, code: 'not_approved' })
        }
        return reply.status(check.statusCode).send({ error: check.error, code: check.code })
      }
      const doc = await loadExtensionDocument(db, { userId, kind, approval: check.row })
      reply
        .header('Content-Type', doc.contentType)
        .header('Content-Disposition', `attachment; filename="${doc.filename}"`)
        .header('Cache-Control', 'no-store')
        .header('X-Content-Type-Options', 'nosniff')
      return reply.send(doc.bytes)
    } catch (err: any) {
      if (err instanceof ExtensionRunnerError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })
      }
      return reply.status(500).send({ error: 'Gagal mengambil berkas', code: 'documents_failed' })
    }
  })

  // 3c. Jawaban dari panel ekstensi -> bank jawaban (`user_form_answers`), dipakai ulang untuk isi ulang dan lowongan lain.
  app.post('/answers', async (request, reply) => {
    const userId = await requireExtensionUser(request, reply)
    if (!userId) return reply
    const body = (request.body ?? {}) as Record<string, unknown>
    try {
      return await saveExtensionAnswers(await getDb(), userId, { approvalId: body.approvalId, answers: body.answers }, new Date(now()))
    } catch (err: any) {
      if (err instanceof ExtensionRunnerError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })
      }
      return reply.status(500).send({ error: 'Jawaban belum bisa disimpan. Coba lagi.', code: 'answers_save_failed' })
    }
  })

  // 4. Gate akhir sebelum ekstensi mengklik tombol Submit (HITL + approval + kuota harian).
  app.post('/authorize-submit', async (request, reply) => {
    const userId = await requireExtensionUser(request, reply)
    if (!userId) return reply
    const body = (request.body ?? {}) as Record<string, unknown>
    try {
      return await authorizeExtensionSubmit(
        await getDb(),
        userId,
        {
          approvalId: typeof body.approvalId === 'string' ? body.approvalId : '',
          jobId: typeof body.jobId === 'string' ? body.jobId : '',
          pageUrl: typeof body.pageUrl === 'string' ? body.pageUrl : '',
          missingRequiredCount: Number(body.missingRequiredCount ?? 0),
          runId: typeof body.runId === 'string' ? body.runId : null,
        },
        new Date(now())
      )
    } catch (err: any) {
      if (err instanceof ExtensionRunnerError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })
      }
      return reply.status(500).send({ error: err?.message ?? 'Gagal memverifikasi otorisasi kirim' })
    }
  })

  // 4b. Lapis terakhir penentu hasil kirim: AI menggolongkan teks yang muncul sesudah klik Submit. Dipanggil ekstensi
  //     hanya bila sinyal jaringan, struktur DOM, dan kata kunci tidak memutuskan. Kegagalan AI (habis waktu, batas
  //     laju, kunci kosong, jawaban rusak) tetap 200 dengan `verdict: 'unknown'` dan `reason`, tidak pernah 500.
  app.post('/classify-submit', async (request, reply) => {
    const userId = await requireExtensionUser(request, reply)
    if (!userId) return reply
    const body = (request.body ?? {}) as Record<string, unknown>
    const approvalId = typeof body.approvalId === 'string' ? body.approvalId.trim() : ''
    const pageUrl = typeof body.pageUrl === 'string' ? body.pageUrl.trim() : ''
    if (!approvalId || !pageUrl) {
      return reply.status(400).send({ error: 'approvalId dan pageUrl wajib diisi', code: 'invalid_request' })
    }
    if (!isUuid(approvalId)) {
      return reply.status(400).send({ error: 'approvalId tidak valid', code: 'invalid_approval_id' })
    }
    const newText = clampSubmitText(body.newText)
    if (!newText) {
      return reply.status(422).send({ error: 'Teks halaman kosong, tidak ada yang bisa digolongkan', code: 'empty_text' })
    }
    try {
      // `afterSend`: klik Submit sudah terjadi, jadi masa berlaku yang baru lewat tidak menolak. Milik pengguna lain
      // tampil 404 (`approval_not_found`), persetujuan yang sudah dipakai kirim 409.
      const check = await verifyExtensionApproval(await getDb(), { userId, approvalId, now: new Date(now()), afterSend: true })
      if ('code' in check) {
        return reply.status(check.statusCode).send({ error: check.error, code: check.code })
      }
      if (check.late.notApproved) {
        return reply.status(409).send({ error: 'Persetujuan belum disetujui', code: 'approval_not_approved' })
      }
      return await submitClassifier({ userId, newText, signals: parseSubmitSignals(body.signals) })
    } catch (err: any) {
      if (err instanceof ExtensionRunnerError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })
      }
      return reply.status(500).send({ error: 'Gagal memeriksa hasil kirim', code: 'classify_submit_failed' })
    }
  })

  // 5. Laporkan hasil eksekusi ekstensi + unggah bukti PNG privat ke agent-screenshots.
  //    Batas badan diperbesar hanya di sini: dua PNG base64 melewati 1 MiB bawaan Fastify, dan laporan kirim yang
  //    ditolak 413 sesudah klik Submit membuat pengguna menekan Kirim lagi (temuan keamanan 3).
  app.post('/report-run', { bodyLimit: REPORT_RUN_BODY_LIMIT, onResponse: runAfterReplyTasks }, async (request, reply) => {
    const userId = await requireExtensionUser(request, reply)
    if (!userId) return reply
    const body = (request.body ?? {}) as Record<string, unknown>
    try {
      return await reportExtensionRun(
        await getDb(),
        userId,
        {
          approvalId: typeof body.approvalId === 'string' ? body.approvalId : '',
          jobId: typeof body.jobId === 'string' ? body.jobId : '',
          pageUrl: typeof body.pageUrl === 'string' ? body.pageUrl : '',
          outcome: body.outcome as any,
          runId: typeof body.runId === 'string' ? body.runId : null,
          queueJobId: typeof body.queueJobId === 'string' ? body.queueJobId : null,
          leaseId: body.lease_id,
          awaitingUntil: typeof body.awaitingUntil === 'string' ? body.awaitingUntil : null,
          loginUrl: typeof body.loginUrl === 'string' ? body.loginUrl : null,
          handoffKind: body.handoffKind,
          reason: typeof body.reason === 'string' ? body.reason : null,
          filledCount: typeof body.filledCount === 'number' ? body.filledCount : 0,
          filledFields: Array.isArray(body.filledFields) ? body.filledFields : [],
          autoConsents: body.autoConsents,
          filesAttached: body.filesAttached,
          actionLog: body.actionLog,
          nextSteps: body.nextSteps,
          remainingRequired:
            Array.isArray(body.remainingRequired) || typeof body.remainingRequired === 'number' ? body.remainingRequired : 0,
          questions: Array.isArray(body.questions) ? body.questions : [],
          stepsCount: typeof body.stepsCount === 'number' ? body.stepsCount : undefined,
          submitCheck: body.submitCheck,
          filledScreenshot: body.filledScreenshot,
          afterScreenshot: body.afterScreenshot,
        },
        new Date(now()),
        afterReplyFor(request)
      )
    } catch (err: any) {
      if (err instanceof ExtensionRunnerError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })
      }
      return reply.status(500).send({ error: err?.message ?? 'Gagal menyimpan laporan ekstensi' })
    }
  })

  // 5b. Kirim otomatis tidak jalan sesudah pengisian `ready`: ekstensi menyebut alasannya (satu baris log, tanpa efek samping lain).
  app.post('/auto-submit-stop', async (request, reply) => {
    const userId = await requireExtensionUser(request, reply)
    if (!userId) return reply
    const body = (request.body ?? {}) as Record<string, unknown>
    try {
      return await recordAutoSubmitStop(
        await getDb(),
        userId,
        {
          approvalId: body.approvalId,
          jobId: body.jobId,
          code: body.code,
          message: body.message,
          gate: body.gate,
          queueJobId: body.queueJobId,
        },
        new Date(now())
      )
    } catch (err: any) {
      if (err instanceof ExtensionRunnerError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })
      }
      return reply.status(500).send({ error: 'Gagal menyimpan alasan kirim otomatis', code: 'auto_submit_stop_failed' })
    }
  })

  // 6. Antrean ekstensi (Fase 2): klaim satu tugas `extension_apply` milik pemegang token, heartbeat, dan lepas.
  app.post('/jobs/claim', async (request, reply) => {
    const userId = await requireExtensionUser(request, reply)
    if (!userId) return reply
    const body = (request.body ?? {}) as Record<string, unknown>
    // STATUS REQ-056: DIPERBAIKI 2026-12-05 | unit+integrasi LOLOS (tests/extension-presence.test.ts) | E2E BELUM
    // Polling klaim = tanda ekstensi pengguna hidup (dibatasi 30 detik per pengguna, tidak pernah menggagalkan klaim).
    await recordExtensionSeen(await getDb(), userId, new Date(now()))
    try {
      // Respons `job.lease_id` = kepemilikan tugas; kirim kembali pada heartbeat, release, dan report-run.
      const job = await claimNextExtensionJob(await getDb(), userId, { now: new Date(now()) })
      if (!job) return reply.status(204).send()
      return { job }
    } catch (err: any) {
      if (err instanceof ExtensionRunnerError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })
      }
      return reply.status(500).send({ error: 'Gagal mengambil antrean ekstensi', code: 'extension_claim_failed' })
    }
  })

  app.post('/jobs/:id/heartbeat', async (request, reply) => {
    const userId = await requireExtensionUser(request, reply)
    if (!userId) return reply
    const { id } = request.params as { id: string }
    const body = (request.body ?? {}) as Record<string, unknown>
    // STATUS REQ-056: DIPERBAIKI 2026-12-05 | unit+integrasi LOLOS (tests/extension-presence.test.ts) | E2E BELUM
    await recordExtensionSeen(await getDb(), userId, new Date(now()))
    try {
      return await heartbeatExtensionJob(await getDb(), userId, id, new Date(now()), body.lease_id)
    } catch (err: any) {
      if (err instanceof ExtensionRunnerError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })
      }
      return reply.status(500).send({ error: 'Gagal memperbarui heartbeat antrean', code: 'heartbeat_failed' })
    }
  })

  app.post('/jobs/:id/release', async (request, reply) => {
    const userId = await requireExtensionUser(request, reply)
    if (!userId) return reply
    const { id } = request.params as { id: string }
    const body = (request.body ?? {}) as Record<string, unknown>
    try {
      return await releaseExtensionJob(
        await getDb(),
        userId,
        id,
        {
          terminal: body.terminal === true,
          error: typeof body.error === 'string' ? body.error : undefined,
          countRetry: body.countRetry !== false,
          delaySeconds: typeof body.delaySeconds === 'number' ? body.delaySeconds : undefined,
          leaseId: body.lease_id,
        },
        new Date(now())
      )
    } catch (err: any) {
      if (err instanceof ExtensionRunnerError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })
      }
      return reply.status(500).send({ error: 'Gagal melepas antrean ekstensi', code: 'release_failed' })
    }
  })
}
