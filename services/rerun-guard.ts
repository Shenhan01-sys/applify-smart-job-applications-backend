/*
 * =====================================================================================================
 * services/rerun-guard.ts  |  PENJAGA "COBA LAGI" (RERUN) UNTUK PERSETUJUAN YANG SUDAH DISETUJUI
 * =====================================================================================================
 *
 * PERAN FILE
 *   Worker kadang berhenti tanpa mengirim lamaran karena formulir punya pertanyaan wajib yang tak bisa dijawab profil. Pengguna
 *   menjawabnya di aplikasi lalu menekan "Coba lagi". Rerun memasukkan tugas apply yang SAMA ke antrean sekali lagi tanpa persetujuan baru.
 *   Karena itu ada aturan ketat (decideRerun, fungsi murni): persetujuan harus masih berlaku dan belum terpakai, dan pengguna tidak boleh membanjiri antrean.
 *
 * POSISI DI ALUR APPLIFY
 *   Dipanggil oleh api/routes/approval.ts: POST /api/approvals/:id/rerun memanggil rerunApproval(). services/extension-consent.ts
 *   (rute POST /api/approvals/:id/extension-consent) memakai fetchRerunFacts dan MAX_RUNS_PER_APPROVAL. File ini memanggil
 *   services/stale-queue-jobs.ts (menutup tugas mati dulu), services/duplicate-application-guard.ts (cegah lamaran ganda),
 *   services/apply-channel.ts (pilih jalur ekstensi atau worker), dan queue-guard.ts (clientErrorReply). Worker mengulang pemeriksaannya sendiri
 *   sebelum mengirim (worker/src/lib/approval.ts), jadi file ini hanya menjaga antrean dari tugas sia-sia atau penyalahgunaan.
 *   Tes: tests/approval-rerun.test.ts, tests/extension-consent.test.ts.
 *
 * ANALOGI LARAVEL
 *   Mirip Policy + FormRequest untuk aksi "retry job": decideRerun = aturan otorisasi (kembalikan kode HTTP), fetchRerunFacts = query
 *   pengumpul fakta, rerunApproval = controller action yang menyusun semuanya.
 *
 * DAFTAR ISI
 *   MAX_RUNS_PER_APPROVAL         batas total percobaan (20)
 *   RerunApproval, RerunFacts, RerunVerdict   tipe data
 *   decideRerun()                 aturan murni: boleh atau ditolak dengan status HTTP
 *   RerunDb, fetchRerunFacts()    pengumpul fakta dari database
 *   RerunQueue, RerunReply, rerunApproval()   alur lengkap di balik rute
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 *   T: Bagaimana mencegah lamaran terkirim dua kali lewat rerun?
 *   J: Berlapis: ditolak bila sudah ada log sukses (`usedCount > 0`), bila ada tugas aktif, bila persetujuan ditutup/diganti, dan melewati
 *      duplicateReplyForApproval (lowongan atau perusahaan yang sama).
 *   T: Mengapa persetujuan tanpa expires_at dianggap kedaluwarsa?
 *   J: Sama dengan aturan worker: fail closed. Kadaluwarsa yang hilang atau tak terbaca (NaN) diperlakukan seolah sudah lewat.
 *   T: Mengapa logika dipisah menjadi decideRerun yang murni?
 *   J: Supaya semua aturan bisa diuji tanpa database; rute dan rerunApproval hanya mengumpulkan fakta lalu memasukkan ke antrean.
 */
/**
 * Rerun of an approved application (POST /api/approvals/:id/rerun).
 *
 * The worker stops without sending when a form has required questions the profile cannot answer. The user
 * answers them in the app and asks the agent to try again. A rerun queues the SAME approved apply job once
 * more, so the worker needs no new approval. Consent still has to be live and unused, and a user cannot
 * flood the queue, so every rule lives in decideRerun (pure, tested without a database) and the route only
 * fetches the facts (fetchRerunFacts) and enqueues.
 *
 * The worker repeats its own checks before it sends anything (worker/src/lib/approval.ts verifyApproval),
 * so this guard only keeps useless or abusive jobs out of the queue.
 */
// resolveApplyChannel(db, jobId) = tentukan kanal lamaran lowongan; routesToExtension(kanal) = apakah dikirim lewat ekstensi Chrome (apply-channel.ts).
import { resolveApplyChannel, routesToExtension } from './apply-channel.js'
// clientErrorReply(err) = ubah galat yang dikenal menjadi balasan 4xx (null bila bukan galat klien); GuardDb = tipe klien database minimal (queue-guard.ts).
import { clientErrorReply, type GuardDb } from './queue-guard.js'
// RESOLVED_UNSENT_REASONS = himpunan alasan log 'incomplete' yang berarti pengguna menutup atau mengganti persetujuan (approval-shared.ts).
import { RESOLVED_UNSENT_REASONS } from './approval-shared.js'
// duplicateReplyForApproval = pemeriksaan lamaran ganda; mengembalikan balasan HTTP bila lowongan/perusahaan yang sama sudah dilamar (duplicate-application-guard.ts).
import { duplicateReplyForApproval } from './duplicate-application-guard.js'
// retireStaleApprovalJobsSafe = menutup tugas antrean yang sudah mati sebelum rerun (stale-queue-jobs.ts).
import { retireStaleApprovalJobsSafe } from './stale-queue-jobs.js'

/** One original run plus nineteen reruns so multi-wave user answers do not hit 429. */
// 20 = satu jalan awal ditambah sembilan belas rerun (menurut komentar di atas). Kalau diubah: dinaikkan memperbolehkan lebih banyak percobaan
// berturut-turut; diturunkan membuat pengguna dengan banyak gelombang jawaban kena 429 lebih cepat.
export const MAX_RUNS_PER_APPROVAL = 20

// Bagian baris approval_requests yang dibaca: status, expires_at, job_id, apply_channel, application_id, company (opsional/nullable).
export interface RerunApproval {
  status?: string | null  // status persetujuan
  expires_at?: string | null  // batas waktu persetujuan (ISO)
  job_id?: string | null  // id lowongan
  apply_channel?: string | null  // kanal lamaran yang tercatat (worker atau extension)
  /** Dipakai pemeriksaan lamaran ganda. */
  application_id?: string | null
  company?: string | null  // nama perusahaan
}

// "Fakta" yang dikumpulkan fetchRerunFacts dan dinilai decideRerun: approval (baris milik pengguna atau null), now, usedCount (log sukses),
// activeCount (tugas pending/processing), totalCount (semua tugas), existingJobType, resolvedCount (log penutupan).
export interface RerunFacts {
  /** The approval row of this user, or null when there is none. */
  approval: RerunApproval | null
  now: Date
  /** application_logs rows of this approval with status success or submit_unverified. */
  usedCount: number
  /** automation_queue apply/extension_apply rows of this approval that are pending or processing. */
  activeCount: number
  /** automation_queue apply/extension_apply rows of this approval in any status (original run and earlier reruns). */
  totalCount: number
  /** Saluran tugas sebelumnya bila terbaca (`extension_apply` -> extension). */
  existingJobType?: string | null
  /** Log 'incomplete' yang menyatakan pengguna menutup persetujuan ini atau menggantinya dengan persetujuan baru. */
  resolvedCount?: number
}

// Union terbedakan: { ok: true } atau { ok: false, status: kode HTTP (404/409/410/422/429), error: pesan }.
export type RerunVerdict =
  | { ok: true }
  | { ok: false; status: 404 | 409 | 410 | 422 | 429; error: string }

/** First rule that fails wins, in the order of the HTTP statuses the route answers. */
// Urutan aturan (yang pertama gagal menang, sesuai urutan status HTTP):
//   404 persetujuan tidak ada; 409 status bukan 'approved'; 410 kedaluwarsa (expires_at kosong/tak terbaca atau <= sekarang);
//   422 tanpa job_id; 409 sudah terkirim (usedCount > 0); 409 agen masih bekerja (activeCount > 0); 409 ditutup atau diganti
//   (resolvedCount > 0); 429 terlalu banyak percobaan (totalCount >= MAX_RUNS_PER_APPROVAL); selain itu ok.
// `facts.resolvedCount ?? 0` = anggap 0 bila properti opsional itu tidak ada. Kalau diubah: memindahkan aturan "sudah terkirim" ke bawah tidak
// mengubah hasil akhir, tetapi mengganti urutan mengubah status HTTP yang dilihat klien.
export function decideRerun(facts: RerunFacts): RerunVerdict {
  // Ambil persetujuan, waktu patokan, dan tiga hitungan dari fakta.
  const { approval, now, usedCount, activeCount, totalCount } = facts
  // Tidak ada persetujuan: 404.
  if (!approval) return { ok: false, status: 404, error: 'Approval request not found' }
  // Status bukan 'approved' (pending, ditolak, atau sudah diproses): 409.
  if (approval.status !== 'approved') return { ok: false, status: 409, error: 'Approval is not approved' }

  // Same rule as the worker: a missing or unparsable expiry counts as expired. The row is left as it is.
  const expires = approval.expires_at ? new Date(approval.expires_at).getTime() : NaN
  // Batas waktu tidak terbaca atau sudah lewat: kedaluwarsa.
  if (!Number.isFinite(expires) || expires <= now.getTime()) {
    // Tolak 410 (Gone): persetujuan sudah kedaluwarsa.
    return { ok: false, status: 410, error: 'Approval request has expired' }
  }

  // Tidak ada id lowongan: tidak ada yang bisa diantrekan.
  if (!approval.job_id) {
    // Tolak 422.
    return { ok: false, status: 422, error: 'Approval request has no job_id; cannot queue submission' }
  }
  // Sudah ada log terkirim (success atau submit_unverified): satu persetujuan hanya boleh dikirim sekali.
  if (usedCount > 0) {
    // Tolak 409.
    return { ok: false, status: 409, error: 'Application was already sent for this approval' }
  }
  // Ada tugas pending atau processing: agen masih bekerja.
  if (activeCount > 0) {
    // Tolak 409.
    return { ok: false, status: 409, error: 'Agent is already working on this application' }
  }
  // The user closed this approval or asked for a new one: running it again could send the application twice.
  if ((facts.resolvedCount ?? 0) > 0) {
    // Tolak 409: persetujuan sudah ditutup atau diganti.
    return { ok: false, status: 409, error: 'Approval was closed or replaced by a new approval' }
  }
  // Seluruh percobaan (awal + rerun) sudah mencapai MAX_RUNS_PER_APPROVAL (20).
  if (totalCount >= MAX_RUNS_PER_APPROVAL) {
    // Tolak 429 (terlalu banyak percobaan).
    return { ok: false, status: 429, error: 'Too many reruns for this approval' }
  }
  // Semua aturan lolos: rerun boleh diantrekan.
  return { ok: true }
}

// Alias GuardDb: klien database minimal yang cukup untuk query rerun.
export type RerunDb = GuardDb

/** Read the facts decideRerun needs. Throws on a database error (the route answers 500). */
export async function fetchRerunFacts(
  db: RerunDb,  // klien database minimal
  userId: string,  // pemilik persetujuan
  approvalId: string,  // id persetujuan
  now: Date = new Date()  // waktu patokan (bisa disuntikkan tes)
): Promise<RerunFacts> {
  // Langkah kerja fetchRerunFacts (padanan SQL):
  //   1. SELECT id, user_id, job_id, application_id, job_title, company, status, expires_at, apply_channel FROM approval_requests WHERE id=? AND user_id=? LIMIT 1.
  //      Bila kolom apply_channel belum ada (kode 42703/PGRST204 atau pesan menyebutnya), ulangi tanpa kolom itu. Tidak ketemu -> fakta "tanpa persetujuan".
  //   2. usedCount: SELECT id FROM application_logs WHERE user_id=? AND status IN ('success','submit_unverified') AND details @> {approval_request_id} LIMIT 1
  //      (`contains` = operator JSONB `@>`: kolom details memuat objek itu).
  //   3. resolvedCount: log berstatus 'incomplete' untuk persetujuan ini yang alasannya ada di RESOLVED_UNSENT_REASONS.
  //   4. Tugas antrean: SELECT id, status, job_type FROM automation_queue WHERE user_id=? AND job_type IN ('apply','extension_apply') AND payload->>'approval_request_id'=?;
  //      activeCount = pending/processing; totalCount = semuanya; existingJobType = jenis pertama yang ditemukan.
  // Galat database dilempar (rute menjawab 500).
  // Kueri 1: baris persetujuan milik pengguna, termasuk kolom apply_channel.
  let appRes = await db
    .from('approval_requests')  // tabel approval_requests
    .select('id, user_id, job_id, application_id, job_title, company, status, expires_at, apply_channel')  // kolom yang dibutuhkan
    .eq('id', approvalId)  // WHERE id = :id
    .eq('user_id', userId)  // AND user_id = :user
    .maybeSingle()  // nol atau satu baris
  // Kolom apply_channel belum ada di database (kode 42703 atau PGRST204, atau pesan galat menyebut apply_channel): ulangi tanpa kolom itu supaya database lama tetap berjalan.
  if (appRes.error && (appRes.error.code === '42703' || appRes.error.code === 'PGRST204' || /apply_channel/i.test(String(appRes.error.message ?? '')))) {
    // Kueri ulang tanpa kolom apply_channel.
    appRes = await db
      .from('approval_requests')  // tabel approval_requests
      .select('id, user_id, job_id, application_id, job_title, company, status, expires_at')  // kolom tanpa apply_channel
      .eq('id', approvalId)  // WHERE id = :id
      .eq('user_id', userId)  // AND user_id = :user
      .maybeSingle()  // nol atau satu baris
  }
  // Ambil hasil akhir (dari kueri pertama atau kueri ulang).
  const { data: approval, error: approvalErr } = appRes
  // Galat database: lempar (rute menjawab 500).
  if (approvalErr) throw new Error(`approval lookup failed: ${approvalErr.message}`)
  // Tidak ada baris: fakta kosong; decideRerun menjawab 404.
  if (!approval) return { approval: null, now, usedCount: 0, activeCount: 0, totalCount: 0 }

  // Same filter as the worker's one-approval-one-submission check.
  const { data: used, error: usedErr } = await db
    .from('application_logs')  // tabel log
    .select('id')  // hanya id (cukup untuk tahu ada atau tidak)
    .eq('user_id', userId)  // milik pengguna
    .in('status', ['success', 'submit_unverified'])  // status success atau submit_unverified
    .contains('details', { approval_request_id: approvalId })  // details memuat approval_request_id ini
    .limit(1)  // satu baris cukup
  // Galat database: lempar.
  if (usedErr) throw new Error(`application log lookup failed: ${usedErr.message}`)

  // Kueri 3: log keputusan pengguna (incomplete) untuk persetujuan ini.
  const { data: resolvedLogs, error: resolvedErr } = await db
    .from('application_logs')  // tabel log
    .select('id, details')  // kolom yang dibutuhkan
    .eq('user_id', userId)  // milik pengguna
    .eq('status', 'incomplete')  // status incomplete
    .contains('details', { approval_request_id: approvalId })  // details memuat approval_request_id ini
  // Galat database: lempar.
  if (resolvedErr) throw new Error(`resolution log lookup failed: ${resolvedErr.message}`)
  // Hitung log yang alasannya (details.reason) termasuk RESOLVED_UNSENT_REASONS (ditutup atau diganti persetujuan baru). Larik kosong bila data null.
  const resolvedCount = ((resolvedLogs ?? []) as Array<{ details?: { reason?: unknown } | null }>).filter(
    (r) => typeof r.details?.reason === 'string' && RESOLVED_UNSENT_REASONS.has(r.details.reason)  // hanya alasan berupa teks yang ada di himpunan itu
  ).length  // jumlahnya

  // Kueri 4: tugas antrean untuk persetujuan ini.
  const { data: runs, error: runsErr } = await db
    .from('automation_queue')  // tabel antrean tugas
    .select('id, status, job_type')  // kolom yang dibutuhkan
    .eq('user_id', userId)  // milik pengguna
    .in('job_type', ['apply', 'extension_apply'])  // jenis apply (worker) atau extension_apply (ekstensi)
    .eq('payload->>approval_request_id', approvalId)  // payload->>approval_request_id = :id
  // Galat database: lempar.
  if (runsErr) throw new Error(`queue lookup failed: ${runsErr.message}`)
  // Tugas sebagai larik; null menjadi larik kosong.
  const rows: Array<{ status?: string; job_type?: string }> = runs ?? []

  // Susun fakta untuk decideRerun.
  return {
    approval,  // baris persetujuan
    now,  // waktu patokan
    usedCount: used?.length ?? 0,  // jumlah log terkirim (paling banyak 1, karena kueri memakai limit 1)
    activeCount: rows.filter((r) => r.status === 'pending' || r.status === 'processing').length,  // tugas pending atau processing
    totalCount: rows.length,  // semua tugas (percobaan awal dan rerun)
    resolvedCount,  // jumlah log keputusan pengguna
    existingJobType: rows.find((r) => r.job_type === 'extension_apply' || r.job_type === 'apply')?.job_type ?? null,  // jenis tugas pertama (extension_apply atau apply), menentukan kanal rerun; null bila tidak ada
  }
}

export interface RerunQueue {
  addApprovedApplyJob(userId: string, approvalId: string): Promise<{ id: string }>  // tambah tugas apply untuk worker
  addApprovedExtensionApplyJob?(userId: string, approvalId: string): Promise<{ id: string }>  // opsional: tambah tugas untuk ekstensi
}

export interface RerunReply {
  status: number  // kode status HTTP
  body: Record<string, unknown>  // isi JSON jawaban
}

/** Whole rerun flow behind the route: facts, decision, enqueue. Returns the HTTP status and body to send. */
export async function rerunApproval(
  db: RerunDb,  // klien database minimal
  queue: RerunQueue,  // antrean tugas
  userId: string,  // pemilik persetujuan
  approvalId: string,  // id persetujuan
  now: Date = new Date()  // waktu patokan
): Promise<RerunReply> {
  try {
    // Alur rerunApproval (di dalam try): (1) tutup tugas mati; (2) kumpulkan fakta; (3) decideRerun, bila `'error' in verdict` kembalikan status itu
    // (`'error' in verdict` = type narrowing: properti error hanya ada pada varian ok: false); (4) cek lamaran ganda; (5) pilih jalur: ekstensi bila
    // persetujuan berkanal 'extension' atau tugas sebelumnya extension_apply, atau (bila tidak ada petunjuk lain) hasil resolveApplyChannel mengarah ke
    // ekstensi; selain itu worker; (6) masukkan ke antrean lewat addApprovedExtensionApplyJob atau addApprovedApplyJob dan jawab 200 dengan queue_job_id.
    // STATUS BL-001: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/stale-queue-jobs.test.ts, tests/approval-rerun.test.ts) | E2E BELUM
    // Tugas `processing` yang sudah mati (ekstensi tanpa heartbeat > 5 menit, worker > 30 menit) ditutup dulu, supaya "Coba lagi"
    // tidak dijawab 409 "Agent is already working" sampai sapuan antrean berikutnya. Aturan: services/stale-queue-jobs.ts.
    await retireStaleApprovalJobsSafe(db, userId, approvalId, now)
    // Kumpulkan fakta dari database.
    const facts = await fetchRerunFacts(db, userId, approvalId, now)
    // Nilai dengan aturan rerun.
    const verdict = decideRerun(facts)
    // Ditolak: jawab dengan status dan galat dari verdict.
    if ('error' in verdict) return { status: verdict.status, body: { error: verdict.error } }

    // Lamaran ganda: sama dengan `approve` dan `authorize-submit`. Pengguna yang sudah mengirim ke lowongan atau perusahaan
    // yang sama tidak boleh mengantrekan lagi lewat rerun (fail closed bila pemeriksaan gagal).
    const duplicate = await duplicateReplyForApproval(db, userId, facts.approval ?? {})
    // Ada lamaran ganda: jawab dengan balasan dari pemeriksaan itu.
    if (duplicate) return { status: duplicate.status, body: duplicate.body }

    // Pakai ekstensi bila persetujuan atau tugas sebelumnya sudah memakai kanal extension.
    let useExtension = facts.approval?.apply_channel === 'extension' || facts.existingJobType === 'extension_apply'
    // Bila belum jelas (bukan 'worker', belum ada tugas sebelumnya, ada lowongan): tanya resolveApplyChannel kanal lowongan.
    if (!useExtension && facts.approval?.apply_channel !== 'worker' && !facts.existingJobType && facts.approval?.job_id) {
      // try: pencarian kanal bisa gagal.
      try {
        // Cari kanal lowongan di database.
        const ch = await resolveApplyChannel(db, facts.approval.job_id)
        // Kanalnya mengarah ke ekstensi: pakai ekstensi.
        if (routesToExtension(ch)) useExtension = true
      } catch {  // pencarian kanal gagal
        // biarkan fallback ke jalur worker bila lookup jobs tidak tersedia (mis. FakeDb minimal)
      }
    }

    const queued =
      useExtension && typeof queue.addApprovedExtensionApplyJob === 'function'  // syarat jalur ekstensi: dipilih dan antrean mendukungnya
        ? await queue.addApprovedExtensionApplyJob(userId, approvalId)  // jalur ekstensi: tugas extension_apply
        : await queue.addApprovedApplyJob(userId, approvalId)  // jalur worker: tugas apply
    // Sukses: 200 beserta id tugas antrean.
    return { status: 200, body: { success: true, queue_job_id: queued.id } }
  // Galat yang termasuk galat klien (mis. persetujuan kedaluwarsa di antara pemeriksaan dan penambahan ke antrean) dijawab 4xx lewat clientErrorReply.
  // Galat lain: pesan database/antrean hanya masuk log server, klien menerima pesan generik 'Failed to queue rerun' (kode rerun_failed).
  } catch (err: any) {
    // Consent that lapsed between the checks above and the enqueue is a client-side condition (403).
    const client = clientErrorReply(err)
    // Galat klien (misalnya izin kedaluwarsa, 403): jawab apa adanya.
    if (client) return { status: client.statusCode, body: client.body }
    // The database or queue message goes to the server log only, never to the client.
    console.error('[rerun] failed to queue rerun:', String(err?.message ?? err))
    // Jawab 500 dengan pesan umum.
    return { status: 500, body: { error: 'Failed to queue rerun', code: 'rerun_failed' } }
  }
}
