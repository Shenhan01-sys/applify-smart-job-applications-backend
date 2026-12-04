import { FastifyInstance, FastifyPluginOptions, FastifyReply, FastifyRequest } from 'fastify'
import { QueueService, queueService } from '../../services/queue.service.js'
import { ApprovalChannelConflictError, PlatformLimitReachedError } from '../../services/queue-guard.js'
import { approvalChannelColumn, decideApprovalDispatch, type ApprovalDispatchTarget } from '../../services/apply-channel.js'
import { grantExtensionConsent } from '../../services/extension-consent.js'
import {
  coverLetterFromApplication,
  experienceYearsFromAnswers,
  flagExperienceMismatch,
  loadDeclaredYears,
  prepareApprovalAnswers,
  recomputeExperienceFlag,
  refreshPendingApprovals,
  sanitizeClientAnswers,
} from '../../services/approval-answers.service.js'
import { explainCountryBoundCards } from '../../services/approval-card-reasons.js'
import { applyAnswerEdit, markEditableAnswers, parseAnswerEdit } from '../../services/approval-answer-edit.js'
import { aiPipelineService } from '../../services/ai-pipeline.service.js'
import { AiAccessError, aiGuardService, type AiGuardService } from '../../services/ai-guard.service.js'
import { regenerateApprovalCoverLetter } from '../../services/approval-regenerate.service.js'
import { currentResumeUrlForApproval, resumeUrlForUser } from '../../services/resume-file.service.js'
import { rerunApproval } from '../../services/rerun-guard.js'
import { retireStaleApprovalJobsSafe } from '../../services/stale-queue-jobs.js'
import { closeApproval, markApprovalSent, reportNotSent } from '../../services/manual-submit-guard.js'
import { APPROVAL_TTL_MS } from '../../services/approval-shared.js'
import { notifyApplicationStatus } from '../../services/application-status.service.js'
import { notificationsService } from '../../services/notifications.service.js'
import { afterReplyFor, runAfterReplyTasks } from '../../services/after-reply.js'
import { isUuid } from '../../services/uuid.js'
import { ClaimRecoveryError, getClaimStatuses, resolveLockedClaim, type ClaimResolution } from '../../services/approval-claim-recovery.js'
import { isJobAccessibleToUser, selectJobWithVisibility } from '../../services/private-job-access.js'
import { ALREADY_APPLIED_CODE, DuplicateCheckError, duplicateApplicationMessage, findSubmittedDuplicate } from '../../services/duplicate-application-guard.js'

/** Masa berlaku permintaan persetujuan sejak dibuat: 24 jam (nilainya di services/approval-shared.ts). */
export { APPROVAL_TTL_MS }

interface ApprovalRequest {
  id: string
  user_id: string
  application_id?: string
  job_id: string
  job_title: string
  company: string
  platform: string
  cover_letter?: string
  answers?: Array<{
    question: string
    answer: string
    confidence: number
    needs_review: boolean
  }>
  resume_url?: string
  status: 'pending' | 'approved' | 'rejected' | 'expired'
  expires_at: string
  created_at: string
  reviewed_at?: string
  rejection_reason?: string
}

/**
 * Jawaban 500 untuk semua rute persetujuan: teks galat database tidak pernah sampai ke klien (bisa memuat nama
 * kolom, tabel, atau nilai). Detailnya hanya masuk log server.
 */
function failServer(request: FastifyRequest, reply: FastifyReply, err: unknown, code = 'internal_error') {
  request.log.error({ err: String((err as any)?.message ?? err), dbCode: (err as any)?.code, route: request.routeOptions?.url }, 'approval route failed')
  return reply.status(500).send({ error: 'Terjadi kesalahan pada server', code })
}

export interface ApprovalRoutesOptions extends FastifyPluginOptions {
  db?: any
  queue?: QueueService
  guard?: Pick<AiGuardService, 'checkActionRateLimit'>
}

/**
 * Baca baris pending terbaru milik `userId` untuk `jobId`. Hanya mengembalikan yang belum kedaluwarsa: kedaluwarsa di
 * sini lazy (status tetap `pending` sampai disentuh), jadi baris lama tidak boleh dikembalikan sebagai persetujuan aktif.
 */
async function findPendingApproval(
  db: any,
  userId: string,
  jobId: string
): Promise<{ data: any | null; error: any | null }> {
  const approvalLookup = db.from('approval_requests')
  if (!approvalLookup || typeof approvalLookup.select !== 'function') {
    return { data: null, error: null }
  }
  const nowIso = new Date().toISOString()
  const pendingQuery = approvalLookup
    .select('*')
    .eq('user_id', userId)
    .eq('job_id', jobId)
    .eq('status', 'pending')
  const filteredQuery = typeof pendingQuery?.gt === 'function' ? pendingQuery.gt('expires_at', nowIso) : pendingQuery
  const orderedQuery =
    typeof filteredQuery?.order === 'function'
      ? filteredQuery.order('created_at', { ascending: false })
      : filteredQuery
  const limitedQuery = typeof orderedQuery?.limit === 'function' ? orderedQuery.limit(1) : orderedQuery
  const res = typeof limitedQuery?.maybeSingle === 'function' ? await limitedQuery.maybeSingle() : await limitedQuery
  if (res?.error) return { data: null, error: res.error }
  const row = Array.isArray(res?.data) ? res.data[0] : res?.data
  if (!row) return { data: null, error: null }
  if (row.expires_at && Date.parse(String(row.expires_at)) <= Date.now()) {
    return { data: null, error: null }
  }
  return { data: row, error: null }
}

/**
 * Tandai pending yang sudah kedaluwarsa milik `userId` untuk `jobId` sebagai `expired`. Indeks unik parsial
 * (`status = 'pending'`) tidak tahu soal kedaluwarsa, jadi baris basi yang masih `pending` menahan slot dan
 * memblokir persetujuan baru untuk lowongan yang sama sampai statusnya dilepas.
 */
async function expireStalePending(db: any, userId: string, jobId: string): Promise<{ error: any | null }> {
  const res = await db
    .from('approval_requests')
    .update({ status: 'expired' })
    .eq('user_id', userId)
    .eq('job_id', jobId)
    .eq('status', 'pending')
    .lte('expires_at', new Date().toISOString())
  return { error: res?.error ?? null }
}

function isUniqueViolationError(err: any): boolean {
  if (!err) return false
  const code = String(err.code ?? '')
  const msg = String(err.message ?? '').toLowerCase()
  return code === '23505' || msg.includes('duplicate key') || msg.includes('approval_requests_one_pending_per_job')
}

export async function approvalRoutes(
  app: FastifyInstance,
  opts: ApprovalRoutesOptions = {}
) {
  // Dimuat di dalam handler agar import file ini di tes offline tidak memicu api/index.ts.
  const getDb = async (): Promise<any> => opts.db ?? (await import('../index.js')).supabase
  const getQueue = (): QueueService => opts.queue ?? (opts.db ? new QueueService(opts.db as any) : queueService)
  const guard = opts.guard ?? aiGuardService

  // Semua rute `/:id/*` menerima id persetujuan. Id yang bukan UUID ditolak 400 sebelum menyentuh Postgres (kolom
  // bertipe uuid melempar galat sintaks, yang dulu menjadi 500 berisi teks galat database). Pengguna tanpa login
  // dibiarkan lewat ke handler supaya tetap dijawab 401.
  app.addHook('preHandler', async (request, reply) => {
    const params = request.params as Record<string, unknown> | undefined
    if (params && 'id' in params && (request as any).user?.id && !isUuid(params.id)) {
      return reply.status(400).send({ error: 'ID persetujuan tidak valid', code: 'invalid_id' })
    }
    return undefined
  })

  // STATUS UAT-050: SELESAI | unit+integrasi LOLOS | E2E LOLOS 2026-12-03 oleh Claude (Dealls PT Artra Intra Teknologi, persetujuan cac42502 terkirim, bukti vault 51) | BEKU: jangan ubah
  // Kartu jawaban disimpan sekali saat persetujuan dibuat. Saat dibaca, kartu berbasis pengaturan dihitung ulang dari
  // Pengaturan Otomasi, Profil, dan riwayat kerja pengguna sekarang, dan nilai yang berubah ikut ditulis ke
  // approval_requests.answers (hanya yang masih pending). Tanpa panggilan model. Aturannya di services/approval-answers.service.ts.
  const refreshAnswers = <T extends Record<string, any>>(request: FastifyRequest, db: any, userId: string, rows: T[]): Promise<T[]> =>
    refreshPendingApprovals(db, userId, (request as any).user?.email, rows, (message, err) =>
      request.log?.warn?.({ err: String((err as any)?.message ?? err) }, message)
    )

  // STATUS UAT-049: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/country-bound-cards.test.ts, tests/integration/approvals.test.ts) | E2E BELUM
  // Kartu pribadi terikat negara (sponsor visa) diberi alasan, dan kartu lama yang tidak relevan dibuang dari tampilan.
  // Dihitung saat dikirim ke layar, tidak disimpan (lihat services/approval-card-reasons.ts).
  // STATUS UAT-062: SELESAI | unit+integrasi LOLOS | E2E LOLOS 2026-12-04 oleh Claude (kartu persetujuan Manatal Team Online IT Tester (Yogyakarta), jawaban disunting lalu terkirim, persetujuan cd5d59ff, bukti vault 51) | BEKU: jangan ubah
  // Kartu yang boleh disunting ditandai `editable` pada baris pending (hanya untuk layar, tidak disimpan).
  const explainCards = async <T extends Record<string, any>>(request: FastifyRequest, db: any, userId: string, rows: T[]): Promise<T[]> =>
    markEditableAnswers(
      await explainCountryBoundCards(db, userId, rows, (message, err) =>
        request.log?.warn?.({ err: String((err as any)?.message ?? err) }, message)
      )
    )
  const explainCard = async <T extends Record<string, any>>(request: FastifyRequest, db: any, userId: string, row: T): Promise<T> =>
    row ? ((await explainCards(request, db, userId, [row]))[0] ?? row) : row

  // Get pending approvals for user
  app.get('/pending', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })
    }

    const db = await getDb()
    const { data, error } = await db
      .from('approval_requests')
      .select('*')
      .eq('user_id', userId)
      .eq('status', 'pending')
      .gt('expires_at', new Date().toISOString())
      .order('created_at', { ascending: false })

    if (error) {
      return failServer(request, reply, error)
    }

    return await explainCards(request, db, userId, await refreshAnswers(request, db, userId, data || []))
  })

  // Get single approval request
  app.get('/:id', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })
    }

    const { id } = request.params as { id: string }

    const db = await getDb()
    const { data, error } = await db
      .from('approval_requests')
      .select('*')
      .eq('id', id)
      .eq('user_id', userId)
      .single()

    if (error) {
      return reply.status(404).send({ error: 'Approval request not found' })
    }

    // Hanya persetujuan yang masih bisa disetujui yang disegarkan; riwayat (approved, rejected, expired) dikembalikan apa adanya.
    if (data?.status === 'pending' && !(data.expires_at && Date.parse(String(data.expires_at)) <= Date.now())) {
      return await explainCard(request, db, userId, (await refreshAnswers(request, db, userId, [data]))[0])
    }
    return data
  })

  // Create approval request (called by automation service)
  app.post('/', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })
    }

    if (!request.body || typeof request.body !== 'object') {
      return reply.status(400).send({ error: 'ID lowongan wajib diisi', code: 'job_id_required' })
    }
    const {
      job_id,
      application_id,
      job_title,
      company,
      platform,
      answers,
    } = request.body as any
    const cleanJobId = typeof job_id === 'string' ? job_id.trim() : ''
    if (!cleanJobId) {
      return reply.status(400).send({ error: 'ID lowongan wajib diisi', code: 'job_id_required' })
    }

    const supabase = await getDb()

    // Prioritas tinggi Gelombang 5: periksa kepemilikan lowongan privat lewat service role
    // (404 untuk lowongan privat milik pengguna lain; tetap aman sebelum kolom visibility & created_by ada).
    const { data: jobRow, error: jobErr } = await selectJobWithVisibility(supabase, cleanJobId, 'id')
    if (jobErr) {
      return failServer(request, reply, jobErr)
    }
    if (!jobRow || !isJobAccessibleToUser(jobRow, userId)) {
      return reply.status(404).send({ error: 'Job not found' })
    }

    // F-21: bila klien mengirim application_id, pastikan baris ai_applications itu memang milik pengguna ini.
    let ownedApplicationId: string | null = null
    if (typeof application_id === 'string' && application_id.trim()) {
      const candidateAppId = application_id.trim()
      if (!isUuid(candidateAppId)) {
        return reply.status(400).send({ error: 'ID lamaran tidak valid', code: 'invalid_application_id' })
      }
      const { data: appRow, error: appErr } = await supabase
        .from('ai_applications')
        .select('id')
        .eq('id', candidateAppId)
        .eq('user_id', userId)
        .maybeSingle()
      if (appErr) return failServer(request, reply, appErr)
      if (!appRow) return reply.status(404).send({ error: 'Application not found' })
      ownedApplicationId = appRow.id
    }

    // E2E-05: idempotensi persetujuan tertunda di server per (user_id, job_id) agar tab ganda tidak membuat dua antrean.
    const { data: existingRow, error: existingErr } = await findPendingApproval(supabase, userId, cleanJobId)
    if (existingErr) {
      return failServer(request, reply, existingErr)
    }
    if (existingRow) {
      return await explainCard(request, supabase, userId, existingRow)
    }

    // resume_url kiriman klien diabaikan. CV diambil dari profil pengguna (bucket privat `resumes`).
    const resume_url = await resumeUrlForUser(supabase as any, userId)
    let cover_letter = (request.body as any)?.cover_letter as string | undefined

    // Surat tidak dikirim tetapi draf AI ada: pakai surat dari ai_applications milik pengguna ini.
    if (!(typeof cover_letter === 'string' && cover_letter.trim()) && ownedApplicationId) {
      cover_letter = (await coverLetterFromApplication(supabase, userId, ownedApplicationId)) ?? cover_letter
    }

    // Masa berlaku persetujuan: 24 jam (APPROVAL_TTL_MS). Satu jam terlalu pendek: pengguna sering baru membuka
    // halaman Persetujuan sesudahnya (uji Binance 23 November 2026, persetujuan kedaluwarsa sebelum diklik).
    const expiresAt = new Date(Date.now() + APPROVAL_TTL_MS).toISOString()

    // E2E-05: batas laju selalu diperiksa di server meski klien mengirim `answers` siap pakai, dan jawaban dari klien
    // selalu ditandai `needs_review: true` dengan keyakinan maksimal 0.5 agar skor keyakinan tidak bisa dipalsukan.
    try {
      await guard.checkActionRateLimit(userId, 'ai_approval_prepare', '/api/approvals')
    } catch (err: any) {
      if (err instanceof AiAccessError) {
        if (err.extra.retryAfterSec) reply.header('Retry-After', String(err.extra.retryAfterSec))
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })
      }
      return reply.status(503).send({ error: 'Batas laju AI gagal diperiksa' })
    }

    const clientAnswers = sanitizeClientAnswers(answers)
    const preparedAnswers =
      clientAnswers.length > 0
        ? clientAnswers.map((a) => ({
            ...a,
            confidence: Math.min(a.confidence, 0.5),
            needs_review: true,
            source: 'default' as const,
          }))
        : await prepareApprovalAnswers(supabase, {
            userId,
            email: (request as any).user?.email,
            jobId: cleanJobId,
            jobTitle: job_title,
            company,
          })

    // STATUS BL-017: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/experience-figure.test.ts) | E2E BELUM
    // Satu angka lama pengalaman: bila surat atau jawaban lain menyebut angka berbeda dari profil (kasus Artra: surat 16 bulan,
    // profil 3 tahun), kartunya ditandai `needs_review` dengan catatan sebelum pengguna menyetujui.
    const figureYears = experienceYearsFromAnswers(preparedAnswers) ?? (await loadDeclaredYears(supabase, userId))
    const storedAnswers = flagExperienceMismatch(preparedAnswers, { coverLetter: cover_letter, figureYears })

    // STATUS BL-018: SELESAI | unit+integrasi LOLOS | E2E LOLOS 2026-12-03 oleh Claude (Dealls PT Artra Intra Teknologi, persetujuan cac42502 terkirim, bukti vault 51) | BEKU: jangan ubah
    // Kolom apply_channel bernilai bawaan 'worker' di database, jadi persetujuan pending portal login (Dealls, JobStreet, ...)
    // tampak sebagai 'worker' padahal Setujui akan mengantrekannya ke ekstensi. Kanal diputuskan sejak dibuat, dengan fungsi
    // yang sama dengan Setujui. Kolomnya hanya ditulis bila bukan 'worker' (nilai bawaan) dan dilewati bila kolom belum ada.
    const createChannel = approvalChannelColumn(await decideApprovalDispatch(supabase, userId, cleanJobId))
    const insertApproval = async () => {
      const row = {
        user_id: userId,
        job_id: cleanJobId,
        application_id: ownedApplicationId,
        job_title,
        company,
        platform,
        cover_letter,
        answers: storedAnswers,
        resume_url,
        status: 'pending',
        expires_at: expiresAt,
      }
      const withChannel = createChannel === 'extension' ? { ...row, apply_channel: createChannel } : row
      let res = await supabase.from('approval_requests').insert(withChannel).select()
      if (
        res.error &&
        withChannel !== row &&
        (res.error.code === '42703' || res.error.code === 'PGRST204' || /apply_channel/i.test(String(res.error.message ?? '')))
      ) {
        res = await supabase.from('approval_requests').insert(row).select()
      }
      return res
    }

    let { data, error } = await insertApproval()

    if (error && isUniqueViolationError(error)) {
      // Tutup race (indeks unik approval_requests_one_pending_per_job): tab/permintaan paralel yang kena 23505
      // membaca ulang baris pending pemenang milik pengguna ini (selalu terkunci user_id) dan mengembalikannya
      // dengan 200, bukan 500.
      const raced = await findPendingApproval(supabase, userId, cleanJobId)
      if (!raced.error && raced.data) {
        return reply.status(200).send(await explainCard(request, supabase, userId, raced.data))
      }
      // Tidak ada pending aktif: slot indeks ditahan pending kedaluwarsa (status baru berubah saat disentuh).
      // Lepaskan lalu coba sisipkan sekali lagi. Kalah race lagi pada percobaan ini tetap membaca ulang pemenangnya.
      if (!raced.error) {
        const swept = await expireStalePending(supabase, userId, cleanJobId)
        if (!swept.error) {
          ;({ data, error } = await insertApproval())
          if (error && isUniqueViolationError(error)) {
            const again = await findPendingApproval(supabase, userId, cleanJobId)
            if (!again.error && again.data) {
              return reply.status(200).send(await explainCard(request, supabase, userId, again.data))
            }
          }
        }
      }
    }

    if (error) {
      return failServer(request, reply, error)
    }

    // TODO: Send Telegram notification if user has Telegram linked
    // await sendTelegramApprovalNotification(userId, data[0])

    return data?.[0] ? await explainCard(request, supabase, userId, data[0]) : data?.[0]
  })

  // E2E-04: sinkronkan sunting / tulis ulang surat lamaran dari AIApplyModal ke persetujuan yang masih tertunda.
  app.patch('/:id/cover-letter', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })
    }

    const { id } = request.params as { id: string }
    const rawLetter = (request.body as any)?.cover_letter
    const nextCoverLetter = typeof rawLetter === 'string' ? rawLetter.trim() : ''
    if (!nextCoverLetter) {
      return reply.status(400).send({ error: 'Surat lamaran tidak boleh kosong', code: 'invalid_cover_letter' })
    }
    if (nextCoverLetter.length > 25_000) {
      return reply.status(400).send({ error: 'Surat lamaran terlalu panjang (maksimal 25.000 karakter)', code: 'cover_letter_too_long' })
    }

    const db = await getDb()
    const { data: existing, error: fetchError } = await db
      .from('approval_requests')
      .select('id, status, expires_at, application_id, answers')
      .eq('id', id)
      .eq('user_id', userId)
      .maybeSingle()

    if (fetchError) {
      return failServer(request, reply, fetchError)
    }
    if (!existing) {
      return reply.status(404).send({ error: 'Approval request not found' })
    }
    if (existing.status !== 'pending') {
      return reply.status(409).send({ error: 'Approval request was already processed', code: 'already_processed' })
    }
    if (existing.expires_at && new Date(existing.expires_at) < new Date()) {
      return reply.status(410).send({ error: 'Approval request has expired', code: 'expired' })
    }

    // STATUS BL-017: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/experience-figure-regenerate.test.ts) | E2E BELUM
    // Surat disunting tangan: penanda angka pengalaman pada kartu dihitung ulang dari surat baru (catatan basi hilang,
    // atau catatan baru muncul) dan disimpan bersama suratnya. Gagal menghitung tidak boleh menggagalkan penyimpanan surat.
    const patch: Record<string, unknown> = { cover_letter: nextCoverLetter }
    try {
      const reflagged = await recomputeExperienceFlag(db, userId, existing.answers, nextCoverLetter)
      if (reflagged && JSON.stringify(reflagged) !== JSON.stringify(existing.answers)) patch.answers = reflagged
    } catch (e) {
      request.log?.warn?.({ err: e }, 'experience flag recompute failed; cover letter saved without it')
    }

    const { data: updated, error: updateError } = await db
      .from('approval_requests')
      .update(patch)
      .eq('id', id)
      .eq('user_id', userId)
      .eq('status', 'pending')
      .select('*')

    if (updateError) {
      return failServer(request, reply, updateError)
    }
    if (!updated || updated.length === 0) {
      return reply.status(409).send({ error: 'Approval request was already processed', code: 'already_processed' })
    }

    if (existing.application_id) {
      await db
        .from('ai_applications')
        .update({ cover_letter: nextCoverLetter })
        .eq('id', existing.application_id)
        .eq('user_id', userId)
    }

    return { success: true, approval: updated[0] }
  })

  // STATUS UAT-062: SELESAI | unit+integrasi LOLOS | E2E LOLOS 2026-12-04 oleh Claude (kartu persetujuan Manatal Team Online IT Tester (Yogyakarta), jawaban disunting lalu terkirim, persetujuan cd5d59ff, bukti vault 51) | BEKU: jangan ubah
  // Sunting satu jawaban formulir (kartu "Jawaban formulir") pada persetujuan yang masih pending. Hanya pemilik, hanya kartu
  // yang bukan hasil Pengaturan Otomasi/Profil. Kartu yang disunting menjadi source 'user' dan needs_review false; penyegaran
  // kartu saat dibaca tidak menimpanya, dan perencana ekstensi mengisikan teksnya ke kolom "mengapa tertarik" di formulir.
  app.patch('/:id/answers', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })
    }

    const { id } = request.params as { id: string }
    const edit = parseAnswerEdit(request.body)
    if ('error' in edit) {
      return reply.status(edit.status).send({ error: edit.error, code: edit.code })
    }

    const db = await getDb()
    const { data: existing, error: fetchError } = await db
      .from('approval_requests')
      .select('id, status, expires_at, cover_letter, answers')
      .eq('id', id)
      .eq('user_id', userId)
      .maybeSingle()

    if (fetchError) {
      return failServer(request, reply, fetchError)
    }
    if (!existing) {
      return reply.status(404).send({ error: 'Approval request not found' })
    }
    if (existing.status !== 'pending') {
      return reply.status(409).send({ error: 'Approval request was already processed', code: 'already_processed' })
    }
    if (existing.expires_at && new Date(existing.expires_at) < new Date()) {
      return reply.status(410).send({ error: 'Approval request has expired', code: 'expired' })
    }

    const applied = applyAnswerEdit(existing.answers, edit)
    if ('error' in applied) {
      return reply.status(applied.status).send({ error: applied.error, code: applied.code })
    }

    // Teks baru diperiksa lagi terhadap angka pengalaman di profil (BL-017): klaim yang masih menyimpang diberi catatan baru,
    // sama seperti yang akan dilakukan pembacaan berikutnya. Gagal menghitung tidak boleh menggagalkan penyimpanan jawaban.
    let nextAnswers = applied.answers
    try {
      const reflagged = await recomputeExperienceFlag(db, userId, applied.answers, typeof existing.cover_letter === 'string' ? existing.cover_letter : '')
      if (reflagged) nextAnswers = reflagged
    } catch (e) {
      request.log?.warn?.({ err: e }, 'experience flag recompute failed; answer saved without it')
    }

    const { data: updated, error: updateError } = await db
      .from('approval_requests')
      .update({ answers: nextAnswers })
      .eq('id', id)
      .eq('user_id', userId)
      .eq('status', 'pending')
      .select('*')

    if (updateError) {
      return failServer(request, reply, updateError)
    }
    if (!updated || updated.length === 0) {
      return reply.status(409).send({ error: 'Approval request was already processed', code: 'already_processed' })
    }

    return { success: true, approval: await explainCard(request, db, userId, updated[0]) }
  })

  // Approve application
  app.post('/:id/approve', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })
    }

    const { id } = request.params as { id: string }
    const db = await getDb()

    // Check if approval request exists and is still pending
    const { data: requestData, error: fetchError } = await db
      .from('approval_requests')
      .select('*')
      .eq('id', id)
      .eq('user_id', userId)
      .eq('status', 'pending')
      .single()

    if (fetchError || !requestData) {
      return reply.status(404).send({ error: 'Approval request not found or already processed' })
    }

    // Check if expired (F-20: kunci user_id + status='pending')
    if (new Date(requestData.expires_at) < new Date()) {
      await db
        .from('approval_requests')
        .update({ status: 'expired' })
        .eq('id', id)
        .eq('user_id', userId)
        .eq('status', 'pending')

      return reply.status(410).send({ error: 'Approval request has expired' })
    }

    // Worker `apply` membutuhkan job_id (baris jobs dengan external_url) untuk membuka formulir.
    if (!requestData.job_id) {
      return reply.status(422).send({ error: 'Approval request has no job_id; cannot queue submission' })
    }

    // Lapisan kedua kepemilikan lowongan privat: baris approval_requests bisa dimasukkan klien langsung lewat RLS
    // ("approval_requests insert pending"), tanpa melewati pemeriksaan di POST /api/approvals. Persetujuan untuk lowongan
    // privat milik orang lain tidak boleh disetujui, jadi tidak pernah masuk antrean worker atau ekstensi.
    let approvalJobTitle: string | null = typeof requestData.job_title === 'string' ? requestData.job_title : null
    let approvalCompany: string | null = typeof requestData.company === 'string' ? requestData.company : null
    {
      const { data: jobRow, error: jobErr } = await selectJobWithVisibility(db, String(requestData.job_id), 'id, title, company')
      if (jobErr) return failServer(request, reply, jobErr)
      if (jobRow && !isJobAccessibleToUser(jobRow, userId)) {
        return reply.status(404).send({ error: 'Job not found' })
      }
      if (typeof (jobRow as any)?.title === 'string' && (jobRow as any).title.trim()) approvalJobTitle = (jobRow as any).title
      if (typeof (jobRow as any)?.company === 'string' && (jobRow as any).company.trim()) approvalCompany = (jobRow as any).company
    }

    // Cover letter hasil edit pengguna di layar review = versi yang disetujui.
    const body = (request.body ?? {}) as { cover_letter?: unknown }
    const editedCoverLetter =
      typeof body.cover_letter === 'string' && body.cover_letter.trim() ? body.cover_letter : undefined

    // Tentukan kanal eksekusi dari metadata lowongan (E2E-01):
    // - `manual` (LinkedIn / manualOnly) & `email_direct`: persetujuan dicatat, TIDAK mengantrekan worker/ekstensi.
    // - `extension`: hanya untuk host portal login / ATS yang didukung ekstensi (bukan `email_direct`).
    // - `worker`: ATS publik atau cadangan bila klasifikasi tidak tersedia.
    // STATUS BL-018: SELESAI | unit+integrasi LOLOS | E2E LOLOS 2026-12-03 oleh Claude (Dealls PT Artra Intra Teknologi, persetujuan cac42502 terkirim, bukti vault 51) | BEKU: jangan ubah
    // Keputusannya satu fungsi (decideApprovalDispatch) yang juga dipakai saat persetujuan dibuat, jadi baris pending dan
    // baris approved selalu memakai aturan yang sama.
    const dispatchTarget: ApprovalDispatchTarget = await decideApprovalDispatch(db, userId, String(requestData.job_id))

    // STATUS UAT-065: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/duplicate-application-guard.test.ts) | E2E BELUM
    // Lamaran ganda: persetujuan yang masuk antrean worker atau ekstensi = izin kirim sungguhan. Hanya memblokir jika
    // pengguna sudah mengirim ke lowongan/posisi yang sama (posisi berbeda di perusahaan sama diperbolehkan).
    if (dispatchTarget === 'worker' || dispatchTarget === 'extension') {
      try {
        const duplicate = await findSubmittedDuplicate(db, userId, {
          jobId: String(requestData.job_id),
          company: approvalCompany,
          jobTitle: approvalJobTitle,
          excludeApplicationId: requestData.application_id ?? null,
        })
        if (duplicate) {
          return reply
            .status(409)
            .send({ error: duplicateApplicationMessage(duplicate, requestData.company), code: ALREADY_APPLIED_CODE })
        }
      } catch (err) {
        if (err instanceof DuplicateCheckError) return failServer(request, reply, err, 'duplicate_check_failed')
        throw err
      }
    }

    // Update status to approved. Guarded on status 'pending' so a double click (or two tabs) approves,
    // and queues, exactly once. Kolom apply_channel opsional sampai migrasi DRAFT diterapkan dan dibatasi
    // CHECK (apply_channel IN ('worker', 'extension')), jadi hanya ditulis untuk kedua nilai itu.
    // CV pada baris persetujuan dibekukan saat draf diajukan. Bila pengguna mengganti atau menghapus CV di Profil
    // sejak itu, URL lama sudah mati: segarkan dari CV profil saat ini supaya email, worker, dan ekstensi memakai CV yang sama.
    let resumePatch: { resume_url: string | null } | Record<string, never> = {}
    try {
      const cv = await currentResumeUrlForApproval(db as any, userId, requestData.resume_url)
      if (cv.changed) resumePatch = { resume_url: cv.url }
    } catch {
      resumePatch = {}
    }
    const baseApprovalPatch: Record<string, any> = {
      status: 'approved',
      reviewed_at: new Date().toISOString(),
      ...(editedCoverLetter ? { cover_letter: editedCoverLetter } : {}),
      ...resumePatch,
    }
    // email_direct dan manual tidak diantre dan tidak menulis kanal; satu-satunya pengecualian: baris yang dibuat sebagai
    // 'extension' tetapi kini bukan portal ekstensi lagi dikembalikan ke nilai bawaan 'worker' supaya tidak menyesatkan.
    const approvedChannel = approvalChannelColumn(dispatchTarget) ?? (requestData.apply_channel === 'extension' ? 'worker' : null)
    const channelPatch = approvedChannel ? { ...baseApprovalPatch, apply_channel: approvedChannel } : baseApprovalPatch
    let approveRes = await db
      .from('approval_requests')
      .update(channelPatch)
      .eq('id', id)
      .eq('user_id', userId)
      .eq('status', 'pending')
      .select('id')

    if (
      approveRes.error &&
      (approveRes.error.code === '42703' ||
        approveRes.error.code === 'PGRST204' ||
        /apply_channel/i.test(String(approveRes.error.message ?? '')))
    ) {
      approveRes = await db
        .from('approval_requests')
        .update(baseApprovalPatch)
        .eq('id', id)
        .eq('user_id', userId)
        .eq('status', 'pending')
        .select('id')
    }

    const { data: updated, error } = approveRes

    if (error) {
      return failServer(request, reply, error)
    }
    if (!updated || updated.length === 0) {
      return reply.status(409).send({ error: 'Approval request was already processed' })
    }

    if (editedCoverLetter && requestData.application_id) {
      await db
        .from('ai_applications')
        .update({ cover_letter: editedCoverLetter })
        .eq('id', requestData.application_id)
        .eq('user_id', userId)
    }

    // Lowongan email langsung dan LinkedIn (manualOnly) tidak boleh masuk antrean worker atau ekstensi.
    if (dispatchTarget === 'email_direct') {
      return {
        success: true,
        message: 'Application approved; send via Email Apply panel',
        queue_job_id: null,
        apply_channel: 'email_direct',
        queued: false,
      }
    }
    if (dispatchTarget === 'manual') {
      return {
        success: true,
        message: 'Application approved; manual submission required for this portal',
        queue_job_id: null,
        apply_channel: 'manual',
        queued: false,
        manual_only: true,
      }
    }

    // Persetujuan pengguna = izin kirim untuk lamaran ini (HITL). Worker tetap memerlukan
    // ALLOW_REAL_SUBMIT=true sebelum benar-benar menekan tombol kirim; ekstensi menunggu klik Kirim Sekarang.
    try {
      const qs = getQueue()
      const queued =
        dispatchTarget === 'extension'
          ? await qs.addApprovedExtensionApplyJob(userId, id)
          : await qs.addApprovedApplyJob(userId, id)
      return {
        success: true,
        message: 'Application approved and queued for submission',
        queue_job_id: queued.id,
        apply_channel: dispatchTarget,
      }
    } catch (err: any) {
      // Jangan biarkan status "approved" tanpa pekerjaan di antrean (kecuali konflik kanal/klaim lain yang memang sudah ada).
      if (err instanceof ApprovalChannelConflictError) {
        return reply.status(409).send({ error: err.message, code: err.code })
      }
      const limitReached = err instanceof PlatformLimitReachedError
      await db
        .from('approval_requests')
        .update({ status: 'pending', reviewed_at: null })
        .eq('id', id)
        .eq('user_id', userId)
        .eq('status', 'approved')
      if (limitReached) {
        if (err.resetAt) reply.header('Retry-After', String(Math.max(1, Math.ceil((err.resetAt.getTime() - Date.now()) / 1000))))
        return reply.status(429).send({ error: err.message, code: err.code })
      }
      request.log.error({ err: String(err?.message ?? err) }, 'approval queueing failed, approval reverted to pending')
      return reply.status(500).send({ error: 'Failed to queue submission (approval reverted to pending)', code: 'queue_failed' })
    }
  })

  // Run an approved application again, e.g. after the user answered the questions the worker could not.
  // Queues the same approved apply job; the worker only sends if no earlier run of this approval was sent.
  // Same protection as /approve: the auth preHandler of the /api scope plus the user_id filter on every read.
  // On top of that, rerun-guard.ts refuses a rerun while a job is active and caps the runs per approval.
  app.post('/:id/rerun', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })
    }

    const { id } = request.params as { id: string }
    const result = await rerunApproval(await getDb(), getQueue(), userId, id)
    return reply.status(result.status).send(result.body)
  })

  // Izin memakai ekstensi untuk persetujuan yang sudah disetujui: antre `extension_apply` (payload sama dengan
  // /approve) dan, bila `always: true`, simpan `extension_auto_use` supaya persetujuan berikutnya langsung diantrekan.
  // Juga dipakai saat worker berhenti karena butuh login (`auth_required` / `external_redirect`) dan lamaran
  // belum terkirim. Syarat: milik pengguna, status approved, belum kedaluwarsa, belum terkirim, tidak ada
  // tugas apply/extension_apply yang aktif (409). Logika di services/extension-consent.ts.
  app.post('/:id/extension-consent', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })
    }

    const { id } = request.params as { id: string }
    const body = (request.body ?? {}) as { always?: unknown }
    // STATUS BL-001: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/stale-queue-jobs.test.ts) | E2E BELUM
    // Tugas mati tidak boleh menahan "Lanjutkan di ekstensi" (aturan: services/stale-queue-jobs.ts).
    await retireStaleApprovalJobsSafe(await getDb(), userId, id)
    const result = await grantExtensionConsent(await getDb(), getQueue(), userId, id, { always: body.always === true })
    return reply.status(result.status).send(result.body)
  })

  // The user sent the application themselves on the job site (the agent stopped before Submit, for example
  // because the site is not on the auto-send allowlist). Records a 'success' log row marked manual, which also
  // uses the approval up for the worker, and moves the application to 'submitted'. Nothing is sent anywhere.
  // Expiry is not checked: consent for the agent no longer matters. Rules: manual-submit-guard.ts.
  app.post('/:id/mark-sent', { onResponse: runAfterReplyTasks }, async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })
    }

    const { id } = request.params as { id: string }
    const supabase = await getDb()
    // STATUS BL-001: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/stale-queue-jobs.test.ts) | E2E BELUM
    // Tugas mati tidak boleh menahan "Sudah terkirim" (aturan: services/stale-queue-jobs.ts).
    await retireStaleApprovalJobsSafe(supabase, userId, id)
    // Notifikasi jalan sesudah balasan terkirim (hook onResponse), tidak menahan jawaban ke pengguna.
    const afterReply = afterReplyFor(request)
    const result = await markApprovalSent(supabase as any, userId, id, new Date(), async (applicationId) => {
      afterReply(() => notifyApplicationStatus(supabase as any, notificationsService, { userId, applicationId }))
    })
    return reply.status(result.status).send(result.body)
  })

  // "Belum terkirim, ulangi": pengguna sudah memeriksa email atau portal dan lamaran ternyata belum terkirim. Membuat
  // persetujuan baru (pending, 24 jam) untuk lowongan yang sama dan menutup yang lama ke Riwayat. Tidak ada yang
  // dikirim; agen baru jalan sesudah pengguna menyetujui yang baru. Hanya pemilik. Aturan: manual-submit-guard.ts.
  app.post('/:id/not-sent', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })
    }

    const { id } = request.params as { id: string }
    // STATUS BL-001: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/stale-queue-jobs.test.ts) | E2E BELUM
    // Tugas mati tidak boleh menahan "Belum terkirim, ulangi" (aturan: services/stale-queue-jobs.ts).
    await retireStaleApprovalJobsSafe((await getDb()) as any, userId, id)
    const result = await reportNotSent((await getDb()) as any, userId, id)
    return reply.status(result.status).send(result.body)
  })

  // "Tutup": pengguna menutup persetujuan yang hasil kirimnya tidak pasti. Pindah ke Riwayat dengan status Ditutup.
  // Tidak ada yang dikirim dan kartu lamaran tidak diubah. Hanya pemilik. Aturan: manual-submit-guard.ts.
  app.post('/:id/close', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })
    }

    const { id } = request.params as { id: string }
    // STATUS BL-001: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/stale-queue-jobs.test.ts) | E2E BELUM
    // Tugas mati tidak boleh menahan "Tutup" (aturan: services/stale-queue-jobs.ts).
    await retireStaleApprovalJobsSafe((await getDb()) as any, userId, id)
    const result = await closeApproval((await getDb()) as any, userId, id)
    return reply.status(result.status).send(result.body)
  })

  // Reject application
  app.post('/:id/reject', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })
    }

    const { id } = request.params as { id: string }
    const { reason } = request.body as { reason?: string }
    const db = await getDb()

    const { data: requestData, error: fetchError } = await db
      .from('approval_requests')
      .select('*')
      .eq('id', id)
      .eq('user_id', userId)
      .eq('status', 'pending')
      .single()

    if (fetchError || !requestData) {
      return reply.status(404).send({ error: 'Approval request not found or already processed' })
    }

    const { data, error } = await db
      .from('approval_requests')
      .update({
        status: 'rejected',
        reviewed_at: new Date().toISOString(),
        rejection_reason: reason || 'No reason provided',
      })
      .eq('id', id)
      .eq('user_id', userId)
      .eq('status', 'pending')
      .select()

    if (error) {
      return failServer(request, reply, error)
    }
    if (Array.isArray(data) && data.length === 0) {
      return reply.status(409).send({ error: 'Approval request already processed', code: 'already_processed' })
    }

    // Log rejection for preference learning
    await db.from('application_logs').insert({
      user_id: userId,
      action: 'reject',
      platform: requestData.platform,
      job_id: requestData.job_id,
      job_title: requestData.job_title,
      company: requestData.company,
      status: 'rejected',
      details: { reason: reason || 'No reason provided' },
    })

    return { success: true, message: 'Application rejected' }
  })

  // Regenerate the cover letter of a pending approval request through the AI pipeline.
  // Nothing is sent; the user still has to approve the version on screen.
  app.post('/:id/regenerate', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })
    }

    const { id } = request.params as { id: string }
    const { instructions } = (request.body ?? {}) as { instructions?: unknown }

    try {
      await guard.checkActionRateLimit(userId, 'ai_regenerate', '/api/approvals/:id/regenerate')
      // STATUS BL-017: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/experience-figure-regenerate.test.ts) | E2E BELUM
      const { coverLetter, model, warnings, answers } = await regenerateApprovalCoverLetter(await getDb(), aiPipelineService, {
        userId,
        approvalId: id,
        instructions,
      })
      // warnings: numbers added by the rewrite that the original letter did not have, and an experience figure that
      // still differs from the profile (shown on the approval screen). answers: the stored cards with the experience
      // note recomputed from the new letter (BL-017), so the screen can drop a stale note without a reload.
      return { success: true, cover_letter: coverLetter, model, warnings, answers }
    } catch (error: any) {
      if (error instanceof AiAccessError) {
        if (error.extra.retryAfterSec) reply.header('Retry-After', String(error.extra.retryAfterSec))
        return reply.status(error.statusCode).send({ error: error.message, code: error.code })
      }
      // 404 unknown request, 410 expired, 502 AI gave nothing: the messages of these errors are fixed texts.
      // Anything else is a server fault and gets a generic answer (details only in the server log).
      const status = typeof error?.statusCode === 'number' ? error.statusCode : 500
      if (status >= 500 && status !== 502) return failServer(request, reply, error, 'regenerate_failed')
      return reply.status(status).send({ error: error?.message ?? 'Regenerate failed' })
    }
  })

  // Status klaim pengiriman untuk daftar persetujuan (menampilkan status "terkunci" bila worker/ekstensi crash sesudah klaim).
  app.post('/claim-statuses', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })
    const rawIds = (request.body as any)?.approval_ids
    try {
      const claims = await getClaimStatuses(await getDb(), userId, rawIds)
      return { claims }
    } catch (error: any) {
      if (error instanceof ClaimRecoveryError) {
        return reply.status(error.statusCode).send({ error: error.message, code: error.code })
      }
      return failServer(request, reply, error, 'claims_lookup_failed')
    }
  })

  // Pemulihan aman untuk klaim macet tanpa menghapus klaim lama (mark_sent atau create_fresh_approval).
  app.post('/:id/resolve-claim', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })
    const { id } = request.params as { id: string }
    const resolution = (request.body as any)?.resolution as ClaimResolution
    try {
      return await resolveLockedClaim(await getDb(), userId, id, resolution)
    } catch (error: any) {
      if (error instanceof ClaimRecoveryError) {
        return reply.status(error.statusCode).send({ error: error.message, code: error.code })
      }
      return failServer(request, reply, error, 'claim_resolve_failed')
    }
  })

  // Get approval history
  app.get('/history', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })
    }

    const rawQuery = (request.query ?? {}) as { limit?: unknown; offset?: unknown }
    const parsedLimit = Number(rawQuery.limit)
    const parsedOffset = Number(rawQuery.offset)
    const safeLimit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(100, Math.floor(parsedLimit)) : 50
    const safeOffset = Number.isFinite(parsedOffset) && parsedOffset >= 0 ? Math.floor(parsedOffset) : 0

    const db = await getDb()
    const { data, error } = await db
      .from('approval_requests')
      .select('*')
      .eq('user_id', userId)
      .neq('status', 'pending')
      // Postgres menaruh NULL paling atas pada DESC. Persetujuan kedaluwarsa tidak punya reviewed_at, jadi tanpa
      // nullsFirst:false 50 baris kedaluwarsa menutup semua persetujuan baru dari halaman pertama (E2E-02).
      .order('reviewed_at', { ascending: false, nullsFirst: false })
      .order('created_at', { ascending: false })
      .range(safeOffset, safeOffset + safeLimit - 1)

    if (error) {
      return failServer(request, reply, error)
    }

    return data || []
  })
}
