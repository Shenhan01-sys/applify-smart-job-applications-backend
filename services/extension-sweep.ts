/**
 * services/extension-sweep.ts: "penyapu" tugas `extension_apply` di antrean (`automation_queue`) yang tidak akan pernah selesai, lalu menandainya `failed` dengan pesan yang jelas untuk pengguna.
 *
 * PERAN FILE
 * Setiap lamaran lewat ekstensi browser menjadi satu baris `automation_queue` (job_type `extension_apply`). Ekstensi mengambil baris itu (klaim), mengirim detak (heartbeat), lalu melepas atau menyelesaikannya.
 * Kalau ekstensi mati, persetujuan kedaluwarsa, atau jatah percobaan habis, baris itu tersangkut dan kartu di layar Persetujuan seolah masih bekerja. File ini menutup baris-baris seperti itu.
 * Ada dua lapis: RPC lama di database (`sweep_extension_apply_jobs`) dan sapuan Node (`sweepExtensionJobsNode`) yang melengkapi kondisi yang tidak dicakup RPC.
 * Semua perubahan dibuat hati-hati: UPDATE hanya mengenai baris yang MASIH sama dengan yang dibaca (kunci optimistis), supaya tugas yang baru saja mendapat heartbeat tidak ikut dimatikan.
 * Status BL-008 pada berkas ini menandai perbaikan yang belum lolos uji end-to-end.
 *
 * POSISI DI ALUR APPLIFY
 * - Dipanggil services/extension-queue.ts (`claimExtensionJob`): di awal setiap klaim, sehingga rute POST /api/extension/jobs/claim (api/routes/extension.ts) ikut menyapu setiap kali ekstensi polling.
 * - Dipakai services/stale-queue-jobs.ts (`isStalePendingExtensionJob`, `matchPendingExtensionSnapshot`, `stalePendingExtensionMessage`, `EXTENSION_STALE_MS`), yang dipanggil api/routes/approval.ts lewat `retireStaleApprovalJobsSafe` pada POST /api/approvals/:id/extension-consent, /mark-sent, /not-sent, dan /close.
 * - Memanggil: services/queue-guard.ts (tipe `GuardDb`), services/uuid.ts (`isUuid`), services/approval-shared.ts (`RESOLVED_UNSENT_REASONS`), services/extension-wait-reason.ts (`cleanReleaseText`, `parsePermissionRequired`).
 *
 * ANALOGI LARAVEL
 * Mirip perintah terjadwal pembersih antrean (seperti `queue:prune-failed` atau "reaper" untuk job yang macet) yang memakai `UPDATE ... WHERE id = ? AND status = ? AND <kolom belum berubah>` sebagai kunci optimistis, bukan `lockForUpdate()`.
 *
 * DAFTAR ISI
 * - EXTENSION_SWEEP_RPC, EXTENSION_STALE_MS, SWEEP_BATCH: konstanta.
 * - EXHAUSTED_MESSAGE, EXPIRED_MESSAGE, RESOLVED_MESSAGE, MISSING_APPROVAL_MESSAGE, USER_STOPPED_ERROR: pesan dan kode.
 * - SweepResult, isMissingFunction: hasil dan deteksi RPC yang belum ada.
 * - isWaitOrPauseReleaseError, isFailureReleaseError, pendingDueMs, isStalePendingExtensionJob, stalePendingExtensionMessage, lastBeatMs: penilai tugas usang.
 * - PENDING_SNAPSHOT_COLUMNS, matchPendingExtensionSnapshot, failExtensionQueueRow: penutupan baris dengan kunci optimistis.
 * - sweepExtensionJobsNode, sweepExtensionJobs: sapuan Node dan sapuan gabungan (titik masuk).
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa ada dua sapuan (RPC dan Node)? RPC lama tidak mencakup semua kondisi (misalnya `pending` yang macet setelah gagal, atau tugas dengan persetujuan yang sudah ditutup), dan RPC bisa belum terpasang di sebuah database. Node melengkapi atau menggantikannya.
 * 2. Bagaimana mencegah tugas yang sebenarnya masih hidup ikut ditutup? `failExtensionQueueRow` hanya mengubah baris bila `status`, `processed_at`, `heartbeat_at` (atau kolom jadwal, galat, dan jatah untuk `pending`) masih sama dengan saat dibaca. Heartbeat yang tiba di antaranya membuat UPDATE tidak mengenai baris.
 * 3. Kenapa persetujuan dibaca per 50? Daftar id dikirim di URL PostgREST (`in.(...)`); batas 50 menjaga panjang URL.
 * 4. Apa yang terjadi bila sapuan gagal? Pemanggil (klaim) membungkusnya dalam try/catch terbaik-upaya sehingga klaim tetap jalan. Di dalam file ini, galat membaca antrean dilempar, galat membaca persetujuan satu kelompok hanya melewati kelompok itu.
 */
/**
 * Sapu tugas `extension_apply` yang tidak akan pernah selesai.
 *
 * Backend menyapu tugas pada awal klaim ekstensi. RPC lama menutup tugas dengan persetujuan
 * kedaluwarsa dan tugas processing yang macet serta kehabisan jatah. Sapuan Node juga menutup tugas
 * pending yang macet setelah gagal, dan tugas dengan persetujuan yang sudah ditutup atau dipakai.
 * Worker masih memakai RPC lama secara mandiri.
 */
// Tipe `GuardDb` (services/queue-guard.ts): antarmuka klien database minimal (`from(...)`, dan `rpc` bila ada). `import type` = hanya tipe, tidak ada kode yang ikut dimuat saat dijalankan.
import type { GuardDb } from './queue-guard.js'
// `isUuid(nilai)` (services/uuid.ts): pemeriksa teks berbentuk UUID, sekaligus penjaga tipe (type guard) bahwa nilainya `string`.
import { isUuid } from './uuid.js'
// `RESOLVED_UNSENT_REASONS` (services/approval-shared.ts): himpunan alasan `incomplete` yang berarti persetujuan SUDAH ditutup tanpa terkirim (ditinggalkan, "belum terkirim", ditutup pengguna).
import { RESOLVED_UNSENT_REASONS } from './approval-shared.js'
// Dari extension-wait-reason.ts: `cleanReleaseText` (membersihkan teks galat; kosong menjadi null) dan `parsePermissionRequired` (membaca kode "menunggu izin" dari teks galat; null bila bukan).
import { cleanReleaseText, parsePermissionRequired } from './extension-wait-reason.js'

/**
 * EXTENSION_SWEEP_RPC: nama fungsi Postgres (RPC) yang menyapu tugas ekstensi di database: `sweep_extension_apply_jobs(p_user_id, p_stale_after_seconds)`. Mengembalikan jumlah baris yang ditutup.
 */
export const EXTENSION_SWEEP_RPC = 'sweep_extension_apply_jobs'
/**
 * EXTENSION_STALE_MS: batas "usang" 5 menit (`5 * 60 * 1000` = 300.000 ms). Tugas ekstensi tanpa tanda hidup lebih lama dari ini dianggap mati. Angkanya sama dengan RPC klaim di database dan dengan layar Persetujuan di frontend.
 */
export const EXTENSION_STALE_MS = 5 * 60 * 1000
/**
 * SWEEP_BATCH: paling banyak 200 baris antrean dibaca per sapuan (`LIMIT 200`), supaya satu sapuan tidak berat. Sisanya tersapu pada sapuan berikutnya.
 */
const SWEEP_BATCH = 200

/**
 * EXHAUSTED_MESSAGE: pesan untuk tugas yang jatah percobaannya habis dan ekstensi berhenti merespons. Disimpan di `automation_queue.error_message` lalu ditampilkan di kartu.
 */
export const EXHAUSTED_MESSAGE =
  'Ekstensi berhenti merespons dan jatah percobaan sudah habis. Jalankan ulang lamaran dari halaman Persetujuan.'
/**
 * EXPIRED_MESSAGE: pesan untuk tugas yang persetujuannya tidak lagi `approved` atau sudah lewat `expires_at`.
 */
export const EXPIRED_MESSAGE =
  'Persetujuan sudah tidak berlaku (kedaluwarsa) sebelum ekstensi selesai mengerjakannya. Setujui lowongan ini lagi.'
/**
 * RESOLVED_MESSAGE: pesan untuk tugas yang persetujuannya sudah diproses (sudah ada log kirim) atau sudah punya kunci kirim (`approval_submit_claims`) sehingga tidak boleh dikerjakan lagi.
 */
// STATUS BL-008: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/extension-sweep.test.ts, tests/stale-queue-jobs.test.ts, tests/integration/approvals.test.ts) | E2E BELUM
export const RESOLVED_MESSAGE =
  'Persetujuan ini sudah diproses atau ditutup sebelumnya.'
/**
 * MISSING_APPROVAL_MESSAGE: pesan untuk tugas yang `payload.approval_request_id`-nya tidak ada atau bukan UUID.
 */
export const MISSING_APPROVAL_MESSAGE =
  'Tugas ekstensi tidak memiliki persetujuan yang sah. Ajukan ulang dari halaman Lowongan.'
/**
 * USER_STOPPED_ERROR: kode galat `user_stopped` yang ditulis saat pengguna sendiri menghentikan tugas dari ekstensi. Bukan kegagalan eksekusi, jadi tidak dihitung sebagai galat usang.
 */
export const USER_STOPPED_ERROR = 'user_stopped'

/**
 * SweepResult: hasil sapuan: `failed` = jumlah baris yang ditutup, `via` = jalur yang dipakai ('rpc' bila RPC berhasil lalu Node melengkapi, 'node' bila RPC tidak ada).
 */
export interface SweepResult {
  failed: number
  via: 'rpc' | 'node'
}

/**
 * isMissingFunction: true bila galat berarti fungsi RPC belum terpasang di database. Tiga tanda: kode Postgres `42883` (undefined_function), kode PostgREST `PGRST202` (fungsi tidak ada di schema cache), atau pesan galat menyebut `sweep_extension_apply_jobs` (regex `i` tidak peduli huruf besar/kecil). `?.` aman bila `err` null.
 */
const isMissingFunction = (err: { code?: string; message?: string } | null | undefined): boolean =>
  err?.code === '42883' || err?.code === 'PGRST202' || /sweep_extension_apply_jobs/i.test(String(err?.message ?? ''))

/**
 * isWaitOrPauseReleaseError: true bila teks galat saat tugas dilepas menandakan JEDA atau MENUNGGU, bukan kegagalan.
 *
 * Parameter: `raw` (nilai `error_message` baris; tipe `unknown`). Nilai kembali: boolean.
 * Langkah: teks dibersihkan; kosong = true (tidak ada galat berarti baris hanya menunggu); berisi kode izin ("permission required") = true (menunggu pengguna memberi izin); sama dengan `user_stopped` = true.
 * Dipakai `isFailureReleaseError` untuk memisahkan "menunggu" dari "gagal".
 */
// STATUS BL-008: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/extension-sweep.test.ts, tests/stale-queue-jobs.test.ts, tests/integration/approvals.test.ts) | E2E BELUM
/** Alasan jeda/menunggu yang memang mengharuskan baris tetap `pending`, bukan galat eksekusi ekstensi. */
export function isWaitOrPauseReleaseError(raw: unknown): boolean {
  const text = cleanReleaseText(raw)
  if (!text) return true
  if (parsePermissionRequired(text) !== null) return true
  return text === USER_STOPPED_ERROR
}

/**
 * isFailureReleaseError: kebalikan praktis dari `isWaitOrPauseReleaseError`: ada teks galat, dan teks itu bukan alasan jeda atau izin. Tanda `&&` menjaga bahwa teks kosong tidak dihitung galat.
 */
/** true bila `error_message` berisi galat eksekusi nyata (mis. "Gagal membuka tab."), bukan alasan jeda/izin. */
export function isFailureReleaseError(raw: unknown): boolean {
  return cleanReleaseText(raw) !== null && !isWaitOrPauseReleaseError(raw)
}

/**
 * pendingDueMs: waktu jatuh tempo tugas `pending` dalam milidetik sejak epoch Unix.
 *
 * Parameter: `row` (baris antrean). Nilai kembali: angka, atau null bila tidak ada kolom waktu yang terbaca.
 * Langkah: coba `scheduled_at` lalu `created_at`; ambil yang pertama berupa string tak kosong dan bisa diurai oleh `Date.parse` (hasil bukan NaN: `Number.isFinite`). Kolom pertama yang sah menang.
 */
/** Waktu jatuh tempo tugas `pending` (`scheduled_at`, cadangan `created_at`), atau null bila tidak terbaca. */
export function pendingDueMs(row: Record<string, any>): number | null {
  for (const col of ['scheduled_at', 'created_at']) {
    const raw = row?.[col]
    if (typeof raw === 'string' && raw) {
      const t = Date.parse(raw)
      if (Number.isFinite(t)) return t
    }
  }
  return null
}

/**
 * isStalePendingExtensionJob: menentukan apakah tugas `extension_apply` berstatus `pending` sudah mati/usang.
 *
 * Parameter: `row` (baris antrean), `nowMs` (waktu sekarang, ms), `staleMs` (batas usang; bawaan 5 menit). Nilai kembali: boolean.
 * Langkah: bukan baris `extension_apply` berstatus `pending` = false; jatah percobaan habis (`retry_count >= max_retries`, bawaan 0 dan 3) = true; tidak ada galat eksekusi = false (tugas segar atau menunggu izin/jeda dibiarkan);
 * ada galat eksekusi dan jadwal ulangnya sudah lewat lebih dari `staleMs` = true.
 * Kalau diubah: menaikkan `staleMs` memperlambat penutupan tugas macet; menghapus syarat galat membuat semua `pending` lama ikut ditutup, termasuk yang sedang menunggu izin.
 */
/**
 * Tugas `extension_apply` berstatus `pending` yang sudah mati/usang:
 *   1. jatah percobaan habis (`retry_count >= max_retries`), atau
 *   2. dilepas karena galat eksekusi (mis. "Gagal membuka tab.") dan jadwal ulangnya lewat lebih dari `staleMs`.
 * Baris `pending` segar tanpa galat (atau menunggu izin/jeda pengguna) dibiarkan agar ekstensi sempat menyambung ulang.
 */
export function isStalePendingExtensionJob(
  row: Record<string, any> | null | undefined,
  nowMs: number,
  staleMs: number = EXTENSION_STALE_MS
): boolean {
  if (!row || row.job_type !== 'extension_apply' || row.status !== 'pending') return false
  if (Number(row.retry_count ?? 0) >= Number(row.max_retries ?? 3)) return true
  if (!isFailureReleaseError(row.error_message)) return false
  const due = pendingDueMs(row)
  return due !== null && nowMs - due > staleMs
}

/**
 * stalePendingExtensionMessage: memilih pesan untuk tugas `pending` usang. Jatah habis = `EXHAUSTED_MESSAGE`; kalau tidak, bila ada teks galat dikembalikan pesan "Tugas ekstensi gagal (alasan) ..." dengan alasan itu; kalau tidak ada alasan, `EXHAUSTED_MESSAGE`.
 */
export function stalePendingExtensionMessage(row: Record<string, any> | null | undefined): string {
  if (Number(row?.retry_count ?? 0) >= Number(row?.max_retries ?? 3)) return EXHAUSTED_MESSAGE
  const reason = cleanReleaseText(row?.error_message)
  return reason
    ? `Tugas ekstensi gagal (${reason}) dan terhenti saat antre ulang. Jalankan ulang lamaran dari halaman Persetujuan.`
    : EXHAUSTED_MESSAGE
}

/**
 * lastBeatMs: tanda hidup terakhir sebuah baris dalam milidetik: `heartbeat_at`, lalu `processed_at`, lalu `created_at` (yang pertama terbaca). Bila tidak ada yang terbaca, hasilnya 0 (sangat lama).
 * Catatan: 0 berarti "tampak lama sekali", tetapi penutupan baris `processing` di sapuan Node tetap menunggu syarat jatah percobaan habis.
 */
// STATUS BL-008: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/extension-sweep.test.ts, tests/stale-queue-jobs.test.ts, tests/integration/approvals.test.ts) | E2E BELUM
function lastBeatMs(row: Record<string, any>): number {
  for (const col of ['heartbeat_at', 'processed_at', 'created_at']) {
    const raw = row?.[col]
    if (typeof raw === 'string' && raw) {
      const t = Date.parse(raw)
      if (Number.isFinite(t)) return t
    }
  }
  return 0
}

/**
 * PENDING_SNAPSHOT_COLUMNS: empat kolom baris `pending` yang dibandingkan saat menutupnya: `scheduled_at`, `error_message`, `retry_count`, `max_retries`. Bila salah satunya berubah sejak dibaca, berarti baris itu masih "bergerak" dan tidak boleh ditutup. `as const` membuat daftar ini hanya-baca dan tipenya literal.
 */
// STATUS BL-008: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/extension-sweep.test.ts, tests/stale-queue-jobs.test.ts, tests/integration/approvals.test.ts) | E2E BELUM
const PENDING_SNAPSHOT_COLUMNS = ['scheduled_at', 'error_message', 'retry_count', 'max_retries'] as const

/**
 * matchPendingExtensionSnapshot: menambahkan syarat WHERE ke sebuah query agar hanya mengenai baris `pending` yang masih sama dengan bacaan awal.
 *
 * Parameter: `query` (query Supabase yang dibangun), `row` (nilai kolom hasil bacaan awal). Nilai kembali: query yang sudah diperkaya.
 * Langkah: untuk tiap kolom di `PENDING_SNAPSHOT_COLUMNS`, nilai null menjadi `.is(kolom, null)` (SQL: `kolom IS NULL`), selain itu `.eq(kolom, nilai)` (SQL: `kolom = nilai`). Dipakai juga oleh services/stale-queue-jobs.ts.
 * Ini kunci optimistis: tidak ada penguncian baris di database, hanya UPDATE bersyarat.
 */
/** Pertahankan status antre ulang bila jadwal, galat, atau jatah berubah sejak pembacaan. */
export function matchPendingExtensionSnapshot(
  query: ReturnType<GuardDb['from']>,
  row: Partial<Record<(typeof PENDING_SNAPSHOT_COLUMNS)[number], unknown>>
) {
  for (const col of PENDING_SNAPSHOT_COLUMNS) {
    query = row[col] == null ? query.is(col, null) : query.eq(col, row[col])
  }
  return query
}

/**
 * failExtensionQueueRow: menandai satu baris antrean `failed` dengan pesan.
 *
 * Parameter: `db`, `row` (baris hasil bacaan), `message` (pesan untuk pengguna), `iso` (waktu sekarang format ISO). Nilai kembali: `Promise<boolean>`: true bila baris benar-benar berubah.
 * Padanan SQL: `UPDATE automation_queue SET status = 'failed', completed_at = :iso, error_message = left(:message, 240) WHERE id = :id AND user_id = :user_id AND job_type = 'extension_apply' AND status = :status_dibaca AND <kolom snapshot sama> RETURNING id`.
 * Snapshot: untuk `pending` dipakai `matchPendingExtensionSnapshot`; untuk `processing` wajib `processed_at` dan (bila kolomnya ada pada baris) `heartbeat_at` sama dengan saat dibaca.
 * Nilai kembali true hanya bila tidak ada galat dan minimal satu baris dikembalikan (`select('id')`); false berarti baris sudah berubah atau gagal ditulis, dan tidak ada yang dilaporkan sebagai ditutup.
 * Efek samping: menulis `automation_queue`. Kalau diubah: bila syarat snapshot dibuang, tugas yang baru mendapat heartbeat bisa ikut dimatikan.
 */
export async function failExtensionQueueRow(db: GuardDb, row: Record<string, any>, message: string, iso: string): Promise<boolean> {
  // production tidak punya automation_queue.updated_at.
  // Query UPDATE disusun bertahap lewat rantai metode Supabase; belum dijalankan sampai di-`await`. Syarat tambahan ditempel lewat `q = ...` di bawah.
  let q = db
    .from('automation_queue')
    .update({ status: 'failed', completed_at: iso, error_message: message.slice(0, 240) })
    .eq('id', row.id)
    .eq('user_id', row.user_id)
    .eq('job_type', 'extension_apply')
    .eq('status', row.status)
  // Cabang kunci optimistis: `pending` memakai snapshot jadwal, galat, dan jatah; `processing` memakai `processed_at` dan `heartbeat_at`.
  if (row.status === 'pending') {
    q = matchPendingExtensionSnapshot(q, row)
  } else {
    q = row.processed_at == null ? q.is('processed_at', null) : q.eq('processed_at', row.processed_at)
    if ('heartbeat_at' in row) {
      q = row.heartbeat_at == null ? q.is('heartbeat_at', null) : q.eq('heartbeat_at', row.heartbeat_at)
    }
  }
  // `.select('id')` setelah UPDATE membuat database mengembalikan id baris yang berubah (padanan `RETURNING id`); dengan itu jumlah baris yang tersentuh bisa dicek.
  const res = await q.select('id')
  return !res.error && Array.isArray(res.data) && res.data.length > 0
}

/**
 * sweepExtensionJobsNode: sapuan Node: melengkapi RPC, atau menjalankan seluruh pemeriksaan bila RPC belum ada.
 *
 * Parameter: `db`, `opts` ({ userId?, now?, staleAfterMs? }; `userId` kosong hanya untuk klien service-role). Nilai kembali: `Promise<number>`: jumlah baris yang ditutup. Melempar galat bila membaca antrean gagal.
 * Langkah kerja:
 * 1. Baca antrean. SQL: `SELECT * FROM automation_queue WHERE job_type = 'extension_apply' AND status IN ('pending','processing') [AND user_id = ?] ORDER BY scheduled_at ASC LIMIT 200`.
 * 2. Baris tanpa `payload.approval_request_id` yang berupa UUID ditutup dengan `MISSING_APPROVAL_MESSAGE`.
 * 3. Sisanya dikelompokkan per 50 id persetujuan. Tiap kelompok: baca `approval_requests` (id, user_id, status, expires_at); persetujuan SAH = `status = 'approved'` dan `expires_at` masih di masa depan.
 * 4. Untuk persetujuan sah, baca paralel (`Promise.all`) `application_logs` berstatus success, submit_unverified, atau incomplete dengan `details->>approval_request_id` termasuk daftar (incomplete dihitung hanya bila alasannya termasuk `RESOLVED_UNSENT_REASONS`), dan `approval_submit_claims` untuk id yang sama. Hasilnya: himpunan `resolved` (sudah diproses) dan `claimed` (kunci kirim sudah ada).
 * 5. Putuskan pesan per baris: persetujuan tidak sah = `EXPIRED_MESSAGE`; sudah diproses, atau `pending` yang kuncinya sudah ada = `RESOLVED_MESSAGE`; selain itu belum ada tindakan. Tutup dengan `failExtensionQueueRow`.
 * 6. Tugas macet yang belum ditutup: `processing` dengan tanda hidup lebih tua dari `staleMs` DAN jatah habis = `EXHAUSTED_MESSAGE`; `pending` usang (`isStalePendingExtensionJob`) = pesan dari `stalePendingExtensionMessage`.
 * Efek samping: baca dan tulis `automation_queue`, baca tiga tabel lain. Batas minimum `staleMs` adalah 60 detik (`Math.max(60_000, ...)`).
 */
// STATUS BL-008: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/extension-sweep.test.ts, tests/stale-queue-jobs.test.ts, tests/integration/approvals.test.ts) | E2E BELUM
/** Sapuan Node melengkapi RPC, atau menjalankan seluruh pemeriksaan bila RPC belum tersedia. */
export async function sweepExtensionJobsNode(
  db: GuardDb,
  opts: { userId?: string | null; now?: Date; staleAfterMs?: number } = {}
): Promise<number> {
  // `opts.now ?? new Date()`: pakai jam yang disuntikkan (tes) bila ada, selain itu jam sekarang. `iso` dipakai sebagai `completed_at`.
  const now = opts.now ?? new Date()
  const iso = now.toISOString()
  const staleMs = Math.max(60_000, opts.staleAfterMs ?? EXTENSION_STALE_MS)

  // Query pembacaan antrean (belum dijalankan): `.in('status', [...])` = `status IN (...)`, `.order(...)` = `ORDER BY`, `.limit(...)` = `LIMIT`. Bila `userId` ada, ditambah `AND user_id = ?` di baris berikutnya.
  let q = db
    .from('automation_queue')
    .select('*')
    .eq('job_type', 'extension_apply')
    .in('status', ['pending', 'processing'])
    .order('scheduled_at', { ascending: true })
    .limit(SWEEP_BATCH)
  if (opts.userId) q = q.eq('user_id', opts.userId)
  const { data, error } = await q
  // Galat membaca antrean dilempar, supaya pemanggil tahu sapuan tidak berjalan (pemanggil klaim menangkapnya sebagai terbaik-upaya).
  if (error) throw new Error(`extension sweep lookup failed: ${error.message}`)
  // `Array.isArray(data) ? data : []` melindungi dari `data` berupa null.
  const rows: Array<Record<string, any>> = Array.isArray(data) ? data : []
  if (rows.length === 0) return 0

  // `failedIds`: id baris yang sudah ditutup pada sapuan ini, supaya tahap 2 tidak menutup dua kali. `failed`: penghitung hasil.
  const failedIds = new Set<string>()
  let failed = 0

  // `approvalIdOf`: mengambil id persetujuan dari payload baris bila berupa UUID, dalam huruf kecil; selain itu null. `approvalKey`: kunci gabungan "user/persetujuan" agar persetujuan dua pengguna tidak tertukar.
  // Persetujuan tidak sah, kedaluwarsa, atau sudah selesai diproses lebih dulu agar pesannya akurat.
  const approvalIdOf = (row: Record<string, any>): string | null => {
    const id = row.payload?.approval_request_id
    return isUuid(id) ? id.toLowerCase() : null
  }
  const approvalKey = (userId: string, approvalId: string) => `${userId}/${approvalId}`
  // `withApproval`: baris yang punya id persetujuan sah, dalam bentuk `{ row, id, key }`. `flatMap` dengan `[]` untuk yang tidak sah = filter dan map sekaligus.
  const withApproval = rows.flatMap((row) => {
    const id = approvalIdOf(row)
    return id ? [{ row, id, key: approvalKey(row.user_id, id) }] : []
  })
  // Tutup baris tanpa persetujuan sah. `await` di dalam kondisi `&&`: dipanggil hanya bila `approvalIdOf` null (hubung-singkat).
  for (const row of rows) {
    if (!approvalIdOf(row) && await failExtensionQueueRow(db, row, MISSING_APPROVAL_MESSAGE, iso)) {
      failedIds.add(String(row.id))
      failed++
    }
  }

  // Batasi panjang URL PostgREST saat membaca ID persetujuan sekaligus.
  // `[...new Set(...)]` membuang id kembar; kemudian dibaca per 50 (`start += 50`).
  const approvalIds = [...new Set(withApproval.map(({ id }) => id))]
  for (let start = 0; start < approvalIds.length; start += 50) {
    const ids = approvalIds.slice(start, start + 50)
    let aq = db.from('approval_requests').select('id, user_id, status, expires_at').in('id', ids)
    if (opts.userId) aq = aq.eq('user_id', opts.userId)
    const { data: approvals, error: approvalError } = await aq
    // Galat membaca satu kelompok persetujuan hanya melewati kelompok itu (bukan seluruh sapuan): baris itu tidak ditutup sekarang, dicoba lagi pada sapuan berikutnya.
    if (approvalError) continue

    // `valid`: himpunan kunci persetujuan yang masih sah; `validIds`: id-nya, untuk query berikutnya.
    const valid = new Set<string>()
    const validIds: string[] = []
    for (const approval of Array.isArray(approvals) ? approvals : []) {
      if (approval.status !== 'approved' || !(Date.parse(approval.expires_at) > now.getTime())) continue
      valid.add(approvalKey(approval.user_id, approval.id))
      validIds.push(approval.id)
    }
    // `resolved`: persetujuan yang sudah punya log akhir. `claimed`: persetujuan yang sudah punya kunci kirim `approval_submit_claims` (kunci ini mencegah satu persetujuan terkirim dua kali).
    const resolved = new Set<string>()
    const claimed = new Set<string>()
    if (validIds.length > 0) {
      // `details->>approval_request_id` adalah operator JSON Postgres (`->>` = ambil sebagai teks) pada kolom `details`; `.in(...)` memfilter ke id yang sah.
      let lq = db.from('application_logs')
        .select('user_id, status, details')
        .in('status', ['success', 'submit_unverified', 'incomplete'])
        .in('details->>approval_request_id', validIds)
      let cq = db.from('approval_submit_claims').select('user_id, approval_request_id').in('approval_request_id', validIds)
      if (opts.userId) {
        lq = lq.eq('user_id', opts.userId)
        cq = cq.eq('user_id', opts.userId)
      }
      // Dua query berjalan bersamaan (`Promise.all`), hasilnya didestruktur menjadi dua nilai.
      const [logRes, claimRes] = await Promise.all([lq, cq])
      if (!logRes.error && Array.isArray(logRes.data)) {
        for (const log of logRes.data) {
          // Log `incomplete` hanya berarti "sudah ditutup" bila alasannya termasuk alasan tidak terkirim yang sudah diselesaikan (ditinggalkan, belum terkirim, ditutup). Selain itu diabaikan (`continue`): lamarannya masih bisa dilanjutkan.
          if (log.status === 'incomplete' && !RESOLVED_UNSENT_REASONS.has(log.details?.reason)) continue
          resolved.add(approvalKey(log.user_id, log.details?.approval_request_id))
        }
      }
      if (!claimRes.error && Array.isArray(claimRes.data)) {
        for (const claim of claimRes.data) claimed.add(approvalKey(claim.user_id, claim.approval_request_id))
      }
    }

    // `batch`: id persetujuan kelompok ini; baris dari kelompok lain dilewati.
    const batch = new Set(ids)
    for (const { row, id, key } of withApproval) {
      if (!batch.has(id)) continue
      // Penentuan pesan: tidak sah = kedaluwarsa; sudah diproses, atau `pending` yang sudah diklaim = sudah diproses; selain itu null (tidak ditutup). Dua operator ternary bersarang.
      const message = !valid.has(key) ? EXPIRED_MESSAGE :
        resolved.has(key) || (row.status === 'pending' && claimed.has(key)) ? RESOLVED_MESSAGE : null
      if (message && await failExtensionQueueRow(db, row, message, iso)) {
        failedIds.add(String(row.id))
        failed++
      }
    }
  }

  // Tahap 2. `processing` perlu DUA syarat: tanda hidup usang dan jatah percobaan habis (kalau jatah masih ada, biarkan agar bisa diklaim ulang). `pending` memakai `isStalePendingExtensionJob`.
  // 2. Tugas macet: `processing` heartbeat basi + jatah habis, atau `pending` usang karena galat / jatah habis.
  for (const row of rows) {
    if (failedIds.has(String(row.id))) continue
    if (row.status === 'processing') {
      if (lastBeatMs(row) >= now.getTime() - staleMs) continue
      if (Number(row.retry_count ?? 0) < Number(row.max_retries ?? 3)) continue
      if (await failExtensionQueueRow(db, row, EXHAUSTED_MESSAGE, iso)) {
        failedIds.add(String(row.id))
        failed++
      }
    } else if (row.status === 'pending' && isStalePendingExtensionJob(row, now.getTime(), staleMs)) {
      if (await failExtensionQueueRow(db, row, stalePendingExtensionMessage(row), iso)) {
        failedIds.add(String(row.id))
        failed++
      }
    }
  }

  return failed
}

/**
 * sweepExtensionJobs: titik masuk sapuan; menjalankan RPC dulu lalu sapuan Node.
 *
 * Parameter: `db`, `opts` (sama dengan `sweepExtensionJobsNode`). Nilai kembali: `Promise<SweepResult>`. Melempar galat bila RPC gagal karena sebab lain selain "fungsi belum ada", atau bila sapuan Node gagal membaca antrean.
 * Langkah: (1) bila `db.rpc` ada, panggil `sweep_extension_apply_jobs` dengan `p_user_id` dan `p_stale_after_seconds`; (2) bila RPC berhasil, hasil = jumlah dari RPC + sapuan Node, `via: 'rpc'`;
 * (3) bila RPC gagal karena fungsi belum ada (`isMissingFunction`), lanjut ke sapuan Node saja, `via: 'node'`; (4) galat RPC lain dilempar. `userId` kosong hanya untuk klien service-role.
 * Efek samping: menulis `automation_queue`. Kalau diubah: bila sapuan Node tidak dijalankan setelah RPC, kondisi yang tidak dicakup RPC lama (BL-008) tidak tertangani.
 */
// STATUS BL-008: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/extension-sweep.test.ts, tests/stale-queue-jobs.test.ts, tests/integration/approvals.test.ts) | E2E BELUM
/**
 * RPC lama tidak mencakup semua kondisi BL-008. Setelah RPC berhasil, lanjutkan sapuan Node;
 * bila RPC belum ada, jalankan sapuan Node saja. userId kosong hanya untuk klien service-role.
 */
export async function sweepExtensionJobs(
  db: GuardDb,
  opts: { userId?: string | null; now?: Date; staleAfterMs?: number } = {}
): Promise<SweepResult> {
  const staleMs = Math.max(60_000, opts.staleAfterMs ?? EXTENSION_STALE_MS)
  // `(db as any)` melepas pengecekan tipe karena `GuardDb` tidak mendeklarasikan `rpc`; di jalankan nyata, klien Supabase memilikinya, sedangkan tes memberi tiruan yang bisa tanpa `rpc`.
  if (typeof (db as any).rpc === 'function') {
    const res = await (db as any).rpc(EXTENSION_SWEEP_RPC, {
      p_user_id: opts.userId ?? null,
      p_stale_after_seconds: Math.round(staleMs / 1000),
    })
    if (!res?.error) {
      // `Number(res?.data ?? 0) || 0`: hasil RPC (jumlah) diubah ke angka, bernilai 0 bila bukan angka. Ditambah jumlah dari sapuan Node.
      const failed = (Number(res?.data ?? 0) || 0) + await sweepExtensionJobsNode(db, opts)
      return { failed, via: 'rpc' }
    }
    if (!isMissingFunction(res.error)) throw new Error(`extension sweep rpc failed: ${res.error.message}`)
  }
  return { failed: await sweepExtensionJobsNode(db, opts), via: 'node' }
}
