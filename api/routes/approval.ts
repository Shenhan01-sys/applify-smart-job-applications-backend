// Tipe Fastify: `FastifyInstance` (lingkup server), `FastifyPluginOptions` (opsi plugin), `FastifyReply`/`FastifyRequest` (jawaban dan permintaan).
/*
 * RUTE PERSETUJUAN LAMARAN / HUMAN-IN-THE-LOOP (api/routes/approval.ts)
 *
 * PERAN FILE
 * Inilah jantung prinsip "lamaran tidak pernah terkirim tanpa persetujuan pengguna". Setiap draf lamaran (surat lamaran, jawaban
 * formulir, CV) disimpan sebagai baris `approval_requests` berstatus `pending`. Pengguna melihat kartunya di halaman /approvals,
 * boleh menyunting surat atau jawaban, lalu menyetujui atau menolak. HANYA rute persetujuan ini yang boleh mengubah baris menjadi
 * `approved` dan memasukkan tugas kirim ke antrean (worker atau ekstensi). File ini juga mengurus pemulihan sesudah kirim:
 * "sudah terkirim" (mark-sent), "belum terkirim, ulangi" (not-sent), "tutup" (close), dan klaim pengiriman yang macet.
 *
 * POSISI DI ALUR APPLIFY
 * - Pemanggil: frontend, halaman /approvals dan modal "Lamar dengan AI" (src/components/AIApplyModal.tsx, ApprovalReviewModal.tsx,
 *   AgentManualSubmit.tsx, dan sejenisnya), lewat prefix `/api/approvals` di dalam blok ber-auth api/index.ts.
 * - Memanggil (services/): approval-answers.service.ts (menyiapkan dan menyegarkan kartu jawaban), apply-channel.ts (memutuskan kanal
 *   worker/ekstensi/email/manual), queue.service.ts (memasukkan tugas ke automation_queue), queue-guard.ts (galat bisnis antrean),
 *   extension-consent.ts, rerun-guard.ts, manual-submit-guard.ts, approval-claim-recovery.ts, duplicate-application-guard.ts (cegah
 *   lamar ganda), resume-file.service.ts (CV dari profil), ai-guard.service.ts dan ai-pipeline.service.ts (batas laju dan surat baru),
 *   application-status.service.ts + notifications.service.ts (notifikasi sesudah balasan terkirim).
 * - Yang membaca hasilnya: worker (folder worker/) mengambil baris automation_queue bertipe `apply`; ekstensi mengambil `extension_apply`.
 *   Keduanya memeriksa lagi bahwa persetujuan memang berstatus approved sebelum mengirim.
 *
 * ANALOGI LARAVEL
 * Mirip `ApprovalController` dengan method index/show/store/approve/reject dan beberapa method aksi tambahan, ditambah Policy
 * `where('user_id', auth()->id())` pada setiap query. Pola "update ... where status = pending" setara `Model::where(...)->update(...)`
 * yang mengembalikan jumlah baris terpengaruh, dipakai sebagai kunci optimistik (optimistic locking) supaya dua klik tidak
 * menyetujui dua kali. Hook preHandler di bawah setara `Route::pattern('id', '[0-9a-f-]{36}')` di Laravel.
 *
 * SIKLUS REQUEST FASTIFY UNTUK RUTE DI FILE INI
 * request masuk -> onRequest (CORS) -> parsing JSON -> preHandler `authMiddleware` (api/index.ts) -> preHandler milik plugin ini
 * (menolak `:id` yang bukan UUID dengan 400) -> handler (cek userId, baca baris dengan filter user_id, ubah status, panggil service) ->
 * objek yang di-return jadi JSON -> onSend -> respons. Untuk rute mark-sent ada hook onResponse tambahan yang menjalankan tugas
 * sesudah balasan (notifikasi), supaya pengguna tidak menunggu.
 *
 * ALUR HIDUP SATU PERSETUJUAN (status baris approval_requests)
 * 1. POST /api/approvals membuat baris `pending` (kedaluwarsa 24 jam).
 * 2. Pengguna boleh PATCH surat (/:id/cover-letter) atau jawaban (/:id/answers), atau minta tulis ulang (/:id/regenerate).
 * 3. POST /:id/approve: `pending` -> `approved` (kunci: hanya bila masih pending), lalu antre ke worker atau ekstensi sesuai kanal.
 *    Bila gagal mengantre, status DIKEMBALIKAN ke `pending` (tidak boleh ada approved tanpa tugas).
 * 4. POST /:id/reject: `pending` -> `rejected` plus catatan di application_logs.
 * 5. Sesudah dikirim: /:id/mark-sent, /:id/not-sent, /:id/close, /:id/resolve-claim untuk kasus hasil tak pasti.
 * Status `expired` tidak dibuat oleh timer: kedaluwarsa dibaca "malas" (lazy) dari kolom `expires_at` saat baris disentuh.
 *
 * DAFTAR ISI
 * - `APPROVAL_TTL_MS` (re-export) : masa berlaku persetujuan, 24 jam.
 * - `ApprovalRequest` : tipe bentuk baris persetujuan (tidak dipakai di file ini).
 * - `failServer` : jawaban 500 seragam tanpa membocorkan teks galat database.
 * - `ApprovalRoutesOptions` : opsi plugin untuk tes (`db`, `queue`, `guard` tiruan).
 * - `findPendingApproval`, `expireStalePending`, `isUniqueViolationError` : penolong untuk idempotensi pembuatan persetujuan.
 * - `approvalRoutes` : plugin; hook UUID, penolong refreshAnswers/explainCards/explainCard, dan 16 rute (daftar di komentar tiap rute).
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * - "Bagaimana human-in-the-loop dijamin?" Antrean tugas kirim hanya dibuat dari rute /:id/approve (atau rerun/extension-consent yang
 *   juga mensyaratkan baris approved milik pengguna). `queueService.addApprovedApplyJob` membaca ulang baris persetujuan dari database
 *   (bukan memercayai klien) dan mengisi `approved: true` di payload dari server. Worker memeriksa lagi sebelum menekan tombol kirim, dan
 *   masih membutuhkan ALLOW_REAL_SUBMIT=true.
 * - "Apa yang terjadi bila dua tab menekan Setujui bersamaan?" UPDATE memakai `.eq('status', 'pending')`; hanya satu yang mengubah
 *   baris, yang lain mendapat 0 baris dan dijawab 409. Antrean pun punya pagar tambahan (cek tugas aktif dan indeks unik).
 * - "Kenapa kedaluwarsa dihitung lazy?" Tidak ada pekerjaan terjadwal; baris `pending` yang lewat `expires_at` diabaikan saat dibaca dan
 *   ditandai `expired` saat disentuh. Indeks unik sebagian (`status = 'pending'`) tidak tahu soal kedaluwarsa, sehingga kode
 *   menandai baris basi sebagai expired sebelum menyisipkan persetujuan baru (lihat `expireStalePending`).
 * - "Kenapa semua query diberi `.eq('user_id', userId)`?" Klien Supabase server memakai service role (melewati RLS), jadi filter itu
 *   satu-satunya pagar antarpengguna. Menghapusnya membuat pengguna A bisa menyetujui lamaran pengguna B.
 * - "Kenapa `resume_url` dari klien diabaikan?" Klien bisa mengirim URL CV orang lain. CV selalu diambil server dari profil pengguna
 *   (bucket privat `resumes`).
 */
import { FastifyInstance, FastifyPluginOptions, FastifyReply, FastifyRequest } from 'fastify'
// `QueueService` = kelas pengantre tugas ke tabel automation_queue (dibuat ulang di tes dengan db tiruan); `queueService` = instance bawaan untuk produksi.
import { QueueService, queueService } from '../../services/queue.service.js'
// Dua kelas galat dari penjaga antrean: konflik kanal (persetujuan sudah aktif di antrean lain, HTTP 409) dan batas lamaran per platform tercapai (HTTP 429).
import { ApprovalChannelConflictError, PlatformLimitReachedError } from '../../services/queue-guard.js'
// `decideApprovalDispatch` = memutuskan target eksekusi satu lowongan ('worker', 'extension', 'email_direct', 'manual'); `approvalChannelColumn` = nilai kolom apply_channel untuk target itu.
import { approvalChannelColumn, decideApprovalDispatch, type ApprovalDispatchTarget } from '../../services/apply-channel.js'
// Logika "Lanjutkan di ekstensi": memasukkan tugas extension_apply untuk persetujuan yang sudah disetujui, dan menyimpan pilihan "selalu pakai ekstensi".
import { grantExtensionConsent } from '../../services/extension-consent.js'
// Dari services/approval-answers.service.ts (kartu jawaban formulir pada persetujuan): `coverLetterFromApplication` (ambil surat dari ai_applications),
// `experienceYearsFromAnswers` / `loadDeclaredYears` / `flagExperienceMismatch` / `recomputeExperienceFlag` (menandai kartu bila angka lama pengalaman berbeda dari profil),
// `prepareApprovalAnswers` (menyusun kartu jawaban awal), `refreshPendingApprovals` (menghitung ulang kartu yang masih pending), `sanitizeClientAnswers` (membersihkan jawaban kiriman klien).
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
// Memberi alasan pada kartu pribadi yang terikat negara (mis. sponsor visa) dan membuang kartu lama yang tidak relevan.
import { explainCountryBoundCards } from '../../services/approval-card-reasons.js'
// Penyuntingan satu jawaban: `parseAnswerEdit` (validasi badan), `applyAnswerEdit` (terapkan ke daftar kartu), `markEditableAnswers` (menandai kartu yang boleh disunting di layar).
import { applyAnswerEdit, markEditableAnswers, parseAnswerEdit } from '../../services/approval-answer-edit.js'
// Pipeline AI; di sini hanya diteruskan ke fungsi tulis-ulang surat lamaran.
import { aiPipelineService } from '../../services/ai-pipeline.service.js'
// Penjaga akses AI. Di file ini hanya `checkActionRateLimit` (batas laju per aksi) yang dipakai; `AiAccessError` membawa status dan kode galat batas laju.
import { AiAccessError, aiGuardService, type AiGuardService } from '../../services/ai-guard.service.js'
// Menulis ulang surat lamaran pada persetujuan pending lewat pipeline AI, termasuk menghitung ulang peringatan angka pengalaman.
import { regenerateApprovalCoverLetter } from '../../services/approval-regenerate.service.js'
// Mengambil URL tertandatangan CV pengguna dari bucket privat `resumes`: `resumeUrlForUser` saat persetujuan dibuat, `currentResumeUrlForApproval` untuk menyegarkan saat disetujui.
import { currentResumeUrlForApproval, resumeUrlForUser } from '../../services/resume-file.service.js'
// Aturan "jalankan ulang persetujuan yang sudah disetujui" (tolak bila ada tugas aktif, batasi jumlah ulangan).
import { rerunApproval } from '../../services/rerun-guard.js'
// Mematikan tugas antrean yang macet agar tidak menahan tombol di UI. Versi "Safe" tidak melempar galat.
import { retireStaleApprovalJobsSafe } from '../../services/stale-queue-jobs.js'
// Tiga aksi pemulihan sesudah kirim (tutup, tandai terkirim manual, lapor belum terkirim); aturan dan penulisan database ada di service.
import { closeApproval, markApprovalSent, reportNotSent } from '../../services/manual-submit-guard.js'
// Konstanta masa berlaku persetujuan (24 jam dalam milidetik).
import { APPROVAL_TTL_MS } from '../../services/approval-shared.js'
// Mengirim notifikasi perubahan status lamaran (email/WhatsApp bila diaktifkan pengguna).
import { notifyApplicationStatus } from '../../services/application-status.service.js'
// Layanan notifikasi yang dipakai oleh `notifyApplicationStatus`.
import { notificationsService } from '../../services/notifications.service.js'
// Utilitas "kerjakan sesudah balasan terkirim": `afterReplyFor(request)` mendaftarkan tugas, `runAfterReplyTasks` (dipasang sebagai hook onResponse) menjalankannya.
import { afterReplyFor, runAfterReplyTasks } from '../../services/after-reply.js'
// Type guard: benar bila nilai berupa string berformat UUID. Dipakai agar id yang bukan UUID ditolak sebelum menyentuh Postgres.
import { isUuid } from '../../services/uuid.js'
// Pemulihan "klaim" pengiriman (penanda bahwa worker/ekstensi sedang atau pernah mengirim persetujuan ini): lihat status klaim dan selesaikan klaim yang macet.
import { ClaimRecoveryError, getClaimStatuses, resolveLockedClaim, type ClaimResolution } from '../../services/approval-claim-recovery.js'
// Pemeriksaan kepemilikan lowongan privat: pengguna tidak boleh membuat atau menyetujui persetujuan untuk lowongan privat milik orang lain.
import { isJobAccessibleToUser, selectJobWithVisibility } from '../../services/private-job-access.js'
// Pencegah lamar ganda: `findSubmittedDuplicate` mencari lamaran yang sudah terkirim untuk lowongan/posisi yang sama; `ALREADY_APPLIED_CODE` = kode galat 409 untuk UI.
import { ALREADY_APPLIED_CODE, DuplicateCheckError, duplicateApplicationMessage, findSubmittedDuplicate } from '../../services/duplicate-application-guard.js'

// Re-export: file lain (dan tes) bisa mengimpor APPROVAL_TTL_MS dari modul rute ini tanpa tahu letak aslinya di services/approval-shared.ts.
/** Masa berlaku permintaan persetujuan sejak dibuat: 24 jam (nilainya di services/approval-shared.ts). */
export { APPROVAL_TTL_MS }

/**
 * Bentuk satu baris tabel approval_requests (kolom penting: id, user_id, job_id, job_title, company, platform, cover_letter, answers, resume_url, status, expires_at, ...).
 * Catatan: interface ini dideklarasikan tetapi tidak dipakai di file ini (kode memakai `any` dari Supabase); ia berfungsi sebagai dokumentasi bentuk data.
 * `status` bertipe gabungan literal: 'pending' | 'approved' | 'rejected' | 'expired'.
 */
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

// (Dokumentasi tambahan `failServer`.)
// Parameter: `request` (untuk logger), `reply`, `err` (galat asli), `code` (kode untuk klien; bawaan 'internal_error').
// Nilai kembali: jawaban 500 yang sudah dikirim. Efek samping: menulis satu baris log galat (teks galat, kode database, URL rute).
// Kalau diubah: mengirim `err.message` ke klien akan membocorkan nama tabel/kolom dari galat Postgres.
/**
 * Jawaban 500 untuk semua rute persetujuan: teks galat database tidak pernah sampai ke klien (bisa memuat nama
 * kolom, tabel, atau nilai). Detailnya hanya masuk log server.
 */
function failServer(request: FastifyRequest, reply: FastifyReply, err: unknown, code = 'internal_error') {
  request.log.error({ err: String((err as any)?.message ?? err), dbCode: (err as any)?.code, route: request.routeOptions?.url }, 'approval route failed')
  return reply.status(500).send({ error: 'Terjadi kesalahan pada server', code })
}

// Opsi plugin untuk tes: `db` (klien database tiruan), `queue` (pengantre tiruan), `guard` (hanya method `checkActionRateLimit` dari penjaga AI, lewat `Pick<...>`).
export interface ApprovalRoutesOptions extends FastifyPluginOptions {
  db?: any
  queue?: QueueService
  guard?: Pick<AiGuardService, 'checkActionRateLimit'>
}

// (Dokumentasi tambahan `findPendingApproval`.)
// Parameter: `db` (klien database), `userId`, `jobId`. Nilai kembali: `{ data, error }`; `data` = baris pending terbaru yang belum kedaluwarsa atau null.
// Langkah kerja:
// 1. Rakit query bertahap (query builder): select semua kolom, filter user_id, job_id, status 'pending', `expires_at` lebih besar dari sekarang, urut `created_at` terbaru, batas 1 baris.
//    Padanan SQL: SELECT * FROM approval_requests WHERE user_id = :u AND job_id = :j AND status = 'pending' AND expires_at > now() ORDER BY created_at DESC LIMIT 1.
// 2. Tiap langkah dicek dengan `typeof ... === 'function'` karena klien database TIRUAN di tes tidak selalu punya semua method; di produksi semuanya ada.
// 3. Cek ganda di aplikasi: bila `expires_at` ternyata sudah lewat, anggap tidak ada.
// Kalau diubah: menghapus filter `expires_at` membuat persetujuan basi dianggap aktif dan memblokir persetujuan baru.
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

// (Dokumentasi tambahan `expireStalePending`.)
// Padanan SQL: UPDATE approval_requests SET status = 'expired' WHERE user_id = :u AND job_id = :j AND status = 'pending' AND expires_at <= now().
// Parameter: `db`, `userId`, `jobId`. Nilai kembali: `{ error }` (null bila sukses). Efek samping: mengubah baris approval_requests.
// `res?.error ?? null` = ambil galat bila ada, kalau tidak null (operator `?.` dan `??`).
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

/**
 * Apakah galat database berarti pelanggaran indeks unik (dua persetujuan pending untuk lowongan yang sama).
 * Cara mengenali: kode Postgres '23505' (unique_violation), atau pesan memuat 'duplicate key', atau nama indeks approval_requests_one_pending_per_job.
 * Nilai kembali: boolean; `false` bila tidak ada galat.
 */
function isUniqueViolationError(err: any): boolean {
  if (!err) return false
  const code = String(err.code ?? '')
  const msg = String(err.message ?? '').toLowerCase()
  return code === '23505' || msg.includes('duplicate key') || msg.includes('approval_requests_one_pending_per_job')
}

/**
 * Plugin Fastify untuk kelompok /api/approvals (prefix dipasang di api/index.ts).
 * Parameter: `app` (lingkup server), `opts` (opsi; bawaan `{}`; `db`, `queue`, `guard` hanya diisi tes).
 * Nilai kembali: Promise kosong. Efek samping: memasang satu hook preHandler dan mendaftarkan rute-rute di bawah.
 * Urutan rute penting: path statis seperti `/pending`, `/history`, `/claim-statuses` diprioritaskan oleh Fastify (find-my-way) di atas path berparameter `/:id`, sehingga tidak tertukar.
 */
export async function approvalRoutes(
  app: FastifyInstance,
  opts: ApprovalRoutesOptions = {}
) {
  // Dimuat di dalam handler agar import file ini di tes offline tidak memicu api/index.ts.
  // Klien Supabase malas: `opts.db` bila ada (tes), kalau tidak dynamic import api/index.ts agar meng-import file ini di tes tidak menyalakan server.
  const getDb = async (): Promise<any> => opts.db ?? (await import('../index.js')).supabase
  // Memilih pengantre: dari opsi tes; atau, bila hanya `db` tiruan diberikan, buat QueueService baru di atas db itu; selain itu pakai instance produksi.
  const getQueue = (): QueueService => opts.queue ?? (opts.db ? new QueueService(opts.db as any) : queueService)
  const guard = opts.guard ?? aiGuardService

  // Hook plugin ini (berjalan sesudah authMiddleware induk). `'id' in params` memeriksa apakah rute memakai parameter `:id`.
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

  // `refreshAnswers` = penolong: menghitung ulang kartu jawaban yang bergantung pada Pengaturan/Profil, hanya untuk baris pending.
  // Generics `<T extends Record<string, any>>` artinya fungsi menerima daftar objek bertipe apa pun asal berbentuk objek dan mengembalikan daftar bertipe sama.
  // Parameter ke-5 `refreshPendingApprovals` adalah callback peringatan: `request.log?.warn?.(...)` memakai `?.` dua kali agar aman bila logger atau method tidak ada (tes).
  // STATUS UAT-050: SELESAI | unit+integrasi LOLOS | E2E LOLOS 2026-12-03 oleh Claude (Dealls PT Artra Intra Teknologi, persetujuan cac42502 terkirim, bukti vault 51) | BEKU: jangan ubah
  // Kartu jawaban disimpan sekali saat persetujuan dibuat. Saat dibaca, kartu berbasis pengaturan dihitung ulang dari
  // Pengaturan Otomasi, Profil, dan riwayat kerja pengguna sekarang, dan nilai yang berubah ikut ditulis ke
  // approval_requests.answers (hanya yang masih pending). Tanpa panggilan model. Aturannya di services/approval-answers.service.ts.
  const refreshAnswers = <T extends Record<string, any>>(request: FastifyRequest, db: any, userId: string, rows: T[]): Promise<T[]> =>
    refreshPendingApprovals(db, userId, (request as any).user?.email, rows, (message, err) =>
      request.log?.warn?.({ err: String((err as any)?.message ?? err) }, message)
    )

  // `explainCards` = penolong untuk layar: memberi alasan pada kartu terikat negara lalu menandai kartu yang boleh disunting (`editable`).
  // Hasilnya hanya untuk tampilan, tidak disimpan ke database.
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
  // Versi satu baris dari `explainCards`: bila `row` ada, proses sebagai daftar berisi satu elemen lalu ambil elemen pertama; bila tidak, kembalikan apa adanya.
  const explainCard = async <T extends Record<string, any>>(request: FastifyRequest, db: any, userId: string, row: T): Promise<T> =>
    row ? ((await explainCards(request, db, userId, [row]))[0] ?? row) : row

  // GET /api/approvals/pending : daftar persetujuan pending milik pengguna yang belum kedaluwarsa, terbaru lebih dulu.
  // Padanan SQL: SELECT * FROM approval_requests WHERE user_id = :u AND status = 'pending' AND expires_at > now() ORDER BY created_at DESC.
  // Sebelum dikirim, kartu disegarkan (`refreshAnswers`) lalu diberi alasan (`explainCards`). Galat database dijawab 500 lewat `failServer`.
  // Get pending approvals for user
  app.get('/pending', async (request, reply) => {
    // Pola setiap handler di file ini: `userId` dari `request.user` (diisi authMiddleware); kosong berarti 401. Semua query lalu disaring dengan user_id ini.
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

  // GET /api/approvals/:id : satu persetujuan milik pengguna. 404 bila tidak ada atau milik orang lain (sengaja sama, tidak membocorkan keberadaan).
  // Hanya baris yang masih pending dan belum kedaluwarsa yang disegarkan; riwayat dikembalikan apa adanya.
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

  // POST /api/approvals : membuat persetujuan pending untuk satu lowongan. Dipanggil frontend saat pengguna memilih "Lamar dengan AI".
  // Badan: `{ job_id, application_id?, job_title, company, platform, cover_letter?, answers? }`. Jawaban: baris persetujuan (200).
  // Langkah kerja:
  // 1. Validasi: badan objek, `job_id` wajib (400).
  // 2. Kepemilikan lowongan privat (404 bila milik orang lain); bila `application_id` dikirim, harus milik pengguna ini (400/404).
  // 3. Idempotensi: bila sudah ada persetujuan pending aktif untuk (user, lowongan) kembalikan itu, bukan membuat baru (tab ganda aman).
  // 4. CV diambil dari profil di server; surat diambil dari draf `ai_applications` bila klien tidak mengirim.
  // 5. Cek batas laju aksi 'ai_approval_prepare' (429/503 bila gagal).
  // 6. Siapkan kartu jawaban: dari klien (dibersihkan, keyakinan maks 0.5, selalu `needs_review`) atau dihitung server (`prepareApprovalAnswers`).
  // 7. Tandai ketidakcocokan angka pengalaman, tentukan kanal eksekusi, lalu INSERT. Bila bentrok indeks unik (race), baca ulang pemenang atau bersihkan baris basi lalu coba sekali lagi.
  // Efek samping: INSERT approval_requests; mungkin UPDATE baris basi menjadi expired. Tidak memasukkan tugas ke antrean (itu terjadi saat disetujui).
  // Kalau diubah: memercayai `confidence` dan `resume_url` dari klien membuat skor keyakinan dan CV bisa dipalsukan.
  // Create approval request (called by automation service)
  app.post('/', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })
    }

    // Badan harus objek; `typeof null === 'object'` di JavaScript sehingga `!request.body` dicek lebih dulu.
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
    // Destructuring di atas mengambil enam properti badan. `job_id` dipaksa menjadi string yang di-trim; bukan string berarti kosong dan ditolak.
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
    // Menyimpan id lamaran (ai_applications) hanya bila terbukti milik pengguna ini (cegah mengaitkan persetujuan ke lamaran orang lain).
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
    // Nilai `resume_url` dari klien tidak dibaca sama sekali; variabel ini dibuat server dari profil.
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

    // Bila klien mengirim jawaban siap pakai, dibersihkan lalu keyakinannya dibatasi 0.5 dan `needs_review` dipaksa true (`Math.min` memilih yang terkecil), supaya skor tidak bisa dipalsukan.
    // `'default' as const` = menyempitkan tipe literal menjadi persis 'default'. Bila klien tidak mengirim jawaban, server menghitung sendiri lewat `prepareApprovalAnswers`.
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

    // Angka lama pengalaman: dari kartu jawaban bila ada, kalau tidak dari profil (`??` = pakai nilai kanan hanya bila kiri null/undefined). Dipakai untuk menandai ketidakcocokan dengan surat.
    // STATUS BL-017: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/experience-figure.test.ts) | E2E BELUM
    // Satu angka lama pengalaman: bila surat atau jawaban lain menyebut angka berbeda dari profil (kasus Artra: surat 16 bulan,
    // profil 3 tahun), kartunya ditandai `needs_review` dengan catatan sebelum pengguna menyetujui.
    const figureYears = experienceYearsFromAnswers(preparedAnswers) ?? (await loadDeclaredYears(supabase, userId))
    const storedAnswers = flagExperienceMismatch(preparedAnswers, { coverLetter: cover_letter, figureYears })

    // Kanal eksekusi ('worker' atau 'extension' atau null) ditentukan sejak persetujuan dibuat, dengan fungsi yang sama dengan saat Setujui.
    // STATUS BL-018: SELESAI | unit+integrasi LOLOS | E2E LOLOS 2026-12-03 oleh Claude (Dealls PT Artra Intra Teknologi, persetujuan cac42502 terkirim, bukti vault 51) | BEKU: jangan ubah
    // Kolom apply_channel bernilai bawaan 'worker' di database, jadi persetujuan pending portal login (Dealls, JobStreet, ...)
    // tampak sebagai 'worker' padahal Setujui akan mengantrekannya ke ekstensi. Kanal diputuskan sejak dibuat, dengan fungsi
    // yang sama dengan Setujui. Kolomnya hanya ditulis bila bukan 'worker' (nilai bawaan) dan dilewati bila kolom belum ada.
    const createChannel = approvalChannelColumn(await decideApprovalDispatch(supabase, userId, cleanJobId))
    // Fungsi lokal yang mencoba INSERT. Bila kolom `apply_channel` belum ada di database (kode Postgres 42703 undefined_column atau PostgREST PGRST204), ia mengulang tanpa kolom itu.
    // Kolom `apply_channel` hanya disertakan bila nilainya 'extension' (nilai bawaan database sudah 'worker').
    // `.select()` di ujung INSERT membuat Supabase mengembalikan baris yang dibuat.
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

    // `let` dengan destructuring karena kedua variabel akan ditimpa bila terjadi percobaan ulang di blok race di bawah.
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
          // Destructuring ke variabel yang sudah ada harus dibungkus kurung `( ... )`, kalau tidak JavaScript membaca `{` sebagai blok. Titik koma di depan menghindari kerancuan dengan baris sebelumnya.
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

  // PATCH /api/approvals/:id/cover-letter : menyimpan surat lamaran hasil sunting pengguna.
  // Validasi: tidak kosong, maksimal 25.000 karakter (400). Baris harus milik pengguna (404), masih pending (409), belum kedaluwarsa (410).
  // Efek samping: UPDATE approval_requests (surat, dan kartu bila penanda angka pengalaman berubah) dan salinan surat di ai_applications. Tidak mengirim apa pun.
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
    // `25_000` = pemisah angka (numeric separator) JavaScript; sama dengan 25000.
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

    // `patch` = objek kolom yang akan diubah. Dimulai dari surat; kartu `answers` ditambahkan hanya bila hasil hitung ulang berbeda (dibandingkan lewat JSON.stringify).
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

    // Sinkronkan salinan surat di tabel ai_applications (bila persetujuan ini terkait satu lamaran).
    if (existing.application_id) {
      await db
        .from('ai_applications')
        .update({ cover_letter: nextCoverLetter })
        .eq('id', existing.application_id)
        .eq('user_id', userId)
    }

    return { success: true, approval: updated[0] }
  })

  // PATCH /api/approvals/:id/answers : menyunting satu jawaban formulir pada persetujuan pending.
  // Badan divalidasi `parseAnswerEdit` (jawaban galat berupa objek ber-`error`, dicek lewat `'error' in edit`). Setelah diterapkan, kartu dicek ulang terhadap angka pengalaman, lalu disimpan.
  // Kunci optimistik: UPDATE memakai `.eq('status', 'pending')`; bila 0 baris berubah, dijawab 409 (sudah diproses).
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

    // Menerapkan sunting ke daftar kartu di memori (tanpa database). Hasil gagal berbentuk objek ber-`error` (cek `'error' in applied`).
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

  // POST /api/approvals/:id/approve : INI RUTE YANG MENYETUJUI LAMARAN DAN MEMASUKKANNYA KE ANTREAN KIRIM.
  // Badan (opsional): `{ cover_letter }` = surat versi sunting terakhir di layar review. Jawaban: `{ success, message, queue_job_id, apply_channel }`.
  // Langkah kerja:
  // 1. Baca baris persetujuan: milik pengguna, status 'pending' (404 bila tidak). Bila `expires_at` lewat, tandai expired dan jawab 410.
  // 2. Pastikan ada `job_id` (422) dan lowongan boleh diakses pengguna (404 untuk lowongan privat milik orang lain).
  // 3. `decideApprovalDispatch` menentukan kanal: 'worker', 'extension', 'email_direct', atau 'manual'.
  // 4. Untuk 'worker' dan 'extension', cek lamar ganda (409 bila sudah terkirim ke lowongan/posisi yang sama).
  // 5. UPDATE status -> 'approved' dengan kunci `status = 'pending'` (klik ganda hanya menyetujui sekali; 0 baris = 409). CV disegarkan dari profil; surat sunting disimpan.
  // 6. 'email_direct' dan 'manual' berhenti di sini (tidak diantre). Selain itu antre lewat `addApprovedExtensionApplyJob` atau `addApprovedApplyJob`.
  // 7. Bila antre gagal: konflik kanal dijawab 409; lainnya status dikembalikan ke 'pending' (batas platform 429 dengan Retry-After; selebihnya 500).
  // Efek samping: UPDATE approval_requests, INSERT automation_queue (lewat service), mungkin UPDATE ai_applications.
  // Kalau diubah: menghapus kunci `status = 'pending'` membuka kemungkinan antrean ganda; menghapus pengembalian ke 'pending' membuat persetujuan berstatus approved tanpa tugas di antrean.
  // Approve application
  app.post('/:id/approve', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })
    }

    const { id } = request.params as { id: string }
    const db = await getDb()

    // Check if approval request exists and is still pending
    // Baca baris persetujuan yang akan disetujui. `.single()` = harapkan tepat satu baris; 0 baris dianggap galat dan menjadi 404.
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
    // Blok `{ ... }` di bawah sengaja berdiri sendiri (bare block) supaya variabel `jobRow` dan `jobErr` hanya hidup di dalamnya dan tidak bentrok dengan nama lain.
    // Tujuannya: memeriksa kepemilikan lowongan privat sekaligus mengambil judul dan perusahaan TERBARU dari tabel jobs untuk pesan lamar ganda.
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
    // Badan boleh kosong (`?? {}`). `editedCoverLetter` hanya terisi bila `cover_letter` berupa string tidak kosong; selain itu undefined (surat tidak diganti).
    const body = (request.body ?? {}) as { cover_letter?: unknown }
    const editedCoverLetter =
      typeof body.cover_letter === 'string' && body.cover_letter.trim() ? body.cover_letter : undefined

    // Empat kemungkinan hasil `decideApprovalDispatch`: 'worker' (ATS publik, dikerjakan worker Playwright), 'extension' (portal yang butuh login, dikerjakan ekstensi di browser pengguna),
    // 'email_direct' (kirim email lewat panel Email Apply), 'manual' (hanya dicatat; mis. LinkedIn).
    // Tentukan kanal eksekusi dari metadata lowongan (E2E-01):
    // - `manual` (LinkedIn / manualOnly) & `email_direct`: persetujuan dicatat, TIDAK mengantrekan worker/ekstensi.
    // - `extension`: hanya untuk host portal login / ATS yang didukung ekstensi (bukan `email_direct`).
    // - `worker`: ATS publik atau cadangan bila klasifikasi tidak tersedia.
    // STATUS BL-018: SELESAI | unit+integrasi LOLOS | E2E LOLOS 2026-12-03 oleh Claude (Dealls PT Artra Intra Teknologi, persetujuan cac42502 terkirim, bukti vault 51) | BEKU: jangan ubah
    // Keputusannya satu fungsi (decideApprovalDispatch) yang juga dipakai saat persetujuan dibuat, jadi baris pending dan
    // baris approved selalu memakai aturan yang sama.
    const dispatchTarget: ApprovalDispatchTarget = await decideApprovalDispatch(db, userId, String(requestData.job_id))

    // Hanya jalur yang benar-benar mengirim (worker/ekstensi) yang dicek lamar ganda. `excludeApplicationId` mengecualikan lamaran milik persetujuan ini sendiri dari hitungan duplikat.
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

    // Penyiapan UPDATE persetujuan. `resumePatch` bertipe gabungan (objek berisi resume_url atau objek kosong); bernilai kosong bila CV tidak berubah atau penyegaran gagal (galat ditelan agar tidak menggagalkan persetujuan).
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
    // Kolom yang diubah saat disetujui: status, waktu tinjau, surat sunting (bila ada), dan CV baru (bila berubah). `...(cond ? {a} : {})` = spread kondisional: properti ditambahkan hanya bila syaratnya benar.
    const baseApprovalPatch: Record<string, any> = {
      status: 'approved',
      reviewed_at: new Date().toISOString(),
      ...(editedCoverLetter ? { cover_letter: editedCoverLetter } : {}),
      ...resumePatch,
    }
    // Kanal yang ditulis ke baris. `??` memakai nilai kanan bila kiri null (email_direct/manual): baris yang tadinya 'extension' dikembalikan ke 'worker' agar tidak menyesatkan, sisanya tidak menulis kanal.
    // email_direct dan manual tidak diantre dan tidak menulis kanal; satu-satunya pengecualian: baris yang dibuat sebagai
    // 'extension' tetapi kini bukan portal ekstensi lagi dikembalikan ke nilai bawaan 'worker' supaya tidak menyesatkan.
    const approvedChannel = approvalChannelColumn(dispatchTarget) ?? (requestData.apply_channel === 'extension' ? 'worker' : null)
    const channelPatch = approvedChannel ? { ...baseApprovalPatch, apply_channel: approvedChannel } : baseApprovalPatch
    // Percobaan pertama UPDATE (dengan kanal). `let` karena akan diganti bila perlu mengulang. Query ini mengembalikan id baris yang berubah; daftar kosong berarti sudah diproses pihak lain.
    let approveRes = await db
      .from('approval_requests')
      .update(channelPatch)
      .eq('id', id)
      .eq('user_id', userId)
      .eq('status', 'pending')
      .select('id')

    // Bila kolom `apply_channel` belum ada di database (kode 42703 / PGRST204 atau pesan menyebut apply_channel), ulangi UPDATE tanpa kolom itu (kompatibel dengan database yang belum dimigrasi).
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

    // Destructuring hasil akhir: `updated` = daftar baris yang berubah. Kosong berarti 409: persetujuan sudah diproses (klik ganda atau tab lain).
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

    // Dua target yang berhenti di sini: persetujuan sudah dicatat 'approved' tetapi `queued: false`; frontend yang melanjutkan lewat panel Email Apply atau pengiriman manual.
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

    // Langkah memasukkan tugas ke automation_queue. `addApprovedExtensionApplyJob` / `addApprovedApplyJob` membaca ulang baris persetujuan dari database (bukan dari klien) dan membuat payload dengan `approved: true` dari server.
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
      // Pemulihan saat antre gagal: kembalikan status 'approved' menjadi 'pending' (kunci user_id dan status) supaya pengguna bisa mencoba lagi. Khusus batas platform, jawabannya 429 dan header Retry-After dihitung dari waktu reset (dibulatkan ke atas, minimal 1 detik).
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

  // POST /api/approvals/:id/rerun : menjalankan ulang persetujuan yang sudah disetujui (mis. sesudah pengguna menjawab pertanyaan yang tidak bisa dijawab worker). Seluruh aturan dan penulisan ada di `rerunApproval`; rute hanya meneruskan status dan badan jawabannya.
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

  // POST /api/approvals/:id/extension-consent : badan `{ always?: boolean }`. Dua langkah: (1) `retireStaleApprovalJobsSafe` mematikan tugas macet; (2) `grantExtensionConsent` memasukkan tugas `extension_apply`.
  // `body.always === true` = hanya nilai boolean true yang dianggap "selalu pakai ekstensi".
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

  // POST /api/approvals/:id/mark-sent : pengguna melapor sudah mengirim sendiri di situs lowongan. Opsi `{ onResponse: runAfterReplyTasks }` memasang hook yang menjalankan tugas yang didaftarkan sesudah balasan terkirim.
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
    // `afterReply(fn)` mendaftarkan `fn` untuk dijalankan setelah jawaban dikirim (notifikasi status lamaran), jadi pengguna tidak menunggu pengiriman notifikasi.
    const afterReply = afterReplyFor(request)
    const result = await markApprovalSent(supabase as any, userId, id, new Date(), async (applicationId) => {
      afterReply(() => notifyApplicationStatus(supabase as any, notificationsService, { userId, applicationId }))
    })
    return reply.status(result.status).send(result.body)
  })

  // POST /api/approvals/:id/not-sent : lihat komentar di bawah. Rutenya hanya memanggil `reportNotSent`; aturan ada di services/manual-submit-guard.ts.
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

  // POST /api/approvals/:id/close : lihat komentar di bawah. Rutenya hanya memanggil `closeApproval`.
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

  // POST /api/approvals/:id/reject : menolak lamaran. Badan `{ reason? }`.
  // Langkah: baca baris pending milik pengguna (404 bila tidak), UPDATE status -> 'rejected' dengan alasan (bawaan 'No reason provided'; kunci status pending, 409 bila 0 baris), lalu catat di application_logs (action 'reject') untuk pembelajaran preferensi.
  // Reject application
  app.post('/:id/reject', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })
    }

    const { id } = request.params as { id: string }
    // Destructuring dengan pernyataan tipe: `reason` boleh tidak ada. `reason || 'No reason provided'` memakai teks bawaan bila kosong.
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

  // POST /api/approvals/:id/regenerate : menulis ulang surat dengan model AI sesuai `instructions` pengguna. Tidak mengirim apa pun; pengguna tetap harus menyetujui versi yang tampil.
  // Langkah: cek batas laju aksi 'ai_regenerate', panggil `regenerateApprovalCoverLetter`, kembalikan surat baru + peringatan + kartu yang dihitung ulang.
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
      // Aturan galat: 4xx dan 502 memakai pesan tetap dari service (aman ditampilkan); 5xx lain dijawab generik lewat `failServer` supaya detail internal tidak bocor.
      if (status >= 500 && status !== 502) return failServer(request, reply, error, 'regenerate_failed')
      return reply.status(status).send({ error: error?.message ?? 'Regenerate failed' })
    }
  })

  // POST /api/approvals/claim-statuses : badan `{ approval_ids: [...] }`. Mengembalikan status klaim pengiriman tiap persetujuan (klaim = penanda bahwa ada yang sedang/pernah mengirim). Memakai POST agar daftar id panjang tidak membebani URL.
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

  // POST /api/approvals/:id/resolve-claim : badan `{ resolution }`, salah satu dari dua tindakan di komentar di bawah. Logika di `resolveLockedClaim`.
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

  // GET /api/approvals/history : persetujuan yang sudah selesai (bukan pending), terbaru lebih dulu. Query: `limit` (bawaan 50, maksimal 100), `offset` (bawaan 0).
  // Padanan SQL: SELECT * FROM approval_requests WHERE user_id = :u AND status <> 'pending' ORDER BY reviewed_at DESC NULLS LAST, created_at DESC LIMIT :limit OFFSET :offset.
  // Get approval history
  app.get('/history', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })
    }

    const rawQuery = (request.query ?? {}) as { limit?: unknown; offset?: unknown }
    // Membersihkan `limit` dan `offset` dari query string (selalu teks): ubah ke angka, tolak NaN/negatif, bulatkan ke bawah, dan batasi `limit` maksimal 100 dengan `Math.min`.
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
