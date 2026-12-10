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
  MAX_OFF_PORTAL_QR_URLS,  // batas jumlah tautan QR yang dibaca per permintaan
  MAX_OFF_PORTAL_TEXT_CHARS,  // batas panjang teks yang diterima parser
  parseOffPortalPostingWithAi,  // parser yang mengubah teks, tautan, dan QR menjadi kandidat lowongan
  type OffPortalSourceType,  // tipe jenis sumber (poster, caption, atau tautan)
} from '../../services/off-portal-ingest.service.js'
// Pembuat pengekstrak AI cadangan untuk parser off-portal (memakai batas laju ai-guard).
import { createOffPortalAiExtractor, type OffPortalAiExtractor } from '../../services/off-portal-ai.service.js'
// Pembuat pembaca metadata halaman lowongan dari tautan (aman terhadap SSRF, yaitu serangan yang memaksa server mengambil alamat internal).
import { createJobPageFetcher, type JobPageFetcher } from '../../services/off-portal-page-fetch.js'
// Dari services/poster-ocr.service.ts: `decodePosterImageBase64` (memvalidasi dan mendekode gambar base64), `ocrPosterImage` (OCR teks poster lewat model Gemini), dan tipe hasil/opsi/MIME.
import {
  decodePosterImageBase64,  // validasi dan dekode gambar poster dari base64
  ocrPosterImage,  // OCR teks poster lewat model Gemini
  type PosterImageMime,  // tipe MIME gambar yang diterima
  type PosterOcrOptions,  // tipe opsi OCR
  type PosterOcrResult,  // tipe hasil OCR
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
export const ENRICH_WINDOW_MS = 60_000  // lebar jendela batas laju: 60000 ms = 1 menit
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
}  // akhir: export interface JobRouteOptions extends FastifyPluginO...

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
  // Penjaga batas laju AI: dari opsi tes, kalau tidak ada pakai instance produksi.
  const guard = opts.guard ?? aiGuardService
  // Pengekstrak AI cadangan: bila opsi tidak diisi (undefined) buat yang produksi; `null` dari tes berarti dimatikan.
  const offPortalAi = opts.offPortalAi === undefined ? createOffPortalAiExtractor({ guard }) : opts.offPortalAi
  // Pembaca halaman lowongan aktif di produksi saja: bila tes memberi `db` tiruan, nilainya null (tes tidak membuka jaringan), kecuali tes menyuntikkan pembaca sendiri.
  // STATUS UAT-015: DIPERBAIKI 2026-12-05 | unit+integrasi LOLOS (tests/off-portal-page-fetch.test.ts, tests/jobs-route.test.ts) | E2E BELUM
  const offPortalPageFetch =
    opts.offPortalPageFetch === undefined ? (opts.db ? null : createJobPageFetcher()) : opts.offPortalPageFetch  // tes dengan db tiruan: tanpa pembaca halaman; produksi: pembaca asli; tes boleh menyuntikkan sendiri
  // Dimuat di dalam handler, bukan di atas, supaya meng-import file ini (di tes) tidak menyalakan server.
  const getDb = async (): Promise<SupabaseClient> => opts.db ?? ((await import('../index.js')).supabase as SupabaseClient)

  // Jendela geser per pengguna, di memori (satu proses). Cukup untuk menahan klik beruntun atau skrip.
  // Throttle jendela geser (sliding window) per pengguna di memori: `Map` dari id pengguna ke daftar waktu permintaan (ms).
  // `retryAfterSeconds(userId)` mengembalikan 0 bila permintaan boleh lanjut (dan mencatat waktunya), atau jumlah detik yang harus ditunggu bila batas tercapai.
  // Langkah: (1) buang waktu yang lebih tua dari satu jendela; (2) bila jumlah sisa sudah mencapai batas, hitung sisa waktu sampai permintaan tertua keluar dari jendela (dibulatkan ke atas, minimal 1 detik);
  // (3) bila belum, catat waktu sekarang dan kembalikan 0.
  const hits = new Map<string, number[]>()
  // Pembatas laju untuk /enrich: mengembalikan 0 bila boleh lanjut, atau jumlah detik yang harus ditunggu.
  const retryAfterSeconds = (userId: string): number => {
    const t = now()  // waktu sekarang (ms)
    const recent = (hits.get(userId) ?? []).filter((x) => t - x < ENRICH_WINDOW_MS)  // ambil catatan waktu permintaan pengguna yang masih di dalam jendela 1 menit
    if (recent.length >= ENRICH_LIMIT_PER_MINUTE) {  // sudah mencapai batas per menit?
      hits.set(userId, recent)  // simpan catatan yang sudah disaring
      return Math.max(1, Math.ceil((ENRICH_WINDOW_MS - (t - recent[0])) / 1000))  // hitung sisa detik sampai permintaan tertua keluar dari jendela (minimal 1)
    }
    recent.push(t)  // belum penuh: catat permintaan ini
    hits.set(userId, recent)  // simpan kembali daftar waktunya
    return 0  // 0 = boleh lanjut
  }  // akhir: const retryAfterSeconds = (userId: string): number =>

  // Jendela geser terpisah untuk penanda sudah dilamar: tidak berbagi hitungan dengan /enrich.
  // Penghitung kedua dengan cara kerja sama tetapi batas berbeda (60 per menit) agar /applied-status tidak memakan jatah /enrich.
  const appliedHits = new Map<string, number[]>()
  // Pembatas laju terpisah untuk /applied-status (60 per menit), cara kerjanya sama dengan di atas.
  const appliedRetryAfterSeconds = (userId: string): number => {
    const t = now()  // waktu sekarang (ms)
    const recent = (appliedHits.get(userId) ?? []).filter((x) => t - x < ENRICH_WINDOW_MS)  // catatan permintaan pengguna di dalam jendela 1 menit
    if (recent.length >= APPLIED_STATUS_LIMIT_PER_MINUTE) {  // sudah mencapai batas?
      appliedHits.set(userId, recent)  // simpan catatan yang sudah disaring
      return Math.max(1, Math.ceil((ENRICH_WINDOW_MS - (t - recent[0])) / 1000))  // hitung sisa detik yang harus ditunggu (minimal 1)
    }
    recent.push(t)  // belum penuh: catat permintaan ini
    appliedHits.set(userId, recent)  // simpan kembali daftar waktunya
    return 0  // 0 = boleh lanjut
  }  // akhir: const appliedRetryAfterSeconds = (userId: string): numb...

  // POST /api/jobs/applied-status
  // Badan: `{ job_ids: [...] }`. Jawaban: `{ statuses: { [job_id]: status } }`, hanya berisi lowongan yang punya penanda (sudah dilamar, perusahaan sama, dst.).
  // Langkah kerja: cek user (401), throttle (429), validasi daftar (400 bila bukan array atau terlalu banyak), `cleanJobIds` lalu `appliedStatusForJobs` menghitung dengan aturan yang sama dengan 409 `already_applied` di approval.ts.
  // Galat service dijawab 500 dengan pesan tetap.
  // STATUS UAT-023: SELESAI | unit+integrasi LOLOS (tests/applied-status.test.ts, tests/integration/applied-status.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs: Dexa Group dan Metrodata bertanda sudah dilamar, 7 kartu Dexa lain bertanda perusahaan sama, bukti vault 51) | BEKU: jangan ubah
  // Penanda "sudah dilamar" untuk banyak lowongan sekaligus (kartu /jobs). Aturannya dibaca dari penjaga lamaran ganda
  // (services/applied-status.ts memakai fungsi yang sama dengan 409 already_applied), bukan aturan baru.
  // 200 { statuses: { [job_id]: JobAppliedStatus } } hanya berisi lowongan yang punya penanda.
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.post('/applied-status', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Kalau userId kosong berarti pengguna belum login (token tidak sah), jadi hentikan di sini. Balas 401.
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })

    // Batasi laju: bila lewat 60 per menit, `wait` berisi detik yang harus ditunggu.
    const wait = appliedRetryAfterSeconds(userId)
    // Terlalu banyak permintaan: balas 429 dengan header Retry-After.
    if (wait > 0) {
      return reply.status(429).header('Retry-After', String(wait)).send({ error: 'Too many requests', retry_after_seconds: wait })  // 429 Too Many Requests
    }

    // Pernyataan tipe `as { job_ids?: unknown } | null` lalu `?.job_ids`: aman bila badan kosong (null). Isinya `unknown` dan harus dicek array di baris berikut.
    const raw = (request.body as { job_ids?: unknown } | null)?.job_ids
    // Bukan array: tolak 400.
    if (!Array.isArray(raw)) {
      return reply.status(400).send({ error: 'job_ids harus berupa daftar id lowongan.', code: 'invalid_job_ids' })  // 400 invalid_job_ids
    }
    // Terlalu banyak id dalam satu permintaan: tolak 400.
    if (raw.length > MAX_APPLIED_STATUS_IDS) {
      return reply.status(400).send({ error: `Paling banyak ${MAX_APPLIED_STATUS_IDS} lowongan per permintaan.`, code: 'too_many_job_ids' })  // 400 too_many_job_ids
    }

    // Perhitungan penanda dibungkus try karena service melempar galat khusus.
    try {
      // Hitung penanda "sudah dilamar" untuk daftar id yang sudah dibersihkan (appliedStatusForJobs di services/applied-
      // status.ts); membaca beberapa tabel.
      const statuses = await appliedStatusForJobs(await getDb(), userId, cleanJobIds(raw), now())
      // Kembalikan `{ statuses }` (peta id lowongan ke status).
      return { statuses }
    // Tangkap galat saat menghitung penanda.
    } catch (error: any) {
      // Galat yang dikenal: catat lalu balas 500 dengan kode applied_status_failed.
      if (error instanceof AppliedStatusError || error instanceof DuplicateCheckError) {
        request.log.error({ err: error.message }, '[applied-status] gagal membaca data lamaran')  // catat pesan galat
        return reply.status(500).send({ error: 'Penanda sudah dilamar belum bisa dimuat.', code: 'applied_status_failed' })  // 500 applied_status_failed
      }
      // Galat tak terduga: catat lalu balas 500 dengan pesan yang sama.
      request.log.error({ err: String(error?.message ?? error) }, '[applied-status] galat tak terduga')
      return reply.status(500).send({ error: 'Penanda sudah dilamar belum bisa dimuat.', code: 'applied_status_failed' })  // 500 applied_status_failed
    }  // akhir: catch (error: any)
  })  // akhir: app.post('/applied-status', async (request, reply) =>

  // POST /api/jobs/:id/enrich : membuka halaman asli lowongan dan melengkapi deskripsi, syarat, dan gaji di tabel jobs. Dibatasi 30 per menit per pengguna.
  // `enriched: false` bukan galat (mis. lowongan sudah lengkap atau portal belum didukung). Id yang tidak sesuai `validId` dijawab 404.
  // Lengkapi lowongan dari halaman aslinya (deskripsi, syarat, gaji). Hanya JobStreet dan Dealls.
  // 200 { job, enriched, reason }: `enriched` false bukan galat (mis. sudah lengkap, situs tidak didukung).
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.post('/:id/enrich', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Kalau userId kosong berarti pengguna belum login (token tidak sah), jadi hentikan di sini. Balas 401.
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })
    // Ambil id lowongan dari parameter URL `/:id`.
    const { id } = request.params as { id: string }
    // Id tidak sah (validId): balas 404 tanpa menyentuh database.
    if (!validId(id)) return reply.status(404).send({ error: 'Job not found' })

    // Batasi laju /enrich (30 per menit per pengguna).
    const wait = retryAfterSeconds(userId)
    // Terlalu banyak permintaan: balas 429 dengan header Retry-After.
    if (wait > 0) {
      return reply.status(429).header('Retry-After', String(wait)).send({ error: 'Too many requests', retry_after_seconds: wait })  // 429 Too Many Requests
    }

    // Pelengkapan dibungkus try supaya galat tak terduga menjadi 500 yang rapi.
    try {
      // Buka halaman asli lowongan dan simpan detailnya ke tabel jobs (enrichJob di services/job-detail.service.ts).
      const result = await enrichJob(await getDb(), id, { fetchImpl: opts.fetchImpl, userId })
      if (result.status === 'not_found') return reply.status(404).send({ error: 'Job not found' })  // lowongan tidak ditemukan: 404
      if (result.status === 'error') return reply.status(500).send({ error: result.reason })  // enrichJob melaporkan galat: 500
      return { job: result.job, enriched: result.enriched, reason: result.reason }  // kembalikan lowongan terbaru dan penanda apakah ada yang diperbarui
    // Tangkap galat tak terduga.
    } catch (error: any) {
      return reply.status(500).send({ error: error?.message ?? 'Failed to enrich job' })  // 500 dengan pesan galat
    }
  })  // akhir: app.post('/:id/enrich', async (request, reply) =>

  // POST /api/jobs/backfill : khusus admin. Badan opsional `{ limit }` (bawaan 500). `void runBackfill(...)` memulai pekerjaan di latar TANPA ditunggu (`void` menandai Promise sengaja diabaikan; galatnya ditangkap `.catch` dan dicatat di log); jawaban langsung 202 Accepted berisi jumlah target.
  // Backfill detail lowongan lama. Hanya id di env BACKFILL_ADMIN_IDS (403 untuk pengguna lain). Berjalan di latar,
  // satu per satu dengan jeda; 202 { started, total }, 409 bila backfill lain masih berjalan.
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.post('/backfill', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Kalau userId kosong berarti pengguna belum login (token tidak sah), jadi hentikan di sini. Balas 401.
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })
    // Bukan admin (id tidak ada di BACKFILL_ADMIN_IDS): balas 403 Forbidden.
    if (!isBackfillAdmin(userId)) return reply.status(403).send({ error: 'Forbidden' })
    // Backfill lain masih berjalan: balas 409 Conflict beserta status berjalan.
    if (backfillState().running) return reply.status(409).send({ error: 'Backfill sedang berjalan', state: backfillState() })
    // `?? 500` = bawaan 500 bila `limit` tidak dikirim; `Number.isFinite(limit) ? limit : 500` di bawah menolak NaN (mis. teks sembarang) dengan kembali ke 500.
    // Batas jumlah lowongan yang diproses (bawaan 500), diubah jadi angka.
    const limit = Number((request.body as any)?.limit ?? 500)
    // Pemilihan target dibungkus try supaya galat menjadi 500 yang rapi.
    try {
      // Klien database.
      const db = await getDb()
      // Pilih id lowongan yang perlu dilengkapi, maksimal `limit` (NaN jatuh ke 500).
      const ids = await selectBackfillTargets(db, Number.isFinite(limit) ? limit : 500)
      // Jalankan backfill di latar tanpa ditunggu; `void` menandai Promise yang sengaja tidak ditunggu, galatnya dicatat
      // lewat `.catch`.
      void runBackfill(db, ids, { startedBy: userId }).catch((e) => request.log.error(e, '[backfill] berhenti'))
      // Balas 202 Accepted: sudah dimulai, beserta jumlah target.
      return reply.status(202).send({ started: true, total: ids.length })
    // Tangkap galat saat memulai.
    } catch (error: any) {
      return reply.status(500).send({ error: error?.message ?? 'Failed to start backfill' })  // 500 dengan pesan galat
    }
  })  // akhir: app.post('/backfill', async (request, reply) =>

  // GET /api/jobs/backfill/status : status backfill yang sedang atau terakhir berjalan. Khusus admin.
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.get('/backfill/status', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Kalau userId kosong berarti pengguna belum login (token tidak sah), jadi hentikan di sini. Balas 401.
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })
    // Bukan admin: balas 403 Forbidden.
    if (!isBackfillAdmin(userId)) return reply.status(403).send({ error: 'Forbidden' })
    // Kembalikan objek status backfill dari service.
    return backfillState()
  })  // akhir: app.get('/backfill/status', async (request, reply) =>

  // GET /api/jobs/:id/salary-benchmark : persentil gaji bulanan (rupiah) dari lowongan aktif lain berjudul mirip. 404 bila lowongan tidak ditemukan.
  // Pembanding gaji: persentil gaji (IDR per bulan) lowongan aktif lain dengan judul mirip.
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.get('/:id/salary-benchmark', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Kalau userId kosong berarti pengguna belum login (token tidak sah), jadi hentikan di sini. Balas 401.
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })
    // Ambil id lowongan dari parameter URL `/:id`.
    const { id } = request.params as { id: string }
    // Id tidak sah: balas 404 tanpa menyentuh database.
    if (!validId(id)) return reply.status(404).send({ error: 'Job not found' })

    // Perhitungan dibungkus try supaya galat menjadi 500 yang rapi.
    try {
      // Hitung persentil gaji dari lowongan lain berjudul mirip (salaryBenchmark di services/salary-
      // benchmark.service.ts).
      const result = await salaryBenchmark(await getDb(), id, { userId })
      if (!result) return reply.status(404).send({ error: 'Job not found' })  // lowongan tidak ditemukan: 404
      // Kembalikan hasil pembanding gaji.
      return result
    // Tangkap galat tak terduga.
    } catch (error: any) {
      return reply.status(500).send({ error: error?.message ?? 'Failed to compute salary benchmark' })  // 500 dengan pesan galat
    }
  })  // akhir: app.get('/:id/salary-benchmark', async (request, reply) =>

  // POST /api/jobs/off-portal/parse : pratinjau; TIDAK menulis ke database. Badan: `{ rawText?, sourceUrl?, qrUrls?, imageBase64?, sourceType?, companyHint?, locationHint? }`. Batas badan 8 MB (gambar poster dalam base64).
  // Langkah kerja:
  // 1. Cek user, throttle, lalu bersihkan masukan (tipe dicek satu per satu). Minimal satu dari teks, tautan, QR, atau gambar harus ada (400).
  // 2. Bila ada gambar: dekode (400 bila tidak sah), cek batas laju khusus poster (429 atau 503 bila pemeriksaan gagal), lalu OCR dan dekode QR berjalan paralel; teks OCR digabung ke teks, URL QR digabung ke daftar.
  // 3. Tentukan `sourceType` (dari badan bila valid, kalau tidak: poster bila ada gambar, caption bila ada teks, selain itu link).
  // 4. Bila tidak ada isi sama sekali, jawab pratinjau kosong beserta peringatan.
  // 5. `parseOffPortalPostingWithAi` mengubah semuanya menjadi kandidat lowongan; hasil digabung dengan metadata OCR/QR dan peringatan.
  // Efek samping: memanggil OCR (berbayar), AI, dan mengambil halaman tautan; tidak menulis lowongan.
  // Pratinjau parsing lowongan off-portal (link/caption/poster gambar/QR) secara stateless (tanpa menulis ke DB).
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.post('/off-portal/parse', { bodyLimit: OFF_PORTAL_PARSE_BODY_LIMIT }, async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Kalau userId kosong berarti pengguna belum login (token tidak sah), jadi hentikan di sini. Balas 401.
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })

    // Batasi laju (jendela dan batas sama dengan /enrich).
    const wait = retryAfterSeconds(userId)
    // Terlalu banyak permintaan: balas 429.
    if (wait > 0) {
      return reply.status(429).header('Retry-After', String(wait)).send({ error: 'Too many requests', retry_after_seconds: wait })  // 429 Too Many Requests
    }

    // Badan sebagai objek bebas yang belum divalidasi; `?? {}` bila kosong.
    const body = (request.body ?? {}) as Record<string, unknown>
    // Teks caption dari klien; selain string dianggap kosong.
    const rawText = typeof body.rawText === 'string' ? body.rawText : ''
    // Tautan lowongan dari klien (opsional).
    const sourceUrl = typeof body.sourceUrl === 'string' ? body.sourceUrl : undefined
    // `.filter((u): u is string => typeof u === 'string')` = type guard sebagai fungsi penyaring: hanya elemen string yang lolos dan tipe hasilnya `string[]`. `.slice(0, N)` membatasi jumlah.
    const clientQrUrls = Array.isArray(body.qrUrls)
      ? body.qrUrls.filter((u): u is string => typeof u === 'string').slice(0, MAX_OFF_PORTAL_QR_URLS)  // ambil hanya tautan bertipe string, dibatasi jumlahnya
      : []  // bukan array: daftar kosong
    // Apakah klien mengirim gambar poster (base64 tidak kosong).
    const hasImage = typeof body.imageBase64 === 'string' && body.imageBase64.trim().length > 0

    // Tidak ada masukan sama sekali (teks, tautan, QR, atau gambar): tolak 400.
    if (!rawText.trim() && !sourceUrl?.trim() && clientQrUrls.length === 0 && !hasImage) {
      return reply.status(400).send({  // 400 Bad Request
        error: 'Isi teks caption, tautan lowongan, atau unggah gambar poster terlebih dahulu.',  // pesan untuk pengguna
        code: 'empty_off_portal_input',  // kode empty_off_portal_input
      })
    }  // akhir: if (!rawText.trim() && !sourceUrl?.trim() && clientQrUr...
    // Teks terlalu panjang: tolak 400.
    if (rawText.length > MAX_OFF_PORTAL_TEXT_CHARS) {
      return reply.status(400).send({ error: `rawText maksimal ${MAX_OFF_PORTAL_TEXT_CHARS} karakter.`, code: 'off_portal_text_too_long' })  // 400 off_portal_text_too_long
    }

    // Daftar peringatan untuk pengguna, diisi sepanjang proses.
    const warnings: string[] = []
    // Metadata OCR yang dikembalikan ke UI; awalnya belum dijalankan.
    let ocrMeta: { ran: boolean; status: PosterOcrResult['status'] | 'skipped'; textLength: number; truncated: boolean } = {
      ran: false,  // OCR sudah dijalankan?
      status: 'skipped',  // status awal: dilewati
      textLength: 0,  // panjang teks hasil OCR
      truncated: false,  // apakah teks terpotong
    }  // akhir: let ocrMeta: { ran: boolean; status: PosterOcrResult['s...
    // Metadata QR; awalnya kosong.
    let qrMeta: { decodedUrls: string[]; method: QrDecodeResult['method'] } = {
      decodedUrls: [],  // tautan hasil dekode
      method: 'none',  // metode dekode ('none' = tidak ada)
    }
    // Teks gabungan (caption ditambah hasil OCR); mulai dari caption klien.
    let combinedText = rawText
    // Tautan QR gabungan: salinan dari klien, nanti ditambah hasil dekode (spread `[...x]` membuat salinan).
    const mergedQrUrls = [...clientQrUrls]
    // Tautan yang ditolak pembaca QR.
    const extraRejectedUrls: string[] = []

    // Hanya bila klien mengirim gambar poster.
    if (hasImage) {
      // Validasi dan dekode base64 menjadi buffer dan tipe MIME.
      const decoded = decodePosterImageBase64(body.imageBase64)
      // Gambar tidak sah: balas dengan status dan kode dari pemeriksa.
      if ('error' in decoded) {
        return reply.status(decoded.statusCode).send({ error: decoded.error, code: decoded.code })  // status dari pemeriksa gambar
      }
      // Gambar yang sah sudah lolos pemeriksaan murah di atas; sekarang batas laju ai-guard sebelum OCR/QR dijalankan.
      try {
        // Periksa batas laju unggahan poster di ai-guard (3 per menit, 20 per jam).
        await guard.checkActionRateLimit(
          userId,  // pengguna
          OFF_PORTAL_IMAGE_ACTION,  // nama aksi untuk pencatatan
          '/api/jobs/off-portal/parse',  // rute yang tercatat
          OFF_PORTAL_IMAGE_LIMITS,  // batas per menit dan per jam
          'Terlalu banyak unggahan poster',  // pesan bila batas terlampaui
        )  // akhir: await guard.checkActionRateLimit
      // Tangkap galat dari pemeriksaan batas.
      } catch (error: any) {
        // Batas terlampaui (AiAccessError): status dan kode sudah siap dikirim.
        if (error instanceof AiAccessError) {
          if (error.extra.retryAfterSec) reply.header('Retry-After', String(error.extra.retryAfterSec))  // beri tahu klien berapa detik harus menunggu
          return reply.status(error.statusCode).send({  // balas dengan status batas laju
            error: error.message,  // pesan galat
            code: error.code,  // kode galat
            ...(error.extra.retryAfterSec ? { retry_after_seconds: error.extra.retryAfterSec } : {}),  // tambahkan retry_after_seconds bila ada
          })
        }  // akhir: if (error instanceof AiAccessError)
        // Pemeriksaan batas gagal (mis. database bermasalah): catat di log.
        request.log.error({ err: String(error?.message ?? error) }, '[off-portal/parse] pemeriksaan batas unggahan poster gagal')
        return reply.status(503).send({ error: 'Batas unggahan poster tidak dapat diperiksa sekarang. Coba lagi nanti.', code: 'rate_limit_check_failed' })  // 503 rate_limit_check_failed (gagal tertutup)
      }  // akhir: catch (error: any)
      // Pilih fungsi OCR dan QR: versi tiruan dari opsi (tes) atau versi asli. Hasil QR kosong `noQr` dipakai bila dekoder gagal.
      const runOcr = opts.posterOcr ?? ocrPosterImage
      // Dekoder QR: tiruan dari tes atau yang asli.
      const runQr = opts.qrDecoder ?? decodeQrUrlsFromImage
      // Hasil QR kosong, dipakai bila dekoder gagal.
      const noQr: QrDecodeResult = { rawTexts: [], urls: [], rejectedUrls: [], method: 'none' }
      // `Promise.all` menjalankan OCR dan dekode QR bersamaan dan menunggu keduanya. Dekode QR dibungkus `.then().catch()` sehingga galatnya tidak menggagalkan permintaan (hasilnya `noQr`); galat OCR tidak ditangkap di sini dan akan ditangani Fastify sebagai 500.
      const [ocrRes, qrRes] = await Promise.all([
        runOcr(decoded.buffer, decoded.mimeType, { fetchImpl: opts.fetchImpl }),  // OCR: baca teks poster lewat model Gemini
        // Dekoder QR tidak boleh menjatuhkan permintaan (gambar buatan): gagal berarti tidak ada QR.
        Promise.resolve()
          .then(() => runQr(decoded.buffer, decoded.mimeType))  // jalankan dekoder QR
          .catch((err) => {  // bila dekoder gagal
            request.log.warn({ err: String(err?.message ?? err) }, '[off-portal/parse] dekode QR gagal')  // catat peringatan di log
            return noQr  // pakai hasil QR kosong
          }),
      ])  // akhir: const [ocrRes, qrRes] = await Promise.all(

      // Simpan metadata OCR yang sebenarnya.
      ocrMeta = {
        ran: true,  // OCR dijalankan
        status: ocrRes.status,  // status hasil OCR
        textLength: ocrRes.text.length,  // panjang teks hasil
        truncated: ocrRes.truncated,  // apakah terpotong
      }  // akhir: ocrMeta =
      // Simpan metadata QR yang sebenarnya.
      qrMeta = {
        decodedUrls: qrRes.urls,  // tautan hasil dekode
        method: qrRes.method,  // metode dekode
      }
      // OCR terpotong: beri peringatan.
      if (ocrRes.truncated) {
        warnings.push('Teks poster cukup panjang sehingga hasil OCR mungkin terpotong; periksa kembali sebelum menyimpan.')  // pesan peringatan
      }
      // OCR tidak aktif di server (kunci Gemini belum ada): beri peringatan.
      if (ocrRes.status === 'unavailable') {
        warnings.push('OCR teks poster belum aktif di server (GEMINI_API_KEY belum terpasang). Tautan QR tetap dibaca, atau tempel teks caption secara manual.')  // pesan peringatan
      // OCR gagal: beri peringatan lain.
      } else if (ocrRes.status === 'failed') {
        warnings.push('Pembacaan teks poster (OCR) sedang bermasalah. Periksa hasil QR atau tempel teks caption secara manual.')  // pesan peringatan
      }
      // Ada teks hasil OCR: tambahkan ke teks gabungan.
      if (ocrRes.text) {
        combinedText = combinedText.trim() ? `${combinedText.trim()}\n\n${ocrRes.text}` : ocrRes.text  // dipisah baris kosong bila sudah ada caption
      }
      // Tambahkan tautan QR yang lolos ke daftar gabungan.
      for (const u of qrRes.urls) mergedQrUrls.push(u)
      // Tambahkan tautan QR yang ditolak ke daftar ditolak.
      for (const r of qrRes.rejectedUrls) extraRejectedUrls.push(r)
    }  // akhir: if (hasImage)

    // Ternary bersarang: bila klien menyebut salah satu dari tiga jenis yang dikenal, pakai itu; kalau tidak, poster bila ada gambar, caption bila ada teks, selain itu link.
    const sourceType: OffPortalSourceType =
      body.sourceType === 'off_portal_poster' || body.sourceType === 'off_portal_caption' || body.sourceType === 'off_portal_link'  // klien menyebut salah satu dari tiga jenis yang dikenal?
        ? body.sourceType  // ya: pakai nilai itu
        : hasImage  // tidak: ada gambar?
          ? 'off_portal_poster'  // poster
          : rawText.trim()  // tidak ada gambar: ada teks?
            ? 'off_portal_caption'  // caption
            : 'off_portal_link'  // selain itu tautan

    // Bila hanya gambar yang diunggah tetapi baik OCR maupun QR tidak menemukan isi apa pun, kembalikan pratinjau kosong + peringatan jelas.
    if (!combinedText.trim() && !sourceUrl?.trim() && mergedQrUrls.length === 0) {
      // Tidak ada peringatan lain: tambahkan peringatan bahwa tidak ada yang terbaca.
      if (warnings.length === 0) {
        warnings.push('Tidak ada teks atau kode QR yang terbaca dari gambar poster. Coba unggah gambar lebih jelas atau tempel teks caption.')  // pesan peringatan
      }
      // Pratinjau kosong: tidak ada yang bisa diparse.
      return {
        sourceGroupId: '',  // belum ada id kelompok sumber
        sourceType,  // jenis sumber
        acceptedUrls: [],  // tidak ada tautan diterima
        rejectedUrls: [...new Set(extraRejectedUrls)],  // tautan ditolak (Set membuang duplikat)
        jobs: [],  // tidak ada lowongan
        socialPosts: [],  // tidak ada postingan sosial
        needsCaption: false,  // tidak perlu caption tambahan
        ocr: ocrMeta,  // metadata OCR
        qr: qrMeta,  // metadata QR
        warnings,  // peringatan
      }  // akhir: return
    }  // akhir: if (!combinedText.trim() && !sourceUrl?.trim() && merge...

    // Ubah masukan menjadi kandidat lowongan (parseOffPortalPostingWithAi di services/off-portal-ingest.service.ts).
    // Hanya pratinjau, tidak menulis ke database.
    const parsed = await parseOffPortalPostingWithAi(
      {  // objek masukan parser
        rawText: combinedText,  // teks gabungan
        sourceUrl,  // tautan sumber
        sourceType,  // jenis sumber
        qrUrls: mergedQrUrls,  // tautan QR gabungan
        companyHint: typeof body.companyHint === 'string' ? body.companyHint : undefined,  // petunjuk nama perusahaan dari klien
        locationHint: typeof body.locationHint === 'string' ? body.locationHint : undefined,  // petunjuk lokasi dari klien
      },
      new Date(now()),  // waktu sekarang (jam tiruan di tes)
      { extract: offPortalAi, pageFetch: offPortalPageFetch, userId, log: (line) => request.log.warn(line) },  // dependensi: pengekstrak AI, pembaca halaman, pengguna, dan logger
    )  // akhir: const parsed = await parseOffPortalPostingWithAi

    // Kembalikan hasil parse ditambah metadata OCR dan QR serta semua peringatan.
    return {
      ...parsed,  // semua field hasil parse
      rejectedUrls: [...new Set([...parsed.rejectedUrls, ...extraRejectedUrls])],  // gabungan tautan ditolak tanpa duplikat
      ocr: ocrMeta,  // metadata OCR
      qr: qrMeta,  // metadata QR
      warnings: [...warnings, ...parsed.warnings],  // peringatan klien ditambah peringatan parser
    }  // akhir: return
  })  // akhir: app.post('/off-portal/parse', { bodyLimit: OFF_PORTAL_P...

  // POST /api/jobs/off-portal/save : menyimpan kandidat hasil pratinjau sebagai lowongan privat milik pengguna (INSERT ke tabel jobs lewat service). Badan: `{ jobs: [...] }`.
  // Jawaban gagal: 409 `private_jobs_limit_reached` bila melebihi batas lowongan privat, 400 untuk masukan tidak sah. `migrationRequired` berarti kolom/tabel privat belum dimigrasi di database.
  // Simpan 1..N kandidat lowongan off-portal sebagai lowongan privat milik pengguna (hanya bila migrasi privat sudah ada).
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.post('/off-portal/save', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Kalau userId kosong berarti pengguna belum login (token tidak sah), jadi hentikan di sini. Balas 401.
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })

    // Batasi laju (sama dengan /enrich).
    const wait = retryAfterSeconds(userId)
    // Terlalu banyak permintaan: balas 429.
    if (wait > 0) {
      return reply.status(429).header('Retry-After', String(wait)).send({ error: 'Too many requests', retry_after_seconds: wait })  // 429 Too Many Requests
    }

    // Badan sebagai objek bebas yang belum divalidasi.
    const body = (request.body ?? {}) as Record<string, unknown>
    // Penyimpanan dibungkus try supaya galat menjadi 500 yang rapi.
    try {
      // Simpan kandidat sebagai lowongan privat milik pengguna (INSERT ke tabel jobs lewat savePrivateOffPortalJobs di
      // services/off-portal-save.service.ts).
      const result = await savePrivateOffPortalJobs(await getDb(), userId, body.jobs, new Date(now()))
      // Tidak tersimpan dan bukan karena migrasi belum ada: berarti masukan salah atau batas tercapai.
      if (!result.saved && !result.migrationRequired) {
        // Status 409 bila batas lowongan privat tercapai, selain itu 400.
        const status = result.code === 'private_jobs_limit_reached' ? 409 : 400
        return reply.status(status).send({ error: result.message, code: result.code ?? 'invalid_items' })  // pesan dan kode galat (bawaan invalid_items)
      }  // akhir: if (!result.saved && !result.migrationRequired)
      // Kembalikan hasil penyimpanan.
      return result
    // Tangkap galat tak terduga.
    } catch (error: any) {
      request.log.error({ err: String(error?.message ?? error) }, '[off-portal/save] gagal menyimpan lowongan privat')  // catat galat
      return reply.status(500).send({ error: 'Gagal menyimpan lowongan pribadi. Coba lagi nanti.', code: 'off_portal_save_failed' })  // 500 off_portal_save_failed
    }
  })  // akhir: app.post('/off-portal/save', async (request, reply) =>

  // GET /api/jobs/:id/channel : menjawab kanal pengiriman lowongan ini. Dipakai frontend untuk menentukan tombol (worker, ekstensi, email, atau manual) sebelum pengguna melamar.
  // Klasifikasi kanal lamaran (public_ats | email_direct | auth_portal | external_web) beserta aturan LinkedIn manual.
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.get('/:id/channel', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Kalau userId kosong berarti pengguna belum login (token tidak sah), jadi hentikan di sini. Balas 401.
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })
    // Ambil id lowongan dari parameter URL `/:id`.
    const { id } = request.params as { id: string }
    // Id tidak sah: balas 404 tanpa menyentuh database.
    if (!validId(id)) return reply.status(404).send({ error: 'Job not found' })

    // Klasifikasi dibungkus try supaya galat menjadi 500 yang rapi.
    try {
      // Tentukan kanal lamaran lowongan ini (resolveApplyChannel di services/apply-channel.ts).
      const channel = await resolveApplyChannel(await getDb(), id, { userId })
      if (!channel) return reply.status(404).send({ error: 'Job not found' })  // lowongan tidak ditemukan: 404
      // Kembalikan kanal beserta aturannya.
      return channel
    // Tangkap galat tak terduga.
    } catch (error: any) {
      return reply.status(500).send({ error: error?.message ?? 'Failed to classify job channel' })  // 500 dengan pesan galat
    }
  })  // akhir: app.get('/:id/channel', async (request, reply) =>
}  // akhir: export async function jobRoutes(app: FastifyInstance, o...
