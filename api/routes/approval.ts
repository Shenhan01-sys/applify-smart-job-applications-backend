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
  coverLetterFromApplication,  // ambil surat lamaran dari tabel ai_applications
  experienceYearsFromAnswers,  // baca angka tahun pengalaman dari kartu jawaban
  flagExperienceMismatch,  // beri catatan bila angka pengalaman di surat berbeda dari profil
  loadDeclaredYears,  // baca angka tahun pengalaman dari profil pengguna
  prepareApprovalAnswers,  // susun kartu jawaban awal untuk persetujuan baru
  recomputeExperienceFlag,  // hitung ulang penanda pengalaman setelah surat atau jawaban disunting
  refreshPendingApprovals,  // hitung ulang kartu pada persetujuan yang masih pending
  sanitizeClientAnswers,  // bersihkan jawaban kiriman klien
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
  id: string  // id persetujuan (UUID, kunci utama tabel)
  user_id: string  // pemilik persetujuan (id pengguna)
  application_id?: string  // lamaran di ai_applications yang terkait (opsional)
  job_id: string  // lowongan yang dilamar (id di tabel jobs)
  job_title: string  // judul lowongan
  company: string  // nama perusahaan
  platform: string  // platform portal asal lowongan
  cover_letter?: string  // isi surat lamaran (opsional)
  answers?: Array<{  // kartu jawaban formulir (opsional); tiap kartu berisi field di bawah
    question: string  // teks pertanyaan formulir
    answer: string  // jawaban yang akan diisikan
    confidence: number  // skor keyakinan AI, 0 sampai 1
    needs_review: boolean  // true bila pengguna wajib memeriksa kartu ini
  }>
  resume_url?: string  // URL CV bertanda tangan (opsional)
  status: 'pending' | 'approved' | 'rejected' | 'expired'  // status: pending, approved, rejected, atau expired
  expires_at: string  // batas waktu kedaluwarsa (teks tanggal ISO)
  created_at: string  // waktu persetujuan dibuat
  reviewed_at?: string  // waktu pengguna memutuskan (opsional)
  rejection_reason?: string  // alasan penolakan (opsional)
}  // akhir: interface ApprovalRequest

// (Dokumentasi tambahan `failServer`.)
// Parameter: `request` (untuk logger), `reply`, `err` (galat asli), `code` (kode untuk klien; bawaan 'internal_error').
// Nilai kembali: jawaban 500 yang sudah dikirim. Efek samping: menulis satu baris log galat (teks galat, kode database, URL rute).
// Kalau diubah: mengirim `err.message` ke klien akan membocorkan nama tabel/kolom dari galat Postgres.
/**
 * Jawaban 500 untuk semua rute persetujuan: teks galat database tidak pernah sampai ke klien (bisa memuat nama
 * kolom, tabel, atau nilai). Detailnya hanya masuk log server.
 */
function failServer(request: FastifyRequest, reply: FastifyReply, err: unknown, code = 'internal_error') {
  // Catat galat lengkap ke log server (pesan, kode Postgres, URL rute). `String(x ?? y)` memastikan hasilnya teks apa
  // pun bentuk galatnya.
  request.log.error({ err: String((err as any)?.message ?? err), dbCode: (err as any)?.code, route: request.routeOptions?.url }, 'approval route failed')
  // Klien hanya menerima pesan umum dengan status 500 dan `code`, supaya detail internal tidak bocor.
  return reply.status(500).send({ error: 'Terjadi kesalahan pada server', code })
}  // akhir: function failServer(request: FastifyRequest, reply: Fas...

// Opsi plugin untuk tes: `db` (klien database tiruan), `queue` (pengantre tiruan), `guard` (hanya method `checkActionRateLimit` dari penjaga AI, lewat `Pick<...>`).
export interface ApprovalRoutesOptions extends FastifyPluginOptions {
  db?: any  // klien database tiruan untuk tes; bila kosong dipakai Supabase produksi
  queue?: QueueService  // pengantre tiruan untuk tes
  guard?: Pick<AiGuardService, 'checkActionRateLimit'>  // penjaga AI; hanya method checkActionRateLimit yang dibutuhkan
}  // akhir: export interface ApprovalRoutesOptions extends FastifyP...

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
  db: any,  // klien database (Supabase atau tiruan di tes)
  userId: string,  // pemilik persetujuan
  jobId: string  // lowongan yang dicari
): Promise<{ data: any | null; error: any | null }> {  // hasil: baris pending terbaru atau null, ditambah galat bila ada
  // Mulai query ke tabel approval_requests. Ini query builder Supabase: belum dikirim ke database sampai di-`await`.
  const approvalLookup = db.from('approval_requests')
  // Penjaga untuk db tiruan di tes: bila builder tidak punya method select, anggap tidak ada baris.
  if (!approvalLookup || typeof approvalLookup.select !== 'function') {
    return { data: null, error: null }  // kembalikan "tidak ada data, tidak ada galat"
  }
  // Waktu sekarang berformat ISO, dipakai untuk membandingkan expires_at.
  const nowIso = new Date().toISOString()
  // Susun filter: WHERE user_id = :u AND job_id = :j AND status = 'pending'.
  const pendingQuery = approvalLookup
    .select('*')  // SELECT * (semua kolom)
    .eq('user_id', userId)  // AND user_id = :userId (hanya milik pengguna ini)
    .eq('job_id', jobId)  // AND job_id = :jobId (lowongan yang sama)
    .eq('status', 'pending')  // AND status = 'pending' (belum diputuskan)
  // Tambah AND expires_at > now() bila builder mendukung `.gt` (builder tiruan di tes bisa tidak punya).
  const filteredQuery = typeof pendingQuery?.gt === 'function' ? pendingQuery.gt('expires_at', nowIso) : pendingQuery
  // Urutkan terbaru dulu (ORDER BY created_at DESC) bila builder mendukung `.order`.
  const orderedQuery =
    typeof filteredQuery?.order === 'function'  // apakah `.order` tersedia?
      ? filteredQuery.order('created_at', { ascending: false })  // ya: ORDER BY created_at DESC
      : filteredQuery  // tidak: pakai apa adanya
  // LIMIT 1 bila builder mendukung `.limit`; satu baris cukup karena hanya yang terbaru yang dibutuhkan.
  const limitedQuery = typeof orderedQuery?.limit === 'function' ? orderedQuery.limit(1) : orderedQuery
  // Jalankan query. `maybeSingle()` = 0 atau 1 baris, kosong bukan galat; builder tiruan tanpa method itu langsung
  // ditunggu (`await`).
  const res = typeof limitedQuery?.maybeSingle === 'function' ? await limitedQuery.maybeSingle() : await limitedQuery
  // Database melaporkan galat: teruskan galatnya, data dikosongkan.
  if (res?.error) return { data: null, error: res.error }
  // Ambil barisnya: hasil bisa array (tiruan tes) atau satu objek (maybeSingle).
  const row = Array.isArray(res?.data) ? res.data[0] : res?.data
  // Tidak ada baris pending: data null tanpa galat.
  if (!row) return { data: null, error: null }
  // Pemeriksaan kedua di sisi aplikasi: expires_at yang sudah lewat dianggap tidak ada.
  if (row.expires_at && Date.parse(String(row.expires_at)) <= Date.now()) {
    return { data: null, error: null }  // kedaluwarsa, anggap tidak ada
  }
  // Ada baris pending yang masih berlaku: kembalikan.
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
  // Menandai pending yang sudah lewat expires_at menjadi 'expired' supaya slot indeks unik (satu pending per lowongan)
  // terlepas.
  const res = await db
    .from('approval_requests')  // UPDATE approval_requests
    .update({ status: 'expired' })  // SET status = 'expired'
    .eq('user_id', userId)  // WHERE user_id = :userId
    .eq('job_id', jobId)  // AND job_id = :jobId
    .eq('status', 'pending')  // AND status = 'pending'
    .lte('expires_at', new Date().toISOString())  // AND expires_at <= now()
  // Kembalikan hanya galatnya (null bila sukses); `?.` dan `??` mengamankan hasil yang kosong.
  return { error: res?.error ?? null }
}  // akhir: async function expireStalePending(db: any, userId: stri...

/**
 * Apakah galat database berarti pelanggaran indeks unik (dua persetujuan pending untuk lowongan yang sama).
 * Cara mengenali: kode Postgres '23505' (unique_violation), atau pesan memuat 'duplicate key', atau nama indeks approval_requests_one_pending_per_job.
 * Nilai kembali: boolean; `false` bila tidak ada galat.
 */
function isUniqueViolationError(err: any): boolean {
  // Tidak ada galat: bukan pelanggaran unik.
  if (!err) return false
  // Kode galat Postgres sebagai teks ('' bila tidak ada). 23505 = unique_violation.
  const code = String(err.code ?? '')
  // Pesan galat huruf kecil agar perbandingan teks tidak peka huruf besar-kecil.
  const msg = String(err.message ?? '').toLowerCase()
  // Pelanggaran unik bila kodenya 23505, atau pesannya menyebut "duplicate key", atau menyebut nama indeks unik
  // persetujuan.
  return code === '23505' || msg.includes('duplicate key') || msg.includes('approval_requests_one_pending_per_job')
}  // akhir: function isUniqueViolationError(err: any): boolean

/**
 * Plugin Fastify untuk kelompok /api/approvals (prefix dipasang di api/index.ts).
 * Parameter: `app` (lingkup server), `opts` (opsi; bawaan `{}`; `db`, `queue`, `guard` hanya diisi tes).
 * Nilai kembali: Promise kosong. Efek samping: memasang satu hook preHandler dan mendaftarkan rute-rute di bawah.
 * Urutan rute penting: path statis seperti `/pending`, `/history`, `/claim-statuses` diprioritaskan oleh Fastify (find-my-way) di atas path berparameter `/:id`, sehingga tidak tertukar.
 */
export async function approvalRoutes(
  app: FastifyInstance,  // instance Fastify tempat rute didaftarkan
  opts: ApprovalRoutesOptions = {}  // opsi untuk tes (db, queue, guard)
) {
  // Dimuat di dalam handler agar import file ini di tes offline tidak memicu api/index.ts.
  // Klien Supabase malas: `opts.db` bila ada (tes), kalau tidak dynamic import api/index.ts agar meng-import file ini di tes tidak menyalakan server.
  const getDb = async (): Promise<any> => opts.db ?? (await import('../index.js')).supabase
  // Memilih pengantre: dari opsi tes; atau, bila hanya `db` tiruan diberikan, buat QueueService baru di atas db itu; selain itu pakai instance produksi.
  const getQueue = (): QueueService => opts.queue ?? (opts.db ? new QueueService(opts.db as any) : queueService)
  // Penjaga AI: dari opsi tes, kalau tidak ada pakai instance produksi.
  const guard = opts.guard ?? aiGuardService

  // Hook plugin ini (berjalan sesudah authMiddleware induk). `'id' in params` memeriksa apakah rute memakai parameter `:id`.
  // Semua rute `/:id/*` menerima id persetujuan. Id yang bukan UUID ditolak 400 sebelum menyentuh Postgres (kolom
  // bertipe uuid melempar galat sintaks, yang dulu menjadi 500 berisi teks galat database). Pengguna tanpa login
  // dibiarkan lewat ke handler supaya tetap dijawab 401.
  app.addHook('preHandler', async (request, reply) => {
    // `params` = parameter URL rute (mis. `{ id }`); bisa undefined pada rute tanpa parameter.
    const params = request.params as Record<string, unknown> | undefined
    // Tolak bila rute punya `:id`, pengguna sudah login, tetapi id bukan UUID.
    if (params && 'id' in params && (request as any).user?.id && !isUuid(params.id)) {
      return reply.status(400).send({ error: 'ID persetujuan tidak valid', code: 'invalid_id' })  // 400: id bukan UUID, ditolak sebelum menyentuh Postgres
    }
    // Lolos: kembalikan undefined supaya Fastify lanjut ke handler rute.
    return undefined
  })  // akhir: app.addHook('preHandler', async (request, reply) =>

  // `refreshAnswers` = penolong: menghitung ulang kartu jawaban yang bergantung pada Pengaturan/Profil, hanya untuk baris pending.
  // Generics `<T extends Record<string, any>>` artinya fungsi menerima daftar objek bertipe apa pun asal berbentuk objek dan mengembalikan daftar bertipe sama.
  // Parameter ke-5 `refreshPendingApprovals` adalah callback peringatan: `request.log?.warn?.(...)` memakai `?.` dua kali agar aman bila logger atau method tidak ada (tes).
  // STATUS UAT-050: SELESAI | unit+integrasi LOLOS | E2E LOLOS 2026-12-03 oleh Claude (Dealls PT Artra Intra Teknologi, persetujuan cac42502 terkirim, bukti vault 51) | BEKU: jangan ubah
  // Kartu jawaban disimpan sekali saat persetujuan dibuat. Saat dibaca, kartu berbasis pengaturan dihitung ulang dari
  // Pengaturan Otomasi, Profil, dan riwayat kerja pengguna sekarang, dan nilai yang berubah ikut ditulis ke
  // approval_requests.answers (hanya yang masih pending). Tanpa panggilan model. Aturannya di services/approval-answers.service.ts.
  const refreshAnswers = <T extends Record<string, any>>(request: FastifyRequest, db: any, userId: string, rows: T[]): Promise<T[]> =>
    refreshPendingApprovals(db, userId, (request as any).user?.email, rows, (message, err) =>  // hitung ulang kartu pending (butuh db, id dan email pengguna)
      request.log?.warn?.({ err: String((err as any)?.message ?? err) }, message)  // callback: catat peringatan di log bila perhitungan gagal
    )

  // `explainCards` = penolong untuk layar: memberi alasan pada kartu terikat negara lalu menandai kartu yang boleh disunting (`editable`).
  // Hasilnya hanya untuk tampilan, tidak disimpan ke database.
  // STATUS UAT-049: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/country-bound-cards.test.ts, tests/integration/approvals.test.ts) | E2E BELUM
  // Kartu pribadi terikat negara (sponsor visa) diberi alasan, dan kartu lama yang tidak relevan dibuang dari tampilan.
  // Dihitung saat dikirim ke layar, tidak disimpan (lihat services/approval-card-reasons.ts).
  // STATUS UAT-062: SELESAI | unit+integrasi LOLOS | E2E LOLOS 2026-12-04 oleh Claude (kartu persetujuan Manatal Team Online IT Tester (Yogyakarta), jawaban disunting lalu terkirim, persetujuan cd5d59ff, bukti vault 51) | BEKU: jangan ubah
  // Kartu yang boleh disunting ditandai `editable` pada baris pending (hanya untuk layar, tidak disimpan).
  const explainCards = async <T extends Record<string, any>>(request: FastifyRequest, db: any, userId: string, rows: T[]): Promise<T[]> =>
    markEditableAnswers(  // tandai kartu yang boleh disunting (editable)
      await explainCountryBoundCards(db, userId, rows, (message, err) =>  // beri alasan pada kartu terikat negara
        request.log?.warn?.({ err: String((err as any)?.message ?? err) }, message)  // callback: catat peringatan di log bila gagal
      )
    )
  // Versi satu baris dari `explainCards`: bila `row` ada, proses sebagai daftar berisi satu elemen lalu ambil elemen pertama; bila tidak, kembalikan apa adanya.
  const explainCard = async <T extends Record<string, any>>(request: FastifyRequest, db: any, userId: string, row: T): Promise<T> =>
    row ? ((await explainCards(request, db, userId, [row]))[0] ?? row) : row  // satu baris: proses sebagai daftar berisi satu elemen, ambil hasil pertamanya

  // GET /api/approvals/pending : daftar persetujuan pending milik pengguna yang belum kedaluwarsa, terbaru lebih dulu.
  // Padanan SQL: SELECT * FROM approval_requests WHERE user_id = :u AND status = 'pending' AND expires_at > now() ORDER BY created_at DESC.
  // Sebelum dikirim, kartu disegarkan (`refreshAnswers`) lalu diberi alasan (`explainCards`). Galat database dijawab 500 lewat `failServer`.
  // Get pending approvals for user
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.get('/pending', async (request, reply) => {
    // Pola setiap handler di file ini: `userId` dari `request.user` (diisi authMiddleware); kosong berarti 401. Semua query lalu disaring dengan user_id ini.
    const userId = (request as any).user?.id
    // Kalau userId kosong berarti pengguna belum login (token tidak sah), jadi hentikan di sini.
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })  // balas 401 Unauthorized
    }

    // Ambil klien database lewat getDb (Supabase service role di produksi, db tiruan di tes).
    const db = await getDb()
    // Query: SELECT * FROM approval_requests WHERE user_id = :u AND status = 'pending' AND expires_at > now() ORDER BY
    // created_at DESC. Hasil dipecah menjadi `data` (baris) dan `error`.
    const { data, error } = await db
      .from('approval_requests')  // FROM approval_requests
      .select('*')  // SELECT * (semua kolom)
      .eq('user_id', userId)  // WHERE user_id = :userId (hanya milik pengguna ini)
      .eq('status', 'pending')  // AND status = 'pending'
      .gt('expires_at', new Date().toISOString())  // AND expires_at > sekarang (belum kedaluwarsa)
      .order('created_at', { ascending: false })  // ORDER BY created_at DESC (terbaru dulu)

    // Kalau query database gagal, hentikan dan balas 500 lewat failServer.
    if (error) {
      return failServer(request, reply, error)  // balas 500 lewat failServer (detail galat hanya masuk log)
    }

    // Hitung ulang kartu jawaban (refreshAnswers), beri alasan kartu (explainCards), lalu kembalikan arraynya. `data ||
    // []` = array kosong bila data null.
    return await explainCards(request, db, userId, await refreshAnswers(request, db, userId, data || []))
  })  // akhir: app.get('/pending', async (request, reply) =>

  // GET /api/approvals/:id : satu persetujuan milik pengguna. 404 bila tidak ada atau milik orang lain (sengaja sama, tidak membocorkan keberadaan).
  // Hanya baris yang masih pending dan belum kedaluwarsa yang disegarkan; riwayat dikembalikan apa adanya.
  // Get single approval request
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.get('/:id', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Kalau userId kosong berarti pengguna belum login (token tidak sah), jadi hentikan di sini.
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })  // balas 401 Unauthorized
    }

    // Ambil id persetujuan dari parameter URL `/:id`.
    const { id } = request.params as { id: string }

    // Ambil klien database lewat getDb (Supabase service role di produksi, db tiruan di tes).
    const db = await getDb()
    // Query: SELECT * FROM approval_requests WHERE id = :id AND user_id = :u. `.single()` = harus tepat satu baris, nol
    // baris dianggap galat.
    const { data, error } = await db
      .from('approval_requests')  // FROM approval_requests
      .select('*')  // SELECT *
      .eq('id', id)  // WHERE id = :id
      .eq('user_id', userId)  // AND user_id = :userId (pengguna lain tidak bisa membaca)
      .single()  // tepat satu baris; kosong dihitung galat

    // Galat (tidak ketemu atau milik orang lain): balas 404 yang sama untuk keduanya.
    if (error) {
      return reply.status(404).send({ error: 'Approval request not found' })  // 404 Not Found
    }

    // Hanya persetujuan yang masih bisa disetujui yang disegarkan; riwayat (approved, rejected, expired) dikembalikan apa adanya.
    if (data?.status === 'pending' && !(data.expires_at && Date.parse(String(data.expires_at)) <= Date.now())) {
      return await explainCard(request, db, userId, (await refreshAnswers(request, db, userId, [data]))[0])  // segarkan kartu, beri alasan, lalu kembalikan
    }
    // Persetujuan yang sudah diputuskan atau kedaluwarsa: kembalikan baris apa adanya.
    return data
  })  // akhir: app.get('/:id', async (request, reply) =>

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
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.post('/', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Kalau userId kosong berarti pengguna belum login (token tidak sah), jadi hentikan di sini.
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })  // balas 401 Unauthorized
    }

    // Badan harus objek; `typeof null === 'object'` di JavaScript sehingga `!request.body` dicek lebih dulu.
    if (!request.body || typeof request.body !== 'object') {
      return reply.status(400).send({ error: 'ID lowongan wajib diisi', code: 'job_id_required' })  // 400: badan kosong dianggap id lowongan belum diisi
    }
    // Ambil enam field dari badan permintaan (destructuring). `as any` melewati pengecekan tipe karena bentuk badan
    // tidak dideklarasikan.
    const {
      job_id,  // id lowongan (wajib)
      application_id,  // id lamaran ai_applications (opsional)
      job_title,  // judul lowongan
      company,  // nama perusahaan
      platform,  // platform portal
      answers,  // jawaban kiriman klien (opsional)
    } = request.body as any  // sumber: badan JSON permintaan
    // Destructuring di atas mengambil enam properti badan. `job_id` dipaksa menjadi string yang di-trim; bukan string berarti kosong dan ditolak.
    const cleanJobId = typeof job_id === 'string' ? job_id.trim() : ''
    // Id lowongan kosong setelah trim: tolak 400.
    if (!cleanJobId) {
      return reply.status(400).send({ error: 'ID lowongan wajib diisi', code: 'job_id_required' })  // 400 job_id_required
    }

    // Klien database; di file ini variabelnya bernama `supabase`.
    const supabase = await getDb()

    // Prioritas tinggi Gelombang 5: periksa kepemilikan lowongan privat lewat service role
    // (404 untuk lowongan privat milik pengguna lain; tetap aman sebelum kolom visibility & created_by ada).
    const { data: jobRow, error: jobErr } = await selectJobWithVisibility(supabase, cleanJobId, 'id')
    // Galat saat membaca lowongan: balas 500.
    if (jobErr) {
      return failServer(request, reply, jobErr)  // balas 500 lewat failServer (detail galat hanya masuk log)
    }
    // Lowongan tidak ada, atau privat milik pengguna lain: balas 404 yang sama.
    if (!jobRow || !isJobAccessibleToUser(jobRow, userId)) {
      return reply.status(404).send({ error: 'Job not found' })  // 404 Not Found
    }

    // F-21: bila klien mengirim application_id, pastikan baris ai_applications itu memang milik pengguna ini.
    // Menyimpan id lamaran (ai_applications) hanya bila terbukti milik pengguna ini (cegah mengaitkan persetujuan ke lamaran orang lain).
    let ownedApplicationId: string | null = null
    // Hanya bila klien mengirim application_id berupa string tidak kosong.
    if (typeof application_id === 'string' && application_id.trim()) {
      const candidateAppId = application_id.trim()  // buang spasi di tepi
      // Bukan format UUID: tolak 400 sebelum menyentuh Postgres.
      if (!isUuid(candidateAppId)) {
        return reply.status(400).send({ error: 'ID lamaran tidak valid', code: 'invalid_application_id' })  // 400 invalid_application_id
      }
      // Query: SELECT id FROM ai_applications WHERE id = :appId AND user_id = :u. Hasil dipecah menjadi `appRow` dan
      // `appErr`.
      const { data: appRow, error: appErr } = await supabase
        .from('ai_applications')  // FROM ai_applications
        .select('id')  // SELECT id
        .eq('id', candidateAppId)  // WHERE id = :candidateAppId
        .eq('user_id', userId)  // AND user_id = :userId (harus milik pengguna ini)
        .maybeSingle()  // 0 atau 1 baris; kosong bukan galat
      if (appErr) return failServer(request, reply, appErr)  // galat database: balas 500
      if (!appRow) return reply.status(404).send({ error: 'Application not found' })  // lamaran tidak ada atau milik orang lain: 404
      ownedApplicationId = appRow.id  // simpan id lamaran yang terbukti milik pengguna
    }  // akhir: if (typeof application_id === 'string' && application_i...

    // E2E-05: idempotensi persetujuan tertunda di server per (user_id, job_id) agar tab ganda tidak membuat dua antrean.
    const { data: existingRow, error: existingErr } = await findPendingApproval(supabase, userId, cleanJobId)
    // Galat saat mencari persetujuan pending yang sudah ada: balas 500.
    if (existingErr) {
      return failServer(request, reply, existingErr)  // balas 500 lewat failServer (detail galat hanya masuk log)
    }
    // Sudah ada persetujuan pending untuk lowongan ini: kembalikan yang itu (idempoten), jangan buat baru.
    if (existingRow) {
      return await explainCard(request, supabase, userId, existingRow)  // kembalikan baris yang sudah ada
    }

    // resume_url kiriman klien diabaikan. CV diambil dari profil pengguna (bucket privat `resumes`).
    // Nilai `resume_url` dari klien tidak dibaca sama sekali; variabel ini dibuat server dari profil.
    const resume_url = await resumeUrlForUser(supabase as any, userId)
    // Surat dari klien (bila ada). `let` karena nilainya bisa diganti di bawah dengan surat dari ai_applications.
    let cover_letter = (request.body as any)?.cover_letter as string | undefined

    // Surat tidak dikirim tetapi draf AI ada: pakai surat dari ai_applications milik pengguna ini.
    if (!(typeof cover_letter === 'string' && cover_letter.trim()) && ownedApplicationId) {
      cover_letter = (await coverLetterFromApplication(supabase, userId, ownedApplicationId)) ?? cover_letter  // ambil surat dari ai_applications milik pengguna; `??` = pakai surat lama bila hasilnya null
    }

    // Masa berlaku persetujuan: 24 jam (APPROVAL_TTL_MS). Satu jam terlalu pendek: pengguna sering baru membuka
    // halaman Persetujuan sesudahnya (uji Binance 23 November 2026, persetujuan kedaluwarsa sebelum diklik).
    const expiresAt = new Date(Date.now() + APPROVAL_TTL_MS).toISOString()

    // E2E-05: batas laju selalu diperiksa di server meski klien mengirim `answers` siap pakai, dan jawaban dari klien
    // selalu ditandai `needs_review: true` dengan keyakinan maksimal 0.5 agar skor keyakinan tidak bisa dipalsukan.
    try {
      // Periksa batas laju aksi 'ai_approval_prepare' untuk pengguna ini; melempar AiAccessError bila terlampaui.
      await guard.checkActionRateLimit(userId, 'ai_approval_prepare', '/api/approvals')
    // Tangkap galat dari pemeriksaan batas laju.
    } catch (err: any) {
      // Galat batas laju (AiAccessError) sudah membawa status dan kode yang siap dikirim ke klien.
      if (err instanceof AiAccessError) {
        if (err.extra.retryAfterSec) reply.header('Retry-After', String(err.extra.retryAfterSec))  // beri tahu klien berapa detik harus menunggu (header Retry-After)
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })  // balas dengan status batas laju dan pesan dari galat itu
      }
      // Galat lain (mis. database batas laju bermasalah): gagal tertutup, balas 503.
      return reply.status(503).send({ error: 'Batas laju AI gagal diperiksa' })
    }  // akhir: catch (err: any)

    // Bila klien mengirim jawaban siap pakai, dibersihkan lalu keyakinannya dibatasi 0.5 dan `needs_review` dipaksa true (`Math.min` memilih yang terkecil), supaya skor tidak bisa dipalsukan.
    // `'default' as const` = menyempitkan tipe literal menjadi persis 'default'. Bila klien tidak mengirim jawaban, server menghitung sendiri lewat `prepareApprovalAnswers`.
    const clientAnswers = sanitizeClientAnswers(answers)
    // Pilih jawaban: dari klien (sudah dibersihkan) atau hitung sendiri di server.
    const preparedAnswers =
      clientAnswers.length > 0  // apakah klien mengirim jawaban?
        ? clientAnswers.map((a) => ({  // ya: salin tiap kartu dengan batasan di bawah
            ...a,  // `...a` = salin semua field kartu asli
            confidence: Math.min(a.confidence, 0.5),  // keyakinan dibatasi maksimal 0.5
            needs_review: true,  // paksa ditandai perlu ditinjau
            source: 'default' as const,  // sumber kartu: 'default'
          }))
        : await prepareApprovalAnswers(supabase, {  // tidak: server menyusun kartu sendiri dari profil dan pengaturan
            userId,  // pemilik
            email: (request as any).user?.email,  // email pengguna
            jobId: cleanJobId,  // lowongan
            jobTitle: job_title,  // judul lowongan
            company,  // perusahaan
          })

    // Angka lama pengalaman: dari kartu jawaban bila ada, kalau tidak dari profil (`??` = pakai nilai kanan hanya bila kiri null/undefined). Dipakai untuk menandai ketidakcocokan dengan surat.
    // STATUS BL-017: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/experience-figure.test.ts) | E2E BELUM
    // Satu angka lama pengalaman: bila surat atau jawaban lain menyebut angka berbeda dari profil (kasus Artra: surat 16 bulan,
    // profil 3 tahun), kartunya ditandai `needs_review` dengan catatan sebelum pengguna menyetujui.
    const figureYears = experienceYearsFromAnswers(preparedAnswers) ?? (await loadDeclaredYears(supabase, userId))
    // Beri catatan pada kartu pengalaman bila angka di surat berbeda dari profil; hasilnya yang disimpan di kolom
    // answers.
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
      // Baris yang akan dimasukkan ke tabel approval_requests (satu objek = satu baris tabel).
      const row = {
        user_id: userId,  // pemilik, diambil dari token (bukan dari klien)
        job_id: cleanJobId,  // lowongan yang dilamar
        application_id: ownedApplicationId,  // id lamaran terkait yang sudah diverifikasi; null bila tidak ada
        job_title,  // judul lowongan
        company,  // perusahaan
        platform,  // platform
        cover_letter,  // isi surat lamaran
        answers: storedAnswers,  // kartu jawaban yang sudah ditandai
        // URL CV bertanda tangan, dibuat server dari profil.
        resume_url,
        status: 'pending',  // status awal: menunggu keputusan pengguna
        expires_at: expiresAt,  // batas kedaluwarsa (24 jam dari sekarang)
      }  // akhir: const row =
      // Sertakan apply_channel hanya bila 'extension' (bawaan database sudah 'worker'). `...row` menyalin semua field
      // lalu menambah satu.
      const withChannel = createChannel === 'extension' ? { ...row, apply_channel: createChannel } : row
      // Jalankan INSERT lalu `.select()` agar baris yang dibuat dikembalikan. Padanan SQL: INSERT INTO approval_requests
      // (...) VALUES (...) RETURNING *.
      let res = await supabase.from('approval_requests').insert(withChannel).select()
      // Cadangan bila kolom apply_channel belum ada di database: kalau INSERT gagal, kita tadi memang menambah kolom
      // itu, dan galatnya berarti "kolom tidak ada", ulangi tanpa kolom itu.
      if (
        res.error &&  // INSERT gagal
        withChannel !== row &&  // dan tadi memang menambahkan apply_channel
        (res.error.code === '42703' || res.error.code === 'PGRST204' || /apply_channel/i.test(String(res.error.message ?? '')))  // kode kolom tidak ada, atau pesan menyebut apply_channel
      ) {
        res = await supabase.from('approval_requests').insert(row).select()  // ulangi INSERT tanpa kolom apply_channel
      }
      // Kembalikan hasil INSERT (`data` dan `error`) ke pemanggil.
      return res
    }  // akhir: const insertApproval = async () =>

    // `let` dengan destructuring karena kedua variabel akan ditimpa bila terjadi percobaan ulang di blok race di bawah.
    let { data, error } = await insertApproval()

    // INSERT gagal karena indeks unik: tab lain baru saja membuat persetujuan pending untuk lowongan yang sama (race
    // condition).
    if (error && isUniqueViolationError(error)) {
      // Tutup race (indeks unik approval_requests_one_pending_per_job): tab/permintaan paralel yang kena 23505
      // membaca ulang baris pending pemenang milik pengguna ini (selalu terkunci user_id) dan mengembalikannya
      // dengan 200, bukan 500.
      const raced = await findPendingApproval(supabase, userId, cleanJobId)
      // Pemenang race ditemukan: kembalikan 200 dengan baris itu.
      if (!raced.error && raced.data) {
        return reply.status(200).send(await explainCard(request, supabase, userId, raced.data))  // 200 berisi persetujuan milik pemenang race
      }
      // Tidak ada pending aktif: slot indeks ditahan pending kedaluwarsa (status baru berubah saat disentuh).
      // Lepaskan lalu coba sisipkan sekali lagi. Kalah race lagi pada percobaan ini tetap membaca ulang pemenangnya.
      if (!raced.error) {
        // Lepaskan pending yang sudah kedaluwarsa (status jadi 'expired') agar slot indeks kosong.
        const swept = await expireStalePending(supabase, userId, cleanJobId)
        // Pelepasan berhasil: coba INSERT sekali lagi.
        if (!swept.error) {
          // Destructuring ke variabel yang sudah ada harus dibungkus kurung `( ... )`, kalau tidak JavaScript membaca `{` sebagai blok. Titik koma di depan menghindari kerancuan dengan baris sebelumnya.
          ;({ data, error } = await insertApproval())
          // Masih kena indeks unik: berarti ada pemenang baru, baca ulang.
          if (error && isUniqueViolationError(error)) {
            // Baca ulang baris pending milik pengguna ini.
            const again = await findPendingApproval(supabase, userId, cleanJobId)
            // Pemenang ditemukan: kembalikan.
            if (!again.error && again.data) {
              return reply.status(200).send(await explainCard(request, supabase, userId, again.data))  // 200 berisi baris pemenang
            }
          }  // akhir: if (error && isUniqueViolationError(error))
        }  // akhir: if (!swept.error)
      }  // akhir: if (!raced.error)
    }  // akhir: if (error && isUniqueViolationError(error))

    // Galat lain pada INSERT: balas 500.
    if (error) {
      return failServer(request, reply, error)  // balas 500 lewat failServer (detail galat hanya masuk log)
    }

    // TODO: Send Telegram notification if user has Telegram linked
    // await sendTelegramApprovalNotification(userId, data[0])

    // Kembalikan baris yang baru dibuat. `data?.[0]` = elemen pertama (INSERT dengan `.select()` mengembalikan array);
    // `?.` aman bila kosong.
    return data?.[0] ? await explainCard(request, supabase, userId, data[0]) : data?.[0]
  })  // akhir: app.post('/', async (request, reply) =>

  // PATCH /api/approvals/:id/cover-letter : menyimpan surat lamaran hasil sunting pengguna.
  // Validasi: tidak kosong, maksimal 25.000 karakter (400). Baris harus milik pengguna (404), masih pending (409), belum kedaluwarsa (410).
  // Efek samping: UPDATE approval_requests (surat, dan kartu bila penanda angka pengalaman berubah) dan salinan surat di ai_applications. Tidak mengirim apa pun.
  // E2E-04: sinkronkan sunting / tulis ulang surat lamaran dari AIApplyModal ke persetujuan yang masih tertunda.
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.patch('/:id/cover-letter', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Kalau userId kosong berarti pengguna belum login (token tidak sah), jadi hentikan di sini.
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })  // balas 401 Unauthorized
    }

    // Ambil id persetujuan dari parameter URL `/:id`.
    const { id } = request.params as { id: string }
    // Ambil teks surat dari badan permintaan; `?.` aman bila body kosong.
    const rawLetter = (request.body as any)?.cover_letter
    // Rapikan spasi di tepi; bila bukan string dianggap kosong.
    const nextCoverLetter = typeof rawLetter === 'string' ? rawLetter.trim() : ''
    // Surat kosong: tolak 400.
    if (!nextCoverLetter) {
      return reply.status(400).send({ error: 'Surat lamaran tidak boleh kosong', code: 'invalid_cover_letter' })  // 400 invalid_cover_letter
    }
    // `25_000` = pemisah angka (numeric separator) JavaScript; sama dengan 25000.
    if (nextCoverLetter.length > 25_000) {
      return reply.status(400).send({ error: 'Surat lamaran terlalu panjang (maksimal 25.000 karakter)', code: 'cover_letter_too_long' })  // 400 cover_letter_too_long
    }

    // Ambil klien database lewat getDb (Supabase service role di produksi, db tiruan di tes).
    const db = await getDb()
    // Query: SELECT id, status, expires_at, application_id, answers FROM approval_requests WHERE id = :id AND user_id =
    // :u. Dipakai memeriksa persetujuan sebelum diubah.
    const { data: existing, error: fetchError } = await db
      .from('approval_requests')  // FROM approval_requests
      .select('id, status, expires_at, application_id, answers')  // kolom yang dibutuhkan saja
      .eq('id', id)  // WHERE id = :id
      .eq('user_id', userId)  // AND user_id = :userId (hanya milik sendiri)
      .maybeSingle()  // 0 atau 1 baris

    // Kalau query database gagal, hentikan dan balas 500 lewat failServer.
    if (fetchError) {
      return failServer(request, reply, fetchError)  // balas 500 lewat failServer (detail galat hanya masuk log)
    }
    // Tidak ada (atau milik orang lain): 404.
    if (!existing) {
      return reply.status(404).send({ error: 'Approval request not found' })  // 404 Not Found
    }
    // Sudah diproses (bukan pending lagi): 409 Conflict.
    if (existing.status !== 'pending') {
      return reply.status(409).send({ error: 'Approval request was already processed', code: 'already_processed' })  // 409 already_processed
    }
    // Sudah lewat batas waktu: 410 Gone.
    if (existing.expires_at && new Date(existing.expires_at) < new Date()) {
      return reply.status(410).send({ error: 'Approval request has expired', code: 'expired' })  // 410 expired
    }

    // `patch` = objek kolom yang akan diubah. Dimulai dari surat; kartu `answers` ditambahkan hanya bila hasil hitung ulang berbeda (dibandingkan lewat JSON.stringify).
    // STATUS BL-017: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/experience-figure-regenerate.test.ts) | E2E BELUM
    // Surat disunting tangan: penanda angka pengalaman pada kartu dihitung ulang dari surat baru (catatan basi hilang,
    // atau catatan baru muncul) dan disimpan bersama suratnya. Gagal menghitung tidak boleh menggagalkan penyimpanan surat.
    const patch: Record<string, unknown> = { cover_letter: nextCoverLetter }
    // Hitung ulang penanda pengalaman untuk surat baru; kegagalannya tidak boleh membatalkan penyimpanan surat.
    try {
      const reflagged = await recomputeExperienceFlag(db, userId, existing.answers, nextCoverLetter)  // hitung ulang kartu terhadap surat baru dan profil
      if (reflagged && JSON.stringify(reflagged) !== JSON.stringify(existing.answers)) patch.answers = reflagged  // kartu berubah? kalau ya, ikut disimpan lewat patch.answers
    // Galat saat menghitung ditangkap di sini.
    } catch (e) {
      request.log?.warn?.({ err: e }, 'experience flag recompute failed; cover letter saved without it')  // cukup catat peringatan; surat tetap disimpan
    }

    // Simpan surat: UPDATE approval_requests SET cover_letter = :surat [, answers = :kartu] WHERE id = :id AND user_id =
    // :u AND status = 'pending' RETURNING *.
    const { data: updated, error: updateError } = await db
      .from('approval_requests')  // UPDATE approval_requests
      .update(patch)  // SET kolom pada objek patch
      .eq('id', id)  // WHERE id = :id
      .eq('user_id', userId)  // AND user_id = :userId
      .eq('status', 'pending')  // AND status = 'pending' (cegah mengubah yang sudah diproses)
      .select('*')  // RETURNING * (kembalikan baris hasil)

    // Kalau query database gagal, hentikan dan balas 500 lewat failServer.
    if (updateError) {
      return failServer(request, reply, updateError)  // balas 500 lewat failServer (detail galat hanya masuk log)
    }
    // Tidak ada baris yang terubah (sudah diproses di sela-sela): 409.
    if (!updated || updated.length === 0) {
      return reply.status(409).send({ error: 'Approval request was already processed', code: 'already_processed' })  // 409 already_processed
    }

    // Sinkronkan salinan surat di tabel ai_applications (bila persetujuan ini terkait satu lamaran).
    if (existing.application_id) {
      // Sinkronkan salinan surat di ai_applications: UPDATE ai_applications SET cover_letter = :surat WHERE id =
      // :application_id AND user_id = :u.
      await db
        .from('ai_applications')  // tabel ai_applications
        .update({ cover_letter: nextCoverLetter })  // SET cover_letter = surat baru
        .eq('id', existing.application_id)  // WHERE id = id lamaran terkait
        .eq('user_id', userId)  // AND user_id = :userId
    }  // akhir: if (existing.application_id)

    // Kembalikan `{ success: true, approval }`; `updated[0]` = baris hasil update.
    return { success: true, approval: updated[0] }
  })  // akhir: app.patch('/:id/cover-letter', async (request, reply) =>

  // PATCH /api/approvals/:id/answers : menyunting satu jawaban formulir pada persetujuan pending.
  // Badan divalidasi `parseAnswerEdit` (jawaban galat berupa objek ber-`error`, dicek lewat `'error' in edit`). Setelah diterapkan, kartu dicek ulang terhadap angka pengalaman, lalu disimpan.
  // Kunci optimistik: UPDATE memakai `.eq('status', 'pending')`; bila 0 baris berubah, dijawab 409 (sudah diproses).
  // STATUS UAT-062: SELESAI | unit+integrasi LOLOS | E2E LOLOS 2026-12-04 oleh Claude (kartu persetujuan Manatal Team Online IT Tester (Yogyakarta), jawaban disunting lalu terkirim, persetujuan cd5d59ff, bukti vault 51) | BEKU: jangan ubah
  // Sunting satu jawaban formulir (kartu "Jawaban formulir") pada persetujuan yang masih pending. Hanya pemilik, hanya kartu
  // yang bukan hasil Pengaturan Otomasi/Profil. Kartu yang disunting menjadi source 'user' dan needs_review false; penyegaran
  // kartu saat dibaca tidak menimpanya, dan perencana ekstensi mengisikan teksnya ke kolom "mengapa tertarik" di formulir.
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.patch('/:id/answers', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Kalau userId kosong berarti pengguna belum login (token tidak sah), jadi hentikan di sini.
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })  // balas 401 Unauthorized
    }

    // Ambil id persetujuan dari parameter URL `/:id`.
    const { id } = request.params as { id: string }
    // Validasi badan lewat parseAnswerEdit (services/approval-answer-edit.ts). Hasilnya objek hasil atau objek galat.
    const edit = parseAnswerEdit(request.body)
    // `'error' in edit` = operator `in` memeriksa apakah objek punya properti error; kalau ya validasi gagal.
    if ('error' in edit) {
      return reply.status(edit.status).send({ error: edit.error, code: edit.code })  // balas dengan status dan kode galat dari validator
    }

    // Ambil klien database lewat getDb (Supabase service role di produksi, db tiruan di tes).
    const db = await getDb()
    // Query: SELECT id, status, expires_at, cover_letter, answers FROM approval_requests WHERE id = :id AND user_id =
    // :u.
    const { data: existing, error: fetchError } = await db
      .from('approval_requests')  // FROM approval_requests
      .select('id, status, expires_at, cover_letter, answers')  // kolom yang dibutuhkan
      .eq('id', id)  // WHERE id = :id
      .eq('user_id', userId)  // AND user_id = :userId
      .maybeSingle()  // 0 atau 1 baris

    // Kalau query database gagal, hentikan dan balas 500 lewat failServer.
    if (fetchError) {
      return failServer(request, reply, fetchError)  // balas 500 lewat failServer (detail galat hanya masuk log)
    }
    // Tidak ada (atau milik orang lain): 404.
    if (!existing) {
      return reply.status(404).send({ error: 'Approval request not found' })  // 404 Not Found
    }
    // Sudah diproses: 409.
    if (existing.status !== 'pending') {
      return reply.status(409).send({ error: 'Approval request was already processed', code: 'already_processed' })  // 409 already_processed
    }
    // Sudah kedaluwarsa: 410.
    if (existing.expires_at && new Date(existing.expires_at) < new Date()) {
      return reply.status(410).send({ error: 'Approval request has expired', code: 'expired' })  // 410 expired
    }

    // Menerapkan sunting ke daftar kartu di memori (tanpa database). Hasil gagal berbentuk objek ber-`error` (cek `'error' in applied`).
    const applied = applyAnswerEdit(existing.answers, edit)
    // Gagal menerapkan sunting (mis. pertanyaan tidak ditemukan): balas dengan status galat itu.
    if ('error' in applied) {
      return reply.status(applied.status).send({ error: applied.error, code: applied.code })  // status dan kode dari applyAnswerEdit
    }

    // Teks baru diperiksa lagi terhadap angka pengalaman di profil (BL-017): klaim yang masih menyimpang diberi catatan baru,
    // sama seperti yang akan dilakukan pembacaan berikutnya. Gagal menghitung tidak boleh menggagalkan penyimpanan jawaban.
    let nextAnswers = applied.answers
    // Hitung ulang penanda pengalaman; gagal tidak boleh membatalkan penyimpanan jawaban.
    try {
      const reflagged = await recomputeExperienceFlag(db, userId, applied.answers, typeof existing.cover_letter === 'string' ? existing.cover_letter : '')  // hitung ulang kartu hasil sunting terhadap surat tersimpan dan profil
      if (reflagged) nextAnswers = reflagged  // ada hasil baru: pakai itu
    // Galat saat menghitung ditangkap di sini.
    } catch (e) {
      request.log?.warn?.({ err: e }, 'experience flag recompute failed; answer saved without it')  // cukup catat peringatan; jawaban tetap disimpan
    }

    // Simpan: UPDATE approval_requests SET answers = :kartu WHERE id = :id AND user_id = :u AND status = 'pending'
    // RETURNING *.
    const { data: updated, error: updateError } = await db
      .from('approval_requests')  // UPDATE approval_requests
      .update({ answers: nextAnswers })  // SET answers = kartu hasil sunting
      .eq('id', id)  // WHERE id = :id
      .eq('user_id', userId)  // AND user_id = :userId
      .eq('status', 'pending')  // AND status = 'pending'
      .select('*')  // RETURNING *

    // Kalau query database gagal, hentikan dan balas 500 lewat failServer.
    if (updateError) {
      return failServer(request, reply, updateError)  // balas 500 lewat failServer (detail galat hanya masuk log)
    }
    // Tidak ada baris terubah (sudah diproses di sela-sela): 409.
    if (!updated || updated.length === 0) {
      return reply.status(409).send({ error: 'Approval request was already processed', code: 'already_processed' })  // 409 already_processed
    }

    // Kembalikan kartu hasil sunting (diberi alasan lagi untuk tampilan).
    return { success: true, approval: await explainCard(request, db, userId, updated[0]) }
  })  // akhir: app.patch('/:id/answers', async (request, reply) =>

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
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.post('/:id/approve', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Kalau userId kosong berarti pengguna belum login (token tidak sah), jadi hentikan di sini.
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })  // balas 401 Unauthorized
    }

    // Ambil id persetujuan dari parameter URL `/:id`.
    const { id } = request.params as { id: string }
    // Ambil klien database lewat getDb (Supabase service role di produksi, db tiruan di tes).
    const db = await getDb()

    // Check if approval request exists and is still pending
    // Baca baris persetujuan yang akan disetujui. `.single()` = harapkan tepat satu baris; 0 baris dianggap galat dan menjadi 404.
    const { data: requestData, error: fetchError } = await db
      .from('approval_requests')  // FROM approval_requests
      .select('*')  // SELECT *
      .eq('id', id)  // WHERE id = :id
      .eq('user_id', userId)  // AND user_id = :userId
      .eq('status', 'pending')  // AND status = 'pending' (hanya yang belum diputuskan)
      .single()  // tepat satu baris

    // Tidak ada baris (tidak ketemu, milik orang lain, atau sudah diproses): balas 404.
    if (fetchError || !requestData) {
      return reply.status(404).send({ error: 'Approval request not found or already processed' })  // 404 Not Found
    }

    // Check if expired (F-20: kunci user_id + status='pending')
    if (new Date(requestData.expires_at) < new Date()) {
      // Tandai 'expired': UPDATE approval_requests SET status = 'expired' WHERE id = :id AND user_id = :u AND status =
      // 'pending'.
      await db
        .from('approval_requests')  // UPDATE approval_requests
        .update({ status: 'expired' })
        .eq('id', id)
        .eq('user_id', userId)
        .eq('status', 'pending')

      return reply.status(410).send({ error: 'Approval request has expired' })  // 410 Gone: persetujuan kedaluwarsa
    }  // akhir: if (new Date(requestData.expires_at) < new Date())

    // Worker `apply` membutuhkan job_id (baris jobs dengan external_url) untuk membuka formulir.
    if (!requestData.job_id) {
      return reply.status(422).send({ error: 'Approval request has no job_id; cannot queue submission' })  // 422: tanpa job_id tidak bisa masuk antrean
    }

    // Lapisan kedua kepemilikan lowongan privat: baris approval_requests bisa dimasukkan klien langsung lewat RLS
    // ("approval_requests insert pending"), tanpa melewati pemeriksaan di POST /api/approvals. Persetujuan untuk lowongan
    // privat milik orang lain tidak boleh disetujui, jadi tidak pernah masuk antrean worker atau ekstensi.
    // Blok `{ ... }` di bawah sengaja berdiri sendiri (bare block) supaya variabel `jobRow` dan `jobErr` hanya hidup di dalamnya dan tidak bentrok dengan nama lain.
    // Tujuannya: memeriksa kepemilikan lowongan privat sekaligus mengambil judul dan perusahaan TERBARU dari tabel jobs untuk pesan lamar ganda.
    let approvalJobTitle: string | null = typeof requestData.job_title === 'string' ? requestData.job_title : null
    // Perusahaan dari baris persetujuan; nanti diganti nilai dari tabel jobs bila ada.
    let approvalCompany: string | null = typeof requestData.company === 'string' ? requestData.company : null
    // Blok `{ ... }` tanpa if atau fungsi = lingkup sendiri, supaya `jobRow` dan `jobErr` tidak bocor keluar.
    {
      // Baca lowongan (judul, perusahaan) lewat selectJobWithVisibility di services/private-job-access.ts; fungsi itu
      // juga membawa data kepemilikan lowongan privat.
      const { data: jobRow, error: jobErr } = await selectJobWithVisibility(db, String(requestData.job_id), 'id, title, company')
      if (jobErr) return failServer(request, reply, jobErr)  // galat database: balas 500
      // Lowongan ada tetapi privat milik pengguna lain: tolak 404.
      if (jobRow && !isJobAccessibleToUser(jobRow, userId)) {
        return reply.status(404).send({ error: 'Job not found' })  // 404 Not Found
      }
      // Bila tabel jobs punya judul berupa string tidak kosong, pakai itu menggantikan salinan di baris persetujuan.
      if (typeof (jobRow as any)?.title === 'string' && (jobRow as any).title.trim()) approvalJobTitle = (jobRow as any).title
      // Hal yang sama untuk nama perusahaan.
      if (typeof (jobRow as any)?.company === 'string' && (jobRow as any).company.trim()) approvalCompany = (jobRow as any).company
    }  // akhir: 

    // Cover letter hasil edit pengguna di layar review = versi yang disetujui.
    // Badan boleh kosong (`?? {}`). `editedCoverLetter` hanya terisi bila `cover_letter` berupa string tidak kosong; selain itu undefined (surat tidak diganti).
    const body = (request.body ?? {}) as { cover_letter?: unknown }
    // Surat hasil sunting terakhir di layar review, atau undefined bila surat tidak diganti.
    const editedCoverLetter =
      typeof body.cover_letter === 'string' && body.cover_letter.trim() ? body.cover_letter : undefined  // string tidak kosong: pakai; selain itu undefined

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
      // Pemeriksaan lamar ganda dibungkus try supaya galat khususnya ditangani terpisah (lihat catch di bawah).
      try {
        // Cari lamaran yang sudah terkirim untuk lowongan atau posisi yang sama (findSubmittedDuplicate di
        // services/duplicate-application-guard.ts). Hasilnya objek lamaran duplikat, atau null.
        const duplicate = await findSubmittedDuplicate(db, userId, {
          jobId: String(requestData.job_id),  // id lowongan
          company: approvalCompany,  // nama perusahaan (dari tabel jobs bila ada)
          jobTitle: approvalJobTitle,  // judul posisi (dari tabel jobs bila ada)
          excludeApplicationId: requestData.application_id ?? null,  // jangan hitung lamaran milik persetujuan ini sendiri
        })  // akhir: const duplicate = await findSubmittedDuplicate(db, userId,
        // Ketemu duplikat: tolak dengan 409 supaya satu posisi tidak dilamar dua kali.
        if (duplicate) {
          return reply  // balas 409 Conflict
            .status(409)  // status 409
            .send({ error: duplicateApplicationMessage(duplicate, requestData.company), code: ALREADY_APPLIED_CODE })  // pesan duplikat dan kode ALREADY_APPLIED_CODE untuk UI
        }  // akhir: if (duplicate)
      // Tangkap galat dari pemeriksaan duplikat.
      } catch (err) {
        if (err instanceof DuplicateCheckError) return failServer(request, reply, err, 'duplicate_check_failed')  // pemeriksaannya sendiri gagal: balas 500 dengan kode duplicate_check_failed
        throw err  // galat lain dilempar ulang, Fastify membalas 500 umum
      }
    }  // akhir: if (dispatchTarget === 'worker' || dispatchTarget === '...

    // Penyiapan UPDATE persetujuan. `resumePatch` bertipe gabungan (objek berisi resume_url atau objek kosong); bernilai kosong bila CV tidak berubah atau penyegaran gagal (galat ditelan agar tidak menggagalkan persetujuan).
    // Update status to approved. Guarded on status 'pending' so a double click (or two tabs) approves,
    // and queues, exactly once. Kolom apply_channel opsional sampai migrasi DRAFT diterapkan dan dibatasi
    // CHECK (apply_channel IN ('worker', 'extension')), jadi hanya ditulis untuk kedua nilai itu.
    // CV pada baris persetujuan dibekukan saat draf diajukan. Bila pengguna mengganti atau menghapus CV di Profil
    // sejak itu, URL lama sudah mati: segarkan dari CV profil saat ini supaya email, worker, dan ekstensi memakai CV yang sama.
    let resumePatch: { resume_url: string | null } | Record<string, never> = {}
    // Segarkan URL CV bertanda tangan (bisa kedaluwarsa); gagal menyegarkan tidak boleh menggagalkan persetujuan.
    try {
      const cv = await currentResumeUrlForApproval(db as any, userId, requestData.resume_url)  // `cv.changed` menunjukkan apakah URL CV berbeda dari yang tersimpan
      if (cv.changed) resumePatch = { resume_url: cv.url }  // CV berubah: masukkan URL baru ke patch
    // Galat apa pun diabaikan, CV lama dipertahankan. `catch {` tanpa variabel = objek galat tidak dipakai.
    } catch {
      resumePatch = {}  // kosongkan patch CV
    }
    // Kolom yang diubah saat disetujui: status, waktu tinjau, surat sunting (bila ada), dan CV baru (bila berubah). `...(cond ? {a} : {})` = spread kondisional: properti ditambahkan hanya bila syaratnya benar.
    const baseApprovalPatch: Record<string, any> = {
      status: 'approved',  // status baru: disetujui
      reviewed_at: new Date().toISOString(),  // waktu keputusan
      ...(editedCoverLetter ? { cover_letter: editedCoverLetter } : {}),  // surat sunting, hanya bila ada
      ...resumePatch,  // CV baru, hanya bila berubah
    }  // akhir: const baseApprovalPatch: Record<string, any> =
    // Kanal yang ditulis ke baris. `??` memakai nilai kanan bila kiri null (email_direct/manual): baris yang tadinya 'extension' dikembalikan ke 'worker' agar tidak menyesatkan, sisanya tidak menulis kanal.
    // email_direct dan manual tidak diantre dan tidak menulis kanal; satu-satunya pengecualian: baris yang dibuat sebagai
    // 'extension' tetapi kini bukan portal ekstensi lagi dikembalikan ke nilai bawaan 'worker' supaya tidak menyesatkan.
    const approvedChannel = approvalChannelColumn(dispatchTarget) ?? (requestData.apply_channel === 'extension' ? 'worker' : null)
    // Tambahkan apply_channel ke patch hanya bila kanal punya nilai (bukan null).
    const channelPatch = approvedChannel ? { ...baseApprovalPatch, apply_channel: approvedChannel } : baseApprovalPatch
    // Percobaan pertama UPDATE (dengan kanal). `let` karena akan diganti bila perlu mengulang. Query ini mengembalikan id baris yang berubah; daftar kosong berarti sudah diproses pihak lain.
    let approveRes = await db
      .from('approval_requests')  // UPDATE approval_requests
      .update(channelPatch)  // SET kolom pada channelPatch
      .eq('id', id)  // WHERE id = :id
      .eq('user_id', userId)  // AND user_id = :userId
      .eq('status', 'pending')  // AND status = 'pending' (mencegah setuju dua kali)
      .select('id')  // RETURNING id

    // Bila kolom `apply_channel` belum ada di database (kode 42703 / PGRST204 atau pesan menyebut apply_channel), ulangi UPDATE tanpa kolom itu (kompatibel dengan database yang belum dimigrasi).
    if (
      approveRes.error &&  // UPDATE gagal
      (approveRes.error.code === '42703' ||  // dan kodenya Postgres "kolom tidak ada" (42703)
        approveRes.error.code === 'PGRST204' ||  // atau kode PostgREST PGRST204
        /apply_channel/i.test(String(approveRes.error.message ?? '')))  // atau pesan galat menyebut apply_channel
    ) {  // kalau begitu, ulangi tanpa kolom apply_channel
      // Ulangi UPDATE memakai patch tanpa apply_channel.
      approveRes = await db
        .from('approval_requests')  // UPDATE approval_requests
        .update(baseApprovalPatch)  // SET kolom pada baseApprovalPatch
        .eq('id', id)  // WHERE id = :id
        .eq('user_id', userId)  // AND user_id = :userId
        .eq('status', 'pending')  // AND status = 'pending'
        .select('id')  // RETURNING id
    }

    // Destructuring hasil akhir: `updated` = daftar baris yang berubah. Kosong berarti 409: persetujuan sudah diproses (klik ganda atau tab lain).
    const { data: updated, error } = approveRes

    // Kalau query database gagal, hentikan dan balas 500 lewat failServer.
    if (error) {
      return failServer(request, reply, error)  // balas 500 lewat failServer (detail galat hanya masuk log)
    }
    // Tidak ada baris yang berubah: sudah diproses (klik ganda atau tab lain), balas 409.
    if (!updated || updated.length === 0) {
      return reply.status(409).send({ error: 'Approval request was already processed' })  // 409 Conflict
    }

    // Surat hasil sunting ada dan persetujuan terkait lamaran: sinkronkan salinannya di ai_applications.
    if (editedCoverLetter && requestData.application_id) {
      // UPDATE ai_applications SET cover_letter = :surat WHERE id = :application_id AND user_id = :u.
      await db
        .from('ai_applications')  // tabel ai_applications
        .update({ cover_letter: editedCoverLetter })  // SET cover_letter = surat sunting
        .eq('id', requestData.application_id)  // WHERE id = id lamaran terkait
        .eq('user_id', userId)  // AND user_id = :userId
    }  // akhir: if (editedCoverLetter && requestData.application_id)

    // Dua target yang berhenti di sini: persetujuan sudah dicatat 'approved' tetapi `queued: false`; frontend yang melanjutkan lewat panel Email Apply atau pengiriman manual.
    // Lowongan email langsung dan LinkedIn (manualOnly) tidak boleh masuk antrean worker atau ekstensi.
    if (dispatchTarget === 'email_direct') {
      // Lowongan email langsung: berhenti di sini tanpa antrean; frontend melanjutkan lewat panel Email Apply.
      return {
        success: true,  // penanda berhasil
        message: 'Application approved; send via Email Apply panel',  // pesan untuk UI
        queue_job_id: null,  // tidak ada tugas antrean
        apply_channel: 'email_direct',  // kanal email langsung
        queued: false,  // belum masuk antrean
      }  // akhir: return
    }  // akhir: if (dispatchTarget === 'email_direct')
    if (dispatchTarget === 'manual') {
      // Lowongan manual (mis. LinkedIn): hanya dicatat disetujui, pengguna mengirim sendiri.
      return {
        success: true,  // penanda berhasil
        message: 'Application approved; manual submission required for this portal',  // pesan untuk UI
        queue_job_id: null,  // tidak ada tugas antrean
        apply_channel: 'manual',  // kanal manual
        queued: false,  // belum masuk antrean
        manual_only: true,  // penanda: pengiriman wajib manual
      }  // akhir: return
    }  // akhir: if (dispatchTarget === 'manual')

    // Langkah memasukkan tugas ke automation_queue. `addApprovedExtensionApplyJob` / `addApprovedApplyJob` membaca ulang baris persetujuan dari database (bukan dari klien) dan membuat payload dengan `approved: true` dari server.
    // Persetujuan pengguna = izin kirim untuk lamaran ini (HITL). Worker tetap memerlukan
    // ALLOW_REAL_SUBMIT=true sebelum benar-benar menekan tombol kirim; ekstensi menunggu klik Kirim Sekarang.
    try {
      // Ambil pengantre (QueueService di services/queue.service.ts, atau tiruan di tes).
      const qs = getQueue()
      // Masukkan tugas ke tabel automation_queue. Jalur ekstensi membuat tugas extension_apply, jalur lain membuat tugas
      // apply untuk worker. `queued` = baris tugas yang dibuat.
      const queued =
        dispatchTarget === 'extension'  // jalur ekstensi?
          ? await qs.addApprovedExtensionApplyJob(userId, id)  // ya: ekstensi menunggu klik Kirim Sekarang
          : await qs.addApprovedApplyJob(userId, id)  // tidak: worker Playwright yang mengerjakan
      // Berhasil: kembalikan id tugas supaya UI bisa memantau.
      return {
        success: true,  // penanda berhasil
        message: 'Application approved and queued for submission',  // pesan untuk UI
        queue_job_id: queued.id,  // id tugas di antrean
        apply_channel: dispatchTarget,  // kanal yang dipakai
      }  // akhir: return
    // Tangkap galat saat memasukkan ke antrean (konflik kanal, batas platform, atau galat lain).
    } catch (err: any) {
      // Jangan biarkan status "approved" tanpa pekerjaan di antrean (kecuali konflik kanal/klaim lain yang memang sudah ada).
      if (err instanceof ApprovalChannelConflictError) {
        return reply.status(409).send({ error: err.message, code: err.code })  // 409: sudah ada persetujuan aktif di antrean lain
      }
      // Pemulihan saat antre gagal: kembalikan status 'approved' menjadi 'pending' (kunci user_id dan status) supaya pengguna bisa mencoba lagi. Khusus batas platform, jawabannya 429 dan header Retry-After dihitung dari waktu reset (dibulatkan ke atas, minimal 1 detik).
      const limitReached = err instanceof PlatformLimitReachedError
      // Kembalikan 'approved' ke 'pending': UPDATE approval_requests SET status = 'pending', reviewed_at = NULL WHERE id
      // = :id AND user_id = :u AND status = 'approved'.
      await db
        .from('approval_requests')  // tabel approval_requests
        .update({ status: 'pending', reviewed_at: null })
        .eq('id', id)
        .eq('user_id', userId)
        .eq('status', 'approved')
      // Batas lamaran per platform tercapai: balas 429 Too Many Requests.
      if (limitReached) {
        if (err.resetAt) reply.header('Retry-After', String(Math.max(1, Math.ceil((err.resetAt.getTime() - Date.now()) / 1000))))  // beri tahu klien kapan boleh mencoba lagi (Retry-After dalam detik, minimal 1)
        return reply.status(429).send({ error: err.message, code: err.code })  // 429 dengan pesan dan kode dari galat
      }
      // Galat lain: catat di log lalu balas 500.
      request.log.error({ err: String(err?.message ?? err) }, 'approval queueing failed, approval reverted to pending')
      return reply.status(500).send({ error: 'Failed to queue submission (approval reverted to pending)', code: 'queue_failed' })  // 500 queue_failed; persetujuan sudah dikembalikan ke pending
    }  // akhir: catch (err: any)
  })  // akhir: app.post('/:id/approve', async (request, reply) =>

  // POST /api/approvals/:id/rerun : menjalankan ulang persetujuan yang sudah disetujui (mis. sesudah pengguna menjawab pertanyaan yang tidak bisa dijawab worker). Seluruh aturan dan penulisan ada di `rerunApproval`; rute hanya meneruskan status dan badan jawabannya.
  // Run an approved application again, e.g. after the user answered the questions the worker could not.
  // Queues the same approved apply job; the worker only sends if no earlier run of this approval was sent.
  // Same protection as /approve: the auth preHandler of the /api scope plus the user_id filter on every read.
  // On top of that, rerun-guard.ts refuses a rerun while a job is active and caps the runs per approval.
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.post('/:id/rerun', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Kalau userId kosong berarti pengguna belum login (token tidak sah), jadi hentikan di sini.
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })  // balas 401 Unauthorized
    }

    // Ambil id persetujuan dari parameter URL `/:id`.
    const { id } = request.params as { id: string }
    // Serahkan ke rerunApproval (services/rerun-guard.ts). Aturannya (tolak bila tugas masih aktif, batasi jumlah
    // ulangan) ada di service; hasilnya `{ status, body }`.
    const result = await rerunApproval(await getDb(), getQueue(), userId, id)
    // Teruskan status dan badan hasil service ke klien.
    return reply.status(result.status).send(result.body)
  })  // akhir: app.post('/:id/rerun', async (request, reply) =>

  // POST /api/approvals/:id/extension-consent : badan `{ always?: boolean }`. Dua langkah: (1) `retireStaleApprovalJobsSafe` mematikan tugas macet; (2) `grantExtensionConsent` memasukkan tugas `extension_apply`.
  // `body.always === true` = hanya nilai boolean true yang dianggap "selalu pakai ekstensi".
  // Izin memakai ekstensi untuk persetujuan yang sudah disetujui: antre `extension_apply` (payload sama dengan
  // /approve) dan, bila `always: true`, simpan `extension_auto_use` supaya persetujuan berikutnya langsung diantrekan.
  // Juga dipakai saat worker berhenti karena butuh login (`auth_required` / `external_redirect`) dan lamaran
  // belum terkirim. Syarat: milik pengguna, status approved, belum kedaluwarsa, belum terkirim, tidak ada
  // tugas apply/extension_apply yang aktif (409). Logika di services/extension-consent.ts.
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.post('/:id/extension-consent', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Kalau userId kosong berarti pengguna belum login (token tidak sah), jadi hentikan di sini.
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })  // balas 401 Unauthorized
    }

    // Ambil id persetujuan dari parameter URL `/:id`.
    const { id } = request.params as { id: string }
    const body = (request.body ?? {}) as { always?: unknown }
    // STATUS BL-001: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/stale-queue-jobs.test.ts) | E2E BELUM
    // Tugas mati tidak boleh menahan "Lanjutkan di ekstensi" (aturan: services/stale-queue-jobs.ts).
    await retireStaleApprovalJobsSafe(await getDb(), userId, id)
    // Beri izin "lanjutkan di ekstensi": masukkan tugas extension_apply dan simpan pilihan "selalu pakai ekstensi" bila
    // `always` bernilai true.
    const result = await grantExtensionConsent(await getDb(), getQueue(), userId, id, { always: body.always === true })
    // Teruskan status dan badan hasil service ke klien.
    return reply.status(result.status).send(result.body)
  })  // akhir: app.post('/:id/extension-consent', async (request, repl...

  // POST /api/approvals/:id/mark-sent : pengguna melapor sudah mengirim sendiri di situs lowongan. Opsi `{ onResponse: runAfterReplyTasks }` memasang hook yang menjalankan tugas yang didaftarkan sesudah balasan terkirim.
  // The user sent the application themselves on the job site (the agent stopped before Submit, for example
  // because the site is not on the auto-send allowlist). Records a 'success' log row marked manual, which also
  // uses the approval up for the worker, and moves the application to 'submitted'. Nothing is sent anywhere.
  // Expiry is not checked: consent for the agent no longer matters. Rules: manual-submit-guard.ts.
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.post('/:id/mark-sent', { onResponse: runAfterReplyTasks }, async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Kalau userId kosong berarti pengguna belum login (token tidak sah), jadi hentikan di sini.
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })  // balas 401 Unauthorized
    }

    // Ambil id persetujuan dari parameter URL `/:id`.
    const { id } = request.params as { id: string }
    // Klien database; di file ini variabelnya bernama `supabase`.
    const supabase = await getDb()
    // STATUS BL-001: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/stale-queue-jobs.test.ts) | E2E BELUM
    // Tugas mati tidak boleh menahan "Sudah terkirim" (aturan: services/stale-queue-jobs.ts).
    await retireStaleApprovalJobsSafe(supabase, userId, id)
    // Notifikasi jalan sesudah balasan terkirim (hook onResponse), tidak menahan jawaban ke pengguna.
    // `afterReply(fn)` mendaftarkan `fn` untuk dijalankan setelah jawaban dikirim (notifikasi status lamaran), jadi pengguna tidak menunggu pengiriman notifikasi.
    const afterReply = afterReplyFor(request)
    // Catat bahwa pengguna mengirim sendiri (markApprovalSent di services/manual-submit-guard.ts). Fungsi terakhir
    // dipanggil dengan id lamaran yang diperbarui.
    const result = await markApprovalSent(supabase as any, userId, id, new Date(), async (applicationId) => {
      afterReply(() => notifyApplicationStatus(supabase as any, notificationsService, { userId, applicationId }))  // daftarkan notifikasi status lamaran untuk dijalankan setelah balasan terkirim
    })
    // Teruskan status dan badan hasil service ke klien.
    return reply.status(result.status).send(result.body)
  })  // akhir: app.post('/:id/mark-sent', { onResponse: runAfterReplyT...

  // POST /api/approvals/:id/not-sent : lihat komentar di bawah. Rutenya hanya memanggil `reportNotSent`; aturan ada di services/manual-submit-guard.ts.
  // "Belum terkirim, ulangi": pengguna sudah memeriksa email atau portal dan lamaran ternyata belum terkirim. Membuat
  // persetujuan baru (pending, 24 jam) untuk lowongan yang sama dan menutup yang lama ke Riwayat. Tidak ada yang
  // dikirim; agen baru jalan sesudah pengguna menyetujui yang baru. Hanya pemilik. Aturan: manual-submit-guard.ts.
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.post('/:id/not-sent', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Kalau userId kosong berarti pengguna belum login (token tidak sah), jadi hentikan di sini.
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })  // balas 401 Unauthorized
    }

    // Ambil id persetujuan dari parameter URL `/:id`.
    const { id } = request.params as { id: string }
    // STATUS BL-001: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/stale-queue-jobs.test.ts) | E2E BELUM
    // Tugas mati tidak boleh menahan "Belum terkirim, ulangi" (aturan: services/stale-queue-jobs.ts).
    await retireStaleApprovalJobsSafe((await getDb()) as any, userId, id)
    // Catat "belum terkirim" (reportNotSent di services/manual-submit-guard.ts): persetujuan dikembalikan agar bisa
    // diulang.
    const result = await reportNotSent((await getDb()) as any, userId, id)
    // Teruskan status dan badan hasil service ke klien.
    return reply.status(result.status).send(result.body)
  })  // akhir: app.post('/:id/not-sent', async (request, reply) =>

  // POST /api/approvals/:id/close : lihat komentar di bawah. Rutenya hanya memanggil `closeApproval`.
  // "Tutup": pengguna menutup persetujuan yang hasil kirimnya tidak pasti. Pindah ke Riwayat dengan status Ditutup.
  // Tidak ada yang dikirim dan kartu lamaran tidak diubah. Hanya pemilik. Aturan: manual-submit-guard.ts.
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.post('/:id/close', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Kalau userId kosong berarti pengguna belum login (token tidak sah), jadi hentikan di sini.
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })  // balas 401 Unauthorized
    }

    // Ambil id persetujuan dari parameter URL `/:id`.
    const { id } = request.params as { id: string }
    // STATUS BL-001: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/stale-queue-jobs.test.ts) | E2E BELUM
    // Tugas mati tidak boleh menahan "Tutup" (aturan: services/stale-queue-jobs.ts).
    await retireStaleApprovalJobsSafe((await getDb()) as any, userId, id)
    // Tutup persetujuan (closeApproval di services/manual-submit-guard.ts): masuk Riwayat berstatus Ditutup, tidak ada
    // yang dikirim.
    const result = await closeApproval((await getDb()) as any, userId, id)
    // Teruskan status dan badan hasil service ke klien.
    return reply.status(result.status).send(result.body)
  })  // akhir: app.post('/:id/close', async (request, reply) =>

  // POST /api/approvals/:id/reject : menolak lamaran. Badan `{ reason? }`.
  // Langkah: baca baris pending milik pengguna (404 bila tidak), UPDATE status -> 'rejected' dengan alasan (bawaan 'No reason provided'; kunci status pending, 409 bila 0 baris), lalu catat di application_logs (action 'reject') untuk pembelajaran preferensi.
  // Reject application
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.post('/:id/reject', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Kalau userId kosong berarti pengguna belum login (token tidak sah), jadi hentikan di sini.
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })  // balas 401 Unauthorized
    }

    // Ambil id persetujuan dari parameter URL `/:id`.
    const { id } = request.params as { id: string }
    // Destructuring dengan pernyataan tipe: `reason` boleh tidak ada. `reason || 'No reason provided'` memakai teks bawaan bila kosong.
    const { reason } = request.body as { reason?: string }
    // Ambil klien database lewat getDb (Supabase service role di produksi, db tiruan di tes).
    const db = await getDb()

    // Query: SELECT * FROM approval_requests WHERE id = :id AND user_id = :u AND status = 'pending'. Dipakai memastikan
    // baris ada sebelum ditolak.
    const { data: requestData, error: fetchError } = await db
      .from('approval_requests')  // FROM approval_requests
      .select('*')  // SELECT *
      .eq('id', id)  // WHERE id = :id
      .eq('user_id', userId)  // AND user_id = :userId
      .eq('status', 'pending')  // AND status = 'pending'
      .single()  // tepat satu baris

    // Tidak ada baris (tidak ketemu, milik orang lain, atau sudah diproses): 404.
    if (fetchError || !requestData) {
      return reply.status(404).send({ error: 'Approval request not found or already processed' })  // 404 Not Found
    }

    // Tolak: UPDATE approval_requests SET status = 'rejected', reviewed_at = now(), rejection_reason = :alasan WHERE id
    // = :id AND user_id = :u AND status = 'pending' RETURNING *.
    const { data, error } = await db
      .from('approval_requests')  // UPDATE approval_requests
      .update({  // SET kolom berikut
        status: 'rejected',  // status jadi ditolak
        reviewed_at: new Date().toISOString(),  // waktu keputusan
        rejection_reason: reason || 'No reason provided',  // alasan dari klien; bila kosong pakai teks bawaan
      })  // (akhir daftar kolom yang diubah)
      .eq('id', id)  // WHERE id = :id
      .eq('user_id', userId)  // AND user_id = :userId
      .eq('status', 'pending')  // AND status = 'pending' (cegah menolak dua kali)
      .select()  // RETURNING * (kembalikan baris hasil)

    // Kalau query database gagal, hentikan dan balas 500 lewat failServer.
    if (error) {
      return failServer(request, reply, error)  // balas 500 lewat failServer (detail galat hanya masuk log)
    }
    // Update tidak mengubah baris apa pun (sudah diproses di sela-sela): 409.
    if (Array.isArray(data) && data.length === 0) {
      return reply.status(409).send({ error: 'Approval request already processed', code: 'already_processed' })  // 409 already_processed
    }

    // Log rejection for preference learning
    // Catat penolakan di tabel application_logs (dipakai untuk mempelajari preferensi pengguna): INSERT INTO
    // application_logs (...) VALUES (...).
    await db.from('application_logs').insert({
      user_id: userId,  // pemilik
      action: 'reject',  // jenis aksi
      platform: requestData.platform,  // platform lowongan
      job_id: requestData.job_id,  // lowongan
      job_title: requestData.job_title,  // judul lowongan
      company: requestData.company,  // perusahaan
      status: 'rejected',  // status
      details: { reason: reason || 'No reason provided' },  // alasan penolakan
    })  // akhir: await db.from('application_logs').insert(

    // Kembalikan penanda berhasil.
    return { success: true, message: 'Application rejected' }
  })  // akhir: app.post('/:id/reject', async (request, reply) =>

  // POST /api/approvals/:id/regenerate : menulis ulang surat dengan model AI sesuai `instructions` pengguna. Tidak mengirim apa pun; pengguna tetap harus menyetujui versi yang tampil.
  // Langkah: cek batas laju aksi 'ai_regenerate', panggil `regenerateApprovalCoverLetter`, kembalikan surat baru + peringatan + kartu yang dihitung ulang.
  // Regenerate the cover letter of a pending approval request through the AI pipeline.
  // Nothing is sent; the user still has to approve the version on screen.
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.post('/:id/regenerate', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Kalau userId kosong berarti pengguna belum login (token tidak sah), jadi hentikan di sini.
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })  // balas 401 Unauthorized
    }

    // Ambil id persetujuan dari parameter URL `/:id`.
    const { id } = request.params as { id: string }
    // Ambil `instructions` (arahan pengguna untuk penulisan ulang) dari badan; `?? {}` menjaga bila badan kosong.
    const { instructions } = (request.body ?? {}) as { instructions?: unknown }

    // Batas laju dan penulisan ulang dibungkus try; galatnya diterjemahkan ke status HTTP di catch.
    try {
      // Periksa batas laju aksi 'ai_regenerate'; melempar AiAccessError bila terlampaui.
      await guard.checkActionRateLimit(userId, 'ai_regenerate', '/api/approvals/:id/regenerate')
      // STATUS BL-017: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/experience-figure-regenerate.test.ts) | E2E BELUM
      // Tulis ulang surat lewat service (services/approval-regenerate.service.ts) memakai pipeline AI. Hasil dipecah
      // menjadi surat, nama model, peringatan, dan kartu jawaban.
      const { coverLetter, model, warnings, answers } = await regenerateApprovalCoverLetter(await getDb(), aiPipelineService, {
        userId,  // pemilik persetujuan
        approvalId: id,  // persetujuan yang suratnya ditulis ulang
        instructions,  // arahan dari pengguna
      })  // akhir: const { coverLetter, model, warnings, answers } = await...
      // warnings: numbers added by the rewrite that the original letter did not have, and an experience figure that
      // still differs from the profile (shown on the approval screen). answers: the stored cards with the experience
      // note recomputed from the new letter (BL-017), so the screen can drop a stale note without a reload.
      return { success: true, cover_letter: coverLetter, model, warnings, answers }
    // Tangkap galat dari batas laju atau penulisan ulang.
    } catch (error: any) {
      // Galat batas laju: status dan kode sudah siap dikirim ke klien.
      if (error instanceof AiAccessError) {
        if (error.extra.retryAfterSec) reply.header('Retry-After', String(error.extra.retryAfterSec))  // beri tahu klien berapa detik harus menunggu
        return reply.status(error.statusCode).send({ error: error.message, code: error.code })  // balas dengan status batas laju dan pesan dari galat
      }
      // 404 unknown request, 410 expired, 502 AI gave nothing: the messages of these errors are fixed texts.
      // Anything else is a server fault and gets a generic answer (details only in the server log).
      // Status dari galat service bila berupa angka, kalau tidak 500.
      const status = typeof error?.statusCode === 'number' ? error.statusCode : 500
      // Aturan galat: 4xx dan 502 memakai pesan tetap dari service (aman ditampilkan); 5xx lain dijawab generik lewat `failServer` supaya detail internal tidak bocor.
      if (status >= 500 && status !== 502) return failServer(request, reply, error, 'regenerate_failed')
      // Status 4xx atau 502: kirim pesan tetap dari service (aman ditampilkan), atau teks bawaan.
      return reply.status(status).send({ error: error?.message ?? 'Regenerate failed' })
    }  // akhir: catch (error: any)
  })  // akhir: app.post('/:id/regenerate', async (request, reply) =>

  // POST /api/approvals/claim-statuses : badan `{ approval_ids: [...] }`. Mengembalikan status klaim pengiriman tiap persetujuan (klaim = penanda bahwa ada yang sedang/pernah mengirim). Memakai POST agar daftar id panjang tidak membebani URL.
  // Status klaim pengiriman untuk daftar persetujuan (menampilkan status "terkunci" bila worker/ekstensi crash sesudah klaim).
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.post('/claim-statuses', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Tanpa login: balas 401 (satu baris).
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })
    // Ambil daftar id persetujuan dari badan; `?.` aman bila badan kosong. Validasi isinya dilakukan di
    // getClaimStatuses.
    const rawIds = (request.body as any)?.approval_ids
    // Pencarian klaim dibungkus try karena service melempar ClaimRecoveryError untuk masukan salah.
    try {
      // Ambil status klaim tiap persetujuan milik pengguna (services/approval-claim-recovery.ts).
      const claims = await getClaimStatuses(await getDb(), userId, rawIds)
      // Kembalikan `{ claims }`.
      return { claims }
    // Tangkap galat dari pencarian klaim.
    } catch (error: any) {
      // Galat yang sudah diduga (masukan salah, dsb.): balas status dan kode dari galat itu.
      if (error instanceof ClaimRecoveryError) {
        return reply.status(error.statusCode).send({ error: error.message, code: error.code })  // status dan kode dari ClaimRecoveryError
      }
      // Galat tak terduga: 500 lewat failServer dengan kode claims_lookup_failed.
      return failServer(request, reply, error, 'claims_lookup_failed')
    }  // akhir: catch (error: any)
  })  // akhir: app.post('/claim-statuses', async (request, reply) =>

  // POST /api/approvals/:id/resolve-claim : badan `{ resolution }`, salah satu dari dua tindakan di komentar di bawah. Logika di `resolveLockedClaim`.
  // Pemulihan aman untuk klaim macet tanpa menghapus klaim lama (mark_sent atau create_fresh_approval).
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.post('/:id/resolve-claim', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Tanpa login: balas 401 (satu baris).
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })
    // Ambil id persetujuan dari parameter URL `/:id`.
    const { id } = request.params as { id: string }
    // Pilihan pemulihan dari klien (mark_sent atau create_fresh_approval); `as ClaimResolution` hanya memberi tipe,
    // validasinya di resolveLockedClaim.
    const resolution = (request.body as any)?.resolution as ClaimResolution
    // Pemulihan dibungkus try karena service melempar ClaimRecoveryError untuk masukan salah.
    try {
      // Jalankan pemulihan klaim macet (resolveLockedClaim di services/approval-claim-recovery.ts) lalu kembalikan
      // hasilnya.
      return await resolveLockedClaim(await getDb(), userId, id, resolution)
    // Tangkap galat dari pemulihan klaim.
    } catch (error: any) {
      // Galat yang sudah diduga: balas status dan kode dari galat itu.
      if (error instanceof ClaimRecoveryError) {
        return reply.status(error.statusCode).send({ error: error.message, code: error.code })  // status dan kode dari ClaimRecoveryError
      }
      // Galat tak terduga: 500 lewat failServer dengan kode claim_resolve_failed.
      return failServer(request, reply, error, 'claim_resolve_failed')
    }  // akhir: catch (error: any)
  })  // akhir: app.post('/:id/resolve-claim', async (request, reply) =>

  // GET /api/approvals/history : persetujuan yang sudah selesai (bukan pending), terbaru lebih dulu. Query: `limit` (bawaan 50, maksimal 100), `offset` (bawaan 0).
  // Padanan SQL: SELECT * FROM approval_requests WHERE user_id = :u AND status <> 'pending' ORDER BY reviewed_at DESC NULLS LAST, created_at DESC LIMIT :limit OFFSET :offset.
  // Get approval history
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.get('/history', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Kalau userId kosong berarti pengguna belum login (token tidak sah), jadi hentikan di sini.
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })  // balas 401 Unauthorized
    }

    // Ambil parameter query string (`?limit=..&offset=..`); nilainya masih `unknown` karena belum divalidasi.
    const rawQuery = (request.query ?? {}) as { limit?: unknown; offset?: unknown }
    // Membersihkan `limit` dan `offset` dari query string (selalu teks): ubah ke angka, tolak NaN/negatif, bulatkan ke bawah, dan batasi `limit` maksimal 100 dengan `Math.min`.
    const parsedLimit = Number(rawQuery.limit)
    // Ubah offset ke angka (NaN bila bukan angka).
    const parsedOffset = Number(rawQuery.offset)
    // Batas jumlah baris: angka sah > 0 dibulatkan ke bawah dan maksimal 100; selain itu bawaan 50.
    const safeLimit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(100, Math.floor(parsedLimit)) : 50
    // Offset: angka sah >= 0 dibulatkan ke bawah; selain itu 0.
    const safeOffset = Number.isFinite(parsedOffset) && parsedOffset >= 0 ? Math.floor(parsedOffset) : 0

    // Ambil klien database lewat getDb (Supabase service role di produksi, db tiruan di tes).
    const db = await getDb()
    // Query: SELECT * FROM approval_requests WHERE user_id = :u AND status <> 'pending' ORDER BY reviewed_at DESC NULLS
    // LAST, created_at DESC LIMIT :limit OFFSET :offset.
    const { data, error } = await db
      .from('approval_requests')  // FROM approval_requests
      .select('*')  // SELECT *
      .eq('user_id', userId)  // WHERE user_id = :userId
      .neq('status', 'pending')  // AND status <> 'pending' (hanya yang sudah diputuskan)
      // Postgres menaruh NULL paling atas pada DESC. Persetujuan kedaluwarsa tidak punya reviewed_at, jadi tanpa
      // nullsFirst:false 50 baris kedaluwarsa menutup semua persetujuan baru dari halaman pertama (E2E-02).
      .order('reviewed_at', { ascending: false, nullsFirst: false })
      .order('created_at', { ascending: false })  // lalu ORDER BY created_at DESC
      .range(safeOffset, safeOffset + safeLimit - 1)  // halaman: baris ke-offset sampai offset + limit - 1 (LIMIT dan OFFSET)

    // Kalau query database gagal, hentikan dan balas 500 lewat failServer.
    if (error) {
      return failServer(request, reply, error)  // balas 500 lewat failServer (detail galat hanya masuk log)
    }

    // Kembalikan daftar riwayat; `|| []` = array kosong bila data null.
    return data || []
  })  // akhir: app.get('/history', async (request, reply) =>
}  // akhir: 
