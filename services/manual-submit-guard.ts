/*
 * =====================================================================================================
 * services/manual-submit-guard.ts  |  JALUR RESMI UNTUK HASIL KIRIM YANG TIDAK PASTI
 * =====================================================================================================
 * (File berstatus BEKU; hanya komentar dokumentasi ini yang ditambahkan, kode tidak diubah.)
 *
 * PERAN FILE
 *   Kadang agen (worker atau ekstensi) menekan Submit tetapi tidak ada halaman konfirmasi, atau berhenti di tengah. Hasilnya tidak pasti. Agar tidak ada status buntu,
 *   pengguna memeriksa email atau portal sendiri lalu memilih satu dari tiga tindakan: "Sudah terkirim" (markApprovalSent), "Belum terkirim, ulangi" (reportNotSent),
 *   atau "Tutup" (closeApproval). Semua penulisan database terjadi DI SINI (browser tidak boleh menulis ke tabel itu karena RLS), dan semuanya difilter user_id dari token.
 *
 * POSISI DI ALUR APPLIFY
 *   Dipanggil oleh api/routes/approval.ts: POST /api/approvals/:id/mark-sent -> markApprovalSent, POST /:id/not-sent -> reportNotSent, POST /:id/close -> closeApproval.
 *   File ini memakai services/approval-shared.ts (konstanta alasan dan masa berlaku), services/application-status.service.ts (urutan status kartu lamaran), dan
 *   tipe GuardDb dari queue-guard.ts. Log hasilnya dibaca gerbang worker (worker/src/lib/approval.ts) dan services/rerun-guard.ts sebagai "persetujuan sudah dipakai".
 *   Tes penjaga: tests/approval-mark-sent.test.ts (juga tests/approval-rerun.test.ts, tests/extension-claims.test.ts).
 *
 * ANALOGI LARAVEL
 *   Mirip tiga action controller dengan satu Policy: decideMarkSent/decideResolve = Policy murni (kembalikan kode HTTP), fetchMarkSentFacts = query pengumpul fakta,
 *   markApprovalSent/reportNotSent/closeApproval = action yang menulis dalam satu alur dan membungkus galat menjadi balasan JSON.
 *
 * DAFTAR ISI
 *   FOLLOW_UP_DAYS, MANUAL_SUBMIT_REASON, MANUAL_SUBMIT_NOTE, USER_CONFIRMED_NOTE   konstanta
 *   MarkSentApproval, MarkSentFacts, MarkSentCode, MarkSentVerdict   tipe data
 *   fail(), baseVerdict(), agentSentCount()   pembantu aturan
 *   decideMarkSent(), decideResolve()          aturan murni
 *   fetchMarkSentFacts()                       pengumpul fakta (4 query)
 *   RANK, SUBMITTED_RANK, markApplicationSubmitted()   memajukan kartu ke 'submitted'
 *   priorOutcomeOf()                           keadaan sebelum konfirmasi (untuk log)
 *   markApprovalSent(), writeResolutionLog(), reportNotSent(), closeApproval()   tiga tindakan
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 *   T: Mengapa konfirmasi pengguna ditulis sebagai log 'success'?
 *   J: Gerbang worker dan penjaga rerun membaca log ini sebagai "persetujuan sudah dipakai", sehingga agen tidak mengirim ulang. Penanda details.confirmed_by = 'user'
 *      membedakannya dari konfirmasi sistem agar data penelitian tetap jujur.
 *   T: Mengapa log ditulis lebih dulu, baru kartu diperbarui?
 *   J: Log adalah penanda "persetujuan ini sudah dipakai". Bila langkah sesudahnya gagal, paling buruk kartu tertinggal (retry mengulang update), tidak pernah terjadi kirim ganda.
 *   T: Mengapa kedaluwarsa tidak diperiksa?
 *   J: Persetujuan yang habis masa berlakunya justru kasus utama (pengguna baru memeriksa email belakangan); konfirmasi tetap sah.
 */
// BEKU sejak 2026-12-02 (fitur one-approval-one-submit): sudah lolos uji. Jangan ubah kecuali tugas menyebut file ini.
// Tes penjaga: tests/approval-rerun.test.ts, tests/extension-claims.test.ts, tests/integration/approvals.test.ts. Daftar beku: project/tests-registry.json bagian "frozen"; buka sementara lewat project/frozen-unlock.txt.
/**
 * Jalur resmi untuk hasil kirim yang tidak pasti. Pengguna memeriksa email atau portal lowongan sendiri, lalu
 * memilih satu dari tiga tindakan (keputusan Hans, 26 November 2026: tidak boleh ada status buntu):
 *
 *   1. "Sudah terkirim"            POST /api/approvals/:id/mark-sent  -> markApprovalSent
 *   2. "Belum terkirim, ulangi"    POST /api/approvals/:id/not-sent   -> reportNotSent
 *   3. "Tutup"                     POST /api/approvals/:id/close      -> closeApproval
 *
 * Browser tidak menulis ke approval_requests, application_logs, atau ai_applications (RLS). Semua tulisan ada di sini,
 * lewat endpoint yang hanya menerima pemilik: setiap bacaan dan tulisan difilter user_id dari token, dan id yang bukan
 * milik pengguna dijawab 404. Tidak ada yang dikirim ke situs atau orang mana pun.
 *
 * 1. "Sudah terkirim". Tulis satu baris application_logs (action 'apply', status 'success', details.manual = true,
 *    details.confirmed_by = 'user', details.confirmed_from = keadaan sebelumnya) dan pindahkan baris ai_applications
 *    pengguna ke 'submitted' (hanya maju). Log itu dibaca gerbang worker (worker/src/lib/approval.ts verifyApproval)
 *    dan penjaga rerun sebagai "persetujuan sudah dipakai", jadi agen tidak pernah mengirim ulang. confirmed_by 'user'
 *    membedakannya dari konfirmasi sistem (halaman konfirmasi yang dikenali agen), supaya data skripsi tetap jujur.
 *    Keadaan yang boleh dikonfirmasi: belum ada log, kirim belum terkonfirmasi (submit_unverified), kode keamanan tidak
 *    masuk (ready + code_timeout), klaim macet, dan persetujuan kedaluwarsa tanpa tugas agen. Yang ditolak: agen sudah
 *    mencatat success sendiri (409 already_sent), agen atau ekstensi masih bekerja (409 agent_working), dan persetujuan
 *    yang sudah diganti persetujuan baru (409 already_resolved).
 *
 * 2. "Belum terkirim, ulangi". Buat satu persetujuan baru (pending, 24 jam) untuk lowongan yang sama dengan id turunan
 *    dari id lama (dua permintaan paralel tidak bisa membuat dua), lalu tulis log 'incomplete' dengan reason
 *    'user_not_sent'. Persetujuan lama pindah ke Riwayat sebagai "Diganti persetujuan baru". Agen baru jalan setelah
 *    pengguna menyetujui yang baru, jadi tidak ada kirim ganda yang tidak disengaja.
 *
 * 3. "Tutup". Tulis log 'incomplete' dengan reason 'user_closed'. Persetujuan pindah ke Riwayat sebagai "Ditutup".
 *    Kartu lamaran tidak diubah.
 *
 * Kedaluwarsa sengaja tidak diperiksa: persetujuan yang masa berlakunya habis justru kasus utama. Setiap aturan ada di
 * fungsi murni (decideMarkSent, decideResolve) yang dites tanpa database; fungsi alur hanya membaca fakta dan menulis.
 *
 * Tidak ada baris approval_submit_claims yang ditulis: kolom channel-nya hanya mengizinkan 'worker' dan 'extension'.
 */
// APPLICATION_STATUSES = urutan status kartu lamaran ['draft','ready','submitted','follow_up','responded','closed'] (application-status.service.ts); dipakai membuat peringkat agar status hanya maju.
import { APPLICATION_STATUSES } from './application-status.service.js'
// GuardDb = tipe klien database minimal (queue-guard.ts). `import { type X }` = impor khusus tipe.
import { type GuardDb } from './queue-guard.js'
// approval-shared.ts: APPROVAL_TTL_MS (masa berlaku persetujuan baru, 24 jam), CONFIRMED_BY_USER (penanda log atas pernyataan pengguna), EXTENSION_CLAIM_STALE_MS (umur klaim ekstensi
// sebelum dianggap macet), RESOLVED_UNSENT_REASONS (himpunan alasan penutupan/penggantian), USER_CLOSED_REASON, USER_NOT_SENT_REASON (kode alasan), freshApprovalId (id turunan deterministik).
import {
  APPROVAL_TTL_MS,
  CONFIRMED_BY_USER,
  EXTENSION_CLAIM_STALE_MS,
  RESOLVED_UNSENT_REASONS,
  USER_CLOSED_REASON,
  USER_NOT_SENT_REASON,
  freshApprovalId,
} from './approval-shared.js'

/** Days between submission and the follow-up reminder. Same number as the worker (FOLLOW_UP_DAYS) and the extension. */
// Jarak (hari) dari pengiriman ke pengingat tindak lanjut; sama dengan worker (FOLLOW_UP_DAYS) dan ekstensi. Dipakai saat mengisi follow_up_scheduled pada kartu.
export const FOLLOW_UP_DAYS = 4

// Konstanta alasan dan catatan yang ditulis ke details log saat pengguna mengonfirmasi sendiri. Dua versi catatan: dikirim sendiri vs dikonfirmasi setelah memeriksa.
export const MANUAL_SUBMIT_REASON = 'manual_submit'
export const MANUAL_SUBMIT_NOTE = 'ditandai terkirim oleh pengguna; dikirim sendiri di situs lowongan'  // teks catatan di log bila pengguna mengirim sendiri dan tidak ada percobaan agen sebelumnya
/** Dipakai bila sebelumnya ada percobaan agen yang hasilnya tidak pasti: pengguna memeriksa, bukan mengirim sendiri. */
export const USER_CONFIRMED_NOTE = 'dikonfirmasi pengguna setelah memeriksa email atau portal; bukan konfirmasi sistem'

// Bagian baris approval_requests yang dibaca (semua opsional/nullable). Dipakai juga untuk menyalin data ke persetujuan baru di reportNotSent.
export interface MarkSentApproval {
  status?: string | null  // status persetujuan; hanya 'approved' yang boleh diselesaikan
  job_id?: string | null  // id lowongan di tabel jobs
  application_id?: string | null  // id kartu lamaran (ai_applications)
  job_title?: string | null  // judul lowongan saat persetujuan dibuat
  company?: string | null  // nama perusahaan
  platform?: string | null  // asal lowongan (portal)
  cover_letter?: string | null  // surat lamaran yang disetujui
  answers?: unknown  // jawaban formulir (bentuk bebas, tidak diperiksa di sini)
  resume_url?: string | null  // alamat berkas CV
}

// "Fakta" yang dikumpulkan fetchMarkSentFacts dan dinilai aturan murni: approval (baris atau null), usedCount (log success/submit_unverified), manualCount (yang ditulis konfirmasi
// pengguna), claimCount (klaim kirim agen), activeCount (tugas aktif), serta penghitung opsional (unverifiedCount, claimInProgress, replacedCount, closedCount).
export interface MarkSentFacts {
  /** The approval row of this user, or null when there is none. */
  approval: MarkSentApproval | null
  /** application_logs rows of this approval with status success or submit_unverified. */
  usedCount: number
  /** Of those, the rows written by an earlier manual mark (details.manual === true). */
  manualCount: number
  /** approval_submit_claims rows of this approval: the agent (worker or extension) may have sent it. */
  claimCount: number
  /** automation_queue apply rows of this approval that are pending or processing. */
  activeCount: number
  /** Of usedCount, the rows with status submit_unverified (agent pressed Submit, no confirmation page). Default 0. */
  unverifiedCount?: number
  /** An extension claim younger than EXTENSION_CLAIM_STALE_MS: the extension may still be sending. Default false. */
  claimInProgress?: boolean
  /** Log 'incomplete' rows saying the user asked for a new approval (user_not_sent, abandoned_locked_claim). Default 0. */
  replacedCount?: number
  /** Log 'incomplete' rows saying the user closed this approval (user_closed). Default 0. */
  closedCount?: number
}

// Kode galat yang dikirim ke klien bersama status HTTP: 404 not_found; 409 not_approved / already_sent / agent_working / already_resolved; 422 no_job.
export type MarkSentCode = 'not_found' | 'not_approved' | 'no_job' | 'already_sent' | 'agent_working' | 'already_resolved'

// Union terbedakan lewat `ok`: { ok: true, alreadyMarked? } atau { ok: false, status, code, error }.
export type MarkSentVerdict =
  | { ok: true; alreadyMarked?: boolean }
  | { ok: false; status: 404 | 409 | 422; code: MarkSentCode; error: string }

// Pembantu pembuat verdict gagal: `fail(409, 'agent_working', 'pesan')` = `{ ok: false, status, code, error }`.
const fail = (status: 404 | 409 | 422, code: MarkSentCode, error: string): MarkSentVerdict => ({ ok: false, status, code, error })

/** Rules shared by the three resolutions: the row exists, belongs to the user, is approved, and the agent is not at work. */
// Aturan dasar tiga tindakan: baris harus ada (404), berstatus 'approved' (409), dan bila diperlukan punya job_id (422). Lolos -> null (aturan khusus tindakan dilanjutkan).
function baseVerdict(facts: MarkSentFacts, needsJob: boolean): MarkSentVerdict | null {
  // Ambil baris persetujuan dari fakta.
  const { approval } = facts
  // Tidak ada baris: 404. Kueri difilter user_id, jadi persetujuan milik orang lain juga tampak "tidak ditemukan".
  if (!approval) return fail(404, 'not_found', 'Approval request not found')
  // Status bukan 'approved' (masih pending, kedaluwarsa, atau sudah diproses): tolak 409.
  if (approval.status !== 'approved') return fail(409, 'not_approved', 'Approval is not approved')
  // Tindakan butuh lowongan tetapi job_id kosong: 422, kartu lamaran tidak bisa dimajukan tanpa lowongan.
  if (needsJob && !approval.job_id) return fail(422, 'no_job', 'Approval request has no job_id; cannot resolve it')
  // Lolos pemeriksaan dasar: null artinya lanjut ke aturan berikutnya.
  return null
}

/** Sent rows the agent or email wrote itself: success rows that are neither manual nor user confirmed. */
// Jumlah log "terkirim" yang ditulis agen sendiri: usedCount dikurangi log manual dan yang submit_unverified, minimal 0 (`Math.max(0, ...)`).
const agentSentCount = (f: MarkSentFacts) => Math.max(0, f.usedCount - f.manualCount - (f.unverifiedCount ?? 0))

/** First rule that fails wins, in the order of the HTTP statuses the route answers. */
// Urutan aturan "Sudah terkirim" (yang pertama gagal menang): baris dasar; bila ada log atau klaim: agen sudah mencatat success sendiri -> 409 already_sent; konfirmasi
// pengguna sebelumnya -> ok idempotent (alreadyMarked); klaim ekstensi masih segar -> 409 agent_working; klaim tanpa umur (pemanggil lama) -> 409 already_sent; lalu tugas aktif ->
// 409 agent_working; sudah diganti persetujuan baru -> 409 already_resolved; selain itu ok. Kalau diubah: menghapus cek replacedCount membuka kemungkinan kirim ganda oleh persetujuan baru.
export function decideMarkSent(facts: MarkSentFacts): MarkSentVerdict {
  // Aturan dasar dulu; `true` karena menandai terkirim harus memajukan kartu, jadi lowongan wajib ada.
  const base = baseVerdict(facts, true)
  // Gagal di aturan dasar: kembalikan verdict gagalnya apa adanya.
  if (base) return base
  // Ambil empat hitungan yang dipakai aturan di bawah.
  const { usedCount, manualCount, claimCount, activeCount } = facts

  // Ada jejak sebelumnya: log terkirim atau klaim kirim dari agen.
  if (usedCount > 0 || claimCount > 0) {
    // The agent or email recorded a success itself: the system already knows, nothing for the user to confirm.
    if (agentSentCount(facts) > 0) return fail(409, 'already_sent', 'Application was already sent for this approval')
    // An earlier confirmation of the user: harmless and idempotent (no second log row, the card update is repeated).
    if (manualCount > 0) return { ok: true, alreadyMarked: true }
    // Only submit_unverified rows and/or a claim left: the outcome is uncertain, and the user is the one who checked.
    // An extension claim that is still fresh means the extension may be sending right now.
    if (facts.claimInProgress) return fail(409, 'agent_working', 'Agent is already working on this application')
    // Ada klaim tetapi tidak ada log hasil, dan umur klaim tidak diketahui (pemanggil lama tanpa claimInProgress).
    if (claimCount > 0 && usedCount === 0 && facts.claimInProgress === undefined) {
      // Facts built without the claim age (older callers): refuse, as before.
      return fail(409, 'already_sent', 'Application was already sent for this approval')
    }
  }
  // Masih ada tugas antrean (pending atau processing) untuk persetujuan ini: agen sedang bekerja, tolak 409.
  if (activeCount > 0) return fail(409, 'agent_working', 'Agent is already working on this application')
  // A new approval already replaced this one: confirming now would risk a second send by the new approval.
  if ((facts.replacedCount ?? 0) > 0) return fail(409, 'already_resolved', 'Approval was already replaced by a new approval')
  // Semua aturan lolos: pengguna boleh menandai sudah terkirim.
  return { ok: true }
}

// Dua tindakan penyelesaian selain "sudah terkirim": 'not_sent' (minta persetujuan baru) dan 'close' (tutup).
export type ResolveKind = 'not_sent' | 'close'

/** Rules for "Belum terkirim, ulangi" and "Tutup": like confirming, but a manual mark or an earlier resolution blocks. */
// Aturan "Belum terkirim, ulangi" dan "Tutup" lebih ketat: ditolak bila agen sudah mengirim ATAU pengguna sudah menandai terkirim (409 already_sent), agen bekerja
// (409 agent_working), atau sudah ditutup/diganti (409 already_resolved). `needsJob` hanya untuk not_sent karena membuat persetujuan baru untuk lowongan yang sama.
export function decideResolve(facts: MarkSentFacts, kind: ResolveKind): MarkSentVerdict {
  // Aturan dasar. Lowongan hanya wajib untuk 'not_sent' (perlu disalin ke persetujuan baru); 'close' tidak membutuhkannya.
  const base = baseVerdict(facts, kind === 'not_sent')
  // Gagal di aturan dasar: kembalikan.
  if (base) return base
  // Agen sudah mencatat terkirim, atau pengguna sudah menandai manual sebelumnya.
  if (agentSentCount(facts) > 0 || facts.manualCount > 0) {
    // Tolak 409: lamaran sudah terkirim, tidak boleh diulang atau ditutup.
    return fail(409, 'already_sent', 'Application was already sent for this approval')
  }
  // Tugas antrean aktif, atau klaim ekstensi masih segar: agen sedang bekerja, tolak 409.
  if (facts.activeCount > 0 || facts.claimInProgress) return fail(409, 'agent_working', 'Agent is already working on this application')
  // Sudah diganti persetujuan baru atau sudah ditutup: tindakan ini sudah pernah dilakukan.
  if ((facts.replacedCount ?? 0) > 0 || (facts.closedCount ?? 0) > 0) {
    // Tolak 409 already_resolved: tindakan kedua tidak boleh mengulang efek yang pertama.
    return fail(409, 'already_resolved', 'Approval was already closed or replaced')
  }
  // Lolos: tindakan boleh dilanjutkan.
  return { ok: true }
}

// Alias GuardDb: klien database minimal.
export type MarkSentDb = GuardDb

/** Read the facts the decisions need. Throws on a database error (the route answers 500, fail closed). */
export async function fetchMarkSentFacts(
  db: MarkSentDb,  // klien database minimal
  userId: string,  // pemilik persetujuan (dipakai di semua filter)
  approvalId: string,  // id persetujuan yang diperiksa
  now: Date = new Date()  // waktu patokan untuk menilai umur klaim (bisa disuntikkan tes); bawaan sekarang
): Promise<MarkSentFacts> {
  // Padanan SQL lima query pengumpul fakta (semuanya difilter user_id):
  //   1. SELECT ... FROM approval_requests WHERE id = :id AND user_id = :user LIMIT 1
  //   2. SELECT id, status, details, created_at FROM application_logs WHERE user_id = :user AND status IN ('success','submit_unverified') AND details @> {approval_request_id: :id}
  //      (`contains` = operator JSONB `@>`)
  //   3. SELECT id, details FROM application_logs WHERE user_id = :user AND status = 'incomplete' AND details @> {approval_request_id: :id}   (penutupan/penggantian sebelumnya)
  //   4. SELECT approval_request_id, channel, created_at FROM approval_submit_claims WHERE approval_request_id = :id AND user_id = :user LIMIT 1
  //   5. SELECT id, status FROM automation_queue WHERE user_id = :user AND job_type IN ('apply','extension_apply') AND payload->>'approval_request_id' = :id
  // Galat apa pun dilempar (rute menjawab 500: gagal tertutup).
  // Kueri 1: baris persetujuan milik pengguna ini (filter id dan user_id sekaligus). maybeSingle = nol atau satu baris dan tidak melempar bila kosong.
  const { data: approval, error: approvalErr } = await db
    .from('approval_requests')  // tabel approval_requests
    .select('id, user_id, job_id, application_id, job_title, company, platform, status, cover_letter, answers, resume_url')  // hanya kolom yang dibutuhkan
    .eq('id', approvalId)  // WHERE id = :id
    .eq('user_id', userId)  // AND user_id = :user (persetujuan orang lain tidak pernah terbaca)
    .maybeSingle()  // satu baris atau null
  // Galat database: lempar (rute menjawab 500, gagal tertutup).
  if (approvalErr) throw new Error(`approval lookup failed: ${approvalErr.message}`)
  // Tidak ada baris: kembalikan fakta kosong; baseVerdict menjawab 404.
  if (!approval) return { approval: null, usedCount: 0, manualCount: 0, claimCount: 0, activeCount: 0 }

  // Same filter as the worker's one-approval-one-submission check.
  const { data: used, error: usedErr } = await db
    .from('application_logs')  // tabel application_logs
    .select('id, status, details, created_at')  // kolom yang dibutuhkan
    .eq('user_id', userId)  // milik pengguna ini
    .in('status', ['success', 'submit_unverified'])  // hanya log berstatus success atau submit_unverified
    .contains('details', { approval_request_id: approvalId })  // dan details memuat approval_request_id ini (operator JSONB @>)
  // Galat database: lempar.
  if (usedErr) throw new Error(`application log lookup failed: ${usedErr.message}`)
  // Baris log sebagai larik; null dijadikan larik kosong.
  const usedRows: Array<{ status?: string; created_at?: string; details?: { manual?: unknown } | null }> = used ?? []

  // Earlier resolutions of the user (new approval asked, or closed). They are 'incomplete' rows, not "used" rows.
  const { data: resolved, error: resolvedErr } = await db
    .from('application_logs')  // tabel application_logs
    .select('id, details')  // kolom yang dibutuhkan
    .eq('user_id', userId)  // milik pengguna ini
    .eq('status', 'incomplete')  // hanya log berstatus incomplete (keputusan "belum terkirim" atau "tutup")
    .contains('details', { approval_request_id: approvalId })  // dan details memuat approval_request_id ini
  // Galat database: lempar.
  if (resolvedErr) throw new Error(`resolution lookup failed: ${resolvedErr.message}`)
  // Baris keputusan sebagai larik; null dijadikan larik kosong.
  const resolvedRows: Array<{ details?: { reason?: unknown } | null }> = resolved ?? []
  // Pembantu: ambil details.reason bila berupa teks; selain itu teks kosong.
  const reasonOf = (r: { details?: { reason?: unknown } | null }) => (typeof r.details?.reason === 'string' ? r.details.reason : '')

  // Kueri 4: klaim kirim (approval_submit_claims) untuk persetujuan ini; satu baris cukup untuk tahu ada agen yang mungkin mengirim.
  const { data: claims, error: claimsErr } = await db
    .from('approval_submit_claims')  // tabel klaim kirim
    .select('approval_request_id, channel, created_at')  // kolom yang dibutuhkan (saluran dan waktu klaim)
    .eq('approval_request_id', approvalId)  // klaim milik persetujuan ini
    .eq('user_id', userId)  // dan milik pengguna ini
    .limit(1)  // satu baris cukup
  // Galat database: lempar.
  if (claimsErr) throw new Error(`claim lookup failed: ${claimsErr.message}`)
  // Baris klaim sebagai larik; null dijadikan larik kosong.
  const claimRows: Array<{ channel?: string; created_at?: string }> = claims ?? []

  // Kueri 5: tugas antrean automation_queue untuk persetujuan ini.
  const { data: runs, error: runsErr } = await db
    .from('automation_queue')  // tabel antrean tugas
    .select('id, status')  // kolom yang dibutuhkan
    .eq('user_id', userId)  // milik pengguna ini
    .in('job_type', ['apply', 'extension_apply'])  // jenis tugas apply (worker) atau extension_apply (ekstensi)
    .eq('payload->>approval_request_id', approvalId)  // payload->>approval_request_id = :id (operator ->> mengambil nilai JSON sebagai teks)
  // Galat database: lempar.
  if (runsErr) throw new Error(`queue lookup failed: ${runsErr.message}`)
  // Tugas antrean sebagai larik; null dijadikan larik kosong.
  const runRows: Array<{ status?: string }> = runs ?? []

  // claimInProgress: klaim ekstensi dianggap "masih mengirim" bila channel = 'extension', umurnya kurang dari EXTENSION_CLAIM_STALE_MS, DAN belum ada log success/submit_unverified yang
  // ditulis pada atau sesudah waktu klaim (latestUsedMs). Jadi ekstensi yang sudah melapor hasil tidak lagi menahan tombol "Sudah terkirim". Klaim worker dinilai lewat tugas antrean (activeCount).
  // Same staleness rule as getClaimStatuses (approval-claim-recovery.ts): a worker claim is judged by the queue
  // (activeCount), an extension claim by its age.
  // STATUS UAT-010: SELESAI | unit+integrasi LOLOS (tests/approval-mark-sent.test.ts) | E2E LOLOS 2026-12-02 oleh Claude (Sudah terkirim 50 detik sesudah klaim, BitHealth, bukti vault 51) | BEKU: jangan ubah
  // An extension that already reported the outcome of this claim (a success or submit_unverified row written at or after
  // the claim) is no longer sending: the user may confirm right away (UAT-010, 2 Dec 2026: Dealls was sent, the
  // extension logged submit_unverified, and "Sudah terkirim" was refused 409 agent_working for two minutes).
  const latestUsedMs = Math.max(0, ...usedRows.map((r) => (r.created_at ? new Date(r.created_at).getTime() : 0)).filter(Number.isFinite))
  // some() bernilai true bila minimal satu klaim memenuhi syarat "masih mengirim" di bawah.
  const claimInProgress = claimRows.some((c) => {
    // Klaim dari worker tidak dinilai lewat umur (sudah dicakup activeCount): lewati.
    if (c.channel !== 'extension') return false
    // Waktu klaim dalam milidetik; 0 bila tidak tercatat.
    const claimedMs = c.created_at ? new Date(c.created_at).getTime() : 0
    // Waktu tidak valid, atau klaim lebih tua dari batas macet (EXTENSION_CLAIM_STALE_MS): anggap tidak sedang mengirim.
    if (!Number.isFinite(claimedMs) || now.getTime() - claimedMs >= EXTENSION_CLAIM_STALE_MS) return false
    // Masih mengirim, kecuali ekstensi sudah menulis log hasil pada atau sesudah waktu klaim.
    return !(claimedMs > 0 && latestUsedMs >= claimedMs)
  })

  // Susun fakta untuk aturan murni di atas.
  return {
    approval,  // baris persetujuan
    usedCount: usedRows.length,  // jumlah log terkirim (success atau submit_unverified)
    manualCount: usedRows.filter((r) => r.details?.manual === true).length,  // dari itu, yang ditulis oleh tandai manual (details.manual = true)
    unverifiedCount: usedRows.filter((r) => r.status === 'submit_unverified' && r.details?.manual !== true).length,  // submit_unverified yang bukan manual: agen menekan Kirim tetapi tanpa halaman konfirmasi
    claimCount: claimRows.length,  // jumlah klaim kirim
    claimInProgress,  // klaim ekstensi masih segar
    activeCount: runRows.filter((r) => r.status === 'pending' || r.status === 'processing').length,  // tugas antrean yang masih pending atau processing
    replacedCount: resolvedRows.filter((r) => RESOLVED_UNSENT_REASONS.has(reasonOf(r)) && reasonOf(r) !== USER_CLOSED_REASON).length,  // log incomplete karena diganti persetujuan baru (bukan user_closed)
    closedCount: resolvedRows.filter((r) => reasonOf(r) === USER_CLOSED_REASON).length,  // log incomplete karena pengguna menutup (user_closed)
  }
}

export interface MarkSentReply {
  status: number  // kode status HTTP jawaban
  body: Record<string, unknown>  // isi JSON jawaban
}

// Peringkat status: indeks tiap status di APPLICATION_STATUSES ({ draft: 0, ready: 1, submitted: 2, ... }). `Object.fromEntries(array.map((s, i) => [s, i]))` membangun objek dari pasangan.
// Dipakai agar status HANYA maju (tidak pernah mundur dari 'follow_up' ke 'submitted').
const RANK: Record<string, number> = Object.fromEntries(APPLICATION_STATUSES.map((s, i) => [s, i]))
// Peringkat 'submitted' sebagai patokan: status di peringkat ini atau lebih tinggi tidak diubah.
const SUBMITTED_RANK = RANK.submitted

/**
 * Move the approval's ai_applications row to 'submitted' (forward only). The row is the approval's
 * application_id, or the newest application of the user for the job when the approval has none.
 * Returns the id of the row that changed, or null when there was nothing to change.
 */
// Langkah: (1) cari baris ai_applications milik pengguna: menurut application_id persetujuan, atau (bila kosong) lamaran terbaru untuk job_id itu;
// (2) tidak ada -> null; sudah 'submitted' atau lebih jauh -> null (tidak diubah); (3) UPDATE ai_applications SET status='submitted', submitted_at=now, follow_up_scheduled (yang lama atau now + 4 hari),
// follow_up_sent=false, updated_at=now WHERE id AND user_id AND status = :status-yang-dibaca (kunci optimis: bila baris berubah di antara, update tidak mengenai apa pun);
// (4) kembalikan id baris yang berubah atau null.
async function markApplicationSubmitted(
  db: MarkSentDb,  // klien database minimal
  userId: string,  // pemilik kartu
  approval: MarkSentApproval,  // baris persetujuan (sumber application_id dan job_id)
  now: Date  // waktu patokan untuk submitted_at dan jadwal tindak lanjut
): Promise<string | null> {
  // Mulai kueri: kartu lamaran milik pengguna ini (kolom yang dibaca: id, status, jadwal tindak lanjut).
  let sel = db.from('ai_applications').select('id, status, follow_up_scheduled').eq('user_id', userId)
  // Pilih kartu: pakai application_id persetujuan bila ada; kalau tidak, kartu terbaru milik lowongan ini.
  sel = approval.application_id
    ? sel.eq('id', approval.application_id)  // ada application_id: ambil kartu itu
    : sel.eq('job_id', approval.job_id).order('created_at', { ascending: false }).limit(1)  // tidak ada: kartu terbaru milik lowongan ini (urut created_at turun, ambil 1)
  // Jalankan kueri.
  const { data: rows, error } = await sel
  // Galat database: lempar (jangan diam-diam lanjut).
  if (error) throw new Error(`application lookup failed: ${error.message}`)
  // Ambil baris pertama (atau undefined bila kosong).
  const row = (rows ?? [])[0]
  // Tidak ada kartu: tidak ada yang dimajukan.
  if (!row) return null

  // Already submitted or further along (for example dragged to "Terkirim" on the board): nothing to change.
  if ((RANK[row.status] ?? -1) >= SUBMITTED_RANK) return null

  // Jadwal tindak lanjut: pakai yang sudah ada; bila kosong, sekarang + FOLLOW_UP_DAYS hari (hari x 24 jam x 60 menit x 60 detik x 1000 milidetik).
  const followUp = row.follow_up_scheduled ?? new Date(now.getTime() + FOLLOW_UP_DAYS * 24 * 60 * 60 * 1000).toISOString()
  // UPDATE: pindahkan kartu ke 'submitted'.
  const { data: updated, error: upErr } = await db
    .from('ai_applications')  // tabel kartu lamaran
    .update({
      status: 'submitted',  // status baru
      submitted_at: now.toISOString(),  // waktu terkirim
      follow_up_scheduled: followUp,  // jadwal tindak lanjut
      follow_up_sent: false,  // pengingat tindak lanjut belum pernah dikirim
      updated_at: now.toISOString(),  // waktu ubah terakhir
    })
    .eq('id', row.id)  // WHERE id = kartu yang dibaca tadi
    .eq('user_id', userId)  // AND user_id = pemilik
    // Guarded on the status we read, so a concurrent change is not overwritten.
    .eq('status', row.status)
    .select('id')  // minta kembalikan id baris yang berubah
  // Galat database: lempar.
  if (upErr) throw new Error(`application update failed: ${upErr.message}`)
  // Ada baris berubah: kembalikan id kartu. Kosong berarti status sudah diubah pihak lain di antara baca dan tulis (tidak ada yang diubah): null.
  return updated && updated.length > 0 ? String(row.id) : null
}

/** Keadaan sebelum pengguna mengonfirmasi, untuk log (`details.confirmed_from`). */
// Keadaan sebelum pengguna mengonfirmasi (untuk details.confirmed_from): ada submit_unverified -> 'submit_unverified'; ada klaim -> 'claim_unconfirmed'; selain itu 'no_agent_confirmation'.
function priorOutcomeOf(facts: MarkSentFacts): 'submit_unverified' | 'claim_unconfirmed' | 'no_agent_confirmation' {
  // Ada log submit_unverified: agen menekan Kirim tetapi tidak ada halaman konfirmasi.
  if ((facts.unverifiedCount ?? 0) > 0) return 'submit_unverified'
  // Ada klaim kirim tanpa log hasil: hasil kerja agen tidak diketahui.
  if (facts.claimCount > 0) return 'claim_unconfirmed'
  // Tidak ada jejak agen sama sekali: pengguna mengirim sendiri.
  return 'no_agent_confirmation'
}

/**
 * "Sudah terkirim": facts, decision, log row, card update. Returns the HTTP status and body.
 * `announce` (optional, best effort) is called with the application id after the card moved, so the route can
 * send the same status notice as the other paths. A failing announcement never changes the answer.
 */
// Langkah kerja markApprovalSent: (1) kumpulkan fakta; (2) decideMarkSent, bila ditolak jawab status+kode itu; (3) bila bukan konfirmasi ulang: ambil lowongan, lalu INSERT satu baris application_logs
// (action 'apply', status 'success', details { approval_request_id, manual: true, reason, note, confirmed_by: 'user', confirmed_from }). Log ditulis LEBIH DULU karena ia penanda "persetujuan sudah dipakai";
// (4) majukan kartu ke 'submitted' (markApplicationSubmitted); (5) bila kartu berubah dan ada `announce`, panggil (galatnya diabaikan); (6) jawab 200 { success: true } (+ already_marked bila ulang).
// Galat apa pun -> log server dan 500 { error, code: 'mark_failed' } tanpa membocorkan pesan database. Efek samping: menulis application_logs dan ai_applications.
export async function markApprovalSent(
  db: MarkSentDb,  // klien database minimal
  userId: string,  // pemilik persetujuan
  approvalId: string,  // id persetujuan yang ditandai
  now: Date = new Date(),  // waktu patokan (bisa disuntikkan tes)
  announce?: (applicationId: string) => Promise<unknown>  // fungsi opsional untuk memberi tahu bahwa kartu berubah (misalnya notifikasi)
): Promise<MarkSentReply> {
  // try: galat apa pun ditangkap di catch bawah dan dijawab 500 tanpa membocorkan pesan database.
  try {
    // Kumpulkan fakta dari database (lima kueri).
    const facts = await fetchMarkSentFacts(db, userId, approvalId, now)
    // Nilai fakta dengan aturan murni.
    const verdict = decideMarkSent(facts)
    // Ditolak: jawab dengan status HTTP dan kode galat dari verdict (404, 409, atau 422).
    if ('error' in verdict) return { status: verdict.status, body: { error: verdict.error, code: verdict.code } }
    // Lolos: baris persetujuan pasti ada; `as` hanya meyakinkan TypeScript.
    const approval = facts.approval as MarkSentApproval

    // Penandaan baru: tulis log. Bila verdict.alreadyMarked (pengguna sudah pernah mengonfirmasi), bagian ini dilewati supaya tidak ada log kedua.
    if (!('alreadyMarked' in verdict && verdict.alreadyMarked)) {
      // Ambil data lowongan untuk mengisi log (judul, perusahaan, sumber).
      const { data: job, error: jobErr } = await db
        .from('jobs')  // tabel jobs
        .select('id, title, company, platform_source')  // kolom yang dibutuhkan
        .eq('id', approval.job_id)  // WHERE id = lowongan persetujuan
        .maybeSingle()  // satu baris atau null
      // Galat database: lempar.
      if (jobErr) throw new Error(`job lookup failed: ${jobErr.message}`)

      // Keadaan sebelum konfirmasi, untuk dicatat di log.
      const prior = priorOutcomeOf(facts)
      // The log row is the "this approval is used" marker: it is written first, so a failure after it can only
      // leave the card behind (a retry repeats the card update), never allow a second send.
      const { error: logErr } = await db.from('application_logs').insert({
        user_id: userId,  // pemilik
        action: 'apply',  // jenis aksi: apply
        platform: job?.platform_source ?? approval.platform ?? 'web',  // sumber lowongan: dari lowongan, lalu persetujuan, bawaan 'web'
        job_id: String(approval.job_id),  // id lowongan sebagai teks
        job_title: job?.title ?? approval.job_title ?? null,  // judul: dari lowongan, lalu persetujuan, atau null
        company: job?.company ?? approval.company ?? null,  // perusahaan: urutan yang sama
        status: 'success',  // status success = ditandai terkirim
        details: {
          approval_request_id: approvalId,  // persetujuan yang ditandai
          manual: true,  // penanda tandai manual (dihitung sebagai manualCount di atas)
          reason: MANUAL_SUBMIT_REASON,  // alasan tetap manual_submit
          note: prior === 'no_agent_confirmation' ? MANUAL_SUBMIT_NOTE : USER_CONFIRMED_NOTE,  // catatan: berbeda menurut ada tidaknya percobaan agen sebelumnya
          // Konfirmasi pengguna, bukan konfirmasi sistem: data skripsi membedakannya dari success yang dicatat agen.
          confirmed_by: CONFIRMED_BY_USER,
          confirmed_from: prior,  // keadaan sebelum konfirmasi
        },
      })
      // Gagal menulis log: lempar SEBELUM kartu diubah, sehingga tidak ada kartu berubah tanpa penanda.
      if (logErr) throw new Error(`log insert failed: ${logErr.message}`)
    }

    // Majukan kartu ke 'submitted'; changed = id kartu yang berubah, atau null.
    const changed = await markApplicationSubmitted(db, userId, approval, now)
    // Ada kartu yang berubah dan ada fungsi pengumuman: panggil.
    if (changed && announce) {
      // Pengumuman hanya pelengkap: galatnya ditelan di catch.
      try {
        // Panggil fungsi pengumuman dengan id kartu.
        await announce(changed)
      } catch {
        // Best effort: the mark itself is done.
      }
    }

    // Jawab sukses.
    return {
      status: 200,  // kode HTTP 200
      body: 'alreadyMarked' in verdict && verdict.alreadyMarked ? { success: true, already_marked: true } : { success: true },  // tambahkan already_marked bila ini pengulangan konfirmasi (idempoten)
    }
  } catch (err: any) {
    // The database message goes to the server log only, never to the client.
    console.error('[mark-sent] failed to mark as sent:', String(err?.message ?? err))
    // Jawab 500 dengan pesan umum; detail galat hanya di log server.
    return { status: 500, body: { error: 'Failed to mark as sent', code: 'mark_failed' } }
  }
}

/** Log 'incomplete' that records what the user decided; read back by getClaimStatuses so the card moves to Riwayat. */
// Menulis satu log 'incomplete' berisi keputusan pengguna (reason + resolved_by). getClaimStatuses membacanya untuk memindahkan kartu ke Riwayat. Galat dilempar.
async function writeResolutionLog(
  db: MarkSentDb,  // klien database minimal
  userId: string,  // pemilik
  approvalId: string,  // id persetujuan
  approval: MarkSentApproval,  // baris persetujuan (sumber platform, lowongan, judul, perusahaan)
  reason: string,  // alasan keputusan (user_not_sent atau user_closed)
  extra: Record<string, unknown>  // tambahan untuk details log
): Promise<void> {
  // INSERT satu baris log 'incomplete': SQL padanan INSERT INTO application_logs (user_id, action, platform, job_id, job_title, company, status, details) VALUES (...).
  const { error } = await db.from('application_logs').insert({
    user_id: userId,  // pemilik
    action: 'apply',  // jenis aksi: apply
    platform: String(approval.platform ?? 'web'),  // platform dari persetujuan (bawaan web)
    job_id: approval.job_id ?? null,  // id lowongan
    job_title: approval.job_title ?? null,  // judul lowongan
    company: approval.company ?? null,  // perusahaan
    status: 'incomplete',  // incomplete = tidak berakhir sebagai terkirim
    details: { approval_request_id: approvalId, reason, resolved_by: CONFIRMED_BY_USER, ...extra },  // details: persetujuan, alasan, tanda keputusan pengguna, dan tambahan
  })
  // Gagal menulis log: lempar.
  if (error) throw new Error(`resolution log insert failed: ${error.message}`)
}

/**
 * "Belum terkirim, ulangi": a new pending approval for the same job, then a log that moves the old one to Riwayat.
 * The new approval is written first. When the log then fails, the old approval stays where it is and a retry finds
 * the new approval already there (same derived id) and only writes the log.
 */
// Langkah: (1) fakta + decideResolve('not_sent'); (2) newId = freshApprovalId(approvalId) = id TURUNAN dari id lama (deterministik, jadi dua permintaan paralel menghasilkan id yang sama dan tidak ada dua
// persetujuan baru); (3) INSERT approval_requests baru berstatus 'pending' (salinan lowongan/surat/jawaban, berlaku 24 jam); galat unik 23505 berarti id turunan sudah ada (percobaan sebelumnya): bila baris itu ada,
// lanjut menulis log; bila tidak ada tetapi ditolak unik, berarti sudah ada persetujuan pending lain untuk lowongan itu -> 409 pending_exists; (4) tulis log 'incomplete' reason 'user_not_sent' yang memindahkan
// persetujuan lama ke Riwayat; (5) jawab 200 dengan new_approval_id. Persetujuan baru ditulis lebih dulu; bila log gagal, retry menemukan persetujuan baru yang sama dan hanya menulis log.
export async function reportNotSent(
  db: MarkSentDb,  // klien database minimal
  userId: string,  // pemilik persetujuan
  approvalId: string,  // id persetujuan lama
  now: Date = new Date()  // waktu patokan (bisa disuntikkan tes)
): Promise<MarkSentReply> {
  // try: galat apa pun dijawab 500.
  try {
    // Kumpulkan fakta dari database.
    const facts = await fetchMarkSentFacts(db, userId, approvalId, now)
    // Nilai dengan aturan 'not_sent'.
    const verdict = decideResolve(facts, 'not_sent')
    // Ditolak: jawab dengan status dan kode dari verdict.
    if ('error' in verdict) return { status: verdict.status, body: { error: verdict.error, code: verdict.code } }
    // Lolos: baris persetujuan pasti ada.
    const approval = facts.approval as MarkSentApproval

    // Id persetujuan baru dari freshApprovalId(approvalId).
    const newId = freshApprovalId(approvalId)
    // INSERT persetujuan baru berstatus pending: salinan lowongan, surat lamaran, jawaban, dan CV dari persetujuan lama.
    const { error: insErr } = await db
      .from('approval_requests')  // tabel persetujuan
      .insert({
        id: newId,  // id baru
        user_id: userId,  // pemilik
        job_id: approval.job_id,  // lowongan yang sama
        application_id: approval.application_id ?? null,  // kartu lamaran yang sama
        job_title: approval.job_title ?? null,  // judul
        company: approval.company ?? null,  // perusahaan
        platform: approval.platform ?? null,  // platform
        cover_letter: approval.cover_letter ?? null,  // surat lamaran yang sama
        answers: Array.isArray(approval.answers) ? approval.answers : [],  // jawaban disalin bila berupa larik; kalau tidak, larik kosong
        resume_url: approval.resume_url ?? null,  // CV yang sama
        status: 'pending',  // pending: menunggu persetujuan pengguna lagi
        expires_at: new Date(now.getTime() + APPROVAL_TTL_MS).toISOString(),  // kedaluwarsa = sekarang + APPROVAL_TTL_MS (24 jam)
      })
      .select('id')  // minta id baris yang masuk
    // Insert gagal: periksa penyebabnya.
    if (insErr) {
      // Selain pelanggaran unik (kode 23505), lempar galatnya.
      if (insErr.code !== '23505') throw new Error(`fresh approval insert failed: ${insErr.message}`)
      // The derived id is taken (an earlier try got that far) or another pending approval of this job exists.
      const { data: existing, error: existErr } = await db
        .from('approval_requests')  // tabel persetujuan
        .select('id')  // id saja
        .eq('id', newId)  // id turunan tadi
        .eq('user_id', userId)  // milik pengguna ini
        .maybeSingle()  // satu baris atau null
      // Galat database: lempar.
      if (existErr) throw new Error(`fresh approval lookup failed: ${existErr.message}`)
      // Id turunan tidak ada: penyebab pelanggaran unik adalah persetujuan pending lain untuk lowongan ini.
      if (!existing) {
        // Jawab 409 dengan kode pending_exists.
        return {
          status: 409,  // kode HTTP 409
          body: { error: 'There is already a pending approval for this job', code: 'pending_exists' },  // pesan untuk pengguna
        }
      }
    }

    // Persetujuan baru sudah ada: catat keputusan pengguna (alasan user_not_sent) agar persetujuan lama pindah ke Riwayat.
    await writeResolutionLog(db, userId, approvalId, approval, USER_NOT_SENT_REASON, {
      fresh_approval_id: newId,  // id persetujuan pengganti
      previous_outcome: priorOutcomeOf(facts),  // hasil agen sebelumnya
    })
    // Sukses: kembalikan id persetujuan baru agar antarmuka bisa membukanya.
    return { status: 200, body: { success: true, new_approval_id: newId } }
  } catch (err: any) {
    // Detail galat hanya ke log server.
    console.error('[not-sent] failed to create a new approval:', String(err?.message ?? err))
    // Jawab 500 dengan pesan umum.
    return { status: 500, body: { error: 'Failed to create a new approval', code: 'not_sent_failed' } }
  }
}

/** "Tutup": one log row. The application card is left as it is. Idempotent answers come as 409 already_resolved. */
// "Tutup": hanya satu log 'incomplete' reason 'user_closed' (kartu lamaran tidak diubah). Setelah ditutup, permintaan ulang dijawab 409 already_resolved (idempotent).
export async function closeApproval(db: MarkSentDb, userId: string, approvalId: string, now: Date = new Date()): Promise<MarkSentReply> {
  // try: galat apa pun dijawab 500.
  try {
    // Kumpulkan fakta dari database.
    const facts = await fetchMarkSentFacts(db, userId, approvalId, now)
    // Nilai dengan aturan 'close' (tanpa syarat job_id).
    const verdict = decideResolve(facts, 'close')
    // Ditolak: jawab dengan status dan kode dari verdict.
    if ('error' in verdict) return { status: verdict.status, body: { error: verdict.error, code: verdict.code } }
    // Tulis satu log 'incomplete' alasan user_closed; kartu lamaran tidak diubah.
    await writeResolutionLog(db, userId, approvalId, facts.approval as MarkSentApproval, USER_CLOSED_REASON, {
      previous_outcome: priorOutcomeOf(facts),  // hasil agen sebelumnya
    })
    // Sukses.
    return { status: 200, body: { success: true } }
  } catch (err: any) {
    // Detail galat hanya ke log server.
    console.error('[close] failed to close the approval:', String(err?.message ?? err))
    // Jawab 500 dengan pesan umum.
    return { status: 500, body: { error: 'Failed to close the approval', code: 'close_failed' } }
  }
}
