import { FastifyInstance, FastifyPluginOptions } from 'fastify'
import type { SupabaseClient } from '@supabase/supabase-js'
import { enrichJob } from '../../services/job-detail.service.js'
import { resolveApplyChannel } from '../../services/apply-channel.js'
import { salaryBenchmark } from '../../services/salary-benchmark.service.js'
import { backfillState, isBackfillAdmin, runBackfill, selectBackfillTargets } from '../../services/job-backfill.service.js'
import {
  MAX_OFF_PORTAL_QR_URLS,
  MAX_OFF_PORTAL_TEXT_CHARS,
  parseOffPortalPostingWithAi,
  type OffPortalSourceType,
} from '../../services/off-portal-ingest.service.js'
import { createOffPortalAiExtractor, type OffPortalAiExtractor } from '../../services/off-portal-ai.service.js'
import { createJobPageFetcher, type JobPageFetcher } from '../../services/off-portal-page-fetch.js'
import {
  decodePosterImageBase64,
  ocrPosterImage,
  type PosterImageMime,
  type PosterOcrOptions,
  type PosterOcrResult,
} from '../../services/poster-ocr.service.js'
import { decodeQrUrlsFromImage, type QrDecodeOptions, type QrDecodeResult } from '../../services/qr-decoder.service.js'
import { savePrivateOffPortalJobs } from '../../services/off-portal-save.service.js'
import { AiAccessError, aiGuardService, type AiGuardService, type AiLimits } from '../../services/ai-guard.service.js'
import { AppliedStatusError, MAX_APPLIED_STATUS_IDS, appliedStatusForJobs, cleanJobIds } from '../../services/applied-status.js'
import { DuplicateCheckError } from '../../services/duplicate-application-guard.js'

/** Batas POST /:id/enrich per pengguna: tiap permintaan bisa memicu satu fetch ke situs lowongan. */
export const ENRICH_LIMIT_PER_MINUTE = 30
export const ENRICH_WINDOW_MS = 60_000
/** Batas body untuk POST /off-portal/parse (cukup untuk gambar poster 5 MB dalam base64 + caption). */
export const OFF_PORTAL_PARSE_BODY_LIMIT = 8 * 1024 * 1024
/**
 * Unggahan gambar poster memicu OCR Gemini (berbayar) dan dekode QR (CPU). Batasnya lewat ai-guard, dengan action
 * sendiri supaya tidak berbagi hitungan dengan 'ai_request'; tidak memeriksa atau memakai kuota draf bulanan.
 */
export const OFF_PORTAL_IMAGE_ACTION = 'off_portal_ocr'
export const OFF_PORTAL_IMAGE_LIMITS: AiLimits = { perMinute: 3, perHour: 20 }
/** Batas POST /applied-status per pengguna: satu panggilan per daftar yang dimuat, sekitar 8 kueri database. */
export const APPLIED_STATUS_LIMIT_PER_MINUTE = 60

export interface JobRouteOptions extends FastifyPluginOptions {
  /** Hanya tes yang mengisinya. Produksi memakai klien service-role dari api/index.ts (dimuat saat dipakai). */
  db?: SupabaseClient
  /** Hanya tes yang mengisinya (tanpa jaringan). */
  fetchImpl?: typeof fetch
  /** Jam tiruan untuk tes (ms). */
  now?: () => number
  /** Hanya tes yang mengisinya untuk OCR poster tanpa panggilan Gemini live. */
  posterOcr?: (buffer: Buffer, mimeType: PosterImageMime, opts?: PosterOcrOptions) => Promise<PosterOcrResult>
  /** Hanya tes yang mengisinya untuk dekode QR kustom. */
  qrDecoder?: (buffer: Buffer, mimeType: PosterImageMime, opts?: QrDecodeOptions) => Promise<QrDecodeResult>
  /** Hanya tes yang mengisinya. Produksi memakai aiGuardService (dimuat klien Supabase saat dipakai). */
  guard?: Pick<AiGuardService, 'checkActionRateLimit'>
  /**
   * Cadangan AI parser off-portal. Kosong: pemanggil produksi (batas laju ai-guard + rantai model yang sama dengan fitur lain;
   * dilewati bila kunci model atau klien database tidak terpasang). null: AI dimatikan. Hanya tes yang mengisinya (tanpa jaringan).
   */
  offPortalAi?: OffPortalAiExtractor | null
  /**
   * Pembaca metadata halaman lowongan (UAT-015 a). Kosong: aktif di produksi (tanpa `db` suntikan) dan nonaktif di tes
   * supaya tes lama tidak membuka jaringan. null: dimatikan. Hanya tes yang mengisinya (tanpa jaringan).
   */
  offPortalPageFetch?: JobPageFetcher | null
}

/** id lowongan: huruf, angka, '-' dan '_' saja. Selain itu pasti bukan lowongan (404), tanpa menyentuh DB. */
const validId = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id)

export async function jobRoutes(app: FastifyInstance, opts: JobRouteOptions) {
  const now = opts.now ?? Date.now
  const guard = opts.guard ?? aiGuardService
  const offPortalAi = opts.offPortalAi === undefined ? createOffPortalAiExtractor({ guard }) : opts.offPortalAi
  // STATUS UAT-015: DIPERBAIKI 2026-12-05 | unit+integrasi LOLOS (tests/off-portal-page-fetch.test.ts, tests/jobs-route.test.ts) | E2E BELUM
  const offPortalPageFetch =
    opts.offPortalPageFetch === undefined ? (opts.db ? null : createJobPageFetcher()) : opts.offPortalPageFetch
  // Dimuat di dalam handler, bukan di atas, supaya meng-import file ini (di tes) tidak menyalakan server.
  const getDb = async (): Promise<SupabaseClient> => opts.db ?? ((await import('../index.js')).supabase as SupabaseClient)

  // Jendela geser per pengguna, di memori (satu proses). Cukup untuk menahan klik beruntun atau skrip.
  const hits = new Map<string, number[]>()
  const retryAfterSeconds = (userId: string): number => {
    const t = now()
    const recent = (hits.get(userId) ?? []).filter((x) => t - x < ENRICH_WINDOW_MS)
    if (recent.length >= ENRICH_LIMIT_PER_MINUTE) {
      hits.set(userId, recent)
      return Math.max(1, Math.ceil((ENRICH_WINDOW_MS - (t - recent[0])) / 1000))
    }
    recent.push(t)
    hits.set(userId, recent)
    return 0
  }

  // Jendela geser terpisah untuk penanda sudah dilamar: tidak berbagi hitungan dengan /enrich.
  const appliedHits = new Map<string, number[]>()
  const appliedRetryAfterSeconds = (userId: string): number => {
    const t = now()
    const recent = (appliedHits.get(userId) ?? []).filter((x) => t - x < ENRICH_WINDOW_MS)
    if (recent.length >= APPLIED_STATUS_LIMIT_PER_MINUTE) {
      appliedHits.set(userId, recent)
      return Math.max(1, Math.ceil((ENRICH_WINDOW_MS - (t - recent[0])) / 1000))
    }
    recent.push(t)
    appliedHits.set(userId, recent)
    return 0
  }

  // STATUS UAT-023: SELESAI | unit+integrasi LOLOS (tests/applied-status.test.ts, tests/integration/applied-status.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs: Dexa Group dan Metrodata bertanda sudah dilamar, 7 kartu Dexa lain bertanda perusahaan sama, bukti vault 51) | BEKU: jangan ubah
  // Penanda "sudah dilamar" untuk banyak lowongan sekaligus (kartu /jobs). Aturannya dibaca dari penjaga lamaran ganda
  // (services/applied-status.ts memakai fungsi yang sama dengan 409 already_applied), bukan aturan baru.
  // 200 { statuses: { [job_id]: JobAppliedStatus } } hanya berisi lowongan yang punya penanda.
  app.post('/applied-status', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })

    const wait = appliedRetryAfterSeconds(userId)
    if (wait > 0) {
      return reply.status(429).header('Retry-After', String(wait)).send({ error: 'Too many requests', retry_after_seconds: wait })
    }

    const raw = (request.body as { job_ids?: unknown } | null)?.job_ids
    if (!Array.isArray(raw)) {
      return reply.status(400).send({ error: 'job_ids harus berupa daftar id lowongan.', code: 'invalid_job_ids' })
    }
    if (raw.length > MAX_APPLIED_STATUS_IDS) {
      return reply.status(400).send({ error: `Paling banyak ${MAX_APPLIED_STATUS_IDS} lowongan per permintaan.`, code: 'too_many_job_ids' })
    }

    try {
      const statuses = await appliedStatusForJobs(await getDb(), userId, cleanJobIds(raw), now())
      return { statuses }
    } catch (error: any) {
      if (error instanceof AppliedStatusError || error instanceof DuplicateCheckError) {
        request.log.error({ err: error.message }, '[applied-status] gagal membaca data lamaran')
        return reply.status(500).send({ error: 'Penanda sudah dilamar belum bisa dimuat.', code: 'applied_status_failed' })
      }
      request.log.error({ err: String(error?.message ?? error) }, '[applied-status] galat tak terduga')
      return reply.status(500).send({ error: 'Penanda sudah dilamar belum bisa dimuat.', code: 'applied_status_failed' })
    }
  })

  // Lengkapi lowongan dari halaman aslinya (deskripsi, syarat, gaji). Hanya JobStreet dan Dealls.
  // 200 { job, enriched, reason }: `enriched` false bukan galat (mis. sudah lengkap, situs tidak didukung).
  app.post('/:id/enrich', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })
    const { id } = request.params as { id: string }
    if (!validId(id)) return reply.status(404).send({ error: 'Job not found' })

    const wait = retryAfterSeconds(userId)
    if (wait > 0) {
      return reply.status(429).header('Retry-After', String(wait)).send({ error: 'Too many requests', retry_after_seconds: wait })
    }

    try {
      const result = await enrichJob(await getDb(), id, { fetchImpl: opts.fetchImpl, userId })
      if (result.status === 'not_found') return reply.status(404).send({ error: 'Job not found' })
      if (result.status === 'error') return reply.status(500).send({ error: result.reason })
      return { job: result.job, enriched: result.enriched, reason: result.reason }
    } catch (error: any) {
      return reply.status(500).send({ error: error?.message ?? 'Failed to enrich job' })
    }
  })

  // Backfill detail lowongan lama. Hanya id di env BACKFILL_ADMIN_IDS (403 untuk pengguna lain). Berjalan di latar,
  // satu per satu dengan jeda; 202 { started, total }, 409 bila backfill lain masih berjalan.
  app.post('/backfill', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })
    if (!isBackfillAdmin(userId)) return reply.status(403).send({ error: 'Forbidden' })
    if (backfillState().running) return reply.status(409).send({ error: 'Backfill sedang berjalan', state: backfillState() })
    const limit = Number((request.body as any)?.limit ?? 500)
    try {
      const db = await getDb()
      const ids = await selectBackfillTargets(db, Number.isFinite(limit) ? limit : 500)
      void runBackfill(db, ids, { startedBy: userId }).catch((e) => request.log.error(e, '[backfill] berhenti'))
      return reply.status(202).send({ started: true, total: ids.length })
    } catch (error: any) {
      return reply.status(500).send({ error: error?.message ?? 'Failed to start backfill' })
    }
  })

  app.get('/backfill/status', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })
    if (!isBackfillAdmin(userId)) return reply.status(403).send({ error: 'Forbidden' })
    return backfillState()
  })

  // Pembanding gaji: persentil gaji (IDR per bulan) lowongan aktif lain dengan judul mirip.
  app.get('/:id/salary-benchmark', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })
    const { id } = request.params as { id: string }
    if (!validId(id)) return reply.status(404).send({ error: 'Job not found' })

    try {
      const result = await salaryBenchmark(await getDb(), id, { userId })
      if (!result) return reply.status(404).send({ error: 'Job not found' })
      return result
    } catch (error: any) {
      return reply.status(500).send({ error: error?.message ?? 'Failed to compute salary benchmark' })
    }
  })

  // Pratinjau parsing lowongan off-portal (link/caption/poster gambar/QR) secara stateless (tanpa menulis ke DB).
  app.post('/off-portal/parse', { bodyLimit: OFF_PORTAL_PARSE_BODY_LIMIT }, async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })

    const wait = retryAfterSeconds(userId)
    if (wait > 0) {
      return reply.status(429).header('Retry-After', String(wait)).send({ error: 'Too many requests', retry_after_seconds: wait })
    }

    const body = (request.body ?? {}) as Record<string, unknown>
    const rawText = typeof body.rawText === 'string' ? body.rawText : ''
    const sourceUrl = typeof body.sourceUrl === 'string' ? body.sourceUrl : undefined
    const clientQrUrls = Array.isArray(body.qrUrls)
      ? body.qrUrls.filter((u): u is string => typeof u === 'string').slice(0, MAX_OFF_PORTAL_QR_URLS)
      : []
    const hasImage = typeof body.imageBase64 === 'string' && body.imageBase64.trim().length > 0

    if (!rawText.trim() && !sourceUrl?.trim() && clientQrUrls.length === 0 && !hasImage) {
      return reply.status(400).send({
        error: 'Isi teks caption, tautan lowongan, atau unggah gambar poster terlebih dahulu.',
        code: 'empty_off_portal_input',
      })
    }
    if (rawText.length > MAX_OFF_PORTAL_TEXT_CHARS) {
      return reply.status(400).send({ error: `rawText maksimal ${MAX_OFF_PORTAL_TEXT_CHARS} karakter.`, code: 'off_portal_text_too_long' })
    }

    const warnings: string[] = []
    let ocrMeta: { ran: boolean; status: PosterOcrResult['status'] | 'skipped'; textLength: number; truncated: boolean } = {
      ran: false,
      status: 'skipped',
      textLength: 0,
      truncated: false,
    }
    let qrMeta: { decodedUrls: string[]; method: QrDecodeResult['method'] } = {
      decodedUrls: [],
      method: 'none',
    }
    let combinedText = rawText
    const mergedQrUrls = [...clientQrUrls]
    const extraRejectedUrls: string[] = []

    if (hasImage) {
      const decoded = decodePosterImageBase64(body.imageBase64)
      if ('error' in decoded) {
        return reply.status(decoded.statusCode).send({ error: decoded.error, code: decoded.code })
      }
      // Gambar yang sah sudah lolos pemeriksaan murah di atas; sekarang batas laju ai-guard sebelum OCR/QR dijalankan.
      try {
        await guard.checkActionRateLimit(
          userId,
          OFF_PORTAL_IMAGE_ACTION,
          '/api/jobs/off-portal/parse',
          OFF_PORTAL_IMAGE_LIMITS,
          'Terlalu banyak unggahan poster',
        )
      } catch (error: any) {
        if (error instanceof AiAccessError) {
          if (error.extra.retryAfterSec) reply.header('Retry-After', String(error.extra.retryAfterSec))
          return reply.status(error.statusCode).send({
            error: error.message,
            code: error.code,
            ...(error.extra.retryAfterSec ? { retry_after_seconds: error.extra.retryAfterSec } : {}),
          })
        }
        request.log.error({ err: String(error?.message ?? error) }, '[off-portal/parse] pemeriksaan batas unggahan poster gagal')
        return reply.status(503).send({ error: 'Batas unggahan poster tidak dapat diperiksa sekarang. Coba lagi nanti.', code: 'rate_limit_check_failed' })
      }
      const runOcr = opts.posterOcr ?? ocrPosterImage
      const runQr = opts.qrDecoder ?? decodeQrUrlsFromImage
      const noQr: QrDecodeResult = { rawTexts: [], urls: [], rejectedUrls: [], method: 'none' }
      const [ocrRes, qrRes] = await Promise.all([
        runOcr(decoded.buffer, decoded.mimeType, { fetchImpl: opts.fetchImpl }),
        // Dekoder QR tidak boleh menjatuhkan permintaan (gambar buatan): gagal berarti tidak ada QR.
        Promise.resolve()
          .then(() => runQr(decoded.buffer, decoded.mimeType))
          .catch((err) => {
            request.log.warn({ err: String(err?.message ?? err) }, '[off-portal/parse] dekode QR gagal')
            return noQr
          }),
      ])

      ocrMeta = {
        ran: true,
        status: ocrRes.status,
        textLength: ocrRes.text.length,
        truncated: ocrRes.truncated,
      }
      qrMeta = {
        decodedUrls: qrRes.urls,
        method: qrRes.method,
      }
      if (ocrRes.truncated) {
        warnings.push('Teks poster cukup panjang sehingga hasil OCR mungkin terpotong; periksa kembali sebelum menyimpan.')
      }
      if (ocrRes.status === 'unavailable') {
        warnings.push('OCR teks poster belum aktif di server (GEMINI_API_KEY belum terpasang). Tautan QR tetap dibaca, atau tempel teks caption secara manual.')
      } else if (ocrRes.status === 'failed') {
        warnings.push('Pembacaan teks poster (OCR) sedang bermasalah. Periksa hasil QR atau tempel teks caption secara manual.')
      }
      if (ocrRes.text) {
        combinedText = combinedText.trim() ? `${combinedText.trim()}\n\n${ocrRes.text}` : ocrRes.text
      }
      for (const u of qrRes.urls) mergedQrUrls.push(u)
      for (const r of qrRes.rejectedUrls) extraRejectedUrls.push(r)
    }

    const sourceType: OffPortalSourceType =
      body.sourceType === 'off_portal_poster' || body.sourceType === 'off_portal_caption' || body.sourceType === 'off_portal_link'
        ? body.sourceType
        : hasImage
          ? 'off_portal_poster'
          : rawText.trim()
            ? 'off_portal_caption'
            : 'off_portal_link'

    // Bila hanya gambar yang diunggah tetapi baik OCR maupun QR tidak menemukan isi apa pun, kembalikan pratinjau kosong + peringatan jelas.
    if (!combinedText.trim() && !sourceUrl?.trim() && mergedQrUrls.length === 0) {
      if (warnings.length === 0) {
        warnings.push('Tidak ada teks atau kode QR yang terbaca dari gambar poster. Coba unggah gambar lebih jelas atau tempel teks caption.')
      }
      return {
        sourceGroupId: '',
        sourceType,
        acceptedUrls: [],
        rejectedUrls: [...new Set(extraRejectedUrls)],
        jobs: [],
        socialPosts: [],
        needsCaption: false,
        ocr: ocrMeta,
        qr: qrMeta,
        warnings,
      }
    }

    const parsed = await parseOffPortalPostingWithAi(
      {
        rawText: combinedText,
        sourceUrl,
        sourceType,
        qrUrls: mergedQrUrls,
        companyHint: typeof body.companyHint === 'string' ? body.companyHint : undefined,
        locationHint: typeof body.locationHint === 'string' ? body.locationHint : undefined,
      },
      new Date(now()),
      { extract: offPortalAi, pageFetch: offPortalPageFetch, userId, log: (line) => request.log.warn(line) },
    )

    return {
      ...parsed,
      rejectedUrls: [...new Set([...parsed.rejectedUrls, ...extraRejectedUrls])],
      ocr: ocrMeta,
      qr: qrMeta,
      warnings: [...warnings, ...parsed.warnings],
    }
  })

  // Simpan 1..N kandidat lowongan off-portal sebagai lowongan privat milik pengguna (hanya bila migrasi privat sudah ada).
  app.post('/off-portal/save', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })

    const wait = retryAfterSeconds(userId)
    if (wait > 0) {
      return reply.status(429).header('Retry-After', String(wait)).send({ error: 'Too many requests', retry_after_seconds: wait })
    }

    const body = (request.body ?? {}) as Record<string, unknown>
    try {
      const result = await savePrivateOffPortalJobs(await getDb(), userId, body.jobs, new Date(now()))
      if (!result.saved && !result.migrationRequired) {
        const status = result.code === 'private_jobs_limit_reached' ? 409 : 400
        return reply.status(status).send({ error: result.message, code: result.code ?? 'invalid_items' })
      }
      return result
    } catch (error: any) {
      request.log.error({ err: String(error?.message ?? error) }, '[off-portal/save] gagal menyimpan lowongan privat')
      return reply.status(500).send({ error: 'Gagal menyimpan lowongan pribadi. Coba lagi nanti.', code: 'off_portal_save_failed' })
    }
  })

  // Klasifikasi kanal lamaran (public_ats | email_direct | auth_portal | external_web) beserta aturan LinkedIn manual.
  app.get('/:id/channel', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })
    const { id } = request.params as { id: string }
    if (!validId(id)) return reply.status(404).send({ error: 'Job not found' })

    try {
      const channel = await resolveApplyChannel(await getDb(), id, { userId })
      if (!channel) return reply.status(404).send({ error: 'Job not found' })
      return channel
    } catch (error: any) {
      return reply.status(500).send({ error: error?.message ?? 'Failed to classify job channel' })
    }
  })
}
