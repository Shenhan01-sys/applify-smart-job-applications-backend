/*
 * =====================================================================================================
 * services/queue-guard.ts  |  PENJAGA ISI ANTREAN (automation_queue) DARI KLIEN
 * =====================================================================================================
 *
 * PERAN FILE
 *   Siapa pun yang memanggil API antrean mengendalikan isi payload-nya, jadi isian `approved: true` dari klien TIDAK BOLEH dipercaya
 *   sebagai persetujuan. File ini memastikan tugas yang bisa mengirim lamaran (job_type 'apply' dengan persetujuan, atau 'email_apply')
 *   hanya mendapat `approved: true` dari SERVER, dan hanya sesudah membaca baris `approval_requests` milik pengguna yang statusnya
 *   'approved' dan belum kedaluwarsa. File ini juga memvalidasi alamat email tujuan (cegah header injection) dan mendefinisikan kelas-kelas
 *   galat bisnis beserta kode HTTP-nya. Ini inti human-in-the-loop: lamaran tidak pernah masuk antrean tanpa persetujuan sah.
 *
 * POSISI DI ALUR APPLIFY
 *   Dipanggil oleh services/queue.service.ts (guardQueuePayload dan requireApprovedRow di setiap addXxxJob) dan banyak service lain
 *   (rerun-guard, extension-queue, extension-runner, dst.). Rute yang memakainya: api/routes/queue.ts (POST /api/queue/apply) dan
 *   api/routes/automation.ts (POST /api/automation/queue) lewat clientErrorReply; api/routes/approval.ts (POST /api/approvals/:id/approve
 *   dan lainnya) lewat ApprovalChannelConflictError dan PlatformLimitReachedError; api/routes/notifications.ts memakai tipe GuardDb.
 *   Worker mengulang pemeriksaan sendiri sebelum mengirim (worker/src/lib/approval.ts); guard ini menjaga agar payload palsu tidak
 *   masuk antrean sejak awal. Tes: tests/queue-guard.test.ts, tests/queue-user-job.test.ts.
 *
 * ANALOGI LARAVEL
 *   Mirip FormRequest + Policy untuk aksi "dispatch job": rules() memvalidasi payload, authorize() memeriksa persetujuan. Kelas galatnya
 *   mirip exception khusus dengan render() yang menetapkan status HTTP.
 *
 * DAFTAR ISI
 *   GuardDb                          tipe klien database minimal
 *   ApprovalRequiredError (403), ApprovalChannelConflictError (409), MissingCvUnconfirmedError (409),
 *   JobNotAccessibleError (404), PlatformLimitReachedError (429), InvalidPayloadError (400)   galat bisnis
 *   clientErrorReply()               galat bisnis -> balasan HTTP (atau null)
 *   ApprovedRow, requireApprovedRow()  membaca dan memeriksa persetujuan
 *   syncApprovedRowResume()          menyelaraskan CV pada persetujuan dengan CV profil terkini
 *   guardQueuePayload()              fungsi utama
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 *   T: Bagaimana mencegah klien memalsukan persetujuan?
 *   J: `approved` dari klien selalu dibuang (`delete payload.approved`). Server membaca baris approval_requests milik pengguna
 *      (filter user_id dari token), memeriksa status dan kedaluwarsa, lalu sendiri yang mengisi `approved = true`.
 *   T: Mengapa email_apply wajib punya persetujuan, sedangkan apply boleh tanpa?
 *   J: apply tanpa persetujuan hanya mengisi formulir (worker tidak pernah mengirimnya). email_apply mengirim email sungguhan,
 *      jadi persetujuan wajib (needsApproval).
 *   T: Apa gunanya JobNotAccessibleError?
 *   J: Worker membaca tabel jobs lewat service role (melewati RLS); tanpa pemeriksaan, job_id lowongan privat milik orang lain bisa diteruskan. 404 dipakai agar keberadaan baris tidak bocor.
 */
/**
 * Guard for rows that clients put into automation_queue.
 *
 * Whoever calls the queue API controls the payload, so a client-sent `approved: true` must never count as
 * consent. A job that can send an application (job_type 'apply' with an approval, or 'email_apply') only
 * gets `approved: true` from the server, and only after it has read an approval_requests row of the same
 * user with status 'approved' that has not expired. The worker repeats the check before it sends anything
 * (worker/src/lib/approval.ts); this guard keeps forged payloads out of the queue in the first place.
 * The same guard checks the shape of the recipient address of an email_apply job (header injection).
 */
// isValidApplyEmail(teks) = true hanya bila tepat SATU alamat email polos (tanpa CR/LF, kontrol, daftar, nama tampilan, maks 254 karakter).
import { isValidApplyEmail } from './email-address.js'
// currentResumeUrlForApproval = mencari URL CV profil terkini untuk persetujuan (CV bisa berganti sesudah draf dibuat).
import { currentResumeUrlForApproval } from './resume-file.service.js'
// Penjaga lowongan privat (private-job-access.ts): selectJobWithVisibility mengambil baris jobs beserta kolom visibilitas; isJobAccessibleToUser memeriksa pemilik.
import { isJobAccessibleToUser, selectJobWithVisibility } from './private-job-access.js'

// Antarmuka klien database yang diminta guard: cukup method `from(tabel)` yang mengembalikan query builder. Dengan antarmuka sekecil ini, tes dapat memberi
// tiruan (fake) tanpa Supabase asli (analog Laravel: mengganti Eloquent dengan repository tiruan).
/** Minimal shape of the Supabase client used here (a fake is passed in tests). */
export interface GuardDb {
  from(table: string): any
}

// ---- Kelas galat bisnis. Pola yang sama dipakai semuanya: `extends Error` + properti `readonly statusCode` / `readonly code` (field kelas TypeScript
// yang tidak bisa diubah) + `this.name` agar log menampilkan nama kelas. clientErrorReply() memetakan instance-nya menjadi balasan HTTP:
//   ApprovalRequiredError 403 approval_required        persetujuan palsu, tidak ada, belum 'approved', atau kedaluwarsa
//   ApprovalChannelConflictError 409 channel_conflict  persetujuan sudah aktif di antrean lain atau di kanal berbeda
//   MissingCvUnconfirmedError 409 missing_cv_unconfirmed  email_apply tanpa CV dan belum dikonfirmasi pengguna
//   JobNotAccessibleError 404 job_not_found            lowongan privat milik orang lain
//   PlatformLimitReachedError 429 platform_limit_reached  batas lamaran per jam per platform tercapai
//   InvalidPayloadError 400 invalid_payload            payload tidak diterima antrean (kode bisa diganti lewat argumen)
export class ApprovalRequiredError extends Error {
  readonly statusCode = 403  // kode status HTTP yang dipetakan clientErrorReply
  readonly code = 'approval_required'  // kode galat tetap untuk klien
  // Konstruktor: hanya pesan galat.
  constructor(message: string) {
    super(message)  // teruskan pesan ke class Error bawaan
    this.name = 'ApprovalRequiredError'  // nama galat = nama class (tampil di log)
  }
}

/** Konflik kanal atau eksklusi mutual: persetujuan sedang aktif di antrean lain atau sudah diklaim. */
export class ApprovalChannelConflictError extends Error {
  readonly statusCode = 409  // kode status HTTP
  readonly code = 'channel_conflict'  // kode galat tetap untuk klien
  // Konstruktor: hanya pesan galat.
  constructor(message: string) {
    super(message)  // teruskan pesan ke class Error bawaan
    this.name = 'ApprovalChannelConflictError'  // nama galat = nama class
  }
}

/** GAP-10: pengiriman email tanpa CV harus dikonfirmasi eksplisit (`allow_without_cv: true`). */
export class MissingCvUnconfirmedError extends Error {
  readonly statusCode = 409  // kode status HTTP
  readonly code = 'missing_cv_unconfirmed'  // kode galat tetap untuk klien
  // Konstruktor: pesan bawaan (bahasa Indonesia) dipakai bila pemanggil tidak memberi pesan.
  constructor(message = 'CV belum tersedia pada persetujuan ini dan pengiriman tanpa CV belum dikonfirmasi.') {
    super(message)  // teruskan pesan ke class Error bawaan
    this.name = 'MissingCvUnconfirmedError'  // nama galat = nama class
  }
}

/**
 * Lowongan privat milik pengguna lain dirujuk lewat `job_id` (HTTP 404, tidak membocorkan keberadaan baris).
 * Dipakai untuk job `apply` tanpa persetujuan: worker membaca `jobs` lewat service role dan melewati RLS.
 */
export class JobNotAccessibleError extends Error {
  readonly statusCode = 404  // kode status HTTP
  readonly code = 'job_not_found'  // kode galat tetap untuk klien
  // Konstruktor tanpa parameter: pesan tetap.
  constructor() {
    super('Job not found')  // pesan tetap
    this.name = 'JobNotAccessibleError'  // nama galat = nama class
  }
}

/** Batas per jam untuk satu platform sudah tercapai (HTTP 429): lamaran tidak dimasukkan ke antrean. */
export class PlatformLimitReachedError extends Error {
  readonly statusCode = 429  // kode status HTTP
  readonly code = 'platform_limit_reached'  // kode galat tetap untuk klien
  readonly platform: string  // nama platform yang kena batas
  readonly resetAt: Date | null  // waktu batas direset (null bila tidak diketahui)
  // Konstruktor: nama platform wajib, waktu reset opsional.
  constructor(platform: string, resetAt: Date | null = null) {
    super(`Batas lamaran ke ${platform} sudah tercapai untuk saat ini. Coba lagi nanti atau lamar ke platform lain.`)  // pesan untuk pengguna
    this.name = 'PlatformLimitReachedError'  // nama galat = nama class
    this.platform = platform  // simpan nama platform
    this.resetAt = resetAt  // simpan waktu reset
  }
}

/** The client sent a payload the queue will not accept (HTTP 400), as opposed to a missing consent (403). */
export class InvalidPayloadError extends Error {
  readonly statusCode = 400  // kode status HTTP
  readonly code: string  // kode galat; bawaan 'invalid_payload', bisa diganti per kasus
  // Konstruktor: pesan wajib, kode opsional.
  constructor(message: string, code = 'invalid_payload') {
    super(message)  // teruskan pesan ke class Error bawaan
    this.name = 'InvalidPayloadError'  // nama galat = nama class
    this.code = code  // simpan kode galat
  }
}

/**
 * HTTP reply for an error the client caused (forged or stale approval: 403, channel conflict: 409,
 * malformed payload: 400), or null for anything else (the caller then answers 500).
 */
export function clientErrorReply(error: unknown): { statusCode: number; body: { error: string; code: string } } | null {
  // Cek apakah galat termasuk salah satu kelas galat bisnis di bawah.
  if (
    // `instanceof` memeriksa apakah galat berasal dari salah satu kelas di atas. Bila ya, bentuk balasan: statusCode dari kelasnya dan body { error: pesan, code }.
    // Galat selain itu (mis. galat database) tidak dikenali -> null, dan pemanggil menjawab 500 (jangan membocorkan pesan internal ke klien).
    error instanceof ApprovalRequiredError ||
    error instanceof ApprovalChannelConflictError ||  // bentrok kanal (409)
    error instanceof MissingCvUnconfirmedError ||  // email tanpa CV yang belum dikonfirmasi (409)
    error instanceof InvalidPayloadError ||  // payload ditolak antrean (400)
    error instanceof JobNotAccessibleError ||  // lowongan privat milik orang lain (404)
    error instanceof PlatformLimitReachedError  // batas lamaran per jam tercapai (429)
  ) {
    // Bentuk balasan: kode HTTP dari galat; isi memuat pesan dan kode galat.
    return { statusCode: error.statusCode, body: { error: error.message, code: error.code } }
  }
  // Bukan galat bisnis (misalnya galat database): null, pemanggil menjawab 500.
  return null
}

// Bagian baris approval_requests yang dibutuhkan guard: id, user_id, job_id, application_id, status, expires_at, apply_channel (kanal: worker/extension), resume_url (CV).
export interface ApprovedRow {
  id: string  // id persetujuan
  user_id: string  // pemilik
  job_id: string | null  // id lowongan
  application_id: string | null  // id kartu lamaran
  status: string  // status persetujuan
  expires_at: string  // batas waktu persetujuan (ISO)
  apply_channel?: string | null  // kanal lamaran (opsional)
  resume_url?: string | null  // URL CV (opsional)
}

/** Load an approval row and make sure it is a usable consent. Throws ApprovalRequiredError otherwise. */
export async function requireApprovedRow(
  db: GuardDb,  // klien database minimal
  userId: string,  // pemilik
  approvalId: unknown,  // id persetujuan dari klien (tidak dipercaya, tipe unknown)
  now: Date = new Date()  // waktu patokan (bisa disuntikkan tes)
): Promise<ApprovedRow> {
  // Langkah kerja requireApprovedRow:
  //   1. approvalId harus string tidak kosong, kalau tidak ApprovalRequiredError.
  //   2. Query (padanan SQL): SELECT id, user_id, job_id, application_id, status, expires_at, apply_channel, resume_url FROM approval_requests
  //      WHERE id = :approvalId AND user_id = :userId LIMIT 1. Filter user_id memastikan pengguna hanya bisa memakai persetujuan miliknya.
  //   3. Bila kolom baru belum ada di database lama (kode galat 42703 = undefined_column, PGRST204, atau pesan menyebut kolom itu), query diulang
  //      dengan kolom lebih sedikit (dua tingkat cadangan: tanpa apply_channel, lalu tanpa resume_url).
  //   4. Galat lain -> Error biasa (jadi 500). Baris tidak ada -> ApprovalRequiredError('not found'); status bukan 'approved' -> galat; kedaluwarsa
  //      (expires_at kosong, tidak terbaca, atau <= sekarang) -> galat. Hanya sesudah semua lolos CV diselaraskan dan baris dikembalikan.
  // Kalau diubah: bila cek `expires <= now` dihapus, persetujuan basi bisa dipakai kembali untuk mengirim lamaran.
  if (typeof approvalId !== 'string' || !approvalId) {
    // Id kosong atau bukan teks: tolak.
    throw new ApprovalRequiredError('approval_request_id is required')
  }
  // Kueri utama: baris persetujuan milik pengguna, dengan kolom lengkap.
  let res = await db
    .from('approval_requests')  // tabel approval_requests
    .select('id, user_id, job_id, application_id, status, expires_at, apply_channel, resume_url')  // kolom lengkap yang dibutuhkan
    .eq('id', approvalId)  // WHERE id = :id
    .eq('user_id', userId)  // AND user_id = :user (persetujuan milik orang lain tidak terbaca)
    .maybeSingle()  // nol atau satu baris
  // Kolom baru belum ada di database lama (kode 42703 = undefined_column, atau PGRST204, atau pesan menyebut apply_channel atau resume_url): ulangi dengan kolom lebih sedikit (cadangan pertama tanpa apply_channel).
  if (res.error && (res.error.code === '42703' || res.error.code === 'PGRST204' || /apply_channel|resume_url/i.test(String(res.error.message ?? '')))) {
    // Pertahankan resume_url pada kueri cadangan pertama bila hanya kolom apply_channel yang hilang di skema lama.
    res = await db
      .from('approval_requests')  // tabel approval_requests
      .select('id, user_id, job_id, application_id, status, expires_at, resume_url')  // tanpa apply_channel
      .eq('id', approvalId)  // WHERE id = :id
      .eq('user_id', userId)  // AND user_id = :user
      .maybeSingle()  // nol atau satu baris
    // Cadangan kedua: resume_url juga belum ada.
    if (res.error && (res.error.code === '42703' || res.error.code === 'PGRST204' || /resume_url/i.test(String(res.error.message ?? '')))) {
      // Ulangi tanpa kolom resume_url.
      res = await db
        .from('approval_requests')  // tabel approval_requests
        .select('id, user_id, job_id, application_id, status, expires_at')  // kolom paling dasar
        .eq('id', approvalId)  // WHERE id = :id
        .eq('user_id', userId)  // AND user_id = :user
        .maybeSingle()  // nol atau satu baris
    }
  }
  // Ambil hasil akhir (dari kueri utama atau cadangan).
  const { data: row, error } = res
  // Galat database: lempar Error biasa (rute menjawab 500).
  if (error) throw new Error(`approval lookup failed: ${error.message}`)
  // Tidak ada baris (id salah atau milik orang lain): tolak.
  if (!row) throw new ApprovalRequiredError('approval request not found')
  // Status bukan 'approved': tolak.
  if (row.status !== 'approved') {
    // Pesan menyebut status sebenarnya.
    throw new ApprovalRequiredError(`approval request is ${row.status}, not approved`)
  }
  // Batas waktu dibaca ke milidetik; NaN bila kosong atau tidak terbaca.
  const expires = row.expires_at ? new Date(row.expires_at).getTime() : NaN
  // Tidak terbaca atau sudah lewat: kedaluwarsa.
  if (!Number.isFinite(expires) || expires <= now.getTime()) {
    // Tolak: persetujuan kedaluwarsa.
    throw new ApprovalRequiredError('approval request has expired')
  }
  // Selaraskan URL CV persetujuan dengan CV profil terkini (bila berubah).
  await syncApprovedRowResume(db, userId, row as ApprovedRow)
  // Kembalikan baris persetujuan yang sudah diperiksa.
  return row as ApprovedRow
}

/**
 * Menyelaraskan CV pada persetujuan dengan CV profil saat ini sebelum pekerjaan masuk antrean (BS-U4-01): pengguna bisa
 * mengganti atau menghapus CV sesudah draf diajukan, dan URL lama pada baris persetujuan mati bersama objek lamanya.
 * Mengubah `row.resume_url` dan menyimpannya; gagal menyelaraskan tidak menggagalkan antrean (nilai lama dipakai).
 * Klien database tanpa `storage` (fake tes) dilewati.
 */
async function syncApprovedRowResume(db: GuardDb, userId: string, row: ApprovedRow): Promise<void> {
  // `(db as any).storage` = klien Supabase asli punya properti storage (penyimpanan berkas); tiruan di tes tidak punya, jadi dilewati.
  // Langkah: cari URL CV terkini; tidak berubah -> selesai; berubah -> UPDATE approval_requests SET resume_url = :url WHERE id AND user_id AND status='approved'.
  // Galat apa pun hanya dicatat (console.warn) dan nilai lama dipakai, supaya urusan CV tidak menggagalkan antrean.
  if (!(db as any).storage) return
  // try: urusan CV tidak boleh menggagalkan lamaran, galat hanya dicatat.
  try {
    // Cari URL CV terkini untuk persetujuan ini.
    const next = await currentResumeUrlForApproval(db as any, userId, row.resume_url)
    // Tidak berubah: selesai.
    if (!next.changed) return
    // UPDATE approval_requests SET resume_url = :url WHERE id AND user_id AND status = 'approved'.
    const { error } = await db
      .from('approval_requests')  // tabel approval_requests
      .update({ resume_url: next.url })  // nilai CV yang baru
      .eq('id', row.id)  // WHERE id = :id
      .eq('user_id', userId)  // AND user_id = :user
      .eq('status', 'approved')  // AND status = 'approved' (hanya persetujuan yang masih berlaku)
    // Gagal menyimpan: catat peringatan dan tetap pakai nilai lama.
    if (error) {
      // Peringatan hanya memuat pesan galat.
      console.warn('[queue-guard] gagal menyimpan CV terbaru pada persetujuan:', String(error.message ?? error))
      // Keluar tanpa mengubah baris.
      return
    }
    // Berhasil: perbarui juga objek baris di memori supaya pemanggil melihat URL baru.
    row.resume_url = next.url
  } catch (e) {  // galat tak terduga: catat peringatan lalu lanjut dengan nilai lama
    // Peringatan hanya memuat pesan galat.
    console.warn('[queue-guard] gagal menyelaraskan CV persetujuan:', (e as Error)?.message)
  }
}

/**
 * Return the payload that may be stored for `jobType`, built from untrusted client input.
 * - `approved` from the client is always discarded.
 * - 'apply' with approval_request_id: verified; payload.job_id must match the approval (or is filled in);
 *   the server then sets approved: true.
 * - 'apply' without approval_request_id: allowed as a fill-only run (the worker never submits it).
 * - 'email_apply': approval_request_id is mandatory and verified, and apply_email must be exactly one plain
 *   address (isValidApplyEmail: no CR/LF or other control characters, no list, no display name; at most 254
 *   characters), else InvalidPayloadError (400). The value is stored as sent; it is never trimmed or repaired.
 * - any other type: approval keys are dropped.
 */
export async function guardQueuePayload(
  db: GuardDb,  // klien database minimal
  userId: string,  // pemilik antrean
  jobType: string,  // jenis tugas (apply, email_apply, dan lain-lain)
  clientPayload: unknown,  // payload mentah dari klien (tidak dipercaya)
  now: Date = new Date()  // waktu patokan (bisa disuntikkan tes)
): Promise<Record<string, any>> {
  // Langkah kerja guardQueuePayload:
  //   1. Salin payload klien (bila berupa objek biasa, bukan array) dengan spread `{ ...obj }`; selain itu objek kosong. Buang `approved` dari klien.
  //   2. needsApproval = job_type 'email_apply'; mayCarryApproval = 'apply' atau 'email_apply'. Jenis lain: buang approval_request_id, kembalikan.
  //   3. 'apply' tanpa approval_request_id (jalur isi-saja, tidak pernah mengirim): bila ada job_id, pastikan lowongan tidak privat milik orang lain
  //      (JobNotAccessibleError), lalu kembalikan payload.
  //   4. Selain itu: requireApprovedRow memverifikasi persetujuan. job_id klien harus sama dengan job_id persetujuan. email_apply wajib punya
  //      apply_email valid dan punya CV (atau klien menyatakan allow_without_cv === true). Lalu server mengisi job_id, application_id, dan approved = true.
  // Kalau diubah: menghapus `delete payload.approved` membuat klien bisa menyisipkan approved:true dan melompati persetujuan.
  // Salin payload klien bila berupa objek biasa (bukan larik); selain itu objek kosong.
  const payload: Record<string, any> =
    clientPayload && typeof clientPayload === 'object' && !Array.isArray(clientPayload)
      ? { ...(clientPayload as Record<string, any>) }
      : {}
  // Buang `approved` dari klien: tanda ini hanya boleh dipasang server di akhir fungsi.
  delete payload.approved

  // Hanya email_apply yang wajib punya persetujuan.
  const needsApproval = jobType === 'email_apply'
  // Jenis yang boleh membawa persetujuan: apply atau email_apply.
  const mayCarryApproval = jobType === 'apply' || needsApproval

  // Jenis lain tidak boleh membawa id persetujuan.
  if (!mayCarryApproval) {
    // Buang id persetujuan dari payload.
    delete payload.approval_request_id
    // Kembalikan payload apa adanya.
    return payload
  }

  // `== null` (longgar) benar untuk null dan undefined. Jalur ini = tugas isi-formulir tanpa persetujuan.
  if (payload.approval_request_id == null && !needsApproval) {
    // Buang kunci id persetujuan yang kosong.
    delete payload.approval_request_id
    // Jalur isi-saja tanpa persetujuan: `job_id` dari klien tidak boleh menunjuk lowongan privat milik orang lain,
    // karena worker membacanya lewat service role. Lowongan yang tidak ada dibiarkan lewat (tidak ada yang bocor).
    if (jobType === 'apply' && typeof payload.job_id === 'string' && payload.job_id.trim()) {
      // Cari lowongan beserta aturan visibilitas (publik atau privat).
      const { data: jobRow, error: jobErr } = await selectJobWithVisibility(db, payload.job_id.trim(), 'id')
      // Galat database: lempar.
      if (jobErr) throw new Error(`job lookup failed: ${String(jobErr.message ?? jobErr).slice(0, 200)}`)
      // Lowongan privat milik orang lain: tolak (JobNotAccessibleError, 404).
      if (jobRow && !isJobAccessibleToUser(jobRow, userId)) throw new JobNotAccessibleError()
    }
    // Kembalikan payload jalur isi-saja.
    return payload
  }

  // Dari sini payload membawa persetujuan: baris persetujuan diverifikasi (milik pengguna, 'approved', belum kedaluwarsa).
  const row = await requireApprovedRow(db, userId, payload.approval_request_id, now)
  // job_id dari klien harus sama dengan job_id persetujuan.
  if (payload.job_id && row.job_id && payload.job_id !== row.job_id) {
    // Berbeda: tolak.
    throw new ApprovalRequiredError('approval request belongs to a different job')
  }
  // The worker writes this string into the To: header, so a malformed value is refused before it is queued.
  if (needsApproval && !isValidApplyEmail(payload.apply_email)) {
    // Alamat email tujuan tidak valid: tolak dengan kode invalid_apply_email (400).
    throw new InvalidPayloadError(
      'apply_email must be exactly one plain email address (max 254 characters; no spaces, line breaks, ' +
        'commas, semicolons, angle brackets or display name)',
      'invalid_apply_email'
    )
  }
  // GAP-10: tolak cepat email_apply tanpa CV kecuali klien menyertakan allow_without_cv === true secara eksplisit.
  if (needsApproval) {
    // Ada CV bila resume_url berupa teks yang tidak kosong.
    const hasCv = typeof row.resume_url === 'string' && row.resume_url.trim().length > 0
    // Klien menyatakan boleh mengirim tanpa CV (harus tepat true).
    const allowWithoutCv = payload.allow_without_cv === true
    // Bersihkan kunci allow_without_cv bila bukan true.
    if (!allowWithoutCv) delete payload.allow_without_cv
    // Tanpa CV dan belum dikonfirmasi: tolak.
    if (!hasCv && !allowWithoutCv) {
      // MissingCvUnconfirmedError (409).
      throw new MissingCvUnconfirmedError()
    }
  }
  // Pakai job_id dari persetujuan, bukan dari klien.
  if (row.job_id) payload.job_id = row.job_id
  // Isi application_id dari persetujuan bila klien tidak menyebutnya.
  if (row.application_id && !payload.application_id) payload.application_id = row.application_id
  // Pasang approved = true: HANYA di sini, sesudah semua pemeriksaan lolos.
  payload.approved = true
  // Kembalikan payload yang sudah diverifikasi.
  return payload
}
