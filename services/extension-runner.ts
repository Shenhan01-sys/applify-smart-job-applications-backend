/**
 * services/extension-runner.ts: "penjaga gerbang" di server untuk Ekstensi Browser Applify. Memeriksa izin SEBELUM ekstensi
 * menekan tombol Kirim, dan mencatat apa yang terjadi SESUDAHNYA.
 *
 * PERAN FILE
 * Ekstensi Chrome/Edge mengisi formulir lamaran di tab pengguna, tetapi keputusan "boleh kirim atau tidak" dan pencatatan
 * hasilnya dipegang server. File ini adalah pusat aturan itu. Isinya empat kelompok:
 * 1. Gerbang sebelum kirim: `listPendingExtensionApprovals` (persetujuan mana yang boleh dikerjakan ekstensi),
 *    `verifyExtensionApproval` (apakah persetujuan sah), `authorizeExtensionSubmit` (izin terakhir sebelum klik Submit:
 *    cek halaman, lamaran ganda, kuota harian, lalu klaim satu kali pakai di tabel `approval_submit_claims`).
 * 2. Pelaporan sesudah kirim: `reportExtensionRun` menulis satu baris `application_logs` (hasil, isian, tangkapan layar),
 *    memajukan status kartu lamaran di `ai_applications`, melepas klaim bila lamaran tidak terkirim, dan menyinkronkan
 *    baris antrean; `recordAutoSubmitStop` mencatat alasan kirim otomatis berhenti.
 * 3. Pembersih masukan (`sanitize*`, `buildSubmitCheck`, `decodePngBase64`): semua data dari ekstensi dianggap TIDAK
 *    tepercaya (token ekstensi bisa disalahgunakan), jadi dipotong, di-whitelist, dan rahasia dibuang sebelum disimpan.
 * 4. Pencabutan token ekstensi: `getUserMinTokenVersion` dan `revokeAllExtensionTokens`.
 * Komentar panjang di bawah ini ("Aturan keras", 7 butir) adalah ringkasan kebijakan keamanan yang dipegang file ini.
 *
 * POSISI DI ALUR APPLIFY
 * - Dipakai langsung oleh api/routes/extension.ts (didaftarkan di api/index.ts dengan prefix /api/extension):
 *   GET /pending-approvals -> `listPendingExtensionApprovals`; POST /authorize-submit -> `authorizeExtensionSubmit`;
 *   POST /report-run -> `reportExtensionRun`; POST /auto-submit-stop -> `recordAutoSubmitStop`;
 *   POST /classify-submit, POST /plan-form, dan GET /documents/... -> `verifyExtensionApproval`;
 *   POST /token dan POST /revoke-all -> `getUserMinTokenVersion` / `revokeAllExtensionTokens`; fungsi `requireExtensionUser`
 *   di rute yang sama memanggil `getUserMinTokenVersion` pada SETIAP permintaan ekstensi.
 * - api/routes/extension-agent.ts memakai `ExtensionRunnerError` dan `getUserMinTokenVersion`.
 * - Dipakai service lain: services/extension-queue.ts (`ExtensionRunnerError`, `isUuid`, `verifyExtensionApproval`),
 *   services/extension-answers.ts (idem), services/extension-documents.ts (`ExtensionRunnerError`), dan
 *   services/approval-claim-recovery.ts (`APPROVAL_CLAIM_TABLE`).
 * - Arah impor satu arah: extension-queue.ts mengimpor file ini, file ini TIDAK mengimpor extension-queue.ts.
 * - File ini memanggil: extension-lease.ts, apply-channel.ts, extension-planner.ts, extension-file-targets.ts,
 *   page-host.ts, duplicate-application-guard.ts, rate-limit.service.ts, application-status.service.ts,
 *   notification-dispatcher.service.ts, notifications.service.ts, dan after-reply.ts.
 * - Aturan yang sama diterapkan di sisi worker pada worker/src/lib/approval.ts, quota.ts, dan submitClaim.ts.
 * - Tes yang memakainya: tests/extension-report-files.test.ts, extension-filled-values.test.ts, extension-submit-check.test.ts,
 *   extension-action-log.test.ts, extension-next-steps.test.ts, extension-auto-consent-report-req065.test.ts,
 *   extension-plan-retry.test.ts.
 *
 * ANALOGI LARAVEL / MYSQL
 * - File ini = kelas Service berisi logika bisnis; api/routes/extension.ts berperan sebagai routes + Controller yang memanggilnya.
 * - `verifyExtensionApproval` mirip `Gate::authorize()` / Policy: menolak bila syarat tidak terpenuhi.
 * - `claimApprovalForSubmit` = INSERT ke tabel dengan PRIMARY KEY, lalu menangkap galat duplicate key (Postgres 23505, setara
 *   `QueryException` kode 23000 di Laravel/MySQL). Mirip `Cache::lock()`: hanya satu pemanggil yang menang.
 * - `sanitize*` = `$request->validate()` + `$request->only([...])`: hanya kolom dan nilai yang diizinkan yang diteruskan.
 * - `ExtensionRunnerError` = exception khusus yang dirender rute menjadi JSON dengan kode HTTP, seperti `abort(409, '...')`.
 * - `application_logs` = tabel log audit (mirip paket activity-log).
 * Query Supabase JS (`db.from('tabel').select().eq()`) adalah pembangun query PostgREST; padanan SQL-nya dituliskan di komentar.
 *
 * DAFTAR ISI
 * - Konstanta batas dan nama: UUID_RE, RUN_ID_RE, PNG_MAGIC, MAX_SCREENSHOT_BYTES, SCREENSHOT_BUCKET, APPROVAL_CLAIM_TABLE, dst.
 * - Tipe hasil: ExtensionRunOutcome, SENT_OUTCOMES, RELEASE_OUTCOMES, VALID_OUTCOMES.
 * - ExtensionRunnerError, ExtensionApprovalSummary, isUuid, isRecord, parseRunId.
 * - loadApprovalRow, verifyExtensionApproval, checkExtensionDailyQuota.
 * - listPendingExtensionApprovals (daftar persetujuan untuk ekstensi), claimApprovalForSubmit, releaseApprovalClaim.
 * - authorizeExtensionSubmit (gerbang akhir sebelum klik Submit).
 * - decodePngBase64, uploadEvidencePng (bukti tangkapan layar).
 * - Pembersih: sanitizeFilledFields, sanitizeAutoConsents, sanitizeFilesAttached, sanitizeActionLog, sanitizeNextSteps,
 *   sanitizeRemainingRequired, buildSubmitCheck (+ pembantu hostOnly, sanitizeSubmitNetwork, sanitizeSubmitAi, reasonFor).
 * - reportExtensionRun (pelapor hasil, fungsi terbesar), recordAutoSubmitStop.
 * - getUserMinTokenVersion, revokeAllExtensionTokens (pencabutan token).
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Bagaimana menjamin satu persetujuan hanya dipakai satu kali kirim? Tabel `approval_submit_claims` memakai
 *    `approval_request_id` sebagai PRIMARY KEY. `authorize-submit` menyisipkan satu baris; sisipan kedua gagal 23505 dan
 *    diubah menjadi 409 `already_claimed`. Itu atomik di tingkat database, jadi klik ganda, dua tab, atau worker yang
 *    berbarengan tidak bisa lolos bersama. Pemeriksaan log `success`/`submit_unverified` hanya lapis kedua.
 * 2. Kenapa `reportExtensionRun` tetap menerima laporan walau persetujuan sudah kedaluwarsa atau kuota penuh? Karena bila
 *    pengiriman SUDAH terjadi di portal, menolak laporan berarti lamaran terkirim tanpa catatan dan pengguna bisa menekan
 *    Kirim lagi. Maka kegagalan syarat itu hanya ditandai di `details` (`late_expired`, `late_quota_exceeded`, ...).
 * 3. Kenapa semua masukan ekstensi dibersihkan seketat itu? Token ekstensi bisa dipakai klien yang tidak kita kontrol.
 *    Daftar putih, batas panjang, dan pembuangan nilai rahasia (kata sandi, OTP) mencegah data berbahaya atau sensitif
 *    masuk ke `application_logs` dan tampil di kartu Persetujuan.
 * 4. Kenapa PNG dicek dengan "magic bytes" dan bukan dari ekstensi file? Nama file atau header bisa dipalsukan. Delapan
 *    byte pertama harus 89 50 4E 47 0D 0A 1A 0A (tanda tangan PNG), ukuran dibatasi 2,5 MB, dan berkas disimpan di bucket
 *    privat `agent-screenshots` dengan tautan bertanda tangan yang kedaluwarsa dalam 7 hari.
 * 5. Kenapa LinkedIn selalu ditolak? Itu aturan keras produk: lowongan LinkedIn wajib dikirim manual oleh pengguna
 *    (pesan galatnya begitu). Alasan hukum/kebijakan pastinya tidak tercatat di kode; kemungkinan karena larangan
 *    otomasi dalam ketentuan layanan LinkedIn (dugaan).
 */
// Dari extension-lease.ts: `parseLeaseId` (membaca `lease_id` kiriman klien: tidak ada / rusak / sah), `settleExtensionQueueRow`
// (memperbarui baris antrean `extension_apply` setelah laporan hasil, hanya bila lease dan persetujuan cocok), dan
// `warnMissingLease` (log peringatan untuk ekstensi lama yang belum mengirim lease_id).
import { parseLeaseId, settleExtensionQueueRow, warnMissingLease } from './extension-lease.js'
// `crypto` = modul bawaan Node.js. Di sini hanya dipakai `crypto.randomUUID()` untuk membuat `runId` bila klien tidak
// mengirimnya (setara `Str::uuid()` di Laravel).
import crypto from 'crypto'
// Dari apply-channel.ts: `classifyJobChannel` (menentukan jalur kirim dan platform sebuah lowongan, termasuk `manualOnly`
// untuk LinkedIn), `isLinkedInUrl` (apakah URL berhost LinkedIn), `sanitizeHttpUrl` (hanya menerima URL http/https yang sah dan
// mengembalikan bentuk bakunya, atau null).
import { classifyJobChannel, isLinkedInUrl, sanitizeHttpUrl } from './apply-channel.js'
// Dari extension-planner.ts: `cleanLine` (membersihkan teks jadi satu baris: buang karakter kontrol, rapatkan spasi, potong),
// `isExtHandoffKind` (type guard untuk jenis serah-terima ke pengguna: signup/login/profile), `isSecretLabel` (apakah label
// kolom adalah kolom rahasia seperti kata sandi), `sanitizePendingQuestions` dan `sanitizeSecretSkips` (membersihkan daftar
// pertanyaan yang belum bisa dijawab ekstensi, dan daftar kolom rahasia yang sengaja dilewati).
import { cleanLine, isExtHandoffKind, isSecretLabel, sanitizePendingQuestions, sanitizeSecretSkips } from './extension-planner.js'
// Dari extension-file-targets.ts: `EXT_FILE_KINDS` = daftar empat jenis berkas (resume, cover_letter, transcript, portfolio),
// dan `ExtFileKind` = tipe gabungan dari empat nilai itu. Kata `type` di dalam kurung kurawal berarti hanya tipe yang diimpor.
import { EXT_FILE_KINDS, type ExtFileKind } from './extension-file-targets.js'
// Dari page-host.ts: `pageMatchesJob` (apakah host halaman aktif sama dengan lowongan atau host ATS yang dikenal) dan
// `isPortalHomeInsteadOfJob` (apakah halaman aktif cuma beranda portal, bukan halaman lamaran lowongan).
import { isPortalHomeInsteadOfJob, pageMatchesJob } from './page-host.js'
// `GuardDb` = tipe minimal klien Supabase (hanya `from(tabel)`), supaya tes bisa memakai database tiruan.
import type { GuardDb } from './queue-guard.js'
// Himpunan kode `details.reason` yang berarti persetujuan sudah ditutup atau diganti pengguna tanpa terkirim
// ("Tutup", "Belum terkirim, ulangi", atau klaim macet ditinggalkan). Persetujuan seperti itu tidak boleh dipakai lagi.
import { RESOLVED_UNSENT_REASONS } from './approval-shared.js'
// Dari rate-limit.service.ts: `DAILY_APPLY_LIMIT` (jatah kirim harian per paket: free 10, pro 20), `COUNTED_ACTIONS`
// (aksi log yang dihitung: apply dan email_apply), `startOfUtcDay` (awal hari UTC untuk batas kuota harian).
import { DAILY_APPLY_LIMIT, COUNTED_ACTIONS, startOfUtcDay } from './rate-limit.service.js'
// Dari application-status.service.ts: `APPLICATION_STATUSES` (urutan status kartu lamaran: draft, ready, submitted,
// follow_up, responded, closed), `notifyApplicationStatus` (mengirim notifikasi perubahan status), `ApplicationStatus` (tipe status).
import { APPLICATION_STATUSES, notifyApplicationStatus, type ApplicationStatus } from './application-status.service.js'
// Dua objek layanan notifikasi (instance tunggal/singleton) yang diteruskan ke `notifyApplicationStatus` saat lamaran
// dilaporkan terkirim. Pengirimannya ke WhatsApp/email/Telegram/notifikasi aplikasi dikerjakan di dalam layanan itu.
import { notificationDispatcher } from './notification-dispatcher.service.js'
import { notificationsService } from './notifications.service.js'  // layanan notifikasi (singleton)
// Dari after-reply.ts: `runDetached` (menjalankan tugas terlepas dari alur pemanggil, dipakai sebagai nilai bawaan) dan
// `AfterReply` (tipe fungsi pendaftar tugas "sesudah balasan HTTP terkirim").
import { runDetached, type AfterReply } from './after-reply.js'
// Dari duplicate-application-guard.ts: `findSubmittedDuplicate` (mencari lamaran terkirim ke lowongan/posisi yang sama),
// `DuplicateCheckError` (galat bila pengecekan itu sendiri gagal), `duplicateApplicationMessage` (pesan ramah untuk pengguna),
// dan `ALREADY_APPLIED_CODE` (kode 409 `already_applied` yang dibaca ekstensi dan frontend).
import { ALREADY_APPLIED_CODE, DuplicateCheckError, duplicateApplicationMessage, findSubmittedDuplicate } from './duplicate-application-guard.js'

/**
 * Penjaga & pelapor eksekusi Ekstensi Browser Applify (`pending-approvals`, `authorize-submit`, `report-run`).
 *
 * Aturan keras (sama ketatnya dengan `worker/src/lib/approval.ts` & `worker/src/lib/quota.ts`):
 *   1. Lowongan / URL LinkedIn ditolak (403 `linkedin_manual_only`).
 *   2. Satu baris `approval_requests` hanya sah untuk SATU kali pengiriman. Jaminannya atomik: `authorize-submit`
 *      menyisipkan satu baris ke `approval_submit_claims` (kunci utama = id persetujuan). Sisipan kedua gagal
 *      (409 `already_claimed`), baik dari tab lain, klik ganda, maupun worker. Tabel tidak ada atau galat lain
 *      pada sisipan: 503 `claim_unavailable` (fail closed). Pemeriksaan log `success` / `submit_unverified`
 *      tetap ada sebagai lapis kedua (`approval_already_used`).
 *   3. Sebelum klik Submit server memverifikasi status `'approved'`, masa berlaku, kesesuaian `job_id`, kuota
 *      harian UTC, dan kecocokan host halaman dengan lowongan (409 `page_mismatch`).
 *   4. Setelah submit sudah terjadi (`submitted` / `submit_unverified`) laporan SELALU dicatat. Kuota, masa
 *      berlaku, dan status persetujuan yang sekarang tidak lolos hanya ditandai di `details` (`late_*`).
 *      Kegagalan mencatat berarti pengguna bisa menekan Kirim lagi.
 *   5. Hasil yang berarti "tidak terkirim" (`incomplete`, `not_submitted`, `validation_error`, `cancelled`)
 *      melepas klaim milik run itu (approval + `runId` dari `authorize-submit` + channel `extension`) supaya
 *      persetujuan bisa dipakai lagi. `incomplete` tanpa `runId` (laporan tahap isi, sebelum otorisasi) tidak
 *      melepas apa pun. `submitted` dan `submit_unverified` mempertahankan klaim.
 *   6. Tangkapan layar bukti hanya diterima sebagai PNG sah (magic bytes `89 50 4E 47`) dan hanya ditulis ke
 *      bucket `agent-screenshots` di path `${userId}/ext-<runId>/{filled,after}.png`.
 *   7. Baris `application_logs` memakai kunci `details` yang sama dengan worker supaya layar bukti di frontend
 *      membaca hasil ekstensi seperti hasil worker.
 */

// Regex UUID baku 8-4-4-4-12 digit heksadesimal. `^` awal teks, `[0-9a-f]{8}` tepat 8 karakter hex, `-` tanda hubung harafiah,
// `$` akhir teks, flag `i` = huruf besar/kecil sama saja.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// Bentuk `runId` yang diterima dari klien: 8 sampai 100 karakter huruf, angka, garis bawah, atau tanda hubung (`-` di akhir
// kelas karakter berarti hubung harafiah). Dibatasi ketat karena `runId` dipakai membentuk path penyimpanan tangkapan layar.
const RUN_ID_RE = /^[A-Za-z0-9_-]{8,100}$/
// Tanda tangan file PNG: 8 byte tetap di awal setiap berkas PNG (0x89, "PNG", CR LF, 0x1A, LF). Dibuat sebagai `Buffer`
// (array byte Node.js) agar bisa dibandingkan byte per byte.
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
/**
 * Ukuran maksimum satu tangkapan layar setelah didekode: 2.500.000 byte (sekitar 2,5 MB). Garis bawah pada angka hanya pemisah ribuan.
 * Kalau diubah: dinaikkan berarti `REPORT_RUN_BODY_LIMIT` juga harus naik (dua gambar base64 harus muat dalam satu permintaan).
 */
export const MAX_SCREENSHOT_BYTES = 2_500_000
/**
 * Nama bucket Supabase Storage tempat bukti disimpan (privat). Path objek: `<userId>/ext-<runId>/filled.png` dan `after.png`.
 */
export const SCREENSHOT_BUCKET = 'agent-screenshots'
/**
 * Umur tautan bertanda tangan untuk melihat tangkapan layar: 7 hari * 24 jam * 60 menit * 60 detik.
 */
export const SIGNED_URL_TTL_SECONDS = 7 * 24 * 60 * 60
/**
 * Nama tabel klaim satu-kali-pakai. Kolom penting: `approval_request_id` (PRIMARY KEY), `user_id`, `channel` ('worker' atau
 * 'extension'), `run_id`. Diekspor karena services/approval-claim-recovery.ts memakainya untuk memulihkan klaim yang macet.
 */
export const APPROVAL_CLAIM_TABLE = 'approval_submit_claims'
/**
 * `8 * 1024 * 1024` = 8 MiB (8.388.608 byte). Dipasang sebagai opsi `bodyLimit` Fastify hanya pada rute POST /report-run di
 * api/routes/extension.ts. Kalau diubah: terlalu kecil membuat laporan dengan dua PNG ditolak 413 SESUDAH klik Submit.
 */
/**
 * Batas badan permintaan `report-run`: dua PNG 2,5 MB menjadi sekitar 6,7 MB base64. Bawaan Fastify (1 MiB)
 * membuat laporan kirim ditolak 413 sesudah klik Submit terjadi (temuan keamanan 3). Hanya rute ini yang diperbesar.
 */
export const REPORT_RUN_BODY_LIMIT = 8 * 1024 * 1024
/**
 * Paling banyak 40 isian per laporan yang dicatat di `details.filled_fields`; sisanya dibuang oleh `sanitizeFilledFields`.
 */
export const MAX_FILLED_FIELDS = 40
/** Batas catatan audit per aksi (`actionLog`) dari ekstensi. */
export const MAX_ACTION_LOG = 200
// Paling banyak 20 label kolom wajib yang masih kosong dicatat per laporan (dipakai `sanitizeRemainingRequired`).
const MAX_REMAINING_REQUIRED = 20

/**
 * Hasil satu eksekusi ekstensi yang dilaporkan ke `reportExtensionRun`. Tipe gabungan literal (union): hanya delapan teks ini yang sah.
 * - `ready`: formulir sudah terisi dan siap, tombol Kirim BELUM diklik.
 * - `incomplete`: pengisian berhenti sebelum tuntas (kolom wajib masih kosong, atau tombol Submit tak ditemukan sesudah otorisasi).
 * - `awaiting_login`: ekstensi berhenti di tembok akun portal; pengguna harus masuk, mendaftar, atau melengkapi profil.
 * - `submitted`: Submit diklik dan terkonfirmasi terkirim.
 * - `submit_unverified`: Submit diklik tetapi konfirmasi tidak pasti (mungkin terkirim).
 * - `not_submitted`: Submit sudah dicoba tetapi tidak ada yang terkirim.
 * - `validation_error`: portal menolak formulir (pesan validasi muncul).
 * - `cancelled`: pengguna membatalkan.
 */
export type ExtensionRunOutcome =
  | 'ready'  // formulir terisi, belum dikirim
  | 'incomplete'  // belum lengkap
  | 'awaiting_login'  // halaman login, menunggu pengguna
  | 'submitted'  // terkirim dan terverifikasi
  | 'submit_unverified'  // terkirim tetapi tidak terverifikasi
  | 'not_submitted'  // tombol kirim tidak ditekan
  | 'validation_error'  // ada galat validasi di formulir
  | 'cancelled'  // dibatalkan

/**
 * `ReadonlySet<...>` = himpunan yang tidak bisa diubah setelah dibuat (hanya baca). `new Set<ExtensionRunOutcome>([...])` membuat
 * himpunan dengan tipe elemen yang ditentukan lewat generics `<...>`. Himpunan dipakai karena pencarian `.has(x)` cepat dan jelas.
 * Dipakai di `reportExtensionRun` untuk menentukan apakah lamaran dianggap sudah terkirim (aturan lebih longgar pada laporan kirim).
 */
/** Hasil yang berarti formulir benar-benar terkirim (atau mungkin terkirim). Log wajib tertulis. */
export const SENT_OUTCOMES: ReadonlySet<ExtensionRunOutcome> = new Set<ExtensionRunOutcome>(['submitted', 'submit_unverified'])
/**
 * Dipakai di `reportExtensionRun` untuk memutuskan apakah klaim kirim milik run ini dihapus (`releaseApprovalClaim`) sehingga
 * persetujuan bisa dipakai lagi. Di sisi ekstensi, extension/src/background/flows.ts merujuk daftar yang sama.
 * Kalau diubah: menambah hasil ke sini berarti klaim dilepas untuk hasil itu; salah menambah (misalnya `submit_unverified`)
 * membuka celah kirim ganda, karena formulir mungkin sebenarnya sudah terkirim.
 */
/**
 * Hasil yang berarti Submit tidak mengirim apa pun: klaim run ini dilepas. `incomplete` termasuk karena ekstensi
 * memakainya saat tombol Submit tidak ditemukan sesudah otorisasi (tidak ada yang diklik).
 */
export const RELEASE_OUTCOMES: ReadonlySet<ExtensionRunOutcome> = new Set<ExtensionRunOutcome>([
  'incomplete',  // belum lengkap
  'not_submitted',  // tidak dikirim
  'validation_error',  // galat validasi
  'cancelled',  // dibatalkan
])
/**
 * Daftar hasil yang diterima dari klien. Bertipe `ReadonlySet<string>` (bukan `ReadonlySet<ExtensionRunOutcome>`) supaya `.has()`
 * boleh dipanggil dengan teks bebas dari JSON; nilai di luar daftar ditolak 400 `invalid_outcome`. Isinya harus sama dengan `ExtensionRunOutcome`.
 */
const VALID_OUTCOMES: ReadonlySet<string> = new Set<ExtensionRunOutcome>([
  'ready',  // siap
  'incomplete',  // belum lengkap
  'awaiting_login',  // menunggu login
  'submitted',  // terkirim
  'submit_unverified',  // terkirim tetapi tidak terverifikasi
  'not_submitted',  // tidak dikirim
  'validation_error',  // galat validasi
  'cancelled',  // dibatalkan
])

/**
 * Galat khusus yang membawa kode HTTP (`statusCode`) dan kode mesin (`code`, contoh `already_claimed`) selain pesan teks.
 * Sintaks `readonly statusCode: number` di parameter konstruktor adalah "parameter property" TypeScript: otomatis menjadi properti
 * kelas dan diisi saat `new ExtensionRunnerError(409, 'kode', 'pesan')`; `readonly` = tidak bisa diubah sesudahnya.
 * Rute di api/routes/extension.ts menangkapnya (`err instanceof ExtensionRunnerError`) lalu membalas
 * `reply.status(err.statusCode).send({ error: err.message, code: err.code })`. Galat jenis lain menjadi 500.
 * Kalau diubah: kode yang dipakai ekstensi untuk memutuskan langkah berikutnya (misalnya `already_claimed`, `lease_lost`) tidak
 * boleh diganti sembarangan karena ekstensi dan frontend membacanya.
 */
export class ExtensionRunnerError extends Error {
  constructor(  // konstruktor menerima status, kode, dan pesan
    readonly statusCode: number,  // kode status HTTP
    readonly code: string,  // kode galat mesin
    message: string  // pesan galat
  ) {
    super(message)  // teruskan pesan ke kelas induk `Error`
  }
}

/**
 * Satu item pada daftar `GET /api/extension/pending-approvals`: ringkasan persetujuan yang boleh dikerjakan ekstensi
 * (gabungan data `approval_requests` dan `jobs` hasil klasifikasi kanal).
 */
export interface ExtensionApprovalSummary {
  approvalId: string  // id persetujuan
  jobId: string  // id lowongan
  applicationId: string | null  // id lamaran (null bila tidak terkait)
  title: string  // judul lowongan
  company: string  // perusahaan
  platform: string  // platform
  applyUrl: string | null  // alamat formulir lamaran
  channel: string  // jalur pengiriman
  // `manualOnly` (LinkedIn) selalu false pada daftar ini karena yang manual disaring keluar; `extensionSupported` dan `reason`
  // berasal dari `classifyJobChannel` (apakah portal itu didukung ekstensi dan alasan klasifikasinya).
  manualOnly: boolean
  extensionSupported: boolean  // portal didukung ekstensi
  reason: string  // alasan klasifikasi
  coverLetter: string | null  // surat lamaran
  expiresAt: string  // waktu kedaluwarsa
  // Diisi hanya bila persetujuan ini sudah punya tugas `extension_apply` aktif (pending/processing). Tanda tanya (`?`) = properti boleh tidak ada.
  queueJobId?: string | null
  queueStatus?: string | null  // status tugas
}

/**
 * Type guard: fungsi yang mengembalikan boolean dan memberi tahu TypeScript bahwa `v` pasti `string` bila hasilnya true
 * (`v is string`). Parameter bertipe `unknown` supaya aman menerima nilai apa saja dari JSON klien. Diekspor dan dipakai
 * di extension-queue.ts, extension-answers.ts, dan api/routes/extension.ts.
 */
export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v)
/**
 * Type guard untuk "objek biasa": bertipe object, bukan null (ingat `typeof null === 'object'`), dan bukan array.
 * Dipakai oleh semua fungsi `sanitize*` sebelum membaca properti dari data kiriman klien.
 */
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * Membaca `runId` dari klien.
 *
 * Parameter: `raw` = nilai mentah (bebas tipe). Nilai kembali: string `runId` yang sah, atau null bila kosong (pemanggil lalu
 * membuatkan UUID baru lewat `crypto.randomUUID()`). Galat: 400 `invalid_run_id` bila bukan teks 8-100 karakter yang diizinkan.
 * Kalau diubah: `runId` masuk ke path penyimpanan; pelonggaran regex bisa membuka path traversal (misalnya "../").
 */
/** `runId` kiriman klien: kosong = server membuatkan; bentuk tidak sah = 400 (dipakai di path penyimpanan). */
function parseRunId(raw: unknown): string | null {
  if (raw == null || raw === '') return null  // tidak ada runId: null
  if (typeof raw !== 'string' || !RUN_ID_RE.test(raw)) {  // bukan string atau bentuk tidak sah
    throw new ExtensionRunnerError(400, 'invalid_run_id', 'runId harus 8-100 karakter huruf, angka, garis bawah, atau tanda hubung')  // 400: runId tidak valid
  }
  return raw  // runId sah
}

/**
 * Hasil pencarian persetujuan berbentuk "union berpenanda": `ok: true` membawa `row`, `ok: false` membawa kode galat HTTP.
 * Dengan begitu pemanggil memeriksa `'code' in hasil` lalu TypeScript tahu cabang mana yang sedang dipegang.
 */
type ApprovalLookup =
  | { ok: true; row: Record<string, any> }  // ditemukan: baris persetujuan
  | { ok: false; statusCode: number; code: string; error: string }  // gagal: status HTTP, kode mesin, dan pesan

/**
 * Mengambil satu persetujuan milik pengguna dari tabel `approval_requests`.
 *
 * Parameter: `db`, `userId`, `approvalId`. Nilai kembali: `ApprovalLookup` (tidak melempar galat, galat dikembalikan sebagai nilai).
 * Langkah kerja:
 * 1. Tolak id yang bukan UUID: `invalid_approval_id` (400).
 * 2. Query. Padanan SQL: SELECT id, user_id, job_id, application_id, status, expires_at, created_at, cover_letter, resume_url,
 *    job_title, company, answers FROM approval_requests WHERE id = :approvalId AND user_id = :userId LIMIT 1.
 *    Filter `user_id` WAJIB karena klien backend memakai service role (melewati RLS); tanpanya pengguna bisa membaca milik orang lain.
 * 3. Galat database: 500 `approval_lookup_failed`. Baris tidak ada: 404 `approval_not_found` (baris milik pengguna lain
 *    juga tampil 404, tidak membocorkan keberadaannya).
 * Kalau diubah: menghapus `.eq('user_id', userId)` adalah celah keamanan serius (IDOR).
 */
async function loadApprovalRow(db: GuardDb, userId: string, approvalId: string): Promise<ApprovalLookup> {
  if (!isUuid(approvalId)) {  // id persetujuan bukan UUID
    return { ok: false, statusCode: 400, code: 'invalid_approval_id', error: 'approvalId tidak valid' }  // 400
  }
  // `.maybeSingle()` di akhir = harapkan 0 atau 1 baris: hasil null (bukan galat) bila tidak ada.
  // Padanan SQL: `SELECT id, user_id, job_id, application_id, status, expires_at, created_at, cover_letter, resume_url,
  // job_title, company, answers FROM approval_requests WHERE id = ? AND user_id = ? LIMIT 1`.
  const { data: row, error } = await db
    .from('approval_requests')  // tabel persetujuan
    .select('id, user_id, job_id, application_id, status, expires_at, created_at, cover_letter, resume_url, job_title, company, answers')  // kolom yang dibutuhkan
    .eq('id', approvalId)  // persetujuan ini
    .eq('user_id', userId)  // milik pengguna ini
    .maybeSingle()  // satu baris atau null

  if (error) {  // galat database
    return { ok: false, statusCode: 500, code: 'approval_lookup_failed', error: 'Gagal memeriksa persetujuan' }  // 500
  }
  if (!row) {  // tidak ditemukan
    return { ok: false, statusCode: 404, code: 'approval_not_found', error: 'Persetujuan tidak ditemukan' }  // 404
  }
  return { ok: true, row }  // ditemukan
}

/**
 * Penanda "terlambat" untuk laporan pengiriman yang SUDAH terjadi: `expired` (masa berlaku persetujuan sudah lewat saat laporan
 * masuk) dan `notApproved` (status persetujuan bukan `approved` lagi). Tidak menolak laporan; hanya dicatat di `details`.
 */
export interface LateFlags {
  expired: boolean  // masa berlaku sudah lewat
  notApproved: boolean  // status bukan approved
}

/**
 * Memeriksa apakah sebuah persetujuan sah dipakai ekstensi. Dipakai oleh banyak rute dan oleh antrean.
 *
 * Parameter: `db`; `args.userId`; `args.approvalId`; `args.jobId` (opsional: bila diisi harus sama dengan lowongan persetujuan);
 * `args.now` (jam acuan, bawaan sekarang); `args.afterSend` (true bila klik Submit SUDAH terjadi, lihat di bawah).
 * Nilai kembali: `{ ok: true, row, late }` atau `{ ok: false, statusCode, code, error }`. Galat dikembalikan sebagai nilai.
 * Langkah kerja:
 * 1. Muat persetujuan (`loadApprovalRow`); gagal -> kembalikan galat itu.
 * 2. Status harus `approved` (409 `approval_not_approved`), kecuali `afterSend` (hanya ditandai `late.notApproved`).
 * 3. Masa berlaku `expires_at` harus di masa depan (410 `approval_expired`), kecuali `afterSend` (ditandai `late.expired`).
 * 4. Bila `jobId` diberikan harus cocok (409 `approval_job_mismatch`).
 * 5. Belum ada log `success` atau `submit_unverified` untuk persetujuan ini (409 `approval_already_used`).
 * 6. Bila belum `afterSend`: belum ada log `incomplete` bernada "ditutup/diganti" (409 `approval_resolved`).
 * Efek samping: hanya membaca. Kalau diubah: mengubah `afterSend` menjadi selalu false membuat lamaran yang terlanjur terkirim
 * ditolak pencatatannya; selalu true membuat persetujuan kedaluwarsa tetap bisa dipakai kirim.
 */
/**
 * Verifikasi persetujuan + jaminan 1 approval = 1 submission (memeriksa `application_logs`).
 * `afterSend: true` dipakai saat melaporkan pengiriman yang SUDAH terjadi: status dan masa berlaku tidak lagi
 * menolak laporan, hanya dikembalikan sebagai `late`.
 */
export async function verifyExtensionApproval(
  db: GuardDb,  // klien database
  args: { userId: string; approvalId: string; jobId?: string | null; now?: Date; afterSend?: boolean }  // pengguna, persetujuan, lowongan, jam, dan penanda sesudah kirim
): Promise<
  | { ok: true; row: Record<string, any>; late: LateFlags }  // sah: baris dan penanda terlambat
  | { ok: false; statusCode: number; code: string; error: string }  // gagal: kode HTTP dan galat
> {  // hasil verifikasi
  const { userId, approvalId, jobId } = args  // pecah argumen
  // `args.now ?? new Date()`: pakai jam yang diberikan pemanggil (agar tes bisa memalsukan waktu), kalau tidak ada pakai jam sekarang.
  const now = args.now ?? new Date()

  const found = await loadApprovalRow(db, userId, approvalId)  // baca persetujuan milik pengguna
  // Operator `in` memeriksa apakah objek punya properti `code` (hanya bentuk galat yang punya). Sekaligus menyempitkan tipe
  // TypeScript. Bentuk galat itu sama dengan tipe kembalian fungsi ini, jadi boleh langsung di-`return`.
  if ('code' in found) return found
  const row = found.row  // ambil baris

  const late: LateFlags = { expired: false, notApproved: false }  // penanda terlambat
  if (row.status !== 'approved') {  // status bukan approved
    if (!args.afterSend) {  // sebelum kirim: tolak
      return { ok: false, statusCode: 409, code: 'approval_not_approved', error: 'Persetujuan belum disetujui' }  // 409
    }
    late.notApproved = true  // sesudah kirim: catat terlambat
  }

  // `new Date(teks).getTime()` = milidetik sejak 1970. Bila `expires_at` kosong hasilnya NaN. Kondisi di bawah menolak NaN
  // (`!Number.isFinite`) maupun waktu yang sudah lewat (`<= now`): tanggal tidak terbaca dianggap kedaluwarsa (gagal tertutup).
  const expiresMs = row.expires_at ? new Date(row.expires_at).getTime() : NaN
  if (!Number.isFinite(expiresMs) || expiresMs <= now.getTime()) {  // tanggal tidak terbaca atau sudah lewat
    if (!args.afterSend) {  // sebelum kirim: tolak
      return { ok: false, statusCode: 410, code: 'approval_expired', error: 'Persetujuan sudah kedaluwarsa' }  // 410
    }
    late.expired = true  // sesudah kirim: catat terlambat
  }

  if (jobId && row.job_id !== jobId) {  // lowongan tidak sama dengan persetujuan
    return { ok: false, statusCode: 409, code: 'approval_job_mismatch', error: 'Persetujuan ini untuk lowongan lain' }  // 409
  }

  // Apakah persetujuan ini pernah dipakai mengirim? Padanan SQL: SELECT id FROM application_logs WHERE user_id = :u
  // AND status IN ('success','submit_unverified') AND details @> '{"approval_request_id": ":approvalId"}' LIMIT 1.
  // `.contains('details', {...})` = operator JSONB `@>` ("berisi"): kolom JSON `details` memuat pasangan kunci-nilai itu.
  const { data: used, error: usedErr } = await db
    .from('application_logs')  // tabel log
    .select('id')  // hanya id
    .eq('user_id', userId)  // milik pengguna ini
    .in('status', ['success', 'submit_unverified'])  // status terkirim
    .contains('details', { approval_request_id: approvalId })  // untuk persetujuan ini
    .limit(1)  // satu baris cukup

  if (usedErr) {  // galat database
    return { ok: false, statusCode: 500, code: 'approval_usage_lookup_failed', error: 'Gagal memeriksa riwayat pengiriman persetujuan' }  // 500
  }
  if (Array.isArray(used) && used.length > 0) {  // sudah pernah dipakai mengirim
    return { ok: false, statusCode: 409, code: 'approval_already_used', error: 'Persetujuan ini sudah pernah dipakai untuk mengirim lamaran.' }  // 409
  }

  // Pengguna sudah menutup persetujuan ini atau menggantinya dengan persetujuan baru ("Tutup" atau "Belum terkirim,
  // ulangi" di halaman Persetujuan). Persetujuan itu tidak boleh dipakai kirim lagi. Laporan kirim yang SUDAH terjadi
  // (afterSend) tetap diterima, supaya lamaran yang terlanjur terkirim tidak hilang dari catatan.
  if (!args.afterSend) {
    // Padanan SQL: `SELECT details FROM application_logs WHERE user_id = ? AND status = 'incomplete' AND details @>
    // '{"approval_request_id": ...}'`.
    const { data: resolved, error: resolvedErr } = await db  // log tidak lengkap untuk persetujuan ini
      .from('application_logs')  // tabel log
      .select('details')  // hanya `details`
      .eq('user_id', userId)  // milik pengguna ini
      .eq('status', 'incomplete')  // status tidak lengkap
      .contains('details', { approval_request_id: approvalId })  // untuk persetujuan ini
    if (resolvedErr) {  // galat database
      return { ok: false, statusCode: 500, code: 'approval_usage_lookup_failed', error: 'Gagal memeriksa riwayat pengiriman persetujuan' }  // 500
    }
    // `.some(...)` = benar bila ADA satu log yang `details.reason`-nya termasuk kode "ditutup/diganti pengguna". Tanda tanya titik
    // (`r?.details?.reason`) menghindari galat bila ada log yang `details`-nya kosong.
    if (Array.isArray(resolved) && resolved.some((r: any) => typeof r?.details?.reason === 'string' && RESOLVED_UNSENT_REASONS.has(r.details.reason))) {
      return { ok: false, statusCode: 409, code: 'approval_resolved', error: 'Persetujuan ini sudah ditutup atau diganti persetujuan baru. Ajukan lagi dari Applify.' }  // 409: sudah ditutup atau diganti
    }
  }

  return { ok: true, row, late }  // persetujuan sah
}

/**
 * Menghitung kuota kirim harian pengguna (hari UTC, mulai pukul 00.00 UTC).
 *
 * Parameter: `db`, `userId`, `now`. Nilai kembali: `{ allowed, used, limit, tier }` (`allowed` = `used < limit`).
 * Langkah kerja:
 * 1. Baca paket dari `subscriptions.ai_model_tier`: nilai `'pro'` -> paket pro, selain itu free (bawaan aman).
 * 2. Batas: `DAILY_APPLY_LIMIT[tier]` (free 10, pro 20).
 * 3. Hitung baris `application_logs` milik pengguna sejak awal hari UTC dengan `action` apply/email_apply dan `status = 'success'`.
 *    Padanan SQL: SELECT count(*) FROM application_logs WHERE user_id = :u AND action IN ('apply','email_apply')
 *    AND status = 'success' AND created_at >= :awalHariUTC. Opsi `{ count: 'exact', head: true }` = hanya minta jumlahnya, tanpa isi baris.
 * 4. Galat hitung: 503 `quota_check_failed` (gagal tertutup: lebih baik menolak kirim daripada mengira kuota masih ada).
 * Catatan: log `submit_unverified` TIDAK ikut dihitung (hanya `success`), sehingga hasil tidak pasti tidak memakai jatah.
 * Kalau diubah: mengubah angka jatah dilakukan di rate-limit.service.ts; sisi worker punya hitungan serupa di worker/src/lib/quota.ts
 * dan keduanya harus sama.
 */
/** Fail-closed daily UTC quota check (matching `worker/src/lib/quota.ts`). */
export async function checkExtensionDailyQuota(
  db: GuardDb,  // klien database
  userId: string,  // id pengguna
  now: Date = new Date()  // waktu sekarang
): Promise<{ allowed: boolean; used: number; limit: number; tier: 'free' | 'pro' }> {  // hasil: diizinkan, terpakai, batas, paket
  // Padanan SQL: SELECT ai_model_tier FROM subscriptions WHERE user_id = :u LIMIT 1. Galat query di sini diabaikan (tidak
  // diperiksa `error`), akibatnya paket jatuh ke `free`, batas yang lebih ketat.
  const { data: sub } = await db.from('subscriptions').select('ai_model_tier').eq('user_id', userId).maybeSingle()
  const tier: 'free' | 'pro' = sub?.ai_model_tier === 'pro' ? 'pro' : 'free'  // paket pro bila `ai_model_tier` pro; selain itu free
  const limit = DAILY_APPLY_LIMIT[tier]  // batas harian paket
  const dayStart = startOfUtcDay(now)  // awal hari UTC

  // Padanan SQL: `SELECT COUNT(*) FROM application_logs WHERE user_id = ? AND action IN ('apply', 'email_apply') AND
  // status = 'success' AND created_at >= ?`.
  const { count, error } = await db
    .from('application_logs')  // tabel log
    .select('*', { count: 'exact', head: true })  // hanya hitung (tanpa baris)
    .eq('user_id', userId)  // milik pengguna ini
    // `[...COUNTED_ACTIONS]` = spread: menyalin isi tuple read-only menjadi array baru, karena `.in()` meminta array biasa.
    .in('action', [...COUNTED_ACTIONS])  // aksi yang dihitung
    .eq('status', 'success')  // hanya yang sukses
    .gte('created_at', dayStart.toISOString())  // sejak awal hari UTC

  if (error) {  // galat
    throw new ExtensionRunnerError(503, 'quota_check_failed', 'Gagal memeriksa kuota harian')  // 503
  }

  // `count` bisa null; `??` menggantinya 0.
  const used = count ?? 0
  return { allowed: used < limit, used, limit, tier }  // diizinkan bila pemakaian di bawah batas
}

/**
 * Daftar persetujuan yang boleh dikerjakan ekstensi saat ini. Backend GET /api/extension/pending-approvals.
 *
 * Parameter: `db`, `userId`, `now` (jam acuan). Nilai kembali: array `ExtensionApprovalSummary` (maksimal 30 persetujuan terbaru,
 * sesudah disaring), atau array kosong.
 * Langkah kerja:
 * 1. Ambil persetujuan pengguna berstatus `approved` yang belum kedaluwarsa, terbaru dulu, maksimal 30.
 * 2. Dalam SATU `Promise.all` jalankan lima query pendukung secara paralel: data lowongan, log kirim, klaim kirim, antrean aktif,
 *    dan log "ditutup/diganti".
 * 3. Bila salah satu query pendukung error, lempar galat (gagal tertutup: lebih baik daftar kosong/galat daripada menampilkan
 *    persetujuan yang sebenarnya sudah dipakai).
 * 4. Kumpulkan `blockedApprovalIds` = persetujuan yang sudah dipakai kirim, sudah diklaim, sedang dikerjakan worker, atau sudah ditutup.
 *    Tugas ekstensi aktif tidak memblokir; informasinya malah ditempelkan (`queueJobId`, `queueStatus`).
 * 5. Untuk tiap persetujuan yang tidak diblokir: klasifikasikan lowongan (`classifyJobChannel`), buang yang `manualOnly` (LinkedIn),
 *    lalu susun ringkasan.
 * Efek samping: hanya membaca. Kalau diubah: mengurangi salah satu pemeriksaan memblokir akan menampilkan persetujuan yang
 * sudah terkirim sehingga pengguna bisa mengirim dua kali.
 */
/**
 * Persetujuan yang boleh dipakai ekstensi: `approved`, belum kedaluwarsa, bukan LinkedIn, belum dipakai kirim,
 * belum diklaim jalur lain (`approval_submit_claims`), dan tidak sedang dikerjakan worker (antrian `apply`
 * berstatus pending atau processing). Setiap pencarian pendukung gagal tertutup: galat = daftar tidak dikirim.
 */
export async function listPendingExtensionApprovals(
  db: GuardDb,  // klien database
  userId: string,  // id pengguna
  now: Date = new Date()  // waktu sekarang
): Promise<ExtensionApprovalSummary[]> {  // hasil: ringkasan persetujuan yang boleh dikerjakan ekstensi
  // Padanan SQL: SELECT id, job_id, application_id, status, expires_at, cover_letter FROM approval_requests WHERE user_id = :u
  // AND status = 'approved' AND expires_at > :now ORDER BY reviewed_at DESC LIMIT 30. (`.gt` = greater than.)
  const { data: approvals, error } = await db
    .from('approval_requests')  // tabel persetujuan
    .select('id, job_id, application_id, status, expires_at, cover_letter')  // kolom yang dibutuhkan
    .eq('user_id', userId)  // milik pengguna ini
    .eq('status', 'approved')  // hanya yang sudah disetujui
    .gt('expires_at', now.toISOString())  // belum kedaluwarsa
    .order('reviewed_at', { ascending: false })  // yang terbaru ditinjau dulu
    .limit(30)  // paling banyak 30 baris

  if (error) throw new ExtensionRunnerError(500, 'approvals_lookup_failed', error.message)  // galat database: 500
  if (!Array.isArray(approvals) || approvals.length === 0) return []  // tidak ada persetujuan: daftar kosong

  // `.filter(Boolean)` membuang nilai kosong (null/undefined/''), karena `Boolean(x)` bernilai false untuk nilai-nilai itu.
  const approvalIds = approvals.map((a: any) => a.id).filter(Boolean)  // id persetujuan
  // `new Set(...)` menghilangkan duplikat, lalu `[...set]` (spread) mengubahnya kembali menjadi array: satu lowongan mungkin
  // muncul di beberapa persetujuan, tetapi cukup dicari sekali.
  const jobIds = [...new Set(approvals.map((a: any) => a.job_id).filter(Boolean))]  // id lowongan unik

  // Lima query dijalankan paralel; hasilnya dibongkar (destructuring array) menjadi lima variabel menurut urutan di dalam `Promise.all`.
  // Query 1 (lowongan), padanan SQL: SELECT id, title, company, platform_source, external_url, description FROM jobs WHERE id IN (:jobIds).
  // Bila `jobIds` kosong dipakai `Promise.resolve({data: [], error: null})` supaya bentuk hasilnya sama tanpa memanggil database.
  const [jobsRes, sentRes, claimRes, queueRes, resolvedRes] = await Promise.all([
    jobIds.length  // ada lowongan: baca; tidak ada: hasil kosong dengan bentuk yang sama
      ? db.from('jobs').select('id, title, company, platform_source, external_url, description').in('id', jobIds)  // ambil lowongan untuk klasifikasi
      : Promise.resolve({ data: [], error: null }),  // hasil kosong tanpa memanggil database
    // Query 2 (log kirim). Padanan SQL: SELECT details FROM application_logs WHERE user_id = :u AND status IN ('success','submit_unverified')
    // AND details->>'approval_request_id' IN (:approvalIds) ORDER BY created_at DESC LIMIT 200. Operator `->>` mengambil nilai teks dari field JSON.
    db
      .from('application_logs')  // tabel log
      .select('details')  // hanya `details`
      .eq('user_id', userId)  // milik pengguna ini
      .in('status', ['success', 'submit_unverified'])  // status terkirim
      .in('details->>approval_request_id', approvalIds)  // untuk persetujuan di daftar
      .order('created_at', { ascending: false })  // terbaru dulu
      .limit(200),  // paling banyak 200 baris
    // Query 3 (klaim kirim). Padanan SQL: SELECT approval_request_id FROM approval_submit_claims WHERE approval_request_id IN (:approvalIds).
    db.from(APPROVAL_CLAIM_TABLE).select('approval_request_id').in('approval_request_id', approvalIds),
    // Query 4 (antrean aktif, baik worker `apply` maupun ekstensi `extension_apply`). Padanan SQL: SELECT id, job_type, status, payload
    // FROM automation_queue WHERE user_id = :u AND job_type IN ('apply','extension_apply') AND status IN ('pending','processing')
    // AND payload->>'approval_request_id' IN (:approvalIds) LIMIT 100.
    db
      .from('automation_queue')  // tabel antrean
      .select('id, job_type, status, payload')  // kolom yang dibutuhkan
      .eq('user_id', userId)  // milik pengguna ini
      .in('job_type', ['apply', 'extension_apply'])  // tugas worker atau ekstensi
      .in('status', ['pending', 'processing'])  // yang masih aktif
      .in('payload->>approval_request_id', approvalIds)  // untuk persetujuan di daftar
      .limit(100),  // paling banyak 100 baris
    // Query 5 (log "ditutup/diganti pengguna"). Padanan SQL: SELECT details FROM application_logs WHERE user_id = :u AND status = 'incomplete'
    // AND details->>'approval_request_id' IN (:approvalIds) LIMIT 200. Hasilnya disaring lagi di kode: hanya yang `details.reason`-nya termasuk
    // `RESOLVED_UNSENT_REASONS` yang memblokir persetujuan.
    // Persetujuan yang ditutup atau diganti pengguna dari halaman Persetujuan tidak boleh muncul di ekstensi lagi.
    db
      .from('application_logs')  // tabel log
      .select('details')  // hanya `details`
      .eq('user_id', userId)  // milik pengguna ini
      .eq('status', 'incomplete')  // status tidak lengkap
      .in('details->>approval_request_id', approvalIds)  // untuk persetujuan di daftar
      .limit(200),  // paling banyak 200 baris
  ])  // akhir lima query paralel

  // Pemeriksaan galat satu per satu; masing-masing memakai kode galat yang berbeda agar mudah dilacak. Galat klaim memakai 503
  // (`claim_unavailable`) karena tabelnya bisa saja belum dimigrasi.
  if (jobsRes.error) throw new ExtensionRunnerError(500, 'jobs_lookup_failed', 'Gagal membaca data lowongan')
  if (sentRes.error) throw new ExtensionRunnerError(500, 'approval_usage_lookup_failed', 'Gagal memeriksa riwayat pengiriman persetujuan')  // galat log kirim: 500
  if (claimRes.error) throw new ExtensionRunnerError(503, 'claim_unavailable', 'Penyimpanan klaim kirim belum siap')  // galat klaim: 503
  if (queueRes.error) throw new ExtensionRunnerError(500, 'queue_lookup_failed', 'Gagal memeriksa antrian worker')  // galat antrean: 500
  if (resolvedRes.error) throw new ExtensionRunnerError(500, 'approval_usage_lookup_failed', 'Gagal memeriksa riwayat pengiriman persetujuan')  // galat log ditutup: 500

  // Himpunan id persetujuan yang tidak boleh ditawarkan ke ekstensi. Dibangun dari empat sumber di bawah.
  // Pola `Array.isArray(x.data) ? x.data : []` dipakai berulang agar tidak error bila `data` null.
  const blockedApprovalIds = new Set<string>()
  for (const l of Array.isArray(resolvedRes.data) ? resolvedRes.data : []) {  // log persetujuan yang sudah ditutup
    const id = l?.details?.approval_request_id  // id persetujuan di log
    if (typeof id === 'string' && typeof l?.details?.reason === 'string' && RESOLVED_UNSENT_REASONS.has(l.details.reason)) {  // alasan termasuk ditutup atau diganti pengguna
      blockedApprovalIds.add(id)  // blokir persetujuan ini
    }
  }
  // `Map<id persetujuan, info tugas>`: tugas ekstensi aktif per persetujuan (hanya diambil yang pertama bila ada beberapa).
  const extQueueByApproval = new Map<string, { id: string; status: string }>()
  for (const l of Array.isArray(sentRes.data) ? sentRes.data : []) {  // log terkirim
    const id = l?.details?.approval_request_id  // id persetujuan di log
    if (typeof id === 'string') blockedApprovalIds.add(id)  // sudah pernah mengirim: blokir
  }
  for (const c of Array.isArray(claimRes.data) ? claimRes.data : []) {  // klaim kirim
    if (typeof c?.approval_request_id === 'string') blockedApprovalIds.add(c.approval_request_id)  // sudah diklaim: blokir
  }
  // Tugas worker `apply` aktif -> persetujuan diblokir (worker sedang mengerjakan). Tugas `extension_apply` aktif -> tidak diblokir,
  // hanya dicatat supaya ekstensi tahu tugasnya sudah ada.
  for (const q of Array.isArray(queueRes.data) ? queueRes.data : []) {
    const id = q?.payload?.approval_request_id  // id persetujuan di payload
    if (typeof id !== 'string') continue  // bukan teks: lewati
    if (q?.job_type === 'apply') {  // tugas worker aktif
      blockedApprovalIds.add(id)  // blokir
    } else if (q?.job_type === 'extension_apply' && !extQueueByApproval.has(id)) {  // tugas ekstensi aktif pertama
      extQueueByApproval.set(id, { id: String(q.id), status: String(q.status ?? 'pending') })  // catat id dan status tugas
    }
  }

  // `new Map(array of [kunci, nilai])` = peta id lowongan -> data lowongan, agar pencarian per persetujuan cepat (tanpa loop bersarang).
  const jobById = new Map<string, any>((Array.isArray(jobsRes.data) ? jobsRes.data : []).map((j: any) => [j.id, j]))
  const results: ExtensionApprovalSummary[] = []  // hasil ringkasan

  for (const a of approvals) {  // tiap persetujuan
    if (blockedApprovalIds.has(a.id)) continue  // diblokir: lewati
    // `?? {}`: bila lowongan tidak ditemukan, pakai objek kosong; `classifyJobChannel({})` tetap aman dan memberi nilai bawaan.
    const job = jobById.get(a.job_id) ?? {}
    const classified = classifyJobChannel(job)  // klasifikasi lowongan
    if (classified.manualOnly) continue  // hanya manual (LinkedIn): lewati
    const qInfo = extQueueByApproval.get(a.id)  // info tugas ekstensi aktif
    results.push({  // tambahkan ringkasan
      approvalId: a.id,  // id persetujuan
      jobId: a.job_id,  // id lowongan
      applicationId: a.application_id ?? null,  // id lamaran
      title: String(job.title ?? 'Lowongan'),  // judul
      company: String(job.company ?? 'Perusahaan'),  // perusahaan
      platform: classified.platform,  // platform
      applyUrl: classified.applyUrl,  // alamat formulir
      channel: classified.channel,  // jalur pengiriman
      manualOnly: classified.manualOnly,  // hanya manual
      extensionSupported: classified.extensionSupported,  // didukung ekstensi
      reason: classified.reason,  // alasan klasifikasi
      coverLetter: typeof a.cover_letter === 'string' ? a.cover_letter : null,  // surat lamaran
      expiresAt: a.expires_at,  // kedaluwarsa
      // Spread bersyarat: bila ada info tugas, tambahkan dua properti `queueJobId` dan `queueStatus`; bila tidak, tambahkan objek kosong (tidak ada apa-apa).
      ...(qInfo ? { queueJobId: qInfo.id, queueStatus: qInfo.status } : {}),
    })
  }

  return results  // kembalikan ringkasan
}

/**
 * Klaim atomik "satu persetujuan satu kali kirim". Ini penjaga terpenting terhadap kirim ganda.
 *
 * Parameter: `db`; `args.approvalId`; `args.userId`; `args.runId` (id run ekstensi; disimpan agar hanya run ini yang bisa melepasnya).
 * Nilai kembali: Promise<void> (selesai tanpa galat = klaim berhasil).
 * Langkah kerja:
 * 1. INSERT satu baris ke `approval_submit_claims` dengan `channel = 'extension'`. Padanan SQL: INSERT INTO approval_submit_claims
 *    (approval_request_id, user_id, channel, run_id) VALUES (...). `approval_request_id` adalah PRIMARY KEY, jadi baris kedua untuk
 *    persetujuan yang sama ditolak database.
 * 2. Galat 23505 (unique_violation) -> lempar 409 `already_claimed`.
 * 3. Galat apa pun selain itu (tabel belum ada, database mati, pengecualian jaringan) -> lempar 503 `claim_unavailable`.
 *    Ini sikap "fail closed": bila klaim tidak bisa dipastikan, kirim ditolak.
 * Efek samping: menulis `approval_submit_claims`. Klaim TIDAK dihapus setelah sukses kirim; hanya `releaseApprovalClaim` yang
 * menghapusnya, dan hanya pada hasil "tidak terkirim".
 * Kalau diubah: bila galat selain 23505 dianggap sukses, kirim ganda mungkin terjadi saat database bermasalah.
 */
/**
 * Klaim atomik satu kali pakai. Hanya satu pemanggil per persetujuan yang lolos; yang lain mendapat 409
 * `already_claimed`. Semua galat lain (termasuk tabel belum dimigrasi: 42P01 / PGRST205) menolak kirim, 503.
 */
export async function claimApprovalForSubmit(
  db: GuardDb,  // klien database
  args: { approvalId: string; userId: string; runId: string }  // id persetujuan, pengguna, dan run
): Promise<void> {  // tidak mengembalikan nilai; melempar galat bila gagal
  // Tipe `{ code?: string; message?: string } | null` = objek galat dengan dua properti opsional, atau null bila tidak ada galat.
  let error: { code?: string; message?: string } | null = null  // galat dari insert, atau null
  // `try/catch` ikut menangkap pengecualian yang dilempar klien database (bukan hanya `res.error`), dan mengubahnya menjadi galat berkode `exception`.
  try {
    // Padanan SQL: `INSERT INTO approval_submit_claims (approval_request_id, user_id, channel, run_id) VALUES (?, ?,
    // 'extension', ?)`. `approval_request_id` adalah kunci utama, sehingga insert kedua gagal (kode 23505).
    const res = await db.from(APPROVAL_CLAIM_TABLE).insert({  // coba buat klaim
      approval_request_id: args.approvalId,  // persetujuan yang diklaim (kunci utama)
      user_id: args.userId,  // pemilik klaim
      channel: 'extension',  // kanal: ekstensi
      run_id: args.runId,  // id run
    })
    // `res?.error ?? null`: aman bila `res` kosong; galat atau null.
    error = res?.error ?? null
  } catch (err: any) {  // pengecualian dari klien database
    error = { code: 'exception', message: String(err?.message ?? err) }  // ubah menjadi galat berkode `exception`
  }
  if (!error) return  // klaim berhasil
  // Kode 23505 = unique_violation Postgres: baris dengan kunci utama yang sama sudah ada, artinya persetujuan ini sudah diklaim.
  if (error.code === '23505') {
    throw new ExtensionRunnerError(  // kode 23505: sudah diklaim
      409,  // status HTTP
      'already_claimed',  // kode galat mesin
      'Persetujuan ini sedang dipakai atau sudah dipakai untuk mengirim lamaran (tab lain atau worker).'  // pesan untuk pengguna
    )
  }
  throw new ExtensionRunnerError(503, 'claim_unavailable', 'Klaim kirim tidak dapat dibuat. Pengiriman ditolak demi keamanan.')  // galat lain: gagal tertutup, pengiriman ditolak
}

/**
 * Melepas klaim kirim milik run ini, sehingga persetujuan bisa dipakai lagi bila hasil run = "tidak terkirim".
 *
 * Parameter: `db`, `userId`, `approvalId`, `runId`. Nilai kembali: true bila ADA baris klaim yang benar-benar terhapus.
 * Langkah kerja:
 * 1. Pastikan TIDAK ada log `success`/`submit_unverified` untuk persetujuan ini. Bila ada atau pemeriksaannya error, jangan hapus (return false).
 * 2. DELETE klaim dengan syarat approval, user, `channel = 'extension'`, dan `run_id` sama (jadi klaim milik worker atau run lain tidak ikut terhapus).
 *    Padanan SQL: DELETE FROM approval_submit_claims WHERE approval_request_id = :a AND user_id = :u AND channel = 'extension'
 *    AND run_id = :runId RETURNING approval_request_id.
 * 3. Galat apa pun menghasilkan false (tidak melempar).
 * Efek samping: menghapus baris di `approval_submit_claims`. Kalau diubah: menghapus syarat `run_id` atau cek log kirim bisa
 * membuka kembali persetujuan yang sebenarnya sudah terkirim.
 */
/** Lepas klaim milik run ini setelah hasil "tidak terkirim". Tidak pernah melepas bila ada log kirim, atau klaim jalur lain. */
async function releaseApprovalClaim(db: GuardDb, userId: string, approvalId: string, runId: string): Promise<boolean> {
  try {  // semua galat dianggap klaim tidak dilepas
    // Padanan SQL: `SELECT id FROM application_logs WHERE user_id = ? AND status IN ('success', 'submit_unverified') AND
    // details @> '{"approval_request_id": ...}' LIMIT 1`.
    const { data: used, error: usedErr } = await db  // cek apakah persetujuan sudah pernah terkirim
      .from('application_logs')  // tabel log
      .select('id')  // hanya id
      .eq('user_id', userId)  // milik pengguna ini
      .in('status', ['success', 'submit_unverified'])  // status terkirim
      .contains('details', { approval_request_id: approvalId })  // untuk persetujuan ini
      .limit(1)  // satu baris cukup
    // Dua alasan berhenti: pemeriksaan gagal (tidak tahu apakah sudah terkirim, jadi dianggap sudah) atau memang sudah ada log kirim.
    if (usedErr || (Array.isArray(used) && used.length > 0)) return false

    // Padanan SQL: `DELETE FROM approval_submit_claims WHERE approval_request_id = ? AND user_id = ? AND channel =
    // 'extension' AND run_id = ? RETURNING approval_request_id`.
    const { data, error } = await db  // hapus klaim milik run ini
      .from(APPROVAL_CLAIM_TABLE)  // tabel klaim
      .delete()  // operasi hapus
      .eq('approval_request_id', approvalId)  // persetujuan ini
      .eq('user_id', userId)  // milik pengguna ini
      .eq('channel', 'extension')  // hanya klaim ekstensi
      .eq('run_id', runId)  // hanya klaim run ini
      .select('approval_request_id')  // minta baris yang terhapus
    // Sukses hanya bila tidak ada galat DAN setidaknya satu baris terhapus (`select` sesudah `delete` mengembalikan baris yang dihapus).
    return !error && Array.isArray(data) && data.length > 0
  } catch {  // galat tak terduga
    return false  // klaim tidak dilepas
  }
}

/**
 * Gerbang terakhir SEBELUM ekstensi mengklik tombol Submit. Dipanggil oleh POST /api/extension/authorize-submit.
 *
 * Parameter: `db`; `userId`; `input` = `{ approvalId, jobId, pageUrl (URL tab aktif), missingRequiredCount?, runId? }`; `now`.
 * Nilai kembali: `{ authorized: true, approvalId, jobId, runId, quota: { used, limit } }`. Bila tidak lolos, melempar `ExtensionRunnerError`.
 * Langkah kerja (urutannya penting; klaim di paling akhir):
 * 1. URL tab harus http/https sah (400 `invalid_url`); bukan LinkedIn (403 `linkedin_manual_only`).
 * 2. Bila masih ada kolom wajib kosong, tolak (409 `missing_required_fields`).
 * 3. `runId` dari klien (atau dibuatkan UUID baru).
 * 4. Persetujuan lolos `verifyExtensionApproval` (approved, belum kedaluwarsa, lowongan cocok, belum dipakai, belum ditutup).
 * 5. Baca lowongan; bila ternyata LinkedIn, tolak. Halaman aktif harus cocok dengan lowongan, dan bukan sekadar beranda portal
 *    (409 `page_mismatch`).
 * 6. Tolak lamaran ganda (409 `already_applied`): pengguna sudah mengirim lamaran ke lowongan/posisi yang sama.
 * 7. Tolak bila kuota harian penuh (429 `daily_quota_exceeded`).
 * 8. Tolak bila worker sedang mengerjakan persetujuan ini (409 `agent_working`).
 * 9. Terakhir, `claimApprovalForSubmit` (klaim atomik). Hanya satu pemanggil yang lolos (409 `already_claimed` untuk yang lain).
 * Efek samping: menulis `approval_submit_claims` (hanya bila semua pemeriksaan lolos). Membaca banyak tabel.
 * Kalau diubah: urutan sengaja menaruh klaim paling akhir; bila klaim dipindah ke depan, pemeriksaan yang gagal sesudahnya
 * akan meninggalkan klaim yatim (persetujuan terkunci tanpa kirim). Menghapus salah satu pemeriksaan membuka celah (misalnya
 * tanpa `page_mismatch`, ekstensi bisa menekan Submit di situs yang salah).
 */
export async function authorizeExtensionSubmit(
  db: GuardDb,  // klien database
  userId: string,  // id pengguna
  input: { approvalId: string; jobId: string; pageUrl: string; missingRequiredCount?: number; runId?: string | null },  // masukan: persetujuan, lowongan, URL halaman, jumlah kolom wajib kosong, runId
  now: Date = new Date()  // waktu sekarang
): Promise<{  // hasil: izin kirim beserta runId dan kuota
  authorized: true
  approvalId: string
  jobId: string
  runId: string
  quota: { used: number; limit: number }
}> {
  // `sanitizeHttpUrl` mengembalikan teks URL baku atau null; null berarti URL rusak atau bukan http/https (misalnya `javascript:`).
  const pageUrl = sanitizeHttpUrl(input.pageUrl)
  if (!pageUrl) {  // URL halaman aktif tidak sah
    throw new ExtensionRunnerError(400, 'invalid_url', 'URL tab aktif tidak valid')  // 400
  }
  if (isLinkedInUrl(pageUrl)) {  // halaman LinkedIn
    throw new ExtensionRunnerError(403, 'linkedin_manual_only', 'Lowongan LinkedIn wajib dikirim manual (bukan via ekstensi).')  // 403: LinkedIn wajib manual
  }
  // `?? 0`: bila angka tidak dikirim dianggap 0 (tidak ada kolom wajib yang tertinggal).
  if ((input.missingRequiredCount ?? 0) > 0) {
    throw new ExtensionRunnerError(409, 'missing_required_fields', 'Masih ada kolom wajib yang belum terisi sebelum mengirim.')  // 409: masih ada kolom wajib yang kosong
  }
  // `parseRunId(...) ?? crypto.randomUUID()`: pakai `runId` dari klien bila ada dan sah, kalau tidak buat UUID acak.
  const runId = parseRunId(input.runId) ?? crypto.randomUUID()

  // Hasil `check` berbentuk union; `'code' in check` di bawah membedakan galat dan sukses.
  const check = await verifyExtensionApproval(db, { userId, approvalId: input.approvalId, jobId: input.jobId, now })
  if ('code' in check) {  // persetujuan tidak sah
    throw new ExtensionRunnerError(check.statusCode, check.code, check.error)  // teruskan galat verifikasi
  }

  // Padanan SQL: SELECT id, platform_source, title, company, external_url, description FROM jobs WHERE id = :jobId LIMIT 1.
  // Bentuk `cond ? await db... : { data: null, error: null }` melewati query bila persetujuan tidak punya `job_id`, dengan hasil palsu yang
  // bentuknya sama supaya baris sesudahnya bisa tetap membaca `data` dan `error`.
  // Halaman harus milik lowongan persetujuan ini (host sama, atau host ATS yang dikenal). Gagal baca = tolak.
  const { data: job, error: jobErr } = check.row.job_id
    ? await db  // ada lowongan: baca dari database
        .from('jobs')  // tabel lowongan
        .select('id, platform_source, title, company, external_url, description')  // kolom yang dibutuhkan
        .eq('id', check.row.job_id)  // lowongan ini
        .maybeSingle()  // satu baris atau null
    : { data: null, error: null }  // tanpa lowongan: data kosong
  if (jobErr) throw new ExtensionRunnerError(500, 'jobs_lookup_failed', 'Gagal membaca data lowongan')  // galat: 500
  if (job && classifyJobChannel(job).manualOnly) {  // lowongan LinkedIn
    throw new ExtensionRunnerError(403, 'linkedin_manual_only', 'Lowongan LinkedIn wajib dikirim manual (bukan via ekstensi).')  // 403
  }
  // Dua kondisi digabung dengan `||`: halaman ditolak bila host-nya tidak cocok dengan lowongan ATAU berupa beranda portal.
  // STATUS UAT-045: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/extension-handoff-uat045.test.ts) | E2E BELUM
  // Beranda portal (host sama, path `/`) juga ditolak: 3 Des 2026 tombol kirim ditekan di beranda Dealls.
  if (!pageMatchesJob(pageUrl, job).ok || isPortalHomeInsteadOfJob(pageUrl, job)) {
    throw new ExtensionRunnerError(  // halaman tidak cocok dengan lowongan
      409,  // status 409
      'page_mismatch',  // kode galat mesin
      'Halaman aktif bukan halaman lamaran lowongan ini. Buka halaman lamaran lowongan yang disetujui, lalu coba lagi.'  // pesan untuk pengguna
    )
  }

  // Cek lamaran ganda bersumber dari `ai_applications` yang sudah berstatus terkirim (lihat duplicate-application-guard.ts).
  // `Awaited<ReturnType<typeof findSubmittedDuplicate>>` = tipe hasil fungsi async itu (dibuka dari Promise): objek kecocokan atau null.
  // Kalau pengecekan itu sendiri error (`DuplicateCheckError`) kirim ditolak (500 `duplicate_check_failed`, fail closed); galat lain dilempar ulang.
  // STATUS UAT-065: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/duplicate-application-guard.test.ts) | E2E BELUM
  // Lamaran ganda: pengguna sudah mengirim ke lowongan/posisi yang sama. Posisi berbeda di perusahaan sama diizinkan.
  // `String(a ?? b ?? '').trim() || null`: ambil data lowongan dulu, cadangannya data persetujuan; bila kosong hasilnya null.
  const displayCompany = String(job?.company ?? check.row.company ?? '').trim() || null
  const displayTitle = String(job?.title ?? check.row.job_title ?? '').trim() || null  // judul untuk pesan
  let duplicate: Awaited<ReturnType<typeof findSubmittedDuplicate>>  // hasil pencarian duplikat
  try {  // coba cek lamaran ganda
    duplicate = await findSubmittedDuplicate(db, userId, {  // cek lamaran terkirim yang sama
      jobId: check.row.job_id ?? input.jobId,  // id lowongan
      company: displayCompany,  // perusahaan
      jobTitle: displayTitle,  // judul
      excludeApplicationId: check.row.application_id ?? null,  // lamaran milik persetujuan ini tidak dihitung
    })
  } catch (err) {  // galat
    if (err instanceof DuplicateCheckError) {  // pemeriksaan database gagal
      throw new ExtensionRunnerError(500, 'duplicate_check_failed', 'Gagal memeriksa lamaran sebelumnya. Pengiriman ditolak demi keamanan.')  // 500: gagal tertutup
    }
    throw err  // galat lain dilempar
  }
  if (duplicate) {  // ada duplikat
    throw new ExtensionRunnerError(409, ALREADY_APPLIED_CODE, duplicateApplicationMessage(duplicate, displayCompany))  // 409: sudah pernah dilamar
  }

  // Kuota diperiksa SESUDAH cek halaman dan lamaran ganda, supaya penolakan yang lebih spesifik muncul lebih dulu.
  const quota = await checkExtensionDailyQuota(db, userId, now)
  if (!quota.allowed) {  // kuota harian habis
    throw new ExtensionRunnerError(  // 429
      429,  // status HTTP
      'daily_quota_exceeded',  // kode galat mesin
      `Batas kiriman harian (${quota.used}/${quota.limit}) sudah penuh untuk paket ${quota.tier}.`  // pesan dengan pemakaian dan paket
    )
  }

  // Padanan SQL: SELECT id FROM automation_queue WHERE user_id = :u AND job_type = 'apply' AND status IN ('pending','processing')
  // AND payload->>'approval_request_id' = :approvalId LIMIT 1. Bila ada, worker sedang mengerjakan persetujuan ini (ekstensi mundur).
  // Pastikan tidak ada tugas worker `apply` yang sedang berjalan untuk persetujuan ini sebelum klaim.
  const { data: activeWorker, error: workerQueueErr } = await db
    .from('automation_queue')  // tabel antrean
    .select('id')  // hanya id
    .eq('user_id', userId)  // milik pengguna ini
    .eq('job_type', 'apply')  // tugas worker
    .in('status', ['pending', 'processing'])  // yang masih aktif
    .eq('payload->>approval_request_id', input.approvalId)  // untuk persetujuan ini
    .limit(1)  // satu baris cukup
  if (workerQueueErr) throw new ExtensionRunnerError(500, 'queue_lookup_failed', 'Gagal memeriksa antrian worker')  // galat: 500
  if (Array.isArray(activeWorker) && activeWorker.length > 0) {  // ada tugas worker aktif
    throw new ExtensionRunnerError(409, 'agent_working', 'Agen worker sedang mengerjakan persetujuan ini.')  // 409: agen worker sedang bekerja
  }

  // Klaim atomik: titik tidak bisa kembali. Setelah baris ini sukses, persetujuan terkunci untuk run ini.
  // Terakhir, setelah semua pemeriksaan lain: klaim atomik. Hanya satu pemanggil yang boleh menekan Submit.
  await claimApprovalForSubmit(db, { approvalId: input.approvalId, userId, runId })

  return {  // lolos semua gerbang
    authorized: true,  // diizinkan
    approvalId: input.approvalId,  // persetujuan
    jobId: input.jobId,  // lowongan
    runId,  // id run
    quota: { used: quota.used, limit: quota.limit },  // sisa kuota
  }
}

/**
 * Mendekode tangkapan layar PNG kiriman ekstensi (teks base64) menjadi `Buffer` dan memastikannya benar-benar PNG.
 *
 * Parameter: `raw` = nilai mentah dari JSON (bisa kosong, atau berawalan `data:image/png;base64,`).
 * Nilai kembali: `Buffer` berisi byte PNG, atau null bila kosong. Galat 400: `invalid_screenshot` (bukan teks),
 * `screenshot_too_large` (terlalu besar), `invalid_screenshot_png` (bukan PNG).
 * Langkah kerja:
 * 1. Kosong -> null. Bukan string -> 400.
 * 2. Buang awalan `data:image/png;base64,` bila ada.
 * 3. Tolak sebelum didekode bila panjang teks melebihi `MAX_SCREENSHOT_BYTES * 1.4` (base64 membengkak sekitar 4/3 kali, 1,4 memberi
 *    kelonggaran). Ini mencegah memori habis oleh kiriman raksasa.
 * 4. Dekode, lalu cek 8 byte pertama sama dengan `PNG_MAGIC` (`subarray(0, 8).equals(...)`).
 * 5. Cek ukuran akhir tidak melebihi `MAX_SCREENSHOT_BYTES`.
 * Efek samping: tidak ada. Kalau diubah: bila pengecekan magic bytes dibuang, berkas apa pun (misalnya HTML) bisa tersimpan di bucket bukti.
 */
export function decodePngBase64(raw: unknown): Buffer | null {
  if (raw == null || raw === '') return null  // tidak ada tangkapan: null
  if (typeof raw !== 'string') throw new ExtensionRunnerError(400, 'invalid_screenshot', 'Format tangkapan layar tidak valid')  // bukan string: 400
  const stripped = raw.startsWith('data:image/png;base64,') ? raw.slice('data:image/png;base64,'.length) : raw  // buang awalan data URL
  if (stripped.length > MAX_SCREENSHOT_BYTES * 1.4) {  // terlalu panjang untuk batas (base64 sekitar 1,4 kali ukuran asli)
    throw new ExtensionRunnerError(400, 'screenshot_too_large', 'Ukuran tangkapan layar terlalu besar')  // 400
  }
  const buf = Buffer.from(stripped, 'base64')  // dekode base64
  if (buf.length < PNG_MAGIC.length || !buf.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) {  // bukan PNG asli (tanda tangan 8 byte)
    throw new ExtensionRunnerError(400, 'invalid_screenshot_png', 'Bukti gambar harus berupa PNG asli')  // 400
  }
  if (buf.length > MAX_SCREENSHOT_BYTES) {  // melebihi batas ukuran
    throw new ExtensionRunnerError(400, 'screenshot_too_large', 'Ukuran gambar melebihi batas 2.5 MB')  // 400
  }
  return buf  // kembalikan byte PNG
}

/**
 * `path` = lokasi objek di bucket `agent-screenshots`; `url` = tautan bertanda tangan 7 hari untuk melihatnya (null bila gagal dibuat).
 */
/** Bentuk yang sama dengan `EvidenceRef` worker (`details.screenshots.filled|after`): jalur objek + tautan bertanda tangan. */
export interface EvidenceRef {
  path: string  // lokasi objek di bucket
  url: string | null  // tautan bertanda tangan atau null
}

/**
 * Mengunggah satu PNG bukti ke Supabase Storage dan membuat tautan bertanda tangan.
 *
 * Parameter: `db` (klien dengan `storage` opsional; tipe `GuardDb & { storage?: any }` = irisan tipe: punya `from` DAN mungkin `storage`);
 * `userId`; `runId`; `name` ('filled' = sesudah diisi, 'after' = sesudah klik Submit); `buf` (byte PNG atau null).
 * Nilai kembali: `EvidenceRef` atau null bila tidak ada gambar, penyimpanan tidak tersedia, atau unggah gagal.
 * Langkah kerja:
 * 1. Tanpa `buf` atau tanpa `db.storage` -> null (bukti hanya pelengkap, tidak menggagalkan laporan).
 * 2. Path objek `<userId>/ext-<runId>/<name>.png` (folder per pengguna; `participant-deletion.ts` menghapus berdasarkan folder ini).
 * 3. `upload` dengan `upsert: true` (timpa bila ada); galat -> null.
 * 4. `createSignedUrl(path, 7 hari)`; bila gagal, `url` null tetapi `path` tetap dikembalikan.
 * Efek samping: menulis berkas di Storage. Kalau diubah: path TIDAK boleh memuat input klien mentah (hanya `runId` yang sudah divalidasi).
 */
async function uploadEvidencePng(
  db: GuardDb & { storage?: any },  // klien database dan Storage
  userId: string,  // id pengguna
  runId: string,  // id run
  name: 'filled' | 'after',  // nama berkas: terisi atau sesudah
  buf: Buffer | null  // byte PNG atau null
): Promise<EvidenceRef | null> {  // hasil: rujukan bukti atau null
  if (!buf || !db.storage || typeof db.storage.from !== 'function') return null  // tanpa byte atau tanpa Storage: null
  const objectPath = `${userId}/ext-${runId}/${name}.png`  // path objek `<userId>/ext-<runId>/<nama>.png`
  try {  // coba unggah
    const bucket = db.storage.from(SCREENSHOT_BUCKET)  // bucket privat
    const { error } = await bucket.upload(objectPath, buf, { contentType: 'image/png', upsert: true })  // unggah, timpa bila ada
    if (error) return null  // gagal unggah: null
    let url: string | null = null  // tautan bertanda tangan
    try {  // coba buat tautan
      const signed = typeof bucket.createSignedUrl === 'function' ? await bucket.createSignedUrl(objectPath, SIGNED_URL_TTL_SECONDS) : null  // tautan 7 hari bila fungsinya tersedia
      url = !signed?.error && typeof signed?.data?.signedUrl === 'string' ? signed.data.signedUrl : null
    } catch {
      url = null
    }
    return { path: objectPath, url }
  } catch {
    return null
  }
}

/**
 * Peta nama status -> urutan (draft=0, ready=1, submitted=2, follow_up=3, responded=4, closed=5), dibuat dari `APPLICATION_STATUSES`.
 * `Object.fromEntries(array of [kunci, nilai])` mengubah array pasangan menjadi objek; `map((s, i) => [s, i])` memberi nomor urut.
 * Dipakai agar status kartu hanya bisa MAJU (tidak mundur) saat laporan masuk. `Record<string, number>` = objek bebas kunci teks bernilai angka.
 */
const STATUS_RANK: Record<string, number> = Object.fromEntries(APPLICATION_STATUSES.map((s, i) => [s, i]))

// ---------------------------------------------------------------------------------------------------------
// Bentuk `details` yang sama dengan worker (`worker/src/handlers/apply.ts`, `lib/formFill.ts` FilledField).
// ---------------------------------------------------------------------------------------------------------

/**
 * Jenis isian yang dicatat: kolom teks, pilihan (select/radio), kotak centang, atau unggah berkas.
 */
export type FilledFieldKind = 'text' | 'select' | 'check' | 'upload'
/**
 * Satu entri isian di `details.filled_fields`: `label` (label kolom), `kind`, dan `value` (opsional, tidak ada untuk centang dan
 * kolom rahasia). Bentuknya sama dengan `FilledField` di worker supaya kartu Persetujuan membaca hasil ekstensi dan worker dengan cara yang sama.
 */
export interface FilledField {
  label: string
  kind: FilledFieldKind
  value?: string
}

// Himpunan teks untuk memeriksa apakah `kind` kiriman klien termasuk empat jenis yang dikenal.
const FILLED_KINDS = new Set<string>(['text', 'select', 'check', 'upload'])
/**
 * Batas panjang nilai isian yang disimpan: 1500 karakter, cukup untuk jawaban esai AI. Kalau diubah: batas yang sama dipakai
 * ekstensi dan kartu Persetujuan, jadi ketiganya harus selaras.
 */
// STATUS BL-026: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/extension-filled-values.test.ts) | E2E BELUM
/** Batas nilai isian di `details.filled_fields`: jawaban esai AI penuh harus muat (ekstensi dan kartu Persetujuan memakai 1500 juga). */
const MAX_FILLED_VALUE = 1500
// Label kolom dipotong 120 karakter.
const MAX_FILLED_LABEL = 120
// Regex pendeteksi label kolom rahasia. `\b` = batas kata (agar "pin" tidak cocok di dalam "shopping"); `(?:a|b|c)` = salah satu
// dari kata-kata itu (kelompok tak menangkap); `kata\s*sandi` = "kata sandi" atau "katasandi" (`\s*` nol atau lebih spasi); flag `i` = tidak membedakan
// huruf besar kecil. Dipakai bersama `isSecretLabel` dari extension-planner.ts: nilai isian untuk label rahasia TIDAK pernah disimpan.
/** Label kontrol yang menyimpan rahasia: nilainya tidak pernah dicatat (sama dengan `SECRET_LABEL` worker). */
const WORKER_SECRET_LABEL = /\b(?:password|passcode|passphrase|pass|kata\s*sandi|sandi|pin|otp|secret)\b/i
// Mengambil nama berkas saja dari sebuah path. `split(/[\\/]/)` memecah di garis miring biasa atau terbalik (kelas karakter berisi dua
// simbol itu); `filter(Boolean)` membuang potongan kosong; `pop()` mengambil potongan terakhir. Path folder pengguna tidak ikut tersimpan.
const fileNameOnly = (p: string): string => String(p ?? '').split(/[\\/]/).filter(Boolean).pop() ?? ''
/**
 * Variasi `cleanLine` yang MEMPERTAHANKAN baris baru (maksimal satu baris kosong berturut-turut), dipakai untuk jawaban esai
 * supaya paragrafnya tetap terbaca. Parameter: `raw` teks, `max` panjang maksimum. Nilai kembali: teks bersih.
 * Langkah kerja (rangkaian `.replace`, dijalankan dari atas ke bawah):
 */
// STATUS BL-026: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/extension-filled-values.test.ts) | E2E BELUM
/** Seperti `cleanLine`, tetapi baris baru dipertahankan (maks. satu baris kosong berturut-turut) supaya paragraf jawaban tetap terbaca. */
const cleanMultiline = (raw: string, max: number): string =>
  raw
    // Samakan akhir baris Windows (CRLF `\r\n`) dan Mac lama (`\r`) menjadi `\n`. `\r\n?` = `\r` diikuti `\n` opsional; `g` = semua kemunculan.
    .replace(/\r\n?/g, '\n')
    // Ganti karakter kontrol (kecuali `\n`) dengan spasi: rentang U+0000-0009 dan U+000B-001F (kontrol ASCII; U+000A = `\n` dilewati),
    // U+007F-009F (DEL dan kontrol C1), serta U+2028/U+2029 (pemisah baris/paragraf Unicode). `+` = satu atau lebih berturut-turut.
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    // `[^\S\n]` = karakter yang BUKAN non-spasi dan bukan `\n`, artinya spasi, tab, dan sejenisnya KECUALI baris baru. Deretannya diringkas jadi satu spasi.
    .replace(/[^\S\n]+/g, ' ')
    // Buang satu spasi di kiri dan kanan setiap baris baru.
    .replace(/ ?\n ?/g, '\n')
    // Tiga baris baru atau lebih diringkas menjadi dua (satu baris kosong).
    .replace(/\n{3,}/g, '\n\n')
    // Buang spasi/baris kosong di awal dan akhir, lalu `slice(0, max)` memotong ke panjang maksimum.
    .trim()
    .slice(0, max)

/**
 * Membersihkan daftar isian formulir kiriman ekstensi menjadi bentuk aman untuk `details.filled_fields`.
 *
 * Parameter: `raw` = nilai bebas dari JSON. Nilai kembali: array `FilledField` (maksimal 40), kosong bila `raw` bukan array.
 * Langkah kerja per item:
 * 1. Lewati yang bukan objek. Label dibersihkan satu baris dan dipotong 120 karakter (kosong -> "(tanpa label)").
 * 2. `kind` hanya salah satu dari empat jenis; selain itu dianggap `text`.
 * 3. Angka diubah jadi teks. Nilai TIDAK disimpan bila kind = check, atau labelnya mengandung kata rahasia (kata sandi, PIN, OTP, dst.).
 * 4. Nilai upload hanya nama berkas; nilai lain dibersihkan (mempertahankan baris baru, maksimal 4000) lalu dipotong 1500 karakter dengan elipsis.
 * Efek samping: tidak ada. Kalau diubah: bila filter label rahasia dilepas, kata sandi yang diketik ekstensi bisa tersimpan
 * di log dan tampil di kartu Persetujuan (kebocoran data pribadi).
 */
/** `filledFields` kiriman ekstensi -> `details.filled_fields`: label dan nilai dipotong, tanpa nilai untuk rahasia dan centang. */
export function sanitizeFilledFields(raw: unknown): FilledField[] {
  // Masukan bukan array: hasil kosong, bukan galat (data dari klien tidak dipercaya).
  if (!Array.isArray(raw)) return []
  const out: FilledField[] = []  // hasil bersih
  for (const item of raw) {  // tiap kiriman
    // Berhenti begitu penuh (40 entri); sisanya dibuang. `break` keluar dari loop.
    if (out.length >= MAX_FILLED_FIELDS) break
    if (!isRecord(item)) continue  // bukan objek: lewati
    const label = cleanLine(item.label, MAX_FILLED_LABEL) || '(tanpa label)'  // label bersih, bawaan "(tanpa label)"
    // `(cond ? item.kind : 'text') as FilledFieldKind` = penegasan tipe: TypeScript tidak bisa membuktikan bahwa teks itu salah satu
    // dari empat nilai, jadi kita yang menegaskannya setelah memeriksa `FILLED_KINDS.has(...)`.
    const kind = (typeof item.kind === 'string' && FILLED_KINDS.has(item.kind) ? item.kind : 'text') as FilledFieldKind  // jenis valid, atau bawaan text
    const entry: FilledField = { label, kind }  // entri tanpa nilai
    // Angka berhingga (misalnya gaji 5000000) diubah menjadi teks; selain itu dipakai apa adanya.
    const rawValue = typeof item.value === 'number' && Number.isFinite(item.value) ? String(item.value) : item.value  // angka terbatas menjadi teks
    // Nilai disimpan hanya bila: bukan kotak centang, bertipe teks, dan labelnya TIDAK dikenali rahasia oleh dua pemeriksa (regex worker dan `isSecretLabel`).
    if (kind !== 'check' && typeof rawValue === 'string' && !WORKER_SECRET_LABEL.test(label) && !isSecretLabel(label)) {
      const v = kind === 'upload' ? cleanLine(fileNameOnly(rawValue), 4000) : cleanMultiline(rawValue, 4000)  // nilai upload: hanya nama berkas; lainnya: dibersihkan
      // Bila lebih dari 1500: ambil 1499 karakter pertama, buang spasi akhir, tambahkan "…" (karakter elipsis). Bila kosong tidak disimpan.
      if (v) entry.value = v.length > MAX_FILLED_VALUE ? `${v.slice(0, MAX_FILLED_VALUE - 1).trimEnd()}…` : v
    }
    out.push(entry)  // simpan entri
  }
  return out  // kembalikan hasil
}

// Satu persetujuan pemrosesan data pribadi yang dicentang otomatis oleh ekstensi (fitur REQ-065). Hanya label dan jenis yang disimpan.
// STATUS REQ-065: SELESAI | unit+integrasi LOLOS | E2E LOLOS 2026-12-04 oleh Claude (SmartRecruiters Cermati.com Software Engineer In Test Automation Testing, persetujuan fe7a8dd2 terkirim, bukti vault 51) | BEKU: jangan ubah
export interface AutoConsentRecord {
  label: string  // label persetujuan
  kind: 'data_processing'  // jenis persetujuan: pemrosesan data pribadi
}
// Paling banyak 20 persetujuan otomatis per laporan.
const MAX_AUTO_CONSENTS = 20

/**
 * Membersihkan `autoConsents` kiriman ekstensi.
 *
 * Parameter: `raw`. Nilai kembali: array `AutoConsentRecord` (maksimal 20, tanpa duplikat label), kosong bila bukan array.
 * Langkah kerja: lewati item bukan objek atau jenis selain `data_processing`; bersihkan label (maks. 300 karakter); lewati label kosong
 * atau yang sudah ada (`out.some(...)` memeriksa duplikat); tambahkan `{ label, kind: 'data_processing' }`, kunci lain tidak disalin.
 */
/**
 * `autoConsents` kiriman ekstensi (diteruskan dari hasil rencana `/plan`) -> `details.auto_consents`: persetujuan pemrosesan data
 * pribadi wajib yang dicentang otomatis (REQ-065). Hanya label (dipotong 300 karakter) dan jenis `data_processing`; kunci lain dibuang.
 * Kartu Persetujuan menampilkannya sebagai "dicentang otomatis: persetujuan pemrosesan data".
 */
export function sanitizeAutoConsents(raw: unknown): AutoConsentRecord[] {
  if (!Array.isArray(raw)) return []  // bukan larik: kosong
  const out: AutoConsentRecord[] = []  // hasil bersih
  for (const item of raw) {  // tiap kiriman
    if (out.length >= MAX_AUTO_CONSENTS) break  // batas 20 tercapai: berhenti
    if (!isRecord(item) || item.kind !== 'data_processing') continue  // bukan objek atau bukan jenis pemrosesan data: lewati
    const label = cleanLine(item.label, 300)  // label bersih
    if (label && !out.some((o) => o.label === label)) out.push({ label, kind: 'data_processing' })  // simpan bila tidak kembar
  }
  return out  // kembalikan hasil
}

/**
 * Menghitung jumlah isian per jenis (`{ text: n, select: n, check: n, upload: n }`) untuk `details.fields_by_kind`.
 * `Record<FilledFieldKind, number>` = objek yang wajib punya empat kunci itu, bernilai angka. `counts[f.kind] += 1` menambah penghitung jenis yang sesuai.
 */
function fieldsByKind(fields: FilledField[]): Record<FilledFieldKind, number> {
  const counts: Record<FilledFieldKind, number> = { text: 0, select: 0, check: 0, upload: 0 }  // penghitung awal per jenis
  for (const f of fields) counts[f.kind] += 1  // tambah per isian
  return counts  // kembalikan penghitung
}

/**
 * Membersihkan `filesAttached` menjadi peta jenis berkas -> boolean (terpasang atau tidak).
 *
 * Parameter: `raw` (bisa array nama jenis, atau objek `{ resume: true/teks, ... }`). Nilai kembali: `Record<ExtFileKind, boolean>`, atau null
 * bila bentuknya tidak dikenal. Nama berkas asli tidak disimpan, hanya apakah ada.
 * Langkah kerja: mulai dari semua false. Bila array: tandai true untuk jenis yang dikenal. Bila objek: untuk tiap dari empat jenis,
 * true bila nilainya `true` atau teks tidak kosong. Selain itu null.
 */
/** `filesAttached` kiriman ekstensi -> `details.documents_attached`: hanya empat jenis dikenal, nilainya boolean (nama berkas tidak disimpan). */
export function sanitizeFilesAttached(raw: unknown): Record<ExtFileKind, boolean> | null {
  const out: Record<ExtFileKind, boolean> = { resume: false, cover_letter: false, transcript: false, portfolio: false }  // semua jenis berkas dianggap belum terpasang
  if (Array.isArray(raw)) {  // bentuk larik: daftar jenis yang terpasang
    // `(EXT_FILE_KINDS as readonly string[]).includes(k)`: penegasan tipe agar `.includes` menerima `string` biasa (tipenya aslinya daftar literal). Satu baris `for ... if`
    // tanpa kurung kurawal: `if` dijalankan di tiap putaran.
    for (const k of raw) if (typeof k === 'string' && (EXT_FILE_KINDS as readonly string[]).includes(k)) out[k as ExtFileKind] = true
    return out  // kembalikan peta
  }
  if (!isRecord(raw)) return null  // bukan larik dan bukan objek: null
  for (const kind of EXT_FILE_KINDS) {  // bentuk peta: tiap jenis berkas
    const v = raw[kind]  // nilai jenis ini
    out[kind] = v === true || (typeof v === 'string' && v.trim() !== '')  // true, atau teks tak kosong (nama berkas)
  }
  return out  // kembalikan peta
}

/**
 * Satu catatan audit aksi pengisian: nomor langkah (`step`), referensi elemen (`ref`), jenis elemen (`kind`), aksi, hasil, dan kode alasan opsional.
 * Sengaja TIDAK memuat nilai isian atau teks halaman.
 */
export interface ActionLogEntry {
  step: number  // nomor langkah
  ref: string  // referensi elemen
  kind: string  // jenis elemen
  action: string  // aksi
  result: string  // hasil aksi
  reason?: string
}

// Daftar putih nilai yang boleh muncul pada catatan audit: aksi, hasil, jenis elemen, dan bentuk kode alasan
// (`^[a-z0-9_]{1,40}$` = 1-40 karakter huruf kecil, angka, atau garis bawah, seluruhnya).
const ACTION_LOG_ACTIONS = new Set(['set', 'select', 'check', 'click', 'attach', 'skip', 'peek'])
const ACTION_LOG_RESULTS = new Set(['verified', 'retried', 'unverified', 'missing', 'skipped'])  // hasil yang diizinkan
const ACTION_LOG_KINDS = new Set(['text', 'textarea', 'select', 'checkbox', 'radio', 'file', 'button'])  // jenis elemen yang diizinkan
const ACTION_LOG_REASON = /^[a-z0-9_]{1,40}$/  // bentuk kode alasan

/**
 * Membersihkan `actionLog` kiriman ekstensi menjadi catatan audit aman (`details.action_log`).
 *
 * Parameter: `raw`. Nilai kembali: array `ActionLogEntry`, maksimal `MAX_ACTION_LOG` (200).
 * Langkah kerja per item: lewati bila bukan objek; `action` dan `result` harus ada di daftar putih (kalau tidak, item dibuang);
 * `step` dibulatkan ke bawah dan dijepit antara 1 dan 20; `ref` hanya huruf/angka/garis bawah/hubung, maksimal 64 karakter (kosong -> 'unknown');
 * `kind` di luar daftar menjadi 'other'; `reason` disalin hanya bila cocok bentuk kode snake_case.
 * Kalau diubah: menyalin kunci lain dari klien membuka jalan data sensitif masuk ke log.
 */
/**
 * `actionLog` kiriman ekstensi -> `details.action_log`: catatan audit per aksi pengisian. Daftar tertutup (aksi, hasil,
 * jenis), ref dibersihkan, alasan hanya kode `snake_case`, paling banyak `MAX_ACTION_LOG` entri. Kunci lain
 * (nilai isian, label, teks halaman) tidak pernah disalin, sekalipun ekstensi mengirimnya.
 */
export function sanitizeActionLog(raw: unknown): ActionLogEntry[] {
  if (!Array.isArray(raw)) return []  // bukan larik: kosong
  const out: ActionLogEntry[] = []  // hasil bersih
  for (const item of raw) {  // tiap kiriman
    if (out.length >= MAX_ACTION_LOG) break  // batas jumlah catatan: berhenti
    if (!isRecord(item)) continue  // bukan objek: lewati
    const action = typeof item.action === 'string' && ACTION_LOG_ACTIONS.has(item.action) ? item.action : null  // aksi harus dari daftar putih
    const result = typeof item.result === 'string' && ACTION_LOG_RESULTS.has(item.result) ? item.result : null  // hasil harus dari daftar putih
    if (!action || !result) continue  // tanpa aksi atau hasil sah: lewati
    // `Math.floor` membulatkan ke bawah; angka bukan-berhingga (NaN, Infinity) diganti 1.
    const stepRaw = typeof item.step === 'number' && Number.isFinite(item.step) ? Math.floor(item.step) : 1
    const entry: ActionLogEntry = {  // susun entri bersih
      // Menjepit (clamp) nilai ke rentang 1..20: `max(1, x)` menjamin tidak di bawah 1, `min(20, ...)` tidak di atas 20.
      step: Math.min(20, Math.max(1, stepRaw)),
      // Regex `[^A-Za-z0-9_-]` = karakter APA SAJA yang bukan huruf, angka, garis bawah, atau hubung; semuanya dihapus. Lalu dipotong 64
      // karakter; bila hasilnya kosong dipakai 'unknown' (operator `||` jatuh ke nilai kanan untuk string kosong).
      ref: String(item.ref ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || 'unknown',
      kind: typeof item.kind === 'string' && ACTION_LOG_KINDS.has(item.kind) ? item.kind : 'other',  // jenis dari daftar putih, selain itu other
      action,  // aksi
      result,  // hasil
    }
    if (typeof item.reason === 'string' && ACTION_LOG_REASON.test(item.reason)) entry.reason = item.reason  // kode alasan bila sesuai bentuk
    out.push(entry)  // simpan entri
  }
  return out  // kembalikan hasil
}

/**
 * Jenis langkah yang masih harus dilakukan pengguna sebelum tombol kirim akhir: simpan sub-formulir, ke halaman berikutnya, unggah
 * berkas, jawab pertanyaan, atau masuk akun.
 */
export type NextStepKind = 'subform_save' | 'next_page' | 'upload_file' | 'answer_required' | 'login'
export interface NextStep {  // langkah berikutnya untuk pengguna
  kind: NextStepKind  // jenis langkah
  label: string  // label langkah
}
// Himpunan jenis yang sah (untuk pengecekan runtime; tipe `NextStepKind` di atas hanya ada saat kompilasi).
const NEXT_STEP_KINDS = new Set<string>(['subform_save', 'next_page', 'upload_file', 'answer_required', 'login'])
/**
 * Paling banyak 6 langkah berikutnya per laporan; label masing-masing dipotong 120 karakter (`MAX_NEXT_STEP_LABEL`).
 */
export const MAX_NEXT_STEPS = 6
const MAX_NEXT_STEP_LABEL = 120  // batas panjang label 120

/**
 * Membersihkan `nextSteps` kiriman ekstensi (`details.next_steps`).
 *
 * Parameter: `raw`. Nilai kembali: array `NextStep`, maksimal 6, tanpa duplikat (jenis + label sama).
 * Langkah kerja per item: lewati yang bukan objek atau jenisnya tidak dikenal; bersihkan label; lewati label kosong atau yang
 * mengandung kata rahasia (`isSecretLabel`); lewati duplikat; tambahkan `{ kind, label }`.
 */
/**
 * `nextSteps` kiriman ekstensi -> `details.next_steps`: langkah yang masih harus dilakukan pengguna sebelum tombol
 * kirim akhir (simpan sub-formulir, ke halaman berikutnya, unggah berkas, jawab pertanyaan, masuk akun). Daftar
 * tertutup (jenis dikenal saja), label satu baris dipotong 120 karakter, tanpa duplikat, paling banyak 6. Kunci
 * lain tidak pernah disalin.
 */
export function sanitizeNextSteps(raw: unknown): NextStep[] {
  if (!Array.isArray(raw)) return []  // bukan larik: kosong
  const out: NextStep[] = []  // hasil bersih
  for (const item of raw) {  // tiap kiriman
    if (out.length >= MAX_NEXT_STEPS) break  // batas 6 langkah: berhenti
    if (!isRecord(item) || typeof item.kind !== 'string' || !NEXT_STEP_KINDS.has(item.kind)) continue  // bukan objek atau jenis tidak dikenal: lewati
    const label = cleanLine(item.label, MAX_NEXT_STEP_LABEL)  // label bersih
    if (!label || isSecretLabel(label)) continue  // kosong atau label rahasia: lewati
    if (out.some((s) => s.kind === item.kind && s.label === label)) continue  // sudah ada yang sama: lewati
    out.push({ kind: item.kind as NextStepKind, label })  // simpan langkah
  }
  return out  // kembalikan hasil
}

/**
 * Menormalkan daftar kolom wajib yang belum terisi menjadi daftar label (maksimal 20, tanpa duplikat).
 *
 * Parameter: `raw` (array label dari ekstensi baru, atau angka dari ekstensi lama); `questionLabels` (label pertanyaan wajib yang
 * diketahui, dipakai bila `raw` angka). Nilai kembali: array label teks.
 * Langkah kerja: fungsi dalam `push` membersihkan label (maks. 200 karakter) dan menambahkannya bila belum ada dan belum penuh.
 * Bila `raw` array, tiap item di-`push`. Bila angka positif (kiriman lama berupa jumlah), ambil sebanyak itu label pertama dari `questionLabels`.
 */
/** `remainingRequired`: daftar label (bentuk worker). Angka (kiriman lama) diganti label pertanyaan WAJIB yang diketahui. */
function sanitizeRemainingRequired(raw: unknown, questionLabels: string[]): string[] {
  const labels: string[] = []  // label yang terkumpul
  // Fungsi dalam (closure) yang memakai `labels` dari luar; dibuat sebagai fungsi kecil agar dua cabang di bawah memakai aturan yang sama.
  const push = (v: unknown) => {
    const label = cleanLine(v, 200)  // label bersih
    if (label && !labels.includes(label) && labels.length < MAX_REMAINING_REQUIRED) labels.push(label)  // simpan bila belum ada dan di bawah batas 20
  }
  if (Array.isArray(raw)) {  // bentuk larik label
    for (const item of raw) push(item)  // tiap label
  } else if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {  // bentuk angka (jumlah)
    for (const label of questionLabels.slice(0, Math.floor(raw))) push(label)  // ambil sebanyak jumlah dari label pertanyaan
  }
  return labels  // kembalikan label
}

/**
 * Pemetaan hasil eksekusi -> putusan pemeriksaan kirim: `submitted` = 'confirmed', `submit_unverified` = 'uncertain', `validation_error` = 'validation_error'.
 * Hasil lain tidak punya putusan (`buildSubmitCheck` mengembalikan null). `Partial<Record<K, V>>` = objek yang tidak wajib punya semua kunci K.
 */
const SUBMIT_VERDICT: Partial<Record<ExtensionRunOutcome, 'confirmed' | 'validation_error' | 'uncertain'>> = {
  submitted: 'confirmed',  // terkirim: terkonfirmasi
  submit_unverified: 'uncertain',  // terkirim tetapi tidak terverifikasi: tidak pasti
  validation_error: 'validation_error',  // galat validasi di formulir
}

/**
 * Mengambil path saja dari sebuah URL (tanpa host, query, atau fragment). Parameter: `u` (bebas tipe). Nilai kembali: path (misalnya
 * `/jobs/apply`) atau null bila URL tidak sah. Alasan: query dan fragment URL bisa memuat token atau data pribadi, jadi tidak disimpan.
 */
const pathOnly = (u: unknown): string | null => {
  const safe = sanitizeHttpUrl(u)  // URL lolos pemeriksaan skema http/https, atau null
  return safe ? new URL(safe).pathname : null  // ambil path saja (tanpa query dan fragment); URL tak sah: null
}

/** Lapis penentu hasil kirim di ekstensi (urutan: jaringan + DOM, URL, kata kunci, AI sebagai lapis terakhir). */
const SUBMIT_DECIDED_BY = new Set(['keyword', 'url', 'network_dom', 'ai'])
// Daftar putih sinyal jaringan sesudah klik ('accepted' = server menerima, 'rejected' = ditolak, 'none' = tak ada sinyal) dan putusan AI.
const SUBMIT_NETWORK_SIGNALS = new Set(['accepted', 'rejected', 'none'])
const SUBMIT_AI_VERDICTS = new Set(['submitted', 'not_submitted', 'unknown'])  // putusan AI yang diterima
// Regex nama host. Setiap label dimulai dan diakhiri huruf/angka (`[a-z0-9]`), di tengahnya boleh ada tanda hubung (`[a-z0-9-]*`).
// Label dipisah titik: `(\.label)*`. Contoh cocok: "example.com", "jobs.lever.co", "localhost". Huruf besar tidak cocok karena sudah di-lowercase sebelumnya.
const HOSTNAME_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/

/**
 * Mengambil nama host saja dari masukan klien. Parameter: `raw` (teks host atau URL penuh). Nilai kembali: host huruf kecil, atau null.
 * Langkah kerja: bukan teks atau kosong -> null; bila memuat `://` diperlakukan sebagai URL (harus http/https sah) lalu diambil `hostname`;
 * hasil harus maksimal 100 karakter dan cocok `HOSTNAME_RE`. Path/query tidak pernah ikut tersimpan (bisa memuat token).
 */
/** Hanya nama host (bukan URL penuh, tanpa path atau query yang bisa memuat token). Tidak sah atau lebih dari 100 karakter: null. */
function hostOnly(raw: unknown): string | null {
  if (typeof raw !== 'string') return null  // bukan teks: null
  const value = raw.trim().toLowerCase()  // rapikan: buang spasi tepi, huruf kecil
  if (!value) return null  // kosong: null
  let host = value  // anggap masukan sudah berupa host
  if (value.includes('://')) {  // masukan berupa URL penuh: ambil host-nya
    const safe = sanitizeHttpUrl(value)  // URL tak sah: null
    if (!safe) return null  // URL tak lolos pemeriksaan: null
    host = new URL(safe).hostname.toLowerCase()  // ambil nama host dari URL
  }
  return host.length <= 100 && HOSTNAME_RE.test(host) ? host : null  // host maksimal 100 karakter dan sesuai pola; selain itu null
}

/**
 * Membersihkan `submitCheck.network` menjadi `{ signal, status, host }`. Parameter: `raw`. Nilai kembali: objek, atau null bila bukan objek atau
 * `signal` di luar daftar putih. `status` hanya bilangan bulat 100-599 (kode HTTP sah), selain itu null.
 */
/** `submitCheck.network`: sinyal jaringan sesudah klik. Sinyal tidak dikenal = seluruh objek null. */
function sanitizeSubmitNetwork(raw: unknown): { signal: string; status: number | null; host: string | null } | null {
  if (!isRecord(raw) || typeof raw.signal !== 'string' || !SUBMIT_NETWORK_SIGNALS.has(raw.signal)) return null  // harus objek dengan sinyal yang ada di daftar putih
  const status = typeof raw.status === 'number' && Number.isInteger(raw.status) && raw.status >= 100 && raw.status <= 599 ? raw.status : null  // kode status HTTP hanya bila bilangan bulat 100-599
  return { signal: raw.signal, status, host: hostOnly(raw.host) }  // sinyal, status, dan host yang sudah dibersihkan
}

/**
 * Membersihkan putusan AI lapis terakhir menjadi `{ verdict, confidence, model }`. Parameter: `raw`. Nilai kembali: objek atau null.
 * `confidence` dijepit ke 0..1 lalu dibulatkan dua desimal (`Math.round(x * 100) / 100`); `model` dipotong 80 karakter atau null.
 */
/** `submitCheck.ai`: putusan AI lapis terakhir, dicatat terpisah dari lapis lain. Putusan tidak dikenal atau keyakinan bukan angka = null. */
function sanitizeSubmitAi(raw: unknown): { verdict: string; confidence: number; model: string | null } | null {
  if (!isRecord(raw) || typeof raw.verdict !== 'string' || !SUBMIT_AI_VERDICTS.has(raw.verdict)) return null  // harus objek dengan putusan di daftar putih
  if (typeof raw.confidence !== 'number' || !Number.isFinite(raw.confidence)) return null  // keyakinan harus angka berhingga
  return {  // susun hasil bersih
    verdict: raw.verdict,  // putusan AI
    confidence: Math.round(Math.max(0, Math.min(1, raw.confidence)) * 100) / 100,  // keyakinan dijepit 0..1 lalu dibulatkan dua desimal
    model: cleanLine(raw.model, 80) || null,  // nama model dipotong 80 karakter, kosong menjadi null
  }
}

/**
 * Menyusun `details.submit_check` (bukti bagaimana hasil kirim ditentukan) dari data mentah ekstensi.
 *
 * Parameter: `raw` (objek `submitCheck` dari ekstensi), `outcome` (hasil yang dilaporkan), `pageUrl` (URL tab, dipakai bila `afterUrl` kosong).
 * Nilai kembali: objek dengan kunci snake_case, atau null untuk hasil yang tidak punya putusan kirim (misalnya `ready`).
 * Langkah kerja:
 * 1. Putusan (`verdict`) HANYA ditentukan oleh `outcome`, bukan oleh `raw`, jadi laporan yang saling bertentangan tidak dipercaya.
 * 2. Bukti pelengkap disalin dengan pembersihan: frasa konfirmasi (maks. 160), jumlah pesan validasi (0-999), apakah tombol masih ada, URL berubah, formulir hilang.
 * 3. Hanya path URL sebelum/sesudah klik yang disimpan (`pathOnly`); `after_path` memakai `pageUrl` bila `afterUrl` tidak ada.
 * 4. Jejak keputusan: `decided_by` (lapis yang memutuskan, daftar putih), `network`, `ai`, `status_text`; semuanya null bila tak ada atau tak sah.
 * Efek samping: tidak ada. Kalau diubah: mengambil `verdict` dari `raw` membuat ekstensi yang rusak/diretas bisa mengklaim "terkirim".
 */
/**
 * `details.submit_check`. Putusan ditentukan oleh `outcome` (laporan yang saling bertentangan tidak dipercaya);
 * ekstensi hanya menambah bukti: frasa konfirmasi, jumlah pesan validasi, apakah tombol masih ada, URL berubah.
 * Jejak keputusan (semua opsional, null bila tidak ada atau tidak sah): `decided_by` (lapis yang memutuskan),
 * `network` (sinyal, status HTTP, host), `ai` (putusan, keyakinan, model bila AI dipakai), `status_text` (teks status
 * halaman). Kunci kiriman boleh camelCase (`decidedBy`, `statusText`) atau snake_case.
 */
export function buildSubmitCheck(raw: unknown, outcome: ExtensionRunOutcome, pageUrl: string): Record<string, unknown> | null {
  const verdict = SUBMIT_VERDICT[outcome]  // putusan dari hasil eksekusi
  if (!verdict) return null  // hasil tanpa putusan kirim: tidak ada bukti
  // `isRecord(raw) ? raw : {}`: bila `raw` bukan objek, pakai objek kosong supaya pembacaan properti di bawah tidak error.
  const rec = isRecord(raw) ? raw : {}
  const phrase = cleanLine(rec.confirmationPhrase, 160)  // frasa konfirmasi dari halaman, maksimal 160 karakter
  // Jumlah pesan validasi: harus angka berhingga; `Math.floor` membulatkan ke bawah; `Math.max(0, Math.min(999, x))` menjepit ke 0..999; bila bukan angka, 0.
  const messages = typeof rec.validationMessages === 'number' && Number.isFinite(rec.validationMessages) ? Math.max(0, Math.min(999, Math.floor(rec.validationMessages))) : 0
  // Menerima dua gaya penamaan kunci dari klien: `decidedBy` (camelCase) atau `decided_by` (snake_case); `??` mengambil yang pertama yang ada.
  const decidedBy = rec.decidedBy ?? rec.decided_by
  // Setiap nilai hanya diterima bila tipenya tepat (misalnya `typeof x === 'boolean'`), jika tidak diganti nilai bawaan aman (null atau false).
  return {
    verdict,  // putusan
    confirmation_phrase: phrase || null,  // frasa konfirmasi, kosong menjadi null
    validation_messages: messages,  // jumlah pesan validasi
    control_present: typeof rec.controlPresent === 'boolean' ? rec.controlPresent : null,  // apakah tombol kirim terdeteksi (boolean, atau null bila tak diketahui)
    url_changed: typeof rec.urlChanged === 'boolean' ? rec.urlChanged : false,  // apakah URL berubah sesudah klik
    form_gone: typeof rec.formGone === 'boolean' ? rec.formGone : null,  // apakah formulir hilang sesudah klik
    before_path: pathOnly(rec.beforeUrl),  // path sebelum klik (tanpa host dan query)
    after_path: pathOnly(rec.afterUrl) ?? pathOnly(pageUrl),  // path sesudah klik; bila kosong, pakai path halaman laporan
    decided_by: typeof decidedBy === 'string' && SUBMIT_DECIDED_BY.has(decidedBy) ? decidedBy : null,  // lapis penentu hasil, hanya dari daftar putih
    network: sanitizeSubmitNetwork(rec.network),  // bukti jaringan yang sudah dibersihkan
    ai: sanitizeSubmitAi(rec.ai),  // putusan AI yang sudah dibersihkan
    status_text: cleanLine(rec.statusText ?? rec.status_text, 160) || null,  // teks status halaman, maksimal 160 karakter
  }
}

/**
 * Menentukan kode alasan (`details.reason`) untuk baris log berdasarkan hasil.
 *
 * Parameter: `outcome`; `clientReason` (alasan dari ekstensi, bebas tipe); `filledCount` (jumlah isian terisi).
 * Nilai kembali: kode alasan atau null (untuk `ready`, `submitted`, `submit_unverified` tidak perlu alasan).
 * Aturan: `awaiting_login` -> 'awaiting_login'; `validation_error` -> 'validation_failed'; `cancelled` -> 'cancelled'; `not_submitted` -> alasan
 * klien atau 'not_submitted'; `incomplete` -> alasan klien atau ('no_fields_filled' bila belum ada yang terisi, selain itu 'partly_filled').
 * Alasan klien hanya diterima bila cocok `^[a-z0-9_]{1,40}$` (huruf kecil, angka, garis bawah, 1-40 karakter), supaya tidak bisa menyuntik teks bebas.
 */
function reasonFor(outcome: ExtensionRunOutcome, clientReason: unknown, filledCount: number): string | null {
  const given = typeof clientReason === 'string' && /^[a-z0-9_]{1,40}$/.test(clientReason) ? clientReason : null  // alasan dari klien dipakai hanya bila berupa kode pendek (huruf kecil, angka, garis bawah, maksimal 40)
  // `switch` memilih cabang menurut nilai `outcome`; `default` menangani semua hasil lain. Tiap `case` langsung `return`, jadi tidak perlu `break`.
  switch (outcome) {
    case 'awaiting_login':  // menunggu login pengguna
      return 'awaiting_login'  // alasan: awaiting_login
    case 'validation_error':  // galat validasi formulir
      return 'validation_failed'  // alasan: validation_failed
    case 'cancelled':  // dibatalkan pengguna
      return 'cancelled'  // alasan: cancelled
    case 'not_submitted':  // tidak terkirim
      return given ?? 'not_submitted'  // pakai alasan klien, bila tak ada: not_submitted
    case 'incomplete':  // belum lengkap
      return given ?? (filledCount === 0 ? 'no_fields_filled' : 'partly_filled')  // pakai alasan klien; tanpa isian terisi: no_fields_filled; selain itu partly_filled
    default:  // hasil lain tidak butuh alasan
      return null  // null
  }
}

/**
 * Batas maksimum status "menunggu login": 15 menit dari sekarang. Dipakai untuk menjepit `awaiting_until` kiriman ekstensi.
 * Kalau diubah: terlalu lama membuat tugas tampak aktif padahal pengguna sudah pergi.
 */
export const EXTENSION_AWAITING_LOGIN_MAX_MS = 15 * 60 * 1000

/**
 * Data yang dikirim ekstensi pada POST /api/extension/report-run. SEMUA bidang bertanda `unknown` berasal dari JSON klien dan belum
 * dipercaya; dibersihkan oleh fungsi `sanitize*` di bawah. Tanda `?` = opsional.
 */
export interface ReportRunInput {
  // Identitas: persetujuan, lowongan, URL tab aktif, dan hasil eksekusi (`outcome`).
  approvalId: string
  jobId: string  // id lowongan
  pageUrl: string  // URL halaman aktif
  outcome: ExtensionRunOutcome  // hasil eksekusi
  // `runId` = id satu eksekusi ekstensi (dari authorize-submit); `queueJobId` = id baris antrean ekstensi (bila berjalan lewat antrean).
  runId?: string | null
  queueJobId?: string | null  // id baris antrean
  /** `lease_id` dari klaim antrean: baris hanya disentuh bila masih milik lease ini (extension-lease.ts). */
  leaseId?: unknown
  // Dipakai hanya pada `awaiting_login`: sampai kapan menunggu (dijepit 15 menit) dan URL halaman login untuk tombol di kartu Persetujuan.
  awaitingUntil?: string | null
  loginUrl?: string | null  // URL halaman login
  /**
   * Langkah yang diserahkan ke pengguna saat ekstensi berhenti di tembok akun portal: `signup` (buat password akun),
   * `login` (masuk), atau `profile` (lengkapi profil portal). Disimpan ke `details.handoff_kind` untuk teks kartu.
   */
  handoffKind?: unknown
  // `reason` alasan dari klien, `filledCount` jumlah isian terisi, `filledFields` daftar isian.
  reason?: string | null
  filledCount?: number  // jumlah isian terisi
  filledFields?: unknown  // daftar isian mentah dari klien
  /** REQ-065: persetujuan pemrosesan data yang dicentang otomatis, dari `autoConsents` hasil rencana. Disimpan ke `details.auto_consents`. */
  autoConsents?: unknown
  /** Berkas yang terpasang: `{ resume, cover_letter, transcript, portfolio }` (boolean), disimpan ke `details.documents_attached`. */
  filesAttached?: unknown
  /** Catatan audit per aksi pengisian dari ekstensi, disimpan ke `details.action_log` (tanpa nilai isian). */
  actionLog?: unknown
  /** Langkah berikutnya bagi pengguna saat pengisian berhenti tanpa tombol kirim akhir, disimpan ke `details.next_steps`. */
  nextSteps?: unknown
  /** Daftar label kolom wajib yang belum terisi (bentuk worker). Angka diterima sebagai kiriman lama. */
  remainingRequired?: number | unknown[]
  // `questions` pertanyaan yang belum terjawab ekstensi; `stepsCount` jumlah langkah wizard; `submitCheck` bukti penentuan hasil kirim;
  // `filledScreenshot` dan `afterScreenshot` = PNG base64 (sesudah diisi, sesudah klik Submit).
  questions?: unknown[]
  stepsCount?: unknown  // jumlah langkah wizard
  submitCheck?: unknown  // bukti penentuan hasil kirim
  filledScreenshot?: unknown  // tangkapan layar sesudah diisi (PNG base64)
  afterScreenshot?: unknown  // tangkapan layar sesudah klik kirim (PNG base64)
}

/**
 * Balasan `reportExtensionRun` ke ekstensi. `logStatus` = status baris log yang ditulis; `applicationStatus` = status kartu lamaran sesudah
 * laporan (null bila tidak berubah/tidak ada); `screenshots` = path bukti; `claimReleased` = apakah klaim kirim dihapus;
 * `lateQuotaExceeded` / `lateExpired` = penanda terlambat pada laporan kirim.
 */
export interface ReportRunResult {
  ok: true  // selalu true bila tidak melempar galat
  runId: string  // id eksekusi
  logStatus: 'success' | 'submit_unverified' | 'ready' | 'incomplete' | 'awaiting_login'  // status baris log yang ditulis
  applicationStatus: ApplicationStatus | null  // status kartu lamaran sesudah laporan, atau null bila tak berubah
  screenshots: { filledPath: string | null; afterPath: string | null }  // path tangkapan layar yang tersimpan
  /** true bila klaim `approval_submit_claims` milik run ini dihapus (hanya pada hasil "tidak terkirim" dengan `runId` yang cocok). */
  claimReleased: boolean
  /** Hanya bermakna pada `submitted` / `submit_unverified`: kuota atau masa berlaku sudah lewat saat laporan masuk. */
  lateQuotaExceeded: boolean
  lateExpired: boolean  // true bila persetujuan sudah kedaluwarsa saat laporan masuk
}

/**
 * Mencatat hasil satu eksekusi ekstensi. Dipanggil oleh POST /api/extension/report-run. Ini fungsi paling kompleks di file ini.
 *
 * Parameter:
 * - `db`: klien Supabase (service role; `GuardDb & { storage?: any }` berarti ada `from()` dan mungkin `storage` untuk Storage).
 * - `userId`: pemilik token ekstensi. `input`: data laporan (`ReportRunInput`). `now`: jam acuan.
 * - `afterReply`: fungsi untuk menjadwalkan notifikasi SESUDAH balasan HTTP terkirim (bawaan `runDetached`).
 * Nilai kembali: `ReportRunResult`. Bila gagal, melempar `ExtensionRunnerError` (400 masukan salah, 403 LinkedIn, 404/409 persetujuan, 500 log gagal tulis).
 *
 * Langkah kerja:
 * 1. Validasi: `outcome` harus salah satu dari delapan nilai; URL tab sah dan bukan LinkedIn; tentukan `runId`.
 * 2. Persetujuan: bila hasil adalah kirim (`submitted`/`submit_unverified`), pakai `verifyExtensionApproval` dengan `afterSend: true`
 *    (masa berlaku/status hanya ditandai terlambat). Bila bukan kirim, cukup muat persetujuan dan cocokkan `jobId`.
 * 3. Bila kirim: baca kuota hanya untuk menandai `late_quota_exceeded` (galat baca diabaikan).
 * 4. Bukti: dekode dua PNG (pada hasil kirim, PNG yang tidak sah dibuang dan ditandai `screenshot_rejected`; pada hasil lain galat dilempar),
 *    unggah paralel ke Storage, dan baca data lowongan untuk judul/perusahaan log.
 * 5. Bersihkan semua masukan (`sanitize*`), tentukan status log dan target status kartu, lalu susun objek `details`.
 * 6. INSERT satu baris ke `application_logs`. Bila gagal: 500 `log_insert_failed` (inilah satu-satunya kegagalan yang boleh menggagalkan laporan kirim).
 * 7. Sesudah log tertulis, tidak ada lagi yang boleh melempar: majukan status `ai_applications` (hanya maju, tidak mundur) dan, bila `submitted`,
 *    jadwalkan notifikasi lewat `afterReply`.
 * 8. Lepas klaim kirim bila hasil termasuk "tidak terkirim" (`RELEASE_OUTCOMES`).
 * 9. Sinkronkan baris antrean `extension_apply` (selesai atau tetap menunggu login), terbaik-upaya: galat diabaikan.
 * 10. Kembalikan ringkasan hasil.
 *
 * Efek samping: menulis `application_logs`, `ai_applications` (status, submitted_at, follow_up_scheduled), Storage, `approval_submit_claims` (hapus),
 * `automation_queue`; menjadwalkan notifikasi. Prinsipnya: setelah klik Submit terjadi, pencatatan SELALU diusahakan jalan.
 * Kalau diubah: bila `afterSend` diubah, laporan kirim yang terlambat bisa ditolak (lamaran terkirim tanpa catatan). Bila `RELEASE_OUTCOMES`
 * bertambah, klaim dilepas lebih sering (risiko kirim ganda). Bila urutan "log dulu, baru status/antrean" dibalik, kegagalan sekunder bisa menghapus bukti kirim.
 */
/**
 * `afterReply` menjadwalkan notifikasi SESUDAH balasan HTTP terkirim (rute memberikannya). Tanpa itu, notifikasi
 * jalan terlepas dari alur ini (`runDetached`). Notifikasi tidak pernah ditunggu sebelum membalas.
 */
export async function reportExtensionRun(
  db: GuardDb & { storage?: any },  // klien Supabase (service role) plus Storage
  userId: string,  // pemilik token ekstensi
  input: ReportRunInput,  // data laporan dari ekstensi
  now: Date = new Date(),  // jam acuan (bisa diganti saat tes)
  afterReply: AfterReply = runDetached  // penjadwal tugas susulan setelah balasan terkirim
): Promise<ReportRunResult> {  // mengembalikan ringkasan hasil pencatatan
  // `outcome` dari klien bisa berupa apa saja; `has()` memeriksa keanggotaan himpunan (cepat, tepat).
  if (!VALID_OUTCOMES.has(input.outcome)) {
    throw new ExtensionRunnerError(400, 'invalid_outcome', 'Status hasil eksekusi ekstensi tidak valid')  // hasil eksekusi tak dikenal: tolak 400
  }
  const outcome = input.outcome  // hasil yang sudah lolos daftar putih
  const pageUrl = sanitizeHttpUrl(input.pageUrl)  // URL tab aktif yang sudah dibersihkan
  if (!pageUrl) throw new ExtensionRunnerError(400, 'invalid_url', 'URL tab aktif tidak valid')  // URL tak sah: tolak 400
  if (isLinkedInUrl(pageUrl)) {  // domain LinkedIn: tolak 403 (LinkedIn hanya jalur manual)
    throw new ExtensionRunnerError(403, 'linkedin_manual_only', 'Ekstensi tidak diperbolehkan melapor aksi pada domain LinkedIn.')  // pesan penolakan LinkedIn
  }
  const runId = parseRunId(input.runId) ?? crypto.randomUUID()  // id eksekusi dari klien bila UUID sah, jika tidak dibuat baru
  // `sent` = true bila hasilnya kirim (submitted atau submit_unverified). Banyak cabang di bawah memakai ini: pada hasil kirim aturan dilonggarkan
  // (catat apa pun yang terjadi), pada hasil lain aturan ketat (galat dilempar).
  const sent = SENT_OUTCOMES.has(outcome)

  // `approvalRow` dideklarasikan dulu tanpa nilai lalu diisi pada kedua cabang `if/else` di bawah (TypeScript mengizinkan karena kedua cabang pasti mengisinya).
  // `late` memuat penanda terlambat (bawaan: tidak terlambat).
  // 1. Persetujuan. Setelah pengiriman terjadi, hanya yang mustahil dicatat yang menolak (tidak ada baris, lowongan lain,
  //    sudah ada log kirim). Kuota, masa berlaku, dan status hanya ditandai.
  let approvalRow: Record<string, any>
  let late: LateFlags = { expired: false, notApproved: false }  // penanda terlambat, bawaan tidak terlambat
  if (sent) {  // cabang hasil kirim
    // `afterSend: true`: klik Submit sudah terjadi, jadi status/masa berlaku yang tidak lolos tidak menolak laporan, hanya ditandai di `late`.
    // Yang tetap menolak: persetujuan tidak ada, lowongan berbeda, atau sudah ada log kirim (mencegah catatan ganda).
    const check = await verifyExtensionApproval(db, { userId, approvalId: input.approvalId, jobId: input.jobId, now, afterSend: true })
    if ('code' in check) throw new ExtensionRunnerError(check.statusCode, check.code, check.error)  // ditolak: lempar galat sesuai kode pemeriksaan
    approvalRow = check.row  // baris persetujuan
    late = check.late  // penanda terlambat dari pemeriksaan
  } else {  // cabang hasil bukan-kirim
    // Bukan hasil kirim: cukup pastikan persetujuan ada dan milik pengguna, serta `jobId` (bila dikirim) cocok. Status dan masa berlaku tidak diperiksa
    // karena laporan seperti `ready`/`incomplete` memang boleh terjadi pada persetujuan yang sebentar lagi kedaluwarsa.
    const found = await loadApprovalRow(db, userId, input.approvalId)
    if ('code' in found) throw new ExtensionRunnerError(found.statusCode, found.code, found.error)  // persetujuan tak ada atau bukan milik pengguna: lempar galat
    if (input.jobId && found.row.job_id !== input.jobId) {  // lowongan di laporan beda dengan persetujuan
      throw new ExtensionRunnerError(409, 'approval_job_mismatch', 'Persetujuan ini untuk lowongan lain')  // tolak 409: persetujuan untuk lowongan lain
    }
    approvalRow = found.row  // baris persetujuan
  }

  // Hanya untuk hasil kirim: tandai bila kuota sudah penuh saat laporan masuk. Galat baca kuota ditelan (`catch` kosong) karena pencatatan tidak boleh gagal karenanya.
  let lateQuotaExceeded = false  // bawaan: kuota belum penuh
  if (sent) {  // hanya untuk hasil kirim
    try {  // coba baca kuota harian
      lateQuotaExceeded = !(await checkExtensionDailyQuota(db, userId, now)).allowed  // terlambat bila kuota harian sudah tidak mengizinkan
    } catch {  // galat baca kuota
      // Kegagalan membaca kuota tidak boleh menghalangi pencatatan pengiriman yang sudah terjadi.
    }
  }

  // `decoded` = tempat dua buffer PNG hasil dekode; `Record<'filled' | 'after', Buffer | null>` = objek dengan dua kunci itu, nilainya `Buffer` atau null.
  // 2. Bukti. Pada hasil kirim, bukti yang tidak sah dibuang (ditandai), tidak pernah menggagalkan pencatatan.
  const decoded: Record<'filled' | 'after', Buffer | null> = { filled: null, after: null }
  let screenshotRejected: string | null = null  // kode alasan bukti ditolak, bila ada
  // `[[nama, nilai], [nama, nilai]] as const` = array pasangan yang dikunci sebagai tuple read-only (`as const`), sehingga `name` bertipe 'filled' | 'after' (bukan sekadar string).
  // Destructuring `[name, raw]` mengambil dua unsur tiap pasangan. Pada hasil kirim, galat dekode (`ExtensionRunnerError`) ditelan dan kodenya dicatat di
  // `screenshotRejected`; pada hasil lain galat dilempar. Galat jenis lain selalu dilempar ulang.
  for (const [name, raw] of [['filled', input.filledScreenshot], ['after', input.afterScreenshot]] as const) {
    try {  // coba dekode PNG base64
      decoded[name] = decodePngBase64(raw)  // simpan buffer hasil dekode
    } catch (err) {  // gagal dekode
      if (!sent || !(err instanceof ExtensionRunnerError)) throw err  // hasil bukan-kirim atau galat lain: lempar ulang
      screenshotRejected = err.code  // hasil kirim: catat kode penolakan saja
    }
  }
  // Dua unggahan dijalankan paralel (`Promise.all`). Keduanya tidak melempar galat (mengembalikan null bila gagal).
  const [filledRef, afterRef] = await Promise.all([
    uploadEvidencePng(db, userId, runId, 'filled', decoded.filled),  // unggah tangkapan layar sesudah diisi
    uploadEvidencePng(db, userId, runId, 'after', decoded.after),  // unggah tangkapan layar sesudah klik kirim
  ])

  // Padanan SQL: SELECT id, title, company, platform_source FROM jobs WHERE id = :approvalRow.job_id LIMIT 1. Gagal baca -> `job` null
  // (judul dan perusahaan nanti memakai cadangan dari persetujuan).
  let job: Record<string, any> | null = null
  try {  // coba baca lowongan
    const res = await db.from('jobs').select('id, title, company, platform_source').eq('id', approvalRow.job_id).maybeSingle()  // ambil judul, perusahaan, dan sumber portal lowongan
    job = res?.data ?? null  // tidak ketemu: null
  } catch {  // galat baca
    job = null  // pakai null; judul dan perusahaan memakai cadangan
  }

  // Pemetaan hasil -> status log (rantai ternary): submitted -> 'success'; submit_unverified -> 'submit_unverified'; ready -> 'ready';
  // awaiting_login -> 'awaiting_login'; hasil lainnya (incomplete, not_submitted, validation_error, cancelled) -> 'incomplete'.
  // Tipe `ReportRunResult['logStatus']` mengambil tipe properti `logStatus` dari interface (indexed access type).
  // 3. Baris log dengan kunci `details` worker.
  const logStatus: ReportRunResult['logStatus'] =
    outcome === 'submitted'  // terkirim terkonfirmasi
      ? 'success'  // log: success
      : outcome === 'submit_unverified'  // terkirim tetapi tak terverifikasi
        ? 'submit_unverified'  // log: submit_unverified
        : outcome === 'ready'  // siap dikirim manual
          ? 'ready'  // log: ready
          : outcome === 'awaiting_login'  // menunggu login
            ? 'awaiting_login'  // log: awaiting_login
            : 'incomplete'  // selain itu: incomplete

  // `awaitingLogin` mematikan banyak isian di bawah (tidak ada isian/pertanyaan yang dicatat saat berhenti di tembok login).
  const awaitingLogin = outcome === 'awaiting_login'
  // Id antrean hanya dipakai bila berbentuk UUID sah.
  const queueJobId = isUuid(input.queueJobId) ? input.queueJobId : null
  // Fungsi segera-jalan (IIFE: `(() => {...})()`) agar bisa memakai beberapa pernyataan dalam satu ekspresi `const`. Hasilnya: untuk `awaiting_login`
  // waktu batas menunggu = nilai klien bila di masa depan, dijepit maksimal sekarang + 15 menit; kalau tidak sah, sekarang + 15 menit. Selain itu null.
  const awaitingUntilIso = (() => {
    if (!awaitingLogin) return null  // bukan menunggu login: null
    const maxAt = now.getTime() + EXTENSION_AWAITING_LOGIN_MAX_MS  // batas atas: sekarang + 15 menit
    const raw = typeof input.awaitingUntil === 'string' ? Date.parse(input.awaitingUntil) : NaN  // waktu dari klien bila teks, selain itu bukan angka
    const clamped = Number.isFinite(raw) && raw > now.getTime() ? Math.min(raw, maxAt) : maxAt  // pakai nilai klien bila di masa depan (maksimal batas atas), selain itu batas atas
    return new Date(clamped).toISOString()  // ubah ke format ISO
  })()
  // IIFE yang menghasilkan URL halaman login bersih (hanya `origin` + `pathname`, query dibuang). Dipakai pada `awaiting_login`; ditolak bila LinkedIn atau tidak sah.
  const cleanLoginUrl = (() => {
    if (!awaitingLogin) return null  // bukan menunggu login: null
    const safe = sanitizeHttpUrl(input.loginUrl ?? pageUrl)  // URL login dari klien, bawaan URL halaman
    if (!safe || isLinkedInUrl(safe)) return null  // tak sah atau LinkedIn: null
    const u = new URL(safe)  // urai URL
    return `${u.origin}${u.pathname}`  // origin + path saja
  })()

  // Mulai di sini: tiap bagian laporan dibersihkan. Pada `awaiting_login` isian dikosongkan; pada hasil kirim pertanyaan dikosongkan (sudah tidak relevan).
  const filledFields = awaitingLogin ? [] : sanitizeFilledFields(input.filledFields)
  const autoConsents = awaitingLogin ? [] : sanitizeAutoConsents(input.autoConsents)  // persetujuan otomatis
  const questions = sent || awaitingLogin ? [] : sanitizePendingQuestions(input.questions)
  // Kontrol rahasia (kata sandi dan sejenisnya) dicatat terpisah, hanya labelnya; `details.questions` hanya berisi pertanyaan yang bisa dijawab di Applify.
  // Kontrol rahasia dicatat terpisah (label saja): `details.questions` hanya berisi yang bisa dijawab di Applify.
  const secretSkipped = sent || awaitingLogin ? [] : sanitizeSecretSkips(input.questions)
  const documentsAttached = awaitingLogin ? null : sanitizeFilesAttached(input.filesAttached)  // berkas terpasang
  const actionLog = sanitizeActionLog(input.actionLog)  // catatan audit aksi
  const nextSteps = sent ? [] : sanitizeNextSteps(input.nextSteps)  // langkah berikutnya bagi pengguna
  // `filledCount` = angka dari klien (dibulatkan, tidak negatif) atau, bila lebih kecil, jumlah isian yang benar-benar tercatat (nilai terbesar menang).
  // `Number(x ?? 0) || 0` mengubah NaN menjadi 0.
  const rawCount = awaitingLogin ? 0 : Math.max(0, Math.floor(Number(input.filledCount ?? 0) || 0))
  const filledCount = Math.max(rawCount, filledFields.length)  // ambil yang lebih besar: angka klien atau jumlah isian tercatat
  // Jumlah langkah wizard: angka berhingga >= 1, dibulatkan ke bawah dan dijepit maksimal 20; selain itu null.
  const stepsCount =
    typeof input.stepsCount === 'number' && Number.isFinite(input.stepsCount) && input.stepsCount >= 1  // angka berhingga >= 1
      ? Math.min(20, Math.floor(input.stepsCount))  // dibulatkan ke bawah, maksimal 20
      : null  // selain itu null
  // Kolom wajib yang masih kosong. Label cadangan diambil dari pertanyaan WAJIB (`q.required`) yang dikenal, gabungan pertanyaan biasa dan yang rahasia.
  const remaining = awaitingLogin
    ? []  // menunggu login: kosong
    : sanitizeRemainingRequired(  // selain itu bersihkan daftar kolom wajib
        input.remainingRequired,  // daftar dari klien
        [...questions, ...secretSkipped].filter((q) => q.required).map((q) => q.label)  // label cadangan: pertanyaan wajib yang dikenal, termasuk yang rahasia
      )  // tutup pemanggilan
  // Status kartu lamaran (`ai_applications.status`) yang dituju: null bila menunggu login; 'submitted' bila log 'success'; 'ready' bila log 'ready' atau
  // 'submit_unverified', atau ada isian terisi; selain itu null (tidak mengubah apa pun). Hasil kirim yang tidak pasti hanya sampai 'ready', bukan 'submitted'.
  const targetAppStatus: ApplicationStatus | null = awaitingLogin
    ? null  // menunggu login: tidak ada status
    : logStatus === 'success'  // terkirim terkonfirmasi
      ? 'submitted'  // kartu: submitted
      : logStatus === 'ready' || logStatus === 'submit_unverified' || filledCount > 0  // siap atau tak terverifikasi atau ada isian terisi
        ? 'ready'  // kartu: ready
        : null  // selain itu: tidak mengubah kartu
  // URL akhir tanpa query/fragment (hanya origin + path) agar token di query tidak masuk log.
  const finalUrlClean = (() => {
    const u = new URL(pageUrl)  // urai URL halaman
    return `${u.origin}${u.pathname}`  // origin + path saja, tanpa query
  })()

  // Isi kolom JSON `application_logs.details`. Kuncinya memakai bentuk yang sama dengan worker agar UI memperlakukan hasil ekstensi dan worker sama.
  // Pola `...(kondisi ? { kunci: nilai } : {})` = menambahkan properti hanya bila kondisi benar (menyebarkan objek kosong bila salah).
  const details: Record<string, any> = {
    channel: 'extension',  // saluran: ekstensi
    run_id: runId,  // id eksekusi
    ...(queueJobId ? { queue_job_id: queueJobId } : {}),  // id antrean bila ada
    reason: reasonFor(outcome, input.reason, filledCount),  // kode alasan
    application_status: targetAppStatus ?? 'unchanged',  // status kartu, atau unchanged
    approval_request_id: input.approvalId,  // id persetujuan
    fields_filled: filledCount,  // jumlah isian terisi
    fields_by_kind: fieldsByKind(filledFields),  // hitungan isian per jenis
    filled_fields: filledFields,  // daftar isian bersih
    ...(autoConsents.length > 0 ? { auto_consents: autoConsents } : {}),  // persetujuan otomatis bila ada
    remaining_required: remaining,  // kolom wajib yang masih kosong
    ...(awaitingUntilIso ? { awaiting_until: awaitingUntilIso } : {}),  // batas menunggu login bila ada
    ...(cleanLoginUrl ? { login_url: cleanLoginUrl } : {}),  // URL login bila ada
    // `handoff_kind` (signup/login/profile) hanya dicatat pada hasil bukan-kirim, dan hanya bila nilainya salah satu jenis yang dikenal (`isExtHandoffKind`).
    // STATUS UAT-045: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/extension-handoff-uat045.test.ts) | E2E BELUM
    ...(!sent && isExtHandoffKind(input.handoffKind) ? { handoff_kind: input.handoffKind } : {}),
    ...(stepsCount !== null ? { steps_count: stepsCount } : {}),  // jumlah langkah wizard bila ada
    ...(questions.length > 0 ? { questions, questions_pending: questions.length } : {}),  // pertanyaan menunggu jawaban beserta jumlahnya
    ...(secretSkipped.length > 0 ? { secret_skipped: secretSkipped.map((q) => ({ key: q.key, label: q.label, required: q.required })) } : {}),  // kontrol rahasia yang dilewati (label saja)
    ...(documentsAttached ? { documents_attached: documentsAttached } : {}),  // berkas terpasang bila ada
    ...(actionLog.length > 0 ? { action_log: actionLog } : {}),  // catatan audit bila ada
    ...(nextSteps.length > 0 ? { next_steps: nextSteps } : {}),  // langkah berikutnya bila ada
    // `submit_clicked` true bila lamaran dikirim, atau formulir ditolak validasi (tombol memang sudah diklik).
    submit_clicked: sent || outcome === 'validation_error',
    submit_check: buildSubmitCheck(input.submitCheck, outcome, pageUrl),  // bukti penentuan hasil kirim (aman untuk disimpan)
    screenshots: { filled: filledRef, after: afterRef },  // path tangkapan layar di Storage
    final_url: finalUrlClean,  // URL akhir tanpa query
    // Penanda "terlambat" hanya untuk hasil kirim: `late_quota_exceeded`, `late_expired`, dan (bila perlu) `late_not_approved`.
    ...(sent
      ? { late_quota_exceeded: lateQuotaExceeded, late_expired: late.expired, ...(late.notApproved ? { late_not_approved: true } : {}) }  // pada hasil kirim: tandai terlambat kuota, terlambat kedaluwarsa, dan belum disetujui bila ada
      : {}),  // hasil lain: tanpa penanda
    ...(screenshotRejected ? { screenshot_rejected: screenshotRejected } : {}),  // bukti ditolak: simpan kodenya
  }

  // INSERT satu baris log. Padanan SQL: INSERT INTO application_logs (user_id, job_id, job_title, company, action, platform, status, details)
  // VALUES (...). Judul/perusahaan diutamakan dari tabel `jobs`, cadangannya dari persetujuan. `action = 'apply'` dipakai juga oleh worker.
  const { error: logErr } = await db.from('application_logs').insert({
    user_id: userId,  // pemilik log
    job_id: String(approvalRow.job_id),  // lowongan
    job_title: job?.title ?? approvalRow.job_title ?? null,  // judul dari tabel jobs, cadangan dari persetujuan
    company: job?.company ?? approvalRow.company ?? null,  // perusahaan dari tabel jobs, cadangan dari persetujuan
    action: 'apply',  // aksi: apply (sama dengan worker)
    platform: String(job?.platform_source ?? 'web'),  // sumber portal, bawaan web
    status: logStatus,  // status log
    details,  // rincian JSON
  })
  // Kegagalan menulis log adalah satu-satunya yang menggagalkan laporan (500), karena tanpa log pengguna bisa menekan Kirim lagi.
  if (logErr) throw new ExtensionRunnerError(500, 'log_insert_failed', `Gagal mencatat log ekstensi: ${logErr.message}`)

  // Mulai bagian "sesudah log tertulis": semua di bawah dibungkus `try/catch` agar tidak ada yang bisa melempar galat lagi.
  // 4. Sesudah log tertulis tidak ada lagi yang boleh melempar: pada hasil kirim, status kartu hanya pelengkap.
  let updatedAppStatus: ApplicationStatus | null = null
  try {  // pembaruan status kartu dibungkus try: galat ditelan
    if (targetAppStatus && approvalRow.application_id) {  // hanya bila ada status tujuan dan persetujuan terhubung ke kartu
      // Padanan SQL: SELECT id, status, submitted_at, follow_up_scheduled FROM ai_applications WHERE id = :application_id AND user_id = :u LIMIT 1.
      const { data: appRow } = await db
        .from('ai_applications')  // tabel lamaran
        .select('id, status, submitted_at, follow_up_scheduled')  // kolom yang dibutuhkan
        .eq('id', approvalRow.application_id)  // kartu milik persetujuan ini
        .eq('user_id', userId)  // dan milik pengguna ini
        .maybeSingle()  // satu baris atau tidak ada

      if (appRow) {  // kartu ditemukan
        // Bandingkan urutan status lama dan baru memakai `STATUS_RANK`; status baru hanya diterapkan bila lebih tinggi (tidak pernah mundur).
        // `?? 0` untuk status yang tidak dikenal.
        const currRank = STATUS_RANK[String(appRow.status)] ?? 0
        const nextRank = STATUS_RANK[targetAppStatus] ?? 0  // urutan status tujuan
        if (nextRank > currRank) {  // naik tingkat: terapkan
          // Padanan SQL: UPDATE ai_applications SET status = :target [, submitted_at = COALESCE(submitted_at, :now), follow_up_scheduled =
          // COALESCE(follow_up_scheduled, :now + interval '4 days')] WHERE id = :id AND user_id = :u. Untuk 'submitted': tanggal kirim diisi bila belum ada,
          // dan jadwal tindak lanjut ditetapkan 4 hari kemudian (`4 * 86400 * 1000` milidetik).
          const patch: Record<string, any> = { status: targetAppStatus }
          if (targetAppStatus === 'submitted') {  // khusus terkirim
            patch.submitted_at = appRow.submitted_at ?? now.toISOString()  // tanggal kirim diisi bila belum ada
            patch.follow_up_scheduled = appRow.follow_up_scheduled ?? new Date(now.getTime() + 4 * 86400 * 1000).toISOString()  // tindak lanjut 4 hari kemudian bila belum dijadwalkan
          }
          await db.from('ai_applications').update(patch).eq('id', appRow.id).eq('user_id', userId)  // simpan perubahan status
          updatedAppStatus = targetAppStatus  // catat status baru

          if (targetAppStatus === 'submitted') {  // khusus terkirim: kirim notifikasi
            const applicationId = String(appRow.id)  // id kartu sebagai teks
            // Notifikasi tidak ditunggu: dijadwalkan lewat `afterReply` (dijalankan sesudah balasan HTTP terkirim atau terlepas lewat `runDetached`).
            // `() => notifyApplicationStatus(...)` = fungsi anonim (arrow function) yang baru dipanggil nanti; `db as any` menyingkirkan ketidakcocokan tipe klien.
            afterReply(() =>
              notifyApplicationStatus(db as any, notificationsService, { userId, applicationId }, { dispatcher: notificationDispatcher })  // kirim notifikasi perubahan status ke pengguna
            )  // tutup pemanggilan
          }
        } else {  // tidak naik tingkat
          // Status kartu sudah sama atau lebih maju: tidak diubah; nilai yang dilaporkan = status yang ada sekarang.
          updatedAppStatus = appRow.status as ApplicationStatus  // laporkan status yang ada
        }
      }
    }
  } catch {  // galat pembaruan status
    // Segala galat pembaruan status ditelan; hasilnya `updatedAppStatus = null`. Log kirim sudah aman tersimpan di atas.
    updatedAppStatus = null  // status dilaporkan null
  }

  // Hanya hasil "tidak terkirim" yang melepas klaim; `releaseApprovalClaim` memastikan klaim milik run ini dan tidak ada log kirim.
  const claimReleased = RELEASE_OUTCOMES.has(outcome) ? await releaseApprovalClaim(db, userId, input.approvalId, runId) : false  // lepas klaim bila hasil tidak terkirim, selain itu false

  // Menyinkronkan baris antrean `extension_apply` (terbaik-upaya, galat ditelan).
  // Perbarui antrean `extension_apply` terkait secara best-effort (tidak pernah menggagalkan log). Hanya baris
  // aktif (pending/processing) milik persetujuan ini, dan milik lease ini bila lease_id dikirim (extension-lease.ts).
  try {
    const iso = now.toISOString()  // waktu sekarang dalam format ISO
    // Patch dasar: `awaiting_login` -> baris tetap `processing` (ekstensi masih menunggu pengguna login) dan `processed_at` diperbarui; hasil lain ->
    // `completed` dengan `completed_at`, galat dikosongkan. `fullQueuePatch` menambah kolom lease: `heartbeat_at` diperbarui (menunggu login) atau
    // `heartbeat_at` dan `claimed_by` dikosongkan (selesai).
    const baseQueuePatch = awaitingLogin
      ? { status: 'processing', processed_at: iso }  // menunggu login: tetap processing, catat waktu proses
      : { status: 'completed', completed_at: iso, error_message: null }  // selesai: completed, catat waktu selesai, kosongkan galat
    const fullQueuePatch = awaitingLogin
      ? { ...baseQueuePatch, heartbeat_at: iso }  // menunggu login: perbarui detak jantung lease
      : { ...baseQueuePatch, heartbeat_at: null, claimed_by: null }  // selesai: kosongkan detak jantung dan pemilik klaim
    // Lease dari klaim; bila tidak dikirim (ekstensi lama) hanya diberi peringatan di log.
    const lease = parseLeaseId(input.leaseId)
    if (lease.kind === 'absent') warnMissingLease('report-run')  // ekstensi lama tanpa lease: beri peringatan di log
    // `settleExtensionQueueRow` hanya menyentuh baris aktif milik persetujuan ini dan milik lease ini. Alasan penolakan selain 'not_found' dicatat sebagai peringatan.
    const settled = await settleExtensionQueueRow(db, userId, {
      approvalId: input.approvalId,  // id persetujuan
      queueJobId,  // id baris antrean (bila ada)
      lease,  // lease dari klaim
      fullPatch: fullQueuePatch,  // patch lengkap, dengan kolom lease
      basePatch: baseQueuePatch,  // patch dasar, bila kolom lease belum ada
    })
    if ('reason' in settled && settled.reason !== 'not_found') {  // alasan penolakan selain not_found: peringatan
      console.warn(`[extension-report] baris antrean tidak disentuh (${settled.reason}) untuk persetujuan ${input.approvalId}`)  // catat peringatan ke log server
    }
  } catch {  // galat sinkronisasi antrean
    // Abaikan kegagalan sinkronisasi baris antrean sesudah log hasil tersimpan aman.
  }

  // Ringkasan hasil untuk ekstensi.
  return {
    ok: true,  // laporan diterima
    runId,  // id eksekusi
    logStatus,  // status log yang ditulis
    applicationStatus: updatedAppStatus,  // status kartu sesudah laporan
    screenshots: { filledPath: filledRef?.path ?? null, afterPath: afterRef?.path ?? null },  // path tangkapan layar
    claimReleased,  // apakah klaim dilepas
    lateQuotaExceeded,  // terlambat kuota
    lateExpired: late.expired,  // terlambat kedaluwarsa
  }
}

/**
 * Penanda `details.reason` pada baris log berstatus `ready` yang ditulis `recordAutoSubmitStop`. Frontend (kartu /approvals) membaca nilai ini untuk
 * tahu bahwa kirim otomatis berhenti dan alasannya perlu ditampilkan. Nilai teksnya `auto_submit_stopped`.
 * Kalau diubah: bila nilai ini diubah di sini tetapi tidak di sisi pembaca (frontend dan tes), kartu Persetujuan tidak lagi mengenali baris berhenti
 * dan alasan berhentinya tidak muncul; deteksi duplikat laporan di `recordAutoSubmitStop` juga memakai konstanta ini.
 */
/** `details.reason` pada log `ready` yang menandai ekstensi berhenti sebelum mengeklik kirim (kirim otomatis tidak jalan). */
export const AUTO_SUBMIT_STOPPED_REASON = 'auto_submit_stopped'
// Regex kode alasan dari ekstensi: `^...$` = seluruh teks harus cocok; `[a-z0-9_.:-]` = hanya huruf kecil, angka, `_`, `.`, `:`, `-`;
// `{1,60}` = panjang 1 sampai 60 karakter. Contoh sah: `missing_required_fields`. Tujuannya: kode hanya berupa "label" aman, bukan teks bebas.
const AUTO_SUBMIT_CODE_RE = /^[a-z0-9_.:-]{1,60}$/
// Regex nama gerbang yang menolak kirim otomatis (contoh `queue_finalize`, `submit_gate`). Pola sama dengan kode alasan, tetapi maksimum 40 karakter.
const AUTO_SUBMIT_GATE_RE = /^[a-z0-9_.:-]{1,40}$/
// Batas panjang pesan alasan (300 karakter); dipotong oleh `cleanLine` sebelum disimpan.
const MAX_AUTO_SUBMIT_MESSAGE = 300
// Daftar kunci di `details` log `ready` sebelumnya yang disalin ke baris berhenti. `as const` membuat array ini bertipe tuple read-only dengan
// nilai literal (bukan sekadar `string[]`), sehingga TypeScript tahu persis kunci apa saja yang ada. Alasan menyalin: kartu Persetujuan membaca
// log TERBARU; tanpa penyalinan, baris berhenti (yang terbaru) tidak memuat isian dan tangkapan layar sehingga kartu tampak kosong.
/** Bukti dari log `ready` sebelumnya yang dibawa ke baris berhenti, supaya kartu Persetujuan tetap menampilkan isian dan tangkapan layar. */
const CARRIED_READY_KEYS = [
  'fields_filled',  // jumlah isian terisi
  'fields_by_kind',  // hitungan isian per jenis
  'filled_fields',  // daftar isian
  'remaining_required',  // kolom wajib yang kosong
  'documents_attached',  // berkas terpasang
  'screenshots',  // tangkapan layar
  'steps_count',  // jumlah langkah
  'final_url',  // URL akhir
] as const
// Catatan: konstanta berikut (`CARRY_QUESTIONS_CODES`) berstatus BEKU dan dijaga tes `tests/extension-auto-submit-stop.test.ts`.
// `new Set([...])` = himpunan nilai unik; `has(x)` dipakai di `recordAutoSubmitStop` untuk memutuskan apakah `questions` ikut disalin.
// `ReadonlySet<string>` = tipe himpunan yang hanya boleh dibaca (tidak ada `add`/`delete`).
// BEKU sejak 2026-12-02 (UAT-006): terbukti di production (pertanyaan ESB tampil di kartu /approvals sesudah deploy 1c135d2d).
// Tes penjaga: tests/extension-auto-submit-stop.test.ts.
/**
 * Kode berhenti yang artinya pengguna masih harus menjawab pertanyaan wajib (`needs_input`) atau state antrean hilang
 * sesudah laporan `ready` (`run_state_cleared`). Hanya pada kode ini `questions` ikut dibawa, supaya UI Persetujuan
 * (yang membaca log terbaru) tetap menampilkan pertanyaan. Alasan berhenti lain tidak membawanya.
 */
const CARRY_QUESTIONS_CODES: ReadonlySet<string> = new Set(['needs_input', 'run_state_cleared'])

/**
 * Bentuk masukan `recordAutoSubmitStop`. Semua bertipe `unknown` karena isinya berasal dari badan permintaan HTTP (tidak tepercaya);
 * validasi tipe dilakukan di dalam fungsi, bukan oleh TypeScript. Field berakhiran `?` boleh tidak ada.
 */
export interface AutoSubmitStopInput {
  approvalId: unknown  // id persetujuan
  jobId?: unknown  // id lowongan (opsional)
  /** Kode alasan dari ekstensi (huruf kecil, angka, `_`, `.`, `:`, `-`), mis. `missing_required_fields`. */
  code: unknown
  /** Pesan singkat berbahasa Indonesia untuk pengguna. */
  message: unknown
  /** Gerbang yang menolak, mis. `queue_finalize` atau `submit_gate`. */
  gate?: unknown
  queueJobId?: unknown  // id baris antrean (opsional)
}

/**
 * recordAutoSubmitStop: mencatat satu baris `application_logs` yang menjelaskan KENAPA ekstensi berhenti sebelum menekan tombol kirim.
 *
 * Dipanggil oleh api/routes/extension.ts, rute `POST /auto-submit-stop`, sesudah rute memastikan pemanggilnya pengguna ekstensi yang sah
 * (`requireExtensionUser`). Analogi Laravel: method di Service yang dipanggil Controller lalu menulis satu baris log lewat Eloquent `create()`.
 *
 * Parameter:
 * - `db`: klien Supabase (bertipe `GuardDb`, antarmuka sempit yang cukup untuk query).
 * - `userId`: id pengguna dari token ekstensi.
 * - `input`: `AutoSubmitStopInput` (approvalId, jobId, code, message, gate, queueJobId).
 * - `now`: waktu acuan (bawaan sekarang; diinjeksi supaya tes bisa mengaturnya).
 * Nilai kembali: `{ ok: true, recorded: boolean }`; `recorded=false` berarti laporan kembar sudah ada sehingga tidak menulis lagi.
 *
 * Langkah kerja:
 * 1. Validasi `code` (regex), `message` (dibersihkan `cleanLine`, wajib tidak kosong), `gate` (opsional, regex).
 * 2. `verifyExtensionApproval`: persetujuan harus milik pengguna dan masih `approved`; bila tidak, lempar galat dengan kode dari fungsi itu.
 * 3. Cek duplikat: bila ada `queueJobId`, cari log `ready` yang sama (approval, reason, queue_job_id); bila ada, kembalikan `recorded:false`.
 * 4. Baca judul dan perusahaan lowongan dari tabel `jobs` (gagal dibaca tidak fatal).
 * 5. Salin bukti dari log `ready` sebelumnya (maks 5 terbaru, yang bukan baris berhenti) memakai `CARRIED_READY_KEYS`, plus `questions` untuk kode tertentu.
 * 6. Insert satu baris `application_logs` berstatus `ready` dengan `details.reason = auto_submit_stopped`, `submit_clicked: false`.
 *
 * Kasus tepi dan galat: kode atau pesan tidak valid = 400 (`invalid_code`, `invalid_message`); persetujuan tidak sah = galat dari verifikasi;
 * gagal insert = 500 `log_insert_failed`. Gagal membaca `jobs` atau log lama sengaja diabaikan karena hanya pelengkap.
 * Efek samping: MENULIS satu baris ke tabel `application_logs`. TIDAK menyentuh antrean, klaim, atau status lamaran (`application_status: 'unchanged'`).
 * Kalau diubah: bila cek duplikat dibuang, ekstensi yang mengirim ulang laporan membuat banyak baris log yang sama. Bila `submit_clicked` diubah
 * menjadi true, log akan salah menyatakan lamaran terkirim. Bila `verifyExtensionApproval` dilewati, siapa pun dengan token bisa menulis log untuk persetujuan orang lain.
 */
/**
 * Ekstensi memberi tahu bahwa kirim otomatis TIDAK jalan sesudah pengisian dilaporkan `ready`. Menulis satu baris
 * `application_logs` berstatus `ready` dengan `details.reason = auto_submit_stopped` supaya kartu Persetujuan bisa
 * menyebut alasan sebenarnya. Tidak menyentuh antrean, klaim, atau status lamaran. Persetujuan harus milik pengguna dan
 * masih `approved` (belum kedaluwarsa, belum dipakai kirim, belum ditutup). Laporan kedua untuk tugas antrean yang sama
 * tidak menulis baris baru.
 */
export async function recordAutoSubmitStop(
  db: GuardDb,  // klien Supabase
  userId: string,  // pemilik token ekstensi
  input: AutoSubmitStopInput,  // data berhenti
  now: Date = new Date()  // jam acuan
): Promise<{ ok: true; recorded: boolean }> {
  // Type guard dengan `typeof`: `input.code` bertipe `unknown`, jadi harus dibuktikan `string` dulu sebelum dites regex. Hasilnya string atau `null`.
  const code = typeof input.code === 'string' && AUTO_SUBMIT_CODE_RE.test(input.code) ? input.code : null
  if (!code) throw new ExtensionRunnerError(400, 'invalid_code', 'Kode alasan tidak valid')  // kode tak sah: tolak 400
  const message = cleanLine(input.message, MAX_AUTO_SUBMIT_MESSAGE)  // pesan dibersihkan, maksimal 300 karakter
  if (!message) throw new ExtensionRunnerError(400, 'invalid_message', 'Pesan alasan wajib diisi')  // pesan kosong: tolak 400
  // Pola yang sama untuk `gate`, tetapi `null` di sini tidak membuat galat karena gerbang opsional.
  const gate = typeof input.gate === 'string' && AUTO_SUBMIT_GATE_RE.test(input.gate) ? input.gate : null
  const approvalId = typeof input.approvalId === 'string' ? input.approvalId : ''  // id persetujuan bila teks, selain itu kosong
  const jobId = typeof input.jobId === 'string' && input.jobId ? input.jobId : null  // id lowongan bila teks tak kosong, selain itu null
  // `isUuid(...)` bertindak sebagai type guard (lihat definisinya di atas): bila true, `input.queueJobId` dianggap string UUID; selain itu `null`.
  const queueJobId = isUuid(input.queueJobId) ? input.queueJobId : null

  // `verifyExtensionApproval` mengembalikan salah satu dari dua bentuk: objek sukses `{ row }` atau objek galat berisi `code`.
  // Operator `'code' in check` memeriksa bentuk mana yang diterima (narrowing tipe union di TypeScript).
  const check = await verifyExtensionApproval(db, { userId, approvalId, jobId, now })
  if ('code' in check) throw new ExtensionRunnerError(check.statusCode, check.code, check.error)  // ditolak: lempar galat sesuai kode pemeriksaan
  const approvalRow = check.row  // baris persetujuan

  // Pemeriksaan duplikat. Padanan SQL: `SELECT id FROM application_logs WHERE user_id=? AND status='ready' AND details @> '{"approval_request_id":..., "reason":"auto_submit_stopped", "queue_job_id":...}' LIMIT 1`.
  // `.contains('details', {...})` di Supabase = operator Postgres `@>` (JSONB containment: kolom JSON memuat objek ini).
  // Galat query sengaja tidak dilempar (`!dupErr`): bila cek gagal, laporan tetap ditulis daripada hilang.
  if (queueJobId) {
    const { data: dup, error: dupErr } = await db  // cek apakah baris berhenti untuk antrean ini sudah ada
      .from('application_logs')  // tabel log
      .select('id')  // cukup ambil id
      .eq('user_id', userId)  // milik pengguna ini
      .eq('status', 'ready')  // berstatus ready
      .contains('details', { approval_request_id: approvalId, reason: AUTO_SUBMIT_STOPPED_REASON, queue_job_id: queueJobId })  // rincian memuat persetujuan, alasan berhenti, dan id antrean yang sama
      .limit(1)  // satu baris sudah cukup
    if (!dupErr && Array.isArray(dup) && dup.length > 0) return { ok: true, recorded: false }  // sudah ada: jangan catat ganda
  }

  // Padanan SQL: `SELECT id, title, company, platform_source FROM jobs WHERE id = approval.job_id LIMIT 1`.
  // `maybeSingle()` = hasilnya satu baris atau `null` (tidak melempar bila kosong). `try/catch` menjadikan kegagalan baca sebagai `null`.
  let job: Record<string, any> | null = null
  try {  // coba baca lowongan
    const res = await db.from('jobs').select('id, title, company, platform_source').eq('id', approvalRow.job_id).maybeSingle()  // ambil judul, perusahaan, dan sumber portal
    job = res?.data ?? null  // tidak ketemu: null
  } catch {  // galat baca
    job = null  // pakai null; judul dan perusahaan memakai cadangan
  }

  // Tempat menampung bukti yang disalin. Padanan SQL: `SELECT details FROM application_logs WHERE user_id=? AND status='ready' AND details @> {approval_request_id, channel:'extension'} ORDER BY created_at DESC LIMIT 5`.
  const carried: Record<string, unknown> = {}
  try {  // coba baca log ready sebelumnya
    const { data: prev } = await db  // ambil rincian
      .from('application_logs')  // tabel log
      .select('details')  // hanya kolom rincian
      .eq('user_id', userId)  // milik pengguna ini
      .eq('status', 'ready')  // berstatus ready
      .contains('details', { approval_request_id: approvalId, channel: 'extension' })  // untuk persetujuan ini dan saluran ekstensi
      .order('created_at', { ascending: false })  // terbaru lebih dulu
      .limit(5)  // paling banyak 5 baris
    // Cari log `ready` terbaru yang BUKAN baris berhenti sebelumnya (`reason !== AUTO_SUBMIT_STOPPED_REASON`), karena baris berhenti tidak memuat bukti. `?.` = aman bila `r` null.
    const source = (Array.isArray(prev) ? prev : []).find((r: any) => r?.details && r.details.reason !== AUTO_SUBMIT_STOPPED_REASON)
    if (source) {  // ada bukti yang bisa disalin
      // Salin tiap kunci bukti bila ada di `source.details`. `!== undefined` (bukan sekadar truthy) supaya nilai `0`, `false`, atau `[]` ikut tersalin.
      for (const key of CARRIED_READY_KEYS) if (source.details[key] !== undefined) carried[key] = source.details[key]
      // Pertanyaan wajib hanya ikut dibawa untuk kode `needs_input` atau `run_state_cleared`, supaya UI tetap menampilkan pertanyaan yang belum dijawab.
      if (CARRY_QUESTIONS_CODES.has(code) && source.details.questions !== undefined) carried.questions = source.details.questions
    }  // tutup cabang salin
  } catch {  // galat baca bukti lama
    // Bukti lama hanya pelengkap: gagal dibaca tidak menggagalkan pencatatan alasan.
  }

  // Padanan SQL: `INSERT INTO application_logs (user_id, job_id, job_title, company, action, platform, status, details) VALUES (...)`.
  // Sintaks `...carried` = spread: menyalin semua pasangan kunci-nilai bukti ke dalam objek `details`. `...(gate ? { auto_submit_gate: gate } : {})` = menyisipkan
  // kunci HANYA bila kondisinya benar (spread dari objek kosong tidak menambah apa-apa); pola yang sama dipakai untuk `application_id` dan `queue_job_id`.
  // `job?.title ?? approvalRow.job_title ?? null` = pakai judul dari tabel jobs, kalau tidak ada pakai salinan di persetujuan, kalau tidak ada `null`.
  const { error: logErr } = await db.from('application_logs').insert({
    user_id: userId,  // pemilik log
    job_id: String(approvalRow.job_id),  // lowongan
    job_title: job?.title ?? approvalRow.job_title ?? null,  // judul dari tabel jobs, cadangan dari persetujuan
    company: job?.company ?? approvalRow.company ?? null,  // perusahaan dari tabel jobs, cadangan dari persetujuan
    action: 'apply',  // aksi: apply
    platform: String(job?.platform_source ?? 'web'),  // sumber portal, bawaan web
    status: 'ready',  // status: ready (belum terkirim)
    details: {  // rincian JSON
      ...carried,  // bukti yang disalin dari log sebelumnya
      channel: 'extension',  // saluran: ekstensi
      reason: AUTO_SUBMIT_STOPPED_REASON,  // penanda berhenti kirim otomatis
      auto_submit_code: code,  // kode alasan
      auto_submit_message: message,  // pesan alasan
      ...(gate ? { auto_submit_gate: gate } : {}),  // gerbang penolak bila ada
      approval_request_id: approvalId,  // id persetujuan
      ...(approvalRow.application_id ? { application_id: String(approvalRow.application_id) } : {}),  // id kartu lamaran bila ada
      ...(queueJobId ? { queue_job_id: queueJobId } : {}),  // id antrean bila ada
      application_status: 'unchanged',  // status kartu tidak berubah
      submit_clicked: false,  // tombol kirim tidak ditekan
    },
  })
  if (logErr) throw new ExtensionRunnerError(500, 'log_insert_failed', `Gagal mencatat alasan kirim otomatis: ${logErr.message}`)  // gagal menulis log: lempar 500
  return { ok: true, recorded: true }  // berhasil dicatat
}

/**
 * Nama tabel Postgres pencabutan token ekstensi (`user_extension_revocations`): satu baris per pengguna berisi `min_token_version`. Token ekstensi yang
 * membawa versi lebih kecil dari angka ini ditolak (lihat api/routes/extension.ts, `requireExtensionUser`, dan api/routes/extension-agent.ts).
 */
export const EXTENSION_REVOCATION_TABLE = 'user_extension_revocations'

/**
 * isMissingTable: true bila galat Supabase menandakan tabelnya belum ada. `42P01` = kode galat Postgres "undefined_table"; `PGRST205` = kode PostgREST
 * "tabel tidak ada di schema cache". Dipakai agar aplikasi tetap hidup saat migrasi belum dijalankan. `err?.code` = aman bila `err` null.
 */
const isMissingTable = (err: { code?: string } | null | undefined): boolean =>  // galat tabel tidak ada
  err?.code === '42P01' || err?.code === 'PGRST205'  // 42P01 (Postgres) atau PGRST205 (PostgREST)

// Bendera tingkat modul agar peringatan "tabel belum dimigrasi" hanya dicetak sekali per proses (bukan di setiap permintaan). Reset saat proses restart.
let warnedMissingRevocationTable = false

/**
 * getUserMinTokenVersion: membaca `min_token_version` milik pengguna.
 *
 * Dipakai: api/routes/extension.ts (`requireExtensionUser` pada setiap permintaan ekstensi, dan rute `POST /token` untuk menyematkan versi ke token baru) dan
 * api/routes/extension-agent.ts (pemeriksaan token agen).
 * Parameter: `db` klien Supabase, `userId`. Nilai kembali: bilangan bulat >= 1.
 * Padanan SQL: `SELECT min_token_version FROM user_extension_revocations WHERE user_id = ? LIMIT 1`.
 *
 * Langkah kerja dan kasus tepi:
 * 1. Bila baris belum ada atau nilai tidak valid, hasilnya 1 (`Number.isInteger(ver) && ver >= 1 ? ver : 1`).
 * 2. Bila tabel belum dimigrasi: kembalikan 1 dan cetak peringatan sekali (rollout mulus, token lama tetap jalan).
 * 3. Galat lain (jaringan, izin): lempar `ExtensionRunnerError` 503 `revocation_check_failed`. Sengaja gagal-tertutup: lebih baik menolak
 *    permintaan daripada menerima token yang mungkin sudah dicabut.
 * Efek samping: hanya membaca (dan mencetak satu peringatan).
 * Kalau diubah: bila galat dibuat mengembalikan 1, token yang sudah dicabut bisa dipakai lagi saat database bermasalah.
 */
/** Baca versi token minimum pengguna (bawaan 1 bila tabel belum dimigrasi agar rollout tetap mulus). */
export async function getUserMinTokenVersion(db: GuardDb, userId: string): Promise<number> {
  try {  // coba baca versi minimum
    const { data, error } = await db  // baca versi token minimum pengguna
      .from(EXTENSION_REVOCATION_TABLE)  // tabel pencabutan token
      .select('min_token_version')  // hanya kolom versi minimum
      .eq('user_id', userId)  // milik pengguna ini
      .maybeSingle()  // satu baris atau tidak ada
    if (error) {  // ada galat dari database
      if (isMissingTable(error)) {  // tabel belum dimigrasi
        if (!warnedMissingRevocationTable) {  // peringatan baru dicetak sekali per proses
          warnedMissingRevocationTable = true  // tandai sudah diperingatkan
          console.warn('[extension-token] tabel user_extension_revocations belum dimigrasi; memakai versi minimum 1')  // cetak peringatan ke log server
        }
        return 1  // pakai versi minimum 1
      }
      throw new ExtensionRunnerError(503, 'revocation_check_failed', 'Gagal memeriksa status pencabutan token ekstensi')  // galat lain: gagal periksa, tolak 503
    }
    const ver = Number(data?.min_token_version ?? 1)  // baris tak ada: bawaan 1
    return Number.isInteger(ver) && ver >= 1 ? ver : 1  // hanya bilangan bulat >= 1 yang dipakai, selain itu 1
  } catch (err) {  // galat tak terduga
    if (err instanceof ExtensionRunnerError) throw err  // galat bawaan kita dilempar ulang
    throw new ExtensionRunnerError(503, 'revocation_check_failed', 'Gagal memeriksa status pencabutan token ekstensi')  // galat lain: gagal periksa, tolak 503
  }
}

/**
 * revokeAllExtensionTokens: mencabut SEMUA token ekstensi lama pengguna dengan menaikkan `min_token_version` satu angka.
 * Dipakai tombol "Putuskan semua perangkat" lewat api/routes/extension.ts, rute `POST /revoke-all` (wajib JWT utama, bukan token ekstensi).
 *
 * Cara kerjanya: token ekstensi membawa angka versi (`ver`) saat dibuat. Setiap permintaan, versi itu dibandingkan dengan `min_token_version`.
 * Menaikkan angkanya membuat semua token lama otomatis ditolak tanpa perlu mendaftar satu per satu (mirip mengganti `remember_token`/mencabut semua token Sanctum di Laravel).
 *
 * Parameter: `db`, `userId`, `now` (untuk kolom `updated_at`). Nilai kembali: `{ revoked: true, minTokenVersion }` dengan angka baru.
 *
 * Langkah kerja:
 * 1. Baca versi sekarang (fungsi anonim yang langsung dipanggil, `(async () => {...})()`); baris belum ada atau tidak valid dianggap 1.
 * 2. Hitung `nextVersion = current + 1`.
 * 3. Tulis: bila klien punya `upsert` pakai itu (INSERT ... ON CONFLICT (user_id) DO UPDATE); bila tidak (klien tiruan di tes), cek dulu lalu `update` atau `insert`.
 * 4. Cek galat tulis dan lempar `ExtensionRunnerError`.
 *
 * Kasus tepi: tabel belum dimigrasi = 503 `revocation_unavailable`; gagal baca = 500 `revocation_lookup_failed`; gagal tulis = 500 `revocation_update_failed`.
 * Efek samping: MENULIS tabel `user_extension_revocations`. Catatan: dua permintaan serentak bisa menghitung `current` yang sama (baca lalu tulis, bukan satu operasi atomik);
 * akibatnya hanya naik satu kali, yang tetap mencabut token lama.
 * Kalau diubah: bila angka tidak dinaikkan, tombol "Putuskan semua perangkat" tidak lagi mencabut apa pun.
 */
/** Cabut seluruh token ekstensi lama milik pengguna dengan menaikkan `min_token_version` (+1). */
export async function revokeAllExtensionTokens(
  db: GuardDb,  // klien Supabase
  userId: string,  // pemilik token
  now: Date = new Date()  // jam acuan
): Promise<{ revoked: true; minTokenVersion: number }> {
  // Fungsi anonim `async () => {...}` yang langsung dipanggil (IIFE) supaya logika baca-dan-normalisasi bisa dipakai sebagai satu nilai `const`.
  const current = await (async () => {
    const { data, error } = await db  // baca versi minimum saat ini
      .from(EXTENSION_REVOCATION_TABLE)  // tabel pencabutan token
      .select('min_token_version')  // hanya kolom versi minimum
      .eq('user_id', userId)  // milik pengguna ini
      .maybeSingle()  // satu baris atau tidak ada
    if (error) {  // ada galat dari database
      if (isMissingTable(error)) {  // tabel belum dimigrasi
        throw new ExtensionRunnerError(503, 'revocation_unavailable', 'Tabel pencabutan token belum dimigrasi di database')  // tolak 503: tabel belum ada
      }
      throw new ExtensionRunnerError(500, 'revocation_lookup_failed', 'Gagal membaca versi token pengguna')  // galat lain: tolak 500
    }
    const v = Number(data?.min_token_version ?? 1)  // baris tak ada: bawaan 1
    return Number.isInteger(v) && v >= 1 ? v : 1  // hanya bilangan bulat >= 1 yang dipakai, selain itu 1
  })()

  const nextVersion = current + 1  // versi baru = versi lama + 1
  const tableApi = db.from(EXTENSION_REVOCATION_TABLE)  // pegangan tabel pencabutan
  // `typeof tableApi.upsert === 'function'`: jalur utama memakai `upsert` (satu pernyataan SQL `INSERT ... ON CONFLICT (user_id) DO UPDATE`).
  // Jalur cadangan (cabang `: await (async () => {...})()`) kemungkinan dibutuhkan untuk klien tiruan di tes yang belum punya `upsert` (dugaan); klien Supabase asli punya `upsert`.
  const writeRes =
    typeof tableApi.upsert === 'function'  // jalur utama: upsert
      ? await tableApi.upsert({ user_id: userId, min_token_version: nextVersion, updated_at: now.toISOString() }, { onConflict: 'user_id' })  // simpan versi baru; bila baris pengguna sudah ada, perbarui
      : await (async () => {  // jalur cadangan: baca dulu, lalu perbarui atau sisipkan
          const { data: existing } = await db.from(EXTENSION_REVOCATION_TABLE).select('user_id').eq('user_id', userId).maybeSingle()  // apakah baris pengguna sudah ada
          return existing  // ada: perbarui
            ? db.from(EXTENSION_REVOCATION_TABLE).update({ min_token_version: nextVersion, updated_at: now.toISOString() }).eq('user_id', userId)  // naikkan versi dan catat waktu
            : db.from(EXTENSION_REVOCATION_TABLE).insert({ user_id: userId, min_token_version: nextVersion, updated_at: now.toISOString() })  // belum ada: sisipkan baris baru
        })()

  if (writeRes?.error) {  // ada galat saat menulis
    if (isMissingTable(writeRes.error)) {  // tabel belum dimigrasi
      throw new ExtensionRunnerError(503, 'revocation_unavailable', 'Tabel pencabutan token belum dimigrasi di database')  // tolak 503: tabel belum ada
    }
    throw new ExtensionRunnerError(500, 'revocation_update_failed', 'Gagal memperbarui versi pencabutan token')  // galat lain: tolak 500
  }

  return { revoked: true, minTokenVersion: nextVersion }  // token lama dicabut; versi minimum baru dikembalikan
}
