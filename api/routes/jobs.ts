// Tipe Fastify (`FastifyInstance` = lingkup server tempat rute dipasang; `FastifyPluginOptions` = tipe opsi plugin).
/*
 * RUTE LOWONGAN (api/routes/jobs.ts)
 *
 * PERAN FILE
 * Delapan endpoint di bawah /api/jobs untuk halaman /jobs di frontend: menandai lowongan yang sudah dilamar (POST /applied-status),
 * melengkapi detail lowongan dari halaman aslinya (POST /:id/enrich), pembanding gaji (GET /:id/salary-benchmark), klasifikasi
 * kanal lamaran (GET /:id/channel), backfill detail lowongan lama untuk admin (POST /backfill dan GET /backfill/status), dan impor
 * lowongan dari luar portal: pratinjau (POST /off-portal/parse) lalu simpan sebagai lowongan privat (POST /off-portal/save).
 * Pencarian lowongan baru BUKAN di sini, melainkan di POST /api/automation/search (api/routes/automation.ts).
 *
 * POSISI DI ALUR APPLIFY
 * - Pemanggil: frontend halaman /jobs (kartu lowongan, modal "Impor dari luar portal") lewat prefix `/api/jobs` di dalam blok ber-auth api/index.ts.
 * - Memanggil (services/): job-detail.service.ts (enrich), salary-benchmark.service.ts, apply-channel.ts (kanal worker/ekstensi/email/manual),
 *   applied-status.ts + duplicate-application-guard.ts (penanda sudah dilamar), job-backfill.service.ts, off-portal-ingest.service.ts +
 *   off-portal-ai.service.ts + off-portal-page-fetch.ts (memahami tautan/caption/poster), poster-ocr.service.ts + qr-decoder.service.ts
 *   (membaca gambar poster), off-portal-save.service.ts (menyimpan lowongan privat), ai-guard.service.ts (batas laju AI).
 * - Tabel yang disentuh lewat service: jobs dan tabel lamaran (rincian di tiap service).
 *
 * ANALOGI LARAVEL
 * Satu controller (`JobController`) dengan delapan method, ditambah dua throttle yang ditulis tangan (`retryAfterSeconds` untuk /enrich,
 * /off-portal/*; `appliedRetryAfterSeconds` untuk /applied-status) sebagai pengganti middleware `throttle:30,1`. Parameter `validId`
 * setara aturan `where('id', '[A-Za-z0-9_-]+')` pada Route.
 *
 * SIKLUS REQUEST FASTIFY UNTUK RUTE DI FILE INI
 * request masuk -> onRequest (CORS) -> parsing JSON (rute /off-portal/parse boleh sampai 8 MB, lainnya batas bawaan 1 MB) ->
 * preHandler `authMiddleware` (api/index.ts) -> handler: cek user, cek throttle di memori (429 + Retry-After), validasi, panggil service ->
 * JSON -> onSend -> respons.
 *
 * DAFTAR ISI
 * - `ENRICH_LIMIT_PER_MINUTE`, `ENRICH_WINDOW_MS` : batas dan lebar jendela throttle /enrich dan /off-portal/*.
 * - `OFF_PORTAL_PARSE_BODY_LIMIT` : batas badan rute parse (8 MB).
 * - `OFF_PORTAL_IMAGE_ACTION`, `OFF_PORTAL_IMAGE_LIMITS` : nama aksi dan batas laju khusus unggahan poster.
 * - `APPLIED_STATUS_LIMIT_PER_MINUTE` : batas /applied-status.
 * - `JobRouteOptions` : opsi plugin untuk tes (db, fetchImpl, now, posterOcr, qrDecoder, guard, offPortalAi, offPortalPageFetch).
 * - `validId` : pemeriksa format id lowongan.
 * - `jobRoutes` : plugin; dua penghitung throttle di memori dan delapan rute.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * - "Kenapa throttle disimpan di memori (Map), bukan di database?" Cukup untuk menahan klik beruntun atau skrip dalam satu proses;
 *   sederhana dan tanpa biaya query. Konsekuensinya hitungan hilang saat server restart dan tidak dibagi bila ada lebih dari satu
 *   instance backend. (Untuk batas AI yang mahal dipakai ai-guard yang menyimpan hitungan di database.)
 * - "Kenapa lowongan dari luar portal disimpan sebagai 'privat'?" Hasil parsing tautan/poster berasal dari pengguna dan belum
 *   terverifikasi; disimpan hanya terlihat oleh pemiliknya (kolom visibility dan created_by). Persetujuan atas lowongan privat milik
 *   orang lain ditolak di api/routes/approval.ts.
 * - "Mengapa POST /backfill hanya untuk admin?" Backfill membuka banyak halaman portal secara berurutan. Admin ditentukan dari env
 *   BACKFILL_ADMIN_IDS (daftar id pengguna); selain itu 403. Bila backfill lain berjalan, 409.
 * - "Kenapa kegagalan dekoder QR tidak menggagalkan permintaan?" Gambar buatan bisa merusak dekoder; kodenya menganggapnya
 *   "tidak ada QR". OCR dan QR berjalan paralel (`Promise.all`).
 */
import { FastifyInstance, FastifyPluginOptions } from 'fastify'
// Hanya tipe klien Supabase (dibuang saat kompilasi), dipakai pada opsi `db` dan fungsi `getDb`.
import type { SupabaseClient } from '@supabase/supabase-js'
// `enrichJob` = mengambil deskripsi, syarat, dan gaji dari halaman asli lowongan (hanya JobStreet dan Dealls) dan menyimpannya ke tabel jobs.
import { enrichJob } from '../../services/job-detail.service.js'
// `resolveApplyChannel` = mengklasifikasikan kanal lamaran satu lowongan (public_ats, email_direct, auth_portal, external_web) dan aturan LinkedIn manual.
import { resolveApplyChannel } from '../../services/apply-channel.js'
// Menghitung persentil gaji dari lowongan aktif lain berjudul mirip.
import { salaryBenchmark } from '../../services/salary-benchmark.service.js'
// Pengisi ulang detail lowongan lama: `selectBackfillTargets` (memilih id), `runBackfill` (menjalankan di latar), `backfillState` (status berjalan), `isBackfillAdmin` (apakah id pengguna admin).
import { backfillState, isBackfillAdmin, runBackfill, selectBackfillTargets } from '../../services/job-backfill.service.js'
// Dari services/off-portal-ingest.service.ts: konstanta batas (`MAX_OFF_PORTAL_QR_URLS`, `MAX_OFF_PORTAL_TEXT_CHARS`), `parseOffPortalPostingWithAi` (memahami teks, tautan, QR menjadi kandidat lowongan, dengan cadangan AI) dan tipe `OffPortalSourceType`.
import {
  MAX_OFF_PORTAL_QR_URLS,
  MAX_OFF_PORTAL_TEXT_CHARS,
  parseOffPortalPostingWithAi,
  type OffPortalSourceType,
} from '../../services/off-portal-ingest.service.js'
// Pembuat pengekstrak AI cadangan untuk parser off-portal (memakai batas laju ai-guard).
import { createOffPortalAiExtractor, type OffPortalAiExtractor } from '../../services/off-portal-ai.service.js'
// Pembuat pembaca metadata halaman lowongan dari tautan (aman terhadap SSRF, yaitu serangan yang memaksa server mengambil alamat internal).
import { createJobPageFetcher, type JobPageFetcher } from '../../services/off-portal-page-fetch.js'
// Dari services/poster-ocr.service.ts: `decodePosterImageBase64` (memvalidasi dan mendekode gambar base64), `ocrPosterImage` (OCR teks poster lewat model Gemini), dan tipe hasil/opsi/MIME.
import {
  decodePosterImageBase64,
  ocrPosterImage,
  type PosterImageMime,
  type PosterOcrOptions,
  type PosterOcrResult,
} from '../../services/poster-ocr.service.js'
// Membaca kode QR pada gambar poster dan mengembalikan tautan di dalamnya.
import { decodeQrUrlsFromImage, type QrDecodeOptions, type QrDecodeResult } from '../../services/qr-decoder.service.js'
// Menyimpan kandidat lowongan sebagai lowongan privat milik pengguna.
import { savePrivateOffPortalJobs } from '../../services/off-portal-save.service.js'
// Penjaga batas laju AI: `checkActionRateLimit` dipakai untuk unggahan poster; `AiAccessError` membawa status/kode galat; `AiLimits` = tipe batas per menit dan per jam.
import { AiAccessError, aiGuardService, type AiGuardService, type AiLimits } from '../../services/ai-guard.service.js'
// Penanda "sudah dilamar": `appliedStatusForJobs` menghitung status banyak lowongan; `cleanJobIds` membersihkan daftar id; `MAX_APPLIED_STATUS_IDS` = batas jumlah id per permintaan.
import { AppliedStatusError, MAX_APPLIED_STATUS_IDS, appliedStatusForJobs, cleanJobIds } from '../../services/applied-status.js'
// Galat dari pemeriksaan lamar ganda; diperlakukan sebagai kegagalan memuat penanda (500).
import { DuplicateCheckError } from '../../services/duplicate-application-guard.js'

// Konstanta batas. `60_000` = 60000 (pemisah angka JavaScript) milidetik = 1 menit; `8 * 1024 * 1024` = 8 MB. Nilai `export` agar bisa dipakai tes.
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
// Batas laju unggahan poster per pengguna: paling banyak 3 per menit dan 20 per jam (dihitung oleh ai-guard, tidak memakai kuota draf bulanan).
export const OFF_PORTAL_IMAGE_LIMITS: AiLimits = { perMinute: 3, perHour: 20 }
/** Batas POST /applied-status per pengguna: satu panggilan per daftar yang dimuat, sekitar 8 kueri database. */
export const APPLIED_STATUS_LIMIT_PER_MINUTE = 60

// Opsi plugin; semua properti hanya diisi tes (dependency injection) supaya tes tidak memakai jaringan atau database sungguhan: `db`, `fetchImpl` (pengganti fetch), `now` (jam tiruan),
// `posterOcr`, `qrDecoder`, `guard` (hanya method `checkActionRateLimit`), `offPortalAi` (null mematikan AI), `offPortalPageFetch` (null mematikan pembaca halaman).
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

// Type guard (`id is string`): jika mengembalikan true, TypeScript menganggap `id` sebagai string. Regex `^[A-Za-z0-9_-]{1,64}$` = dari awal sampai akhir hanya huruf, angka, `_`, atau `-`, panjang 1 sampai 64.
// Id yang tidak cocok langsung dijawab 404 tanpa menyentuh database.
/** id lowongan: huruf, angka, '-' dan '_' saja. Selain itu pasti bukan lowongan (404), tanpa menyentuh DB. */
const validId = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id)

/**
 * Plugin Fastify untuk kelompok /api/jobs (prefix dipasang di api/index.ts).
 * Parameter: `app` (lingkup server), `opts` (opsi tes). Nilai kembali: Promise kosong. Efek samping: membuat penghitung throttle di memori dan mendaftarkan delapan rute.
 */
export async function jobRoutes(app: FastifyInstance, opts: JobRouteOptions) {
  // Dependensi plugin yang dapat diganti tes: `now` (fungsi jam, bawaan `Date.now`), `guard` (penjaga batas laju AI), `offPortalAi` (`=== undefined` berarti "pakai pengekstrak produksi", `null` berarti "matikan").
  const now = opts.now ?? Date.now
  const guard = opts.guard ?? aiGuardService
  const offPortalAi = opts.offPortalAi === undefined ? createOffPortalAiExtractor({ guard }) : opts.offPortalAi
  // Pembaca halaman lowongan aktif di produksi saja: bila tes memberi `db` tiruan, nilainya null (tes tidak membuka jaringan), kecuali tes menyuntikkan pembaca sendiri.
  // STATUS UAT-015: DIPERBAIKI 2026-12-05 | unit+integrasi LOLOS (tests/off-portal-page-fetch.test.ts, tests/jobs-route.test.ts) | E2E BELUM
  const offPortalPageFetch =
    opts.offPortalPageFetch === undefined ? (opts.db ? null : createJobPageFetcher()) : opts.offPortalPageFetch
  // Dimuat di dalam handler, bukan di atas, supaya meng-import file ini (di tes) tidak menyalakan server.
  const getDb = async (): Promise<SupabaseClient> => opts.db ?? ((await import('../index.js')).supabase as SupabaseClient)

  // Jendela geser per pengguna, di memori (satu proses). Cukup untuk menahan klik beruntun atau skrip.
  // Throttle jendela geser (sliding window) per pengguna di memori: `Map` dari id pengguna ke daftar waktu permintaan (ms).
  // `retryAfterSeconds(userId)` mengembalikan 0 bila permintaan boleh lanjut (dan mencatat waktunya), atau jumlah detik yang harus ditunggu bila batas tercapai.
  // Langkah: (1) buang waktu yang lebih tua dari satu jendela; (2) bila jumlah sisa sudah mencapai batas, hitung sisa waktu sampai permintaan tertua keluar dari jendela (dibulatkan ke atas, minimal 1 detik);
  // (3) bila belum, catat waktu sekarang dan kembalikan 0.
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
  // Penghitung kedua dengan cara kerja sama tetapi batas berbeda (60 per menit) agar /applied-status tidak memakan jatah /enrich.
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

  // POST /api/jobs/applied-status
  // Badan: `{ job_ids: [...] }`. Jawaban: `{ statuses: { [job_id]: status } }`, hanya berisi lowongan yang punya penanda (sudah dilamar, perusahaan sama, dst.).
  // Langkah kerja: cek user (401), throttle (429), validasi daftar (400 bila bukan array atau terlalu banyak), `cleanJobIds` lalu `appliedStatusForJobs` menghitung dengan aturan yang sama dengan 409 `already_applied` di approval.ts.
  // Galat service dijawab 500 dengan pesan tetap.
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

    // Pernyataan tipe `as { job_ids?: unknown } | null` lalu `?.job_ids`: aman bila badan kosong (null). Isinya `unknown` dan harus dicek array di baris berikut.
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

  // POST /api/jobs/:id/enrich : membuka halaman asli lowongan dan melengkapi deskripsi, syarat, dan gaji di tabel jobs. Dibatasi 30 per menit per pengguna.
  // `enriched: false` bukan galat (mis. lowongan sudah lengkap atau portal belum didukung). Id yang tidak sesuai `validId` dijawab 404.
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

  // POST /api/jobs/backfill : khusus admin. Badan opsional `{ limit }` (bawaan 500). `void runBackfill(...)` memulai pekerjaan di latar TANPA ditunggu (`void` menandai Promise sengaja diabaikan; galatnya ditangkap `.catch` dan dicatat di log); jawaban langsung 202 Accepted berisi jumlah target.
  // Backfill detail lowongan lama. Hanya id di env BACKFILL_ADMIN_IDS (403 untuk pengguna lain). Berjalan di latar,
  // satu per satu dengan jeda; 202 { started, total }, 409 bila backfill lain masih berjalan.
  app.post('/backfill', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })
    if (!isBackfillAdmin(userId)) return reply.status(403).send({ error: 'Forbidden' })
    if (backfillState().running) return reply.status(409).send({ error: 'Backfill sedang berjalan', state: backfillState() })
    // `?? 500` = bawaan 500 bila `limit` tidak dikirim; `Number.isFinite(limit) ? limit : 500` di bawah menolak NaN (mis. teks sembarang) dengan kembali ke 500.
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

  // GET /api/jobs/:id/salary-benchmark : persentil gaji bulanan (rupiah) dari lowongan aktif lain berjudul mirip. 404 bila lowongan tidak ditemukan.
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

  // POST /api/jobs/off-portal/parse : pratinjau; TIDAK menulis ke database. Badan: `{ rawText?, sourceUrl?, qrUrls?, imageBase64?, sourceType?, companyHint?, locationHint? }`. Batas badan 8 MB (gambar poster dalam base64).
  // Langkah kerja:
  // 1. Cek user, throttle, lalu bersihkan masukan (tipe dicek satu per satu). Minimal satu dari teks, tautan, QR, atau gambar harus ada (400).
  // 2. Bila ada gambar: dekode (400 bila tidak sah), cek batas laju khusus poster (429 atau 503 bila pemeriksaan gagal), lalu OCR dan dekode QR berjalan paralel; teks OCR digabung ke teks, URL QR digabung ke daftar.
  // 3. Tentukan `sourceType` (dari badan bila valid, kalau tidak: poster bila ada gambar, caption bila ada teks, selain itu link).
  // 4. Bila tidak ada isi sama sekali, jawab pratinjau kosong beserta peringatan.
  // 5. `parseOffPortalPostingWithAi` mengubah semuanya menjadi kandidat lowongan; hasil digabung dengan metadata OCR/QR dan peringatan.
  // Efek samping: memanggil OCR (berbayar), AI, dan mengambil halaman tautan; tidak menulis lowongan.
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
    // `.filter((u): u is string => typeof u === 'string')` = type guard sebagai fungsi penyaring: hanya elemen string yang lolos dan tipe hasilnya `string[]`. `.slice(0, N)` membatasi jumlah.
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
      // Pilih fungsi OCR dan QR: versi tiruan dari opsi (tes) atau versi asli. Hasil QR kosong `noQr` dipakai bila dekoder gagal.
      const runOcr = opts.posterOcr ?? ocrPosterImage
      const runQr = opts.qrDecoder ?? decodeQrUrlsFromImage
      const noQr: QrDecodeResult = { rawTexts: [], urls: [], rejectedUrls: [], method: 'none' }
      // `Promise.all` menjalankan OCR dan dekode QR bersamaan dan menunggu keduanya. Dekode QR dibungkus `.then().catch()` sehingga galatnya tidak menggagalkan permintaan (hasilnya `noQr`); galat OCR tidak ditangkap di sini dan akan ditangani Fastify sebagai 500.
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

    // Ternary bersarang: bila klien menyebut salah satu dari tiga jenis yang dikenal, pakai itu; kalau tidak, poster bila ada gambar, caption bila ada teks, selain itu link.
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

  // POST /api/jobs/off-portal/save : menyimpan kandidat hasil pratinjau sebagai lowongan privat milik pengguna (INSERT ke tabel jobs lewat service). Badan: `{ jobs: [...] }`.
  // Jawaban gagal: 409 `private_jobs_limit_reached` bila melebihi batas lowongan privat, 400 untuk masukan tidak sah. `migrationRequired` berarti kolom/tabel privat belum dimigrasi di database.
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

  // GET /api/jobs/:id/channel : menjawab kanal pengiriman lowongan ini. Dipakai frontend untuk menentukan tombol (worker, ekstensi, email, atau manual) sebelum pengguna melamar.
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
