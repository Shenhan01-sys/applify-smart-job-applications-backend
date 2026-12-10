/**
 * services/extension-queue.ts: antrean tugas khusus Ekstensi Browser (baris `automation_queue` dengan `job_type = 'extension_apply'`).
 *
 * PERAN FILE
 * Ekstensi Chrome/Edge Applify tidak boleh "menembak" formulir lamaran sendirian. Ia harus lebih dulu mengambil (claim)
 * satu tugas dari antrean di server, lalu memberi tanda hidup (heartbeat) selama mengerjakannya, dan melepas (release)
 * tugas itu bila gagal atau batal. File ini berisi tiga operasi tersebut: `claimNextExtensionJob`,
 * `heartbeatExtensionJob`, dan `releaseExtensionJob`. Tugas yang diklaim selalu melewati pemeriksaan persetujuan
 * (approval) pengguna lebih dulu, sehingga lamaran tidak pernah berjalan tanpa persetujuan di halaman /approvals.
 * Worker Playwright di server mengabaikan baris bertipe `extension_apply` (lihat migrasi
 * `claim_automation_jobs`), jadi antrean ini hanya dikerjakan ekstensi.
 *
 * POSISI DI ALUR APPLIFY
 * - Dipanggil langsung oleh api/routes/extension.ts (didaftarkan di api/index.ts dengan prefix /api/extension):
 *   POST /jobs/claim -> `claimNextExtensionJob`, POST /jobs/:id/heartbeat -> `heartbeatExtensionJob`,
 *   POST /jobs/:id/release -> `releaseExtensionJob`. Ketiga rute itu hanya bisa dipakai dengan token ekstensi
 *   (fungsi `requireExtensionUser` di file rute tersebut).
 * - Di sisi klien, pemanggilnya adalah ekstensi: extension/src/background/queueRunner.ts (polling klaim, kirim
 *   heartbeat, lepas tugas).
 * - File ini memanggil: services/extension-runner.ts (galat `ExtensionRunnerError`, `isUuid`, dan
 *   `verifyExtensionApproval`), services/extension-sweep.ts (membersihkan tugas mati), services/extension-lease.ts
 *   (kepemilikan tugas lewat `lease_id`), services/extension-wait-reason.ts (alasan tugas menunggu),
 *   services/apply-channel.ts (menentukan jalur/platform lowongan), dan tipe `GuardDb` dari services/queue-guard.ts.
 * - Tidak ada service lain yang mengimpor file ini. Tes: tests/extension-queue.test.ts (dan tests/extension-lease.test.ts
 *   serta tests/extension-sweep.test.ts yang menyentuh bagian terkait).
 * - Baris antrean `extension_apply` dibuat oleh backend (services/queue.service.ts, method `addApprovedExtensionApplyJob`)
 *   setelah persetujuan sah, bukan oleh klien. Klien tidak bisa menyisipkan baris jenis ini langsung lewat Supabase karena
 *   kebijakan RLS-nya (lihat database/migrations/DRAFT_2026-11-24_extension_queue_and_channel.sql).
 *
 * ANALOGI LARAVEL / MYSQL
 * Mirip antrean database Laravel (tabel `jobs`): tabel `automation_queue` = tabel `jobs`, "claim" = worker yang
 * mengambil job dan mengisi kolom `reserved_at` dan `attempts`, "heartbeat" = memperpanjang masa reservasi, "release"
 * = `$this->release($delay)` (job dikembalikan ke antrean dengan jeda), `retry_count`/`max_retries` = `attempts`/`$tries`.
 * Bedanya, di sini yang menjadi "worker" adalah ekstensi di browser pengguna, dan sebuah tugas yang tidak memberi
 * heartbeat lebih dari 5 menit boleh diambil ulang (mirip `retry_after` di config/queue.php).
 * Query Supabase JS (`db.from('x').select().eq(...)`) adalah pembangun query PostgREST; padanan SQL-nya
 * ditulis di komentar di bawah.
 *
 * DAFTAR ISI
 * - Konstanta: EXTENSION_QUEUE_JOB_TYPE, EXTENSION_HEARTBEAT_INTERVAL_SEC, EXTENSION_LEASE_STALE_MS, DEFAULT_RELEASE_DELAY_SEC.
 * - ClaimedExtensionJob: bentuk data tugas yang dikirim ke ekstensi saat klaim berhasil.
 * - isMissingQueueSchemaError: mengenali galat "kolom/fungsi/tabel belum ada" (migrasi belum dijalankan).
 * - validQueueId, lastHeartbeatMs: pembantu kecil.
 * - hasWorkerOrSubmitConflict: cek persetujuan sudah diklaim jalur lain atau sedang dikerjakan worker.
 * - markQueueFailedSafe: menandai baris antrean `failed` tanpa pernah melempar galat.
 * - updateClaimLeaseColumnsSafe: UPDATE atomik untuk klaim versi Node (cadangan bila RPC SQL belum ada).
 * - claimNextExtensionJob: klaim satu tugas (inti file ini).
 * - heartbeatExtensionJob: perbarui tanda hidup tugas yang sedang diproses.
 * - releaseExtensionJob: kembalikan tugas ke antrean (pending) atau tutup (failed).
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa perlu heartbeat? Ekstensi bisa mati (tab ditutup, browser crash, laptop tidur). Tanpa heartbeat, tugas
 *    berstatus `processing` akan menggantung selamanya. Dengan heartbeat tiap 30 detik, tugas yang diam lebih dari
 *    5 menit dianggap ditinggalkan dan boleh diklaim ulang (jatah percobaan dihitung lewat `retry_count`).
 * 2. Apa gunanya `lease_id`? Itu "tanda kepemilikan": UUID acak yang dibuat server saat klaim dan disimpan di kolom
 *    `claimed_by`. Heartbeat/release harus membawa `lease_id` yang sama. Kalau tugas sudah diambil ekstensi lain
 *    (misalnya di dua browser), ekstensi lama mendapat 409 `lease_lost` dan tidak boleh menyentuh baris itu lagi.
 * 3. Kenapa ada dua cara klaim (RPC SQL dan kode Node)? RPC `claim_extension_apply_job` memakai `FOR UPDATE SKIP LOCKED`
 *    sehingga dua permintaan serentak tidak mendapat baris yang sama. Bila migrasinya belum dijalankan di database
 *    (galat kolom/fungsi tidak ada), kode memakai cadangan di Node yang tetap atomik lewat UPDATE bersyarat
 *    (`WHERE status = status_lama`), sehingga hanya satu pemanggil yang berhasil mengubah baris itu.
 * 4. Apakah antrean ini yang mencegah lamaran terkirim dua kali? Bukan. Pencegah kirim ganda ada di
 *    services/extension-runner.ts (`claimApprovalForSubmit` memakai tabel `approval_submit_claims`). Antrean ini hanya
 *    mengatur siapa yang boleh mengerjakan tugas, dan di sini persetujuan diperiksa lagi sebelum tugas diserahkan.
 * 5. Apa yang terjadi bila `retry_count` mencapai `max_retries`? Tugas ditandai `failed` (saat dilepas, atau saat
 *    disapu/diklaim ulang) dan pengguna harus menjalankan ulang dari halaman Persetujuan.
 */
// classifyJobChannel (services/apply-channel.ts): menilai sebuah lowongan lewat jalur apa dikirim (worker, ekstensi,
// email, atau manual) dan sekaligus mendeteksi LinkedIn (`manualOnly`). Di sini dipakai untuk menolak LinkedIn dan
// untuk mengisi `platform`, `applyUrl`, dan `channel` pada data tugas.
import { classifyJobChannel } from './apply-channel.js'
// Dari extension-runner.ts: `ExtensionRunnerError` = kelas galat yang membawa kode HTTP dan kode mesin (rute
// mengubahnya menjadi balasan JSON), `isUuid` = pemeriksa bentuk UUID, `verifyExtensionApproval` = pemeriksa
// persetujuan (status approved, belum kedaluwarsa, belum dipakai kirim). Perhatikan arah impor: file ini memanggil
// extension-runner.ts, bukan sebaliknya.
import { ExtensionRunnerError, isUuid, verifyExtensionApproval } from './extension-runner.js'
// `GuardDb` = tipe minimal klien Supabase (hanya punya `from(table)`), supaya tes bisa memasukkan database tiruan.
// `import type` berarti hanya dipakai untuk pengecekan tipe dan dihapus saat kompilasi.
import type { GuardDb } from './queue-guard.js'
// Dari extension-sweep.ts: `sweepExtensionJobs` (membersihkan tugas yang tidak akan pernah selesai), `isStalePendingExtensionJob` dan
// `stalePendingExtensionMessage` (mengenali tugas `pending` yang sudah basi beserta pesan alasannya), dan
// `failExtensionQueueRow` (menandai satu baris `failed` secara aman terhadap balapan).
import {
  failExtensionQueueRow,  // tandai satu baris `failed` dengan aman terhadap balapan
  isStalePendingExtensionJob,  // kenali tugas pending yang usang
  stalePendingExtensionMessage,  // pesan alasan untuk tugas usang
  sweepExtensionJobs,  // sapuan tugas yang tidak akan selesai
} from './extension-sweep.js'
// Dari extension-lease.ts: `newLeaseId` (membuat UUID lease), `parseLeaseId` (membaca `lease_id` kiriman klien: ada, tidak ada, atau
// rusak), `leaseHolds` (apakah lease klien cocok dengan `claimed_by` di baris), `readQueueRow` (membaca satu baris
// antrean milik pengguna), `warnMissingLease` (log peringatan untuk ekstensi lama yang belum mengirim lease_id).
import { leaseHolds, newLeaseId, parseLeaseId, readQueueRow, warnMissingLease } from './extension-lease.js'
// Dari extension-wait-reason.ts: `sanitizeReleaseError` (membersihkan teks galat saat tugas dilepas) dan
// `describeExtensionWait` (menyimpulkan mengapa tugas `pending` menunggu, untuk ditampilkan di UI). `type ExtensionWait`
// adalah tipe hasilnya; kata `type` di dalam kurung kurawal berarti hanya tipe yang diimpor.
import { describeExtensionWait, sanitizeReleaseError, type ExtensionWait } from './extension-wait-reason.js'

/**
 * Layanan antrean khusus Ekstensi Browser (`job_type = 'extension_apply'`).
 *
 * Menggantikan polling pasif: persetujuan untuk portal login (JobStreet, Glints, Kalibrr, Dealls)
 * atau situs non-worker masuk ke `automation_queue` bertipe `extension_apply` yang diabaikan worker.
 * Ekstensi mengklaim tugas miliknya lewat token scoped (`requireExtensionUser`), mengirim heartbeat tiap
 * ~30 detik, dan melepas bila batal; tugas `processing` dengan heartbeat > 5 menit dapat diklaim ulang.
 */

/**
 * Nilai kolom `automation_queue.job_type` untuk tugas yang dikerjakan ekstensi. Semua query di file ini memfilter nilai ini
 * supaya tidak menyentuh tugas worker (`apply`, `search`, dll.).
 * Kalau diubah: harus sama dengan nilai yang ditulis saat tugas dibuat dan dengan RPC SQL `claim_extension_apply_job`;
 * bila berbeda, tidak ada tugas yang pernah ditemukan.
 */
export const EXTENSION_QUEUE_JOB_TYPE = 'extension_apply'
/**
 * Selang (detik) yang diminta dari ekstensi antara dua heartbeat. Dikirim ke ekstensi sebagai
 * `heartbeatIntervalSeconds` pada data klaim. Nilai ini hanya anjuran untuk klien, server tidak memaksanya.
 * Kalau diubah: nilainya tidak boleh mendekati masa kedaluwarsa lease (5 menit), kalau tidak tugas yang sehat bisa
 * dianggap mati dan diklaim ulang.
 */
export const EXTENSION_HEARTBEAT_INTERVAL_SEC = 30
/**
 * Batas "tanpa heartbeat" sebelum tugas `processing` dianggap ditinggalkan: 5 menit (5 * 60 * 1000 milidetik).
 * Dipakai sebagai nilai bawaan `staleAfterMs` di `claimNextExtensionJob` dan dikirim ke ekstensi sebagai `leaseSeconds`.
 * Kalau diubah: makin kecil, tugas macet pulih lebih cepat tetapi tugas yang sehat dan lambat lebih mudah salah dianggap mati.
 */
export const EXTENSION_LEASE_STALE_MS = 5 * 60 * 1000
/**
 * Jeda bawaan (detik) sebelum tugas yang dilepas boleh diklaim lagi. Mencegah ekstensi mengklaim tugas yang sama
 * berulang-ulang tanpa jeda. Dibatasi 0 sampai 900 detik di `releaseExtensionJob`.
 */
export const DEFAULT_RELEASE_DELAY_SEC = 15

/**
 * Bentuk data yang dikirim ke ekstensi saat klaim berhasil (isi `{ job }` pada balasan POST /api/extension/jobs/claim).
 * Ini gabungan data baris antrean, persetujuan (`approval_requests`), dan lowongan (`jobs`).
 * `interface` TypeScript hanya ada saat kompilasi: tidak menghasilkan kode, hanya memastikan bentuk objek konsisten.
 */
export interface ClaimedExtensionJob {
  // Id baris `automation_queue` (dipakai ekstensi pada heartbeat, release, dan report-run).
  queueJobId: string
  /**
   * Kepemilikan tugas: UUID acak yang disimpan di `automation_queue.claimed_by`. Ekstensi mengirimnya kembali
   * pada heartbeat, release, dan report-run (`lease_id`). Sebelum migrasi kolom itu belum ada, nilainya tetap
   * dikirim tetapi tidak diperiksa.
   */
  lease_id: string
  // Id baris `approval_requests` (persetujuan pengguna yang mendasari tugas ini).
  approvalId: string
  // Id baris `jobs` (lowongan yang dilamar).
  jobId: string
  // Id baris `ai_applications` (kartu lamaran/draf); null bila persetujuan tidak terkait draf.
  applicationId: string | null
  // Judul lowongan dan nama perusahaan untuk ditampilkan di ekstensi (ada nilai bawaan "Lowongan"/"Perusahaan" bila data kosong).
  title: string
  company: string  // nama perusahaan
  // Hasil `classifyJobChannel`: nama platform (misalnya jobstreet, glints), alamat form lamaran, dan jalur pengiriman.
  platform: string
  applyUrl: string | null  // alamat formulir lamaran
  channel: string  // jalur pengiriman (kanal)
  // Surat lamaran yang sudah disetujui pengguna (null bila tidak ada); `expiresAt` = kapan persetujuan kedaluwarsa (teks ISO).
  coverLetter: string | null
  expiresAt: string  // waktu kedaluwarsa persetujuan (ISO)
  // Nomor percobaan (mulai dari 1) = `retry_count` + 1. `leaseSeconds` dan `heartbeatIntervalSeconds` memberi tahu ekstensi
  // seberapa lama tugas dipegang tanpa heartbeat dan seberapa sering heartbeat dikirim.
  attempt: number
  leaseSeconds: number  // lama lease (detik)
  heartbeatIntervalSeconds: number  // selang heartbeat (detik)
}

/**
 * Menjawab: "apakah galat database ini berarti migrasi antrean belum dijalankan?"
 *
 * Parameter: `err` = objek galat dari Supabase/PostgREST (bisa null/undefined); bentuknya `{ code?, message? }`.
 * Nilai kembali: true bila kolom, fungsi, atau tabel yang dibutuhkan belum ada.
 *
 * Langkah kerja:
 * 1. Cocokkan `err.code` dengan kode yang berarti "tidak ada": 42703 (kolom tidak ada), 42883 (fungsi tidak ada),
 *    42P01 (tabel tidak ada) dari Postgres, serta PGRST204, PGRST202, PGRST205 dari PostgREST (versi PostgREST untuk
 *    kolom/fungsi/tabel tidak ditemukan di schema cache).
 * 2. Bila kode tidak cocok, cari nama kolom/fungsi antrean (`heartbeat_at`, `claimed_by`, `apply_channel`,
 *    `claim_extension_apply_job`) di teks pesan galat, tanpa membedakan huruf besar kecil.
 *
 * Dipakai agar kode tetap jalan di database yang migrasinya belum diterapkan (mode "cadangan") alih-alih langsung gagal.
 * Kasus tepi: pesan galat lain yang kebetulan menyebut nama-nama itu (misalnya "permission denied for function
 * claim_extension_apply_job") juga dianggap "skema belum ada", sehingga kode diam-diam memakai jalur cadangan.
 * Kalau diubah: bila daftar kode dikurangi, database lama akan melempar 500 padahal seharusnya jalan di mode cadangan.
 */
export function isMissingQueueSchemaError(err: { code?: string; message?: string } | null | undefined): boolean {
  // `err?.code` = optional chaining: bila `err` null/undefined hasilnya undefined (bukan galat TypeError).
  const code = err?.code
  if (code === '42703' || code === 'PGRST204' || code === '42883' || code === 'PGRST202' || code === '42P01' || code === 'PGRST205') {  // kode: kolom, fungsi, atau tabel antrean belum ada
    return true  // ya: migrasi belum dijalankan
  }
  // `??` = nilai bawaan hanya bila kiri null/undefined. `String(...)` memastikan hasilnya teks.
  const msg = String(err?.message ?? '')
  // Regex: `/a|b|c|d/i` = cocok bila teks memuat SALAH SATU dari empat nama itu; flag `i` = tidak membedakan huruf besar kecil.
  return /heartbeat_at|claimed_by|apply_channel|claim_extension_apply_job/i.test(msg)
}

/**
 * Type guard: pemeriksa yang sekaligus memberi tahu TypeScript bahwa `id` pasti `string` bila hasilnya true
 * (`id is string` pada tipe kembalian). Isinya sekadar membungkus `isUuid`.
 * Dipakai pada heartbeat dan release agar id yang bukan UUID ditolak 400 sebelum menyentuh database.
 */
function validQueueId(id: unknown): id is string {
  return isUuid(id)  // UUID sah
}

/**
 * Mencari kapan terakhir kali sebuah baris antrean "terdengar" hidup, dalam milidetik sejak epoch.
 *
 * Parameter: `row` = satu baris `automation_queue` (bentuk bebas, `Record<string, any>`).
 * Nilai kembali: waktu (ms) dari kolom pertama yang berisi tanggal sah, atau 0 bila tidak ada satu pun.
 *
 * Langkah kerja:
 * 1. Periksa kolom berurutan: `heartbeat_at` (tanda hidup terbaru), lalu `processed_at` (waktu klaim), lalu `created_at`.
 * 2. Ambil yang pertama berupa teks tidak kosong dan bisa di-parse (`Date.parse` menghasilkan NaN bila bukan tanggal).
 *
 * Alasan urutan itu: tugas yang baru diklaim belum punya heartbeat, jadi waktu klaim dipakai; baris yang sangat tua
 * cukup `created_at`. Nilai 0 membuat tugas tampak sangat lama tidak aktif (dianggap basi).
 * Kalau diubah: bila urutan dibalik, `created_at` menang dan tugas yang sehat bisa terlihat basi.
 * Logika yang sama ada di `lastBeatMs` pada extension-sweep.ts (duplikat).
 */
// STATUS BL-008: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/extension-queue.test.ts, tests/integration/approvals.test.ts) | E2E BELUM
function lastHeartbeatMs(row: Record<string, any>): number {
  // `row?.[col]` = akses kolom dengan nama dinamis; `?.` mencegah galat bila `row` null.
  for (const col of ['heartbeat_at', 'processed_at', 'created_at']) {
    const raw = row?.[col]  // nilai kolom
    if (typeof raw === 'string' && raw) {  // harus teks tak kosong
      const t = Date.parse(raw)  // ubah ke milidetik
      if (Number.isFinite(t)) return t  // terbaca: kembalikan
    }
  }
  return 0  // tidak ada yang terbaca: 0
}

/**
 * Mengecek bentrokan sebelum tugas diserahkan ke ekstensi: apakah persetujuan ini sudah dipakai jalur lain.
 *
 * Parameter: `db` klien database, `userId` pemilik tugas, `approvalId` persetujuan yang dicek.
 * Nilai kembali: true bila ADA bentrokan (jangan dikerjakan ekstensi), false bila aman.
 *
 * Langkah kerja:
 * 1. Dua query dijalankan bersamaan dengan `Promise.all` (paralel, hasil dikembalikan berurutan sebagai array):
 *    a. tabel `approval_submit_claims`: apakah persetujuan sudah diklaim untuk kirim (dibuat saat `authorize-submit`).
 *       Padanan SQL: SELECT approval_request_id FROM approval_submit_claims WHERE approval_request_id = :approvalId LIMIT 1
 *    b. tabel `automation_queue`: apakah ada tugas worker (`job_type = 'apply'`) yang masih pending/processing untuk
 *       persetujuan yang sama. `payload->>approval_request_id` adalah operator JSON Postgres: mengambil field teks
 *       `approval_request_id` dari kolom JSON `payload`.
 *       Padanan SQL: SELECT id FROM automation_queue WHERE user_id = :userId AND job_type = 'apply'
 *       AND status IN ('pending','processing') AND payload->>'approval_request_id' = :approvalId LIMIT 1
 * 2. Bila query klaim error: galat "tabel belum ada" diabaikan (migrasi belum jalan), galat lain dilempar 503 `claim_unavailable`
 *    (gagal tertutup: lebih baik menolak daripada mengira aman).
 * 3. Bila query antrean worker error: lempar 500 `queue_lookup_failed`.
 * 4. Kembalikan true bila salah satu query menemukan baris.
 *
 * Efek samping: tidak ada (hanya membaca). Kalau diubah: bila pemeriksaan ini dibuang, ekstensi dan worker bisa
 * mengerjakan persetujuan yang sama bersamaan. Bila galat klaim dianggap aman, kirim ganda lebih mungkin terjadi.
 */
/** Cek apakah persetujuan sudah terklaim di `approval_submit_claims` atau sedang dikerjakan worker (`job_type = 'apply'`). */
async function hasWorkerOrSubmitConflict(db: GuardDb, userId: string, approvalId: string): Promise<boolean> {
  // Destructuring array: hasil `Promise.all` berupa array dua elemen; elemen pertama diberi nama `claimRes`, kedua `workerRes`.
  const [claimRes, workerRes] = await Promise.all([
    // Padanan SQL (dua kueri paralel): `SELECT approval_request_id FROM approval_submit_claims WHERE approval_request_id
    // = ? LIMIT 1` dan `SELECT id FROM automation_queue WHERE user_id = ? AND job_type = 'apply' AND status IN
    // ('pending', 'processing') AND payload->>'approval_request_id' = ? LIMIT 1`.
    db.from('approval_submit_claims').select('approval_request_id').eq('approval_request_id', approvalId).limit(1),  // persetujuan sudah punya kunci kirim
    db  // cari tugas worker aktif untuk persetujuan ini
      .from('automation_queue')  // tabel antrean
      .select('id')  // hanya id
      .eq('user_id', userId)  // milik pengguna ini
      .eq('job_type', 'apply')  // jenis tugas worker
      .in('status', ['pending', 'processing'])  // yang masih aktif
      .eq('payload->>approval_request_id', approvalId)  // untuk persetujuan ini
      .limit(1),  // satu baris cukup
  ])
  // `&&` di sini: galat dilempar hanya bila galatnya BUKAN jenis "tabel/kolom belum ada".
  if (claimRes.error && !isMissingQueueSchemaError(claimRes.error)) {
    throw new ExtensionRunnerError(503, 'claim_unavailable', 'Status klaim persetujuan gagal diperiksa')  // kunci kirim gagal diperiksa: 503
  }
  if (workerRes.error) {  // antrean worker gagal dibaca: 500
    throw new ExtensionRunnerError(500, 'queue_lookup_failed', 'Gagal memeriksa antrean worker')
  }
  // `Array.isArray` dipakai karena `data` bisa null; panjang lebih dari 0 berarti ada baris yang cocok.
  if (Array.isArray(claimRes.data) && claimRes.data.length > 0) return true
  if (Array.isArray(workerRes.data) && workerRes.data.length > 0) return true  // ada tugas worker aktif: bentrok
  return false  // tidak ada bentrok
}

/**
 * Menandai satu baris antrean sebagai `failed` dengan alasan, tanpa pernah melempar galat.
 *
 * Parameter: `db`, `userId` (pemilik baris), `queueJobId` (id baris), `reason` (kode/pesan alasan), `now` (waktu).
 * Nilai kembali: Promise<void> (tidak ada hasil).
 *
 * Langkah kerja:
 * 1. UPDATE baris itu: `status = 'failed'`, `completed_at = sekarang`, `error_message = reason` dipotong 240 karakter.
 *    Padanan SQL: UPDATE automation_queue SET status='failed', completed_at=:now, error_message=left(:reason,240)
 *    WHERE id = :queueJobId AND user_id = :userId
 * 2. Galat apa pun ditelan oleh `catch`.
 *
 * Dipakai saat klaim melewati kandidat yang rusak (tanpa approval_request_id, persetujuan tidak sah, bentrok, atau
 * LinkedIn) supaya loop klaim bisa lanjut ke kandidat berikutnya. Efek samping: menulis tabel `automation_queue`.
 * Catatan: tidak ada filter `status`, jadi dipakai hanya pada baris yang barusan diklaim sendiri.
 * Kalau diubah: bila `try/catch` dibuang, satu baris rusak bisa menggagalkan klaim semua tugas.
 */
async function markQueueFailedSafe(db: GuardDb, userId: string, queueJobId: string, reason: string, now: Date) {
  try {  // tidak boleh melempar galat
    // Padanan SQL: `UPDATE automation_queue SET status = 'failed', completed_at = ?, error_message = ? WHERE id = ? AND
    // user_id = ?`.
    await db  // ubah baris antrean
      .from('automation_queue')  // tabel antrean
      .update({  // nilai baru
        status: 'failed',  // status gagal
        completed_at: now.toISOString(),  // waktu selesai
        error_message: reason.slice(0, 240),  // alasan (paling banyak 240 karakter)
      })
      .eq('id', queueJobId)  // baris ini
      .eq('user_id', userId)  // milik pengguna ini
  } catch {  // galat diabaikan
    // Abaikan kegagalan cleanup baris yang rusak saat klaim melewati kandidat ini.
  }
}

/**
 * Klaim atomik versi Node: mengubah satu baris menjadi `processing` HANYA bila belum ada yang mendahului.
 * Dipakai bila RPC SQL `claim_extension_apply_job` belum tersedia.
 *
 * Parameter:
 * - `db`, `userId`, `queueJobId`: baris yang mau diklaim.
 * - `prevStatus`: status baris saat dibaca (`pending` atau `processing`); UPDATE hanya jalan bila status di database masih sama.
 * - `prevProcessedAt`: nilai `processed_at` saat dibaca; untuk baris `processing` ikut dicocokkan (penanda versi baris).
 * - `nextRetry`: nilai baru `retry_count`. `claimer`: id lease yang disimpan di `claimed_by`. `now`: waktu sekarang.
 * Nilai kembali: `{ claimed: true }` bila minimal satu baris berubah, selain itu `{ claimed: false }`.
 *
 * Langkah kerja:
 * 1. Siapkan dua patch: `basePatch` (kolom lama: status, processed_at, retry_count) dan `fullPatch` (ditambah `heartbeat_at`
 *    dan `claimed_by`, kolom baru dari migrasi).
 * 2. `buildUpdate` membuat UPDATE bersyarat yang mencocokkan id, pemilik, job_type, dan status lama (plus `processed_at`
 *    lama untuk baris `processing`). Inilah "compare and swap": bila baris sudah diubah pihak lain, kondisi tidak cocok
 *    dan nol baris berubah. Padanan SQL: UPDATE automation_queue SET ... WHERE id=:id AND user_id=:u AND
 *    job_type='extension_apply' AND status=:statusLama [AND processed_at=:processedAtLama] RETURNING *
 * 3. Coba `fullPatch` dulu. Bila galatnya "kolom belum ada", ulangi dengan `basePatch`.
 * 4. Galat lain dilempar 500 `extension_claim_failed`. Hasil `claimed` true bila `data` berisi minimal satu baris.
 *
 * Efek samping: menulis `automation_queue`. Kalau diubah: bila filter `status` atau `processed_at` dibuang, dua ekstensi
 * bisa sama-sama merasa berhasil mengklaim satu tugas (klaim ganda).
 */
async function updateClaimLeaseColumnsSafe(
  db: GuardDb,  // klien database
  userId: string,  // id pengguna
  queueJobId: string,  // id baris antrean
  prevStatus: string,  // status sebelumnya (kunci optimistis)
  prevProcessedAt: unknown,  // waktu proses sebelumnya (kunci optimistis)
  nextRetry: number,  // jumlah percobaan baru
  claimer: string,  // id lease pemilik baru
  now: Date  // waktu sekarang
): Promise<{ claimed: boolean }> {  // hasil: berhasil diklaim atau tidak
  // `toISOString()` menghasilkan teks waktu UTC standar (contoh 2026-12-09T03:00:00.000Z) yang diterima kolom timestamptz.
  const iso = now.toISOString()
  const basePatch = {  // nilai dasar klaim
    status: 'processing',  // status processing
    processed_at: iso,  // waktu mulai diproses
    retry_count: nextRetry,  // jumlah percobaan baru
  }
  // Spread `{ ...basePatch, ... }` = menyalin semua properti `basePatch` lalu menambah dua properti baru.
  const fullPatch = { ...basePatch, heartbeat_at: iso, claimed_by: claimer }

  // Fungsi pembangun query. Dibuat sebagai fungsi (bukan nilai) karena query Supabase hanya boleh dipakai sekali; perlu
  // dibangun ulang bila harus dicoba ulang dengan patch lain.
  const buildUpdate = (patch: Record<string, any>) => {
    // Padanan SQL: `UPDATE automation_queue SET status = 'processing', processed_at = ?, retry_count = ?, heartbeat_at =
    // ?, claimed_by = ? WHERE id = ? AND user_id = ? AND job_type = 'extension_apply' AND status = ? [AND processed_at =
    // ?] RETURNING *`. Syarat status dan processed_at menjadi kunci optimistis: hanya satu klaim yang menang.
    let q = db  // query UPDATE (belum dijalankan)
      .from('automation_queue')  // tabel antrean
      .update(patch)  // nilai yang diubah
      .eq('id', queueJobId)  // baris ini
      .eq('user_id', userId)  // milik pengguna ini
      .eq('job_type', EXTENSION_QUEUE_JOB_TYPE)  // tugas ekstensi
      .eq('status', prevStatus)  // status harus sama dengan bacaan awal
    // Untuk baris yang direklaim dari ekstensi lain (`processing`), `processed_at` ikut dicocokkan: bila ekstensi lama sempat
    // mengirim heartbeat (yang memperbarui `processed_at`), nilainya berubah dan klaim ini batal karena tugas ternyata masih hidup.
    if (prevStatus === 'processing' && typeof prevProcessedAt === 'string' && prevProcessedAt) {
      q = q.eq('processed_at', prevProcessedAt)  // cocokkan juga waktu proses (kunci optimistis)
    }
    // `.select('*')` sesudah `.update()` = minta baris hasil perubahan dikembalikan (RETURNING *), supaya kode tahu berapa baris yang berubah.
    return q.select('*')
  }

  let res = await buildUpdate(fullPatch)  // coba dengan kolom lease lengkap
  if (res.error && isMissingQueueSchemaError(res.error)) {  // kolom lease belum ada (migrasi belum jalan)
    res = await buildUpdate(basePatch)  // ulangi dengan patch dasar
  }
  if (res.error) throw new ExtensionRunnerError(500, 'extension_claim_failed', res.error.message)  // galat lain: 500
  return { claimed: Array.isArray(res.data) && res.data.length > 0 }  // berhasil bila ada baris yang berubah
}

/**
 * Klaim satu tugas ekstensi milik pengguna. Ini fungsi inti file ini.
 *
 * Parameter:
 * - `db`: klien Supabase (service role, jadi melewati RLS; karena itu semua query memfilter `user_id` sendiri).
 * - `userId`: pemilik token ekstensi yang sedang polling. Hanya tugas milik pengguna ini yang bisa diklaim.
 * - `opts.now`: waktu acuan (agar tes bisa memalsukan jam). `opts.staleAfterMs`: batas tanpa heartbeat (bawaan 5 menit, minimum 1 menit).
 * Nilai kembali: `ClaimedExtensionJob` bila ada tugas valid, atau `null` bila tidak ada pekerjaan (rute membalas 204).
 *
 * Langkah kerja:
 * 1. Hitung `staleMs` (minimal 60.000 ms) dan buat `lease_id` baru (UUID acak). Lease ini disimpan di `claimed_by`.
 * 2. Sapu dulu tugas milik pengguna yang tidak akan pernah selesai (`sweepExtensionJobs`); gagal menyapu tidak menggagalkan klaim.
 * 3. Ulangi paling banyak 10 kali (setiap putaran mencoba satu kandidat):
 *    a. Coba RPC SQL `claim_extension_apply_job` (atomik dengan `FOR UPDATE SKIP LOCKED`). Bila RPC ada dan tidak
 *       mengembalikan baris: tidak ada pekerjaan, kembalikan null. Bila RPC tidak ada (migrasi belum jalan), lanjut ke cadangan.
 *    b. Cadangan Node: baca maksimal 20 baris tugas pengguna (pending/processing, urut `scheduled_at`), pilih satu pending
 *       yang sudah jatuh tempo (prioritas tinggi dulu), atau bila tidak ada, satu processing yang heartbeat-nya lebih tua dari
 *       batas. Tugas basi/jatah habis ditutup `failed` sambil lalu. Lalu klaim lewat `updateClaimLeaseColumnsSafe`.
 *       Bila kalah balapan (baris sudah diambil pihak lain), putaran berikutnya.
 *    c. Validasi baris yang berhasil diklaim: wajib punya `payload.approval_request_id`; persetujuan harus lolos
 *       `verifyExtensionApproval`; tidak boleh bentrok dengan worker/klaim kirim; lowongan tidak boleh LinkedIn
 *       (kirim LinkedIn wajib manual). Bila gagal, baris ditandai `failed` dan putaran berikutnya mencari kandidat lain.
 * 4. Kembalikan data tugas lengkap (judul, perusahaan, URL form, surat lamaran, lease_id, dst.).
 *
 * Efek samping: menulis `automation_queue` (status, retry_count, claimed_by, heartbeat_at), bisa menandai baris lain `failed`.
 * Kasus tepi: setelah 10 putaran tanpa kandidat valid, kembalikan null. Galat database serius dilempar sebagai
 * `ExtensionRunnerError` (rute mengubahnya menjadi balasan JSON dengan kode HTTP-nya).
 * Kalau diubah: bila validasi persetujuan (langkah 3c) dibuang, ekstensi bisa menerima tugas dengan persetujuan yang sudah
 * kedaluwarsa atau dipakai. Bila batas 10 putaran dinaikkan, satu panggilan bisa memakan banyak query saat banyak baris rusak.
 */
/**
 * Klaim satu pekerjaan `extension_apply` milik `userId`.
 * Prioritas: `pending` yang sudah jatuh tempo terlebih dahulu, lalu `processing` yang heartbeat-nya > 5 menit.
 * Menggunakan RPC SQL `claim_extension_apply_job` (`SKIP LOCKED`) bila sudah dimigrasi, atau fallback atomik di Node.
 */
export async function claimNextExtensionJob(
  db: GuardDb,  // klien database
  userId: string,  // id pengguna
  opts: { now?: Date; staleAfterMs?: number } = {}  // opsi: jam dan batas usang
): Promise<ClaimedExtensionJob | null> {  // hasil: tugas yang diklaim, atau null
  // `opts.now ?? new Date()`: pakai jam yang diberikan pemanggil (tes), kalau tidak ada pakai jam sekarang.
  const now = opts.now ?? new Date()
  // `Math.max(60_000, ...)`: batas minimum 1 menit (`60_000` = 60000, garis bawah hanya pemisah agar mudah dibaca).
  const staleMs = Math.max(60_000, opts.staleAfterMs ?? EXTENSION_LEASE_STALE_MS)
  // Tiap klaim memakai lease baru; label `claimer` dari klien tidak lagi disimpan.
  const leaseId = newLeaseId()
  const claimer = leaseId  // id lease dipakai sebagai label pemilik

  // `sweepExtensionJobs` (services/extension-sweep.ts) menutup tugas milik pengguna ini yang pasti tidak akan selesai.
  // Karena dipanggil di awal setiap klaim, pembersihan ikut berjalan setiap kali ekstensi polling. Alasan pastinya memilih
  // titik ini tidak tercatat di kode; kemungkinan agar tugas macet langsung hilang sebelum dipertimbangkan sebagai kandidat (dugaan).
  // Sapu dulu tugas pengguna ini yang tak akan pernah selesai (jatah percobaan habis, persetujuan kedaluwarsa)
  // supaya tidak menggantung. Terbaik-upaya: gagal menyapu tidak boleh menggagalkan klaim.
  try {
    await sweepExtensionJobs(db, { userId, now, staleAfterMs: staleMs })  // sapu tugas yang pasti tidak selesai
  } catch (err: any) {
    // `err: any` (di baris catch di atas) = TypeScript tidak memeriksa tipe galat ini; `String(err?.message ?? err)` mengambil pesan bila ada.
    console.warn('[extension-queue] sapuan tugas ekstensi gagal:', String(err?.message ?? err))
  }  // sapuan gagal tidak boleh menggagalkan klaim

  // Putaran klaim, maksimal 10 kali. Putaran diulang (`continue`) bila kandidat yang diklaim ternyata rusak/tidak sah
  // atau kalah balapan; putaran berhenti (`return`) bila ada tugas valid atau tidak ada pekerjaan.
  for (let pass = 0; pass < 10; pass++) {
    let claimedRow: Record<string, any> | null = null  // baris yang berhasil diklaim

    // `(db as any).rpc`: tipe `GuardDb` hanya mengenal `from`, jadi di-cast ke `any` untuk mengakses `rpc`. Pengecekan
    // `typeof ... === 'function'` membuat kode tetap jalan dengan database tiruan di tes yang tidak punya `rpc`.
    if (typeof (db as any).rpc === 'function') {
      // `rpc(nama, argumen)` memanggil fungsi SQL di Postgres. `p_claimer` dipotong 80 karakter (sama dengan `left(...,80)` di fungsi SQL).
      // `p_stale_after_seconds` = batas basi dalam detik (dibulatkan dari milidetik).
      const rpcRes = await (db as any).rpc('claim_extension_apply_job', {
        p_user_id: userId,  // id pengguna
        p_claimer: claimer.slice(0, 80),  // label pemilik (paling banyak 80 karakter)
        p_stale_after_seconds: Math.round(staleMs / 1000),  // batas usang dalam detik
      })  // akhir argumen RPC
      // Tiga kemungkinan hasil RPC: (1) sukses -> `claimedRow` diisi (atau fungsi mengembalikan nol baris = tidak ada pekerjaan, return null);
      // (2) galat "fungsi belum ada" (`isMissingQueueSchemaError`) -> kedua cabang `if`/`else if` dilewati, `claimedRow` tetap null,
      // sehingga kode jatuh ke cadangan Node di bawah; (3) galat lain (misalnya database mati) -> dilempar 500 `extension_claim_failed`.
      if (!rpcRes?.error) {
        // Hasil RPC bisa array (setof), objek tunggal, atau kosong; di sini disamakan menjadi array agar `rows[0]` aman diambil.
        const rows = Array.isArray(rpcRes?.data) ? rpcRes.data : rpcRes?.data ? [rpcRes.data] : []
        claimedRow = rows[0] ?? null  // baris pertama hasil RPC
        if (!claimedRow) return null  // tidak ada pekerjaan: null
      } else if (!isMissingQueueSchemaError(rpcRes.error)) {  // galat selain "fungsi tidak ada"
        throw new ExtensionRunnerError(500, 'extension_claim_failed', rpcRes.error.message)  // lempar 500
      }  // akhir cabang galat
    }  // akhir cabang RPC

    if (!claimedRow) {  // RPC tidak ada atau belum mengklaim: cadangan Node
      // Padanan SQL: SELECT * FROM automation_queue WHERE user_id = :userId AND job_type = 'extension_apply'
      // AND status IN ('pending','processing') ORDER BY scheduled_at ASC LIMIT 20.
      // `{ data: candidates, error: listErr }` = destructuring dengan penggantian nama variabel.
      const { data: candidates, error: listErr } = await db
        .from('automation_queue')  // tabel antrean
        .select('*')  // semua kolom
        .eq('user_id', userId)  // milik pengguna ini
        .eq('job_type', EXTENSION_QUEUE_JOB_TYPE)  // tugas ekstensi
        .in('status', ['pending', 'processing'])  // yang belum selesai
        .order('scheduled_at', { ascending: true })  // tertua dulu
        .limit(20)  // paling banyak 20 baris

      if (listErr) throw new ExtensionRunnerError(500, 'queue_lookup_failed', listErr.message)  // galat membaca antrean: 500
      const list = Array.isArray(candidates) ? candidates : []  // daftar kandidat
      if (list.length === 0) return null  // tidak ada kandidat: null

      // `cutoffMs` = batas waktu: baris `processing` yang heartbeat terakhirnya lebih lama dari ini dianggap ditinggalkan.
      const nowMs = now.getTime()
      const cutoffMs = nowMs - staleMs  // batas waktu: heartbeat lebih lama dari ini dianggap ditinggalkan

      // Pilih pending yang jatuh tempo; bila tidak ada, cari processing dengan heartbeat > 5 menit.
      let target: Record<string, any> | null = null
      // Menyaring dan mengurutkan kandidat pending:
      // - `filter`: hanya status pending yang jadwalnya kosong atau sudah lewat (tugas yang dijadwalkan nanti, misalnya
      //   jeda dari release, belum boleh diambil).
      // - `sort`: prioritas lebih tinggi lebih dulu (`b - a` = menurun); bila prioritas sama (hasil 0, sehingga operator `||`
      //   melanjutkan), yang jadwalnya lebih awal lebih dulu (`a - b` = menaik). Bila `scheduled_at` kosong, `Date.parse('')`
      //   menghasilkan NaN, dan JavaScript memperlakukan hasil NaN dari pembanding sebagai 0 (urutan tidak diubah).
      const pendingCandidates = list
        .filter((r) => r.status === 'pending' && (!r.scheduled_at || Date.parse(r.scheduled_at) <= nowMs))  // hanya pending yang sudah jatuh tempo
        .sort((a, b) => (Number(b.priority ?? 0) - Number(a.priority ?? 0)) || (Date.parse(a.scheduled_at ?? '') - Date.parse(b.scheduled_at ?? '')))  // urutkan: prioritas tinggi dulu, lalu jadwal tertua

      // Loop ini mencari pending pertama yang masih layak. Pending yang basi (jatah habis, atau dilepas karena galat nyata lalu
      // terlalu lama tak tersentuh) ditutup `failed` dan dilewati (`continue`); pending yang layak langsung dipilih (`break`).
      // STATUS BL-008: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/extension-queue.test.ts, tests/integration/approvals.test.ts) | E2E BELUM
      for (const row of pendingCandidates) {
        if (isStalePendingExtensionJob(row, nowMs, staleMs)) {  // pending usang
          await failExtensionQueueRow(db, row, stalePendingExtensionMessage(row), now.toISOString())  // tutup dengan pesan alasan
          continue  // lewati
        }
        target = row  // pending layak dipilih
        break  // berhenti mencari
      }
      // Tidak ada pending layak: cari tugas `processing` yang ditinggalkan (heartbeat lewat batas) untuk direklaim.
      // Baris `processing` yang jatah percobaannya habis (`retries >= maxRetries`) tidak direklaim, malah ditutup `failed`.
      // `row.max_retries ?? 3`: bila kolom kosong, jatah bawaan 3 percobaan.
      if (!target) {  // tidak ada pending layak
        for (const row of list) {  // cari tugas processing yang ditinggalkan
          if (row.status !== 'processing') continue  // hanya processing
          if (lastHeartbeatMs(row) >= cutoffMs) continue  // heartbeat masih segar: lewati
          const retries = Number(row.retry_count ?? 0)  // jumlah percobaan
          const maxRetries = Number(row.max_retries ?? 3)  // batas percobaan
          if (retries >= maxRetries) {  // jatah habis
            await failExtensionQueueRow(db, row, 'extension heartbeat timeout after max retries', now.toISOString())  // tutup gagal
            continue  // lewati
          }
          target = row  // pilih untuk direklaim
          break  // berhenti
        }
      }

      if (!target) return null  // tidak ada target: null
      // Menambah `retry_count` HANYA bila yang diklaim adalah tugas `processing` yang ditinggalkan (percobaan sebelumnya gagal
      // tanpa dilepas). Tugas `pending` tidak ditambah di sini, karena penambahan terjadi saat tugas dilepas (`releaseExtensionJob`).
      const nextRetry = target.status === 'processing' ? Number(target.retry_count ?? 0) + 1 : Number(target.retry_count ?? 0)
      const { claimed } = await updateClaimLeaseColumnsSafe(  // klaim dengan kunci optimistis
        db,  // klien database
        userId,  // id pengguna
        String(target.id),  // id baris
        String(target.status),  // status sebelumnya
        target.processed_at,  // waktu proses sebelumnya
        nextRetry,  // jumlah percobaan baru
        claimer,  // pemilik baru
        now  // waktu sekarang
      )
      // Kalah balapan: baris sudah diubah pihak lain. Lanjut ke putaran berikutnya untuk mencari kandidat lain.
      if (!claimed) continue
      // Membuat salinan baris dengan status dan retry_count yang baru (`...target` = spread: salin semua properti lama lalu
      // timpa dua properti ini), karena UPDATE di atas tidak kita baca hasilnya.
      claimedRow = { ...target, status: 'processing', retry_count: nextRetry }
    }

    // `payload` adalah kolom JSON. Tanda tanya titik (`?.`) mencegah galat bila `payload` kosong; `typeof ... === 'string'`
    // memastikan nilainya benar-benar teks, kalau tidak dipakai string kosong.
    const approvalId = typeof claimedRow?.payload?.approval_request_id === 'string' ? claimedRow.payload.approval_request_id : ''
    const payloadJobId = typeof claimedRow?.payload?.job_id === 'string' ? claimedRow.payload.job_id : ''  // id lowongan di payload
    // Baris tanpa persetujuan tidak sah (mungkin dibuat secara keliru): tandai `failed` dan cari kandidat lain.
    if (!approvalId) {
      await markQueueFailedSafe(db, userId, String(claimedRow.id), 'missing approval_request_id', now)  // tutup gagal: persetujuan tidak ada
      continue  // cari kandidat lain
    }

    // Memeriksa ulang persetujuan di server (approved, belum kedaluwarsa, lowongan cocok, belum dipakai kirim, belum ditutup).
    // Hasilnya objek gabungan: jika punya properti `code`, itu galat dan kodenya dicatat sebagai alasan gagal.
    const approvalCheck = await verifyExtensionApproval(db, { userId, approvalId, jobId: payloadJobId || undefined, now })
    // Operator `in` = pemeriksa properti sekaligus penyempit tipe: bila true, TypeScript tahu bentuknya galat (`ok: false`);
    // bila tidak, bentuknya sukses sehingga `approvalCheck.row` aman diakses di bawah.
    if ('code' in approvalCheck) {
      await markQueueFailedSafe(db, userId, String(claimedRow.id), approvalCheck.code, now)  // tutup gagal dengan kode galat
      continue  // cari kandidat lain
    }
    // Persetujuan sudah diklaim untuk kirim atau sedang dikerjakan worker: tugas ekstensi ini ditutup supaya tidak ada dua jalur
    // mengirim lamaran yang sama.
    if (await hasWorkerOrSubmitConflict(db, userId, approvalId)) {
      await markQueueFailedSafe(db, userId, String(claimedRow.id), 'approval_conflict_with_worker_or_claim', now)  // tutup gagal: bentrok dengan worker atau kunci kirim
      continue  // cari kandidat lain
    }

    // `approvalCheck.row.job_id` diutamakan (data tepercaya dari persetujuan); `payloadJobId` hanya cadangan.
    const jobId = String(approvalCheck.row.job_id ?? payloadJobId)
    // Padanan SQL: SELECT id, title, company, platform_source, external_url, description FROM jobs WHERE id = :jobId LIMIT 1.
    // `maybeSingle()` = hasil satu baris atau null (tidak melempar galat bila tidak ketemu).
    const { data: jobRow, error: jobErr } = await db
      .from('jobs')  // tabel lowongan
      .select('id, title, company, platform_source, external_url, description')  // kolom yang dibutuhkan klasifikasi
      .eq('id', jobId)  // lowongan ini
      .maybeSingle()  // satu baris atau null
    if (jobErr) throw new ExtensionRunnerError(500, 'jobs_lookup_failed', 'Gagal membaca data lowongan')  // galat: 500

    // `jobRow ?? {}`: bila lowongan tidak ditemukan, klasifikasi tetap berjalan dengan objek kosong (hasil nilai bawaan).
    const classified = classifyJobChannel(jobRow ?? {})
    // `manualOnly` = true untuk LinkedIn: aturan keras Applify, lamaran LinkedIn tidak boleh dikirim ekstensi.
    if (classified.manualOnly) {
      await markQueueFailedSafe(db, userId, String(claimedRow.id), 'linkedin_manual_only', now)  // LinkedIn: tutup gagal
      continue  // cari kandidat lain
    }

    // Susun data tugas untuk ekstensi. `String(x ?? 'default')` menjamin bentuk teks. Nilai `leaseSeconds` adalah batas basi
    // dalam detik; `lease_id` (bukan camelCase) adalah kunci yang akan dikirim balik oleh ekstensi.
    return {
      queueJobId: String(claimedRow.id),  // id baris antrean
      lease_id: leaseId,  // id lease untuk heartbeat dan release
      approvalId,  // id persetujuan
      jobId,  // id lowongan
      applicationId: approvalCheck.row.application_id ?? null,  // id lamaran (null bila tidak terkait)
      title: String(jobRow?.title ?? approvalCheck.row.job_title ?? 'Lowongan'),  // judul lowongan (bawaan "Lowongan")
      company: String(jobRow?.company ?? approvalCheck.row.company ?? 'Perusahaan'),  // perusahaan (bawaan "Perusahaan")
      platform: classified.platform,  // platform hasil klasifikasi
      applyUrl: classified.applyUrl,  // alamat formulir lamaran
      channel: classified.channel,  // jalur pengiriman
      coverLetter: typeof approvalCheck.row.cover_letter === 'string' ? approvalCheck.row.cover_letter : null,  // surat lamaran yang sudah disetujui
      expiresAt: String(approvalCheck.row.expires_at),  // kedaluwarsa persetujuan
      attempt: Number(claimedRow.retry_count ?? 0) + 1,  // nomor percobaan = retry_count + 1
      leaseSeconds: Math.round(staleMs / 1000),  // lama lease dalam detik
      heartbeatIntervalSeconds: EXTENSION_HEARTBEAT_INTERVAL_SEC,  // selang heartbeat dalam detik
    }
  }

  // Setelah 10 putaran tanpa menemukan tugas valid: tidak ada pekerjaan untuk sekarang.
  return null
}

/**
 * Memperbarui tanda hidup (heartbeat) sebuah tugas yang sedang dikerjakan ekstensi.
 *
 * Parameter: `db`; `userId` pemilik token; `queueJobId` id baris antrean (dari URL rute); `now` (bawaan jam sekarang);
 * `leaseId` = `lease_id` dari klaim (tipe `unknown` karena datang dari JSON bebas dan divalidasi di sini).
 * Nilai kembali: `{ ok: true, queueJobId, heartbeatAt }` bila berhasil.
 *
 * Langkah kerja:
 * 1. Tolak id yang bukan UUID (400 `invalid_job_id`). Baca `leaseId`: rusak -> 400 `invalid_lease_id`;
 *    tidak dikirim (ekstensi lama) -> diterima dengan peringatan di log.
 * 2. UPDATE baris: isi `processed_at` dan `heartbeat_at` dengan sekarang, syaratnya baris itu milik pengguna, bertipe
 *    `extension_apply`, berstatus `processing`, dan (bila lease dikirim) `claimed_by` sama dengan lease itu.
 *    Padanan SQL: UPDATE automation_queue SET processed_at=:now, heartbeat_at=:now WHERE id=:id AND user_id=:u
 *    AND job_type='extension_apply' AND status='processing' [AND claimed_by=:lease] RETURNING id, status
 * 3. Bila galat "kolom belum ada", ulangi hanya dengan `processed_at` dan tanpa syarat lease (mode kompatibel).
 * 4. Bila ada baris berubah: selesai. Bila tidak ada: baca barisnya untuk menentukan penyebab, lalu lempar galat
 *    yang sesuai: 404 `job_not_found` (tidak ada atau bukan tugas ekstensi), 409 `lease_lost` (sedang processing tetapi
 *    dipegang ekstensi lain), atau 409 `job_not_processing` (sudah selesai/dilepas, tidak menerima heartbeat).
 *
 * Efek samping: menulis `automation_queue`. Syarat kepemilikan sengaja ikut di dalam UPDATE (bukan dibaca dulu lalu
 * ditulis) supaya tidak ada celah balapan di antara baca dan tulis.
 * Kalau diubah: bila filter `status = 'processing'` dibuang, heartbeat bisa "menghidupkan" tugas yang sudah ditutup.
 * Bila filter `claimed_by` dibuang, ekstensi lama yang sudah kehilangan tugas bisa menimpa heartbeat pemilik baru.
 */
/**
 * Perbarui heartbeat tugas `extension_apply` yang sedang `processing` milik pengguna.
 * `leaseId` (dari klaim) harus sama dengan `claimed_by` bila kolomnya ada; beda = 409 `lease_lost` (tugas sudah
 * direklaim ekstensi lain). Tanpa `leaseId` (ekstensi lama) diterima dan dicatat di log.
 */
export async function heartbeatExtensionJob(
  db: GuardDb,  // klien database
  userId: string,  // id pengguna
  queueJobId: string,  // id baris antrean
  now: Date = new Date(),  // waktu sekarang
  leaseId?: unknown  // lease dari ekstensi
): Promise<{ ok: true; queueJobId: string; heartbeatAt: string }> {  // hasil: ok dengan waktu heartbeat
  // Validasi masukan di batas sistem: id berasal dari URL yang bisa diisi siapa saja yang punya token.
  if (!validQueueId(queueJobId)) {
    throw new ExtensionRunnerError(400, 'invalid_job_id', 'ID tugas antrean tidak valid')  // 400: id tidak valid
  }
  // `lease.kind` adalah penanda varian (discriminated union): `'absent'` (tidak dikirim), `'invalid'` (rusak), atau
  // `'present'` (sah, dengan `leaseId`). TypeScript menyempitkan tipe berdasarkan `kind`.
  const lease = parseLeaseId(leaseId)
  if (lease.kind === 'invalid') throw new ExtensionRunnerError(400, 'invalid_lease_id', 'lease_id tidak valid')  // lease rusak: 400
  if (lease.kind === 'absent') warnMissingLease('heartbeat')  // lease tidak dikirim: catat peringatan

  const iso = now.toISOString()  // waktu sekarang (ISO)
  const basePatch = { processed_at: iso }  // patch dasar: waktu proses
  const fullPatch = { ...basePatch, heartbeat_at: iso }  // patch lengkap: ditambah heartbeat

  // Fungsi pembangun UPDATE agar bisa dipakai dua kali (dengan atau tanpa filter lease) tanpa menulis ulang query.
  const runUpdate = (patch: Record<string, any>, withLeaseFilter: boolean) => {
    // Padanan SQL: `UPDATE automation_queue SET processed_at = ?, heartbeat_at = ? WHERE id = ? AND user_id = ? AND
    // job_type = 'extension_apply' AND status = 'processing' [AND claimed_by = ?] RETURNING id, status`.
    let q = db  // query UPDATE (belum dijalankan)
      .from('automation_queue')  // tabel antrean
      .update(patch)  // nilai yang diubah
      .eq('id', queueJobId)  // baris ini
      .eq('user_id', userId)  // milik pengguna ini
      .eq('job_type', EXTENSION_QUEUE_JOB_TYPE)  // tugas ekstensi
      .eq('status', 'processing')  // hanya yang sedang diproses
    // Syarat kepemilikan ikut di UPDATE: reklamasi di antara pembacaan dan penulisan tidak boleh tertimpa.
    if (withLeaseFilter && lease.kind === 'present') q = q.eq('claimed_by', lease.leaseId)
    // Minta kembali id dan status baris yang berubah (RETURNING), untuk mengetahui apakah ada yang cocok.
    return q.select('id, status')
  }

  // Percobaan pertama memakai kolom baru dan filter lease. Bila database belum dimigrasi, dicoba ulang di bawah dengan patch lama.
  let res = await runUpdate(fullPatch, true)
  if (res.error && isMissingQueueSchemaError(res.error)) {  // kolom baru belum ada (migrasi belum jalan)
    res = await runUpdate(basePatch, false)  // ulangi dengan patch lama
  }
  if (res.error) throw new ExtensionRunnerError(500, 'heartbeat_failed', res.error.message)  // galat lain: 500
  if (Array.isArray(res.data) && res.data.length > 0) {  // ada baris yang berubah: heartbeat tercatat
    return { ok: true, queueJobId, heartbeatAt: iso }  // berhasil
  }

  // `Awaited<ReturnType<typeof readQueueRow>>` = tipe hasil fungsi async `readQueueRow`: `typeof` mengambil tipe fungsi,
  // `ReturnType` mengambil tipe kembaliannya (sebuah Promise), `Awaited` membuka Promise itu menjadi `{ row, hasLeaseColumn }`.
  // Dideklarasikan di luar `try` supaya bisa dipakai sesudah blok.
  let lookup: Awaited<ReturnType<typeof readQueueRow>>
  try {  // baca baris untuk menjelaskan kegagalan
    lookup = await readQueueRow(db, userId, queueJobId, 'id, job_type, status')  // baca baris antrean
  } catch (err: any) {  // galat baca
    throw new ExtensionRunnerError(500, 'queue_lookup_failed', String(err?.message ?? 'queue lookup failed'))  // 500
  }
  // Sampai di sini UPDATE tidak mengubah apa pun. Kode membaca baris untuk menjelaskan KENAPA (galat yang tepat membantu
  // ekstensi memutuskan: berhenti total, atau sekadar mengambil tugas lain).
  const existing = lookup.row
  if (!existing || existing.job_type !== EXTENSION_QUEUE_JOB_TYPE) {  // baris tidak ada atau bukan tugas ekstensi
    throw new ExtensionRunnerError(404, 'job_not_found', 'Tugas antrean ekstensi tidak ditemukan')  // 404
  }
  if (existing.status === 'processing' && !leaseHolds(lease, existing, lookup.hasLeaseColumn)) {  // masih processing tetapi lease bukan milik klien
    throw new ExtensionRunnerError(409, 'lease_lost', 'Tugas ini sudah direklaim ekstensi lain')  // 409: lease hilang
  }
  throw new ExtensionRunnerError(409, 'job_not_processing', `Tugas berstatus ${existing.status}, tidak menerima heartbeat`)  // 409: tugas tidak sedang diproses
}

/**
 * Melepas sebuah tugas dari ekstensi: dikembalikan ke antrean (`pending`, dicoba lagi nanti) atau ditutup (`failed`).
 *
 * Parameter:
 * - `db`, `userId`, `queueJobId` (id baris dari URL rute), `now`.
 * - `opts.terminal`: true = jangan coba lagi, langsung `failed`.
 * - `opts.error`: teks alasan (disimpan di `error_message`, dibersihkan; awalan `permission_required:` dipertahankan).
 * - `opts.countRetry`: false = pelepasan ini tidak menghabiskan jatah percobaan (misalnya menunggu izin atau jeda pengguna).
 * - `opts.delaySeconds`: jeda sebelum boleh diklaim lagi (bawaan 15 detik, dibatasi 0 sampai 900).
 * - `opts.leaseId`: lease dari klaim (kepemilikan).
 * Nilai kembali: `{ ok, queueJobId, status: 'pending' | 'failed', retryCount }` ditambah informasi alasan menunggu
 * (`extension_wait_reason`, `extension_wait_host`) untuk ditampilkan di UI.
 *
 * Langkah kerja:
 * 1. Validasi id dan lease (seperti heartbeat). Baca baris antrean.
 * 2. 404 bila tidak ada/bukan tugas ekstensi; 409 `job_already_finished` bila sudah completed/failed; 409 `lease_lost` bila
 *    dipegang ekstensi lain.
 * 3. Hitung percobaan: `retry_count` naik satu bila `countRetry` (kecuali dimatikan). Pengecualian: kegagalan "Gagal membuka tab."
 *    yang berulang tetap dihitung walau `countRetry` false, supaya tidak berputar selamanya.
 * 4. Tentukan status akhir: `failed` bila `terminal` atau percobaan sudah mencapai `max_retries` (bawaan 3), selain itu `pending`.
 * 5. Hitung jadwal: `pending` = sekarang + jeda; `failed` = sekarang. Tugas `pending` memakai `processed_at = null`;
 *    `failed` memakai `completed_at = sekarang`. Kosongkan `heartbeat_at` dan `claimed_by` (lease dilepas).
 * 6. UPDATE bersyarat: id, pemilik, job_type, dan status lama harus masih sama (plus lease). Bila nol baris berubah,
 *    409 `release_conflict` (statusnya berubah di tengah jalan).
 *
 * Efek samping: menulis `automation_queue`. Kalau diubah: bila `nextRetry >= maxRetries` diubah, jumlah percobaan ulang
 * berubah. Bila filter status lama dibuang, release bisa menimpa tugas yang baru saja ditutup atau diklaim pihak lain.
 */
/**
 * Lepas kembali tugas `extension_apply` ke `pending` (atau `failed` bila terminal / batas coba habis).
 * `opts.leaseId` harus sama dengan `claimed_by` bila kolomnya ada, kalau tidak 409 `lease_lost`; claimed_by
 * dikosongkan saat dilepas. Tanpa `leaseId` (ekstensi lama) diterima dan dicatat di log.
 */
export async function releaseExtensionJob(
  db: GuardDb,  // klien database
  userId: string,  // id pengguna
  queueJobId: string,  // id baris antrean
  opts: { terminal?: boolean; error?: string; countRetry?: boolean; delaySeconds?: number; leaseId?: unknown } = {},  // opsi: terminal, galat, hitung percobaan, jeda, lease
  now: Date = new Date()  // waktu sekarang
): Promise<{ ok: true; queueJobId: string; status: 'pending' | 'failed'; retryCount: number } & ExtensionWait> {  // hasil: status baru, jumlah percobaan, dan alasan menunggu
  if (!validQueueId(queueJobId)) {  // id tidak valid
    throw new ExtensionRunnerError(400, 'invalid_job_id', 'ID tugas antrean tidak valid')  // 400
  }
  // Sama seperti heartbeat: 400 bila rusak, peringatan di log bila tidak dikirim.
  const lease = parseLeaseId(opts.leaseId)
  if (lease.kind === 'invalid') throw new ExtensionRunnerError(400, 'invalid_lease_id', 'lease_id tidak valid')  // lease rusak: 400
  if (lease.kind === 'absent') warnMissingLease('release')  // lease tidak dikirim: catat peringatan

  // Tipe `Awaited<ReturnType<typeof readQueueRow>>` dijelaskan di `heartbeatExtensionJob`. Kolom yang dibaca: id, jenis, status,
  // jatah percobaan, pesan galat terakhir, dan payload.
  let lookup: Awaited<ReturnType<typeof readQueueRow>>
  // STATUS BL-008: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/extension-queue.test.ts, tests/integration/approvals.test.ts) | E2E BELUM
  try {
    lookup = await readQueueRow(db, userId, queueJobId, 'id, job_type, status, retry_count, max_retries, error_message, payload')  // baca baris antrean lengkap
  } catch (err: any) {  // galat baca
    throw new ExtensionRunnerError(500, 'queue_lookup_failed', String(err?.message ?? 'queue lookup failed'))  // 500
  }
  const existing = lookup.row  // baris yang dibaca

  // Baris yang tidak ada atau bukan jenis ekstensi disamakan: 404 (tidak membocorkan keberadaan baris milik jenis lain).
  if (!existing || existing.job_type !== EXTENSION_QUEUE_JOB_TYPE) {
    throw new ExtensionRunnerError(404, 'job_not_found', 'Tugas antrean ekstensi tidak ditemukan')  // 404
  }
  if (existing.status === 'completed' || existing.status === 'failed') {  // sudah selesai (completed atau failed)
    throw new ExtensionRunnerError(409, 'job_already_finished', `Tugas sudah berstatus ${existing.status}`)  // 409
  }
  // `leaseHolds` true bila: kolom lease tidak ada, ekstensi lama tanpa lease_id, atau `claimed_by` sama dengan lease klien.
  if (!leaseHolds(lease, existing, lookup.hasLeaseColumn)) {  // lease bukan milik klien
    throw new ExtensionRunnerError(409, 'lease_lost', 'Tugas ini sudah direklaim ekstensi lain')  // 409: lease hilang
  }

  // `tabOpenFailed(text)` = apakah teks persis "Gagal membuka tab." atau "Gagal membuka tab latar belakang.".
  // Regex: `^` awal teks; `Gagal membuka tab` teks tetap; `(?: latar belakang)?` kelompok tak menangkap yang boleh ada atau tidak;
  // `\.` titik harafiah; `$` akhir teks. `text?.trim() ?? ''` membuat null/undefined menjadi teks kosong (tidak cocok).
  // `countRetry`: dihitung bila klien tidak menonaktifkannya (`!== false`, jadi nilai bawaan = hitung), ATAU bila kegagalan buka
  // tab terjadi dua kali berturut-turut (galat tersimpan dan galat baru sama-sama itu).
  // STATUS BL-008: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/extension-queue.test.ts, tests/extension-sweep.test.ts) | E2E BELUM
  // Gagal membuka tab berulang tetap dihitung meski penyimpanan lokal ekstensi direset.
  const tabOpenFailed = (text: string | null | undefined) => /^Gagal membuka tab(?: latar belakang)?\.$/.test(text?.trim() ?? '')
  const countRetry = opts.countRetry !== false || (tabOpenFailed(existing.error_message) && tabOpenFailed(opts.error))  // hitung percobaan, kecuali kegagalan membuka tab yang berulang
  // Percobaan berikutnya: ditambah satu bila dihitung, selain itu tetap.
  const nextRetry = countRetry ? Number(existing.retry_count ?? 0) + 1 : Number(existing.retry_count ?? 0)
  const maxRetries = Number(existing.max_retries ?? 3)  // jatah percobaan
  // `failed` bila sengaja final (`terminal`) atau jatah habis; selain itu `pending` (akan dicoba lagi). Anotasi tipe
  // `'pending' | 'failed'` = union literal: hanya dua nilai itu yang diizinkan.
  const nextStatus: 'pending' | 'failed' = opts.terminal || nextRetry >= maxRetries ? 'failed' : 'pending'
  // Rantai: ambil `delaySeconds` (atau 15 detik bawaan), ubah ke angka; bila hasilnya NaN, operator `|| 0` menggantinya 0;
  // `Math.min(..., 900)` membatasi maksimum 15 menit; `Math.max(0, ...)` mencegah negatif.
  const delaySec = Math.max(0, Math.min(Number(opts.delaySeconds ?? DEFAULT_RELEASE_DELAY_SEC) || 0, 900))
  const iso = now.toISOString()  // waktu sekarang (ISO)

  // Teks alasan dibersihkan lewat `sanitizeReleaseError`: dipotong satu baris maksimal 240 karakter, dan awalan
  // `permission_required:` hanya dipertahankan bila host-nya sah (mencegah klien memalsukan kode).
  // Alasan menunggu (mis. `permission_required:<host> — ...`) disimpan sebagai awalan stabil di error_message; kolom
  // alasan tidak ada. Awalan dengan host rusak diganti pesan lama (extension-wait-reason.ts).
  const errorMessage = sanitizeReleaseError(opts.error)
  // `pending`: jadwal ulang = sekarang + jeda (`getTime()` milidetik, `* 1000` mengubah detik ke milidetik). `failed`: sekarang.
  const scheduledAt = nextStatus === 'pending' ? new Date(now.getTime() + delaySec * 1000).toISOString() : iso
  // Kolom lama yang diubah. `...(kondisi ? {a} : {b})` = menyebar salah satu dari dua objek sesuai kondisi:
  // `failed` menambah `completed_at`, `pending` mengosongkan `processed_at`.
  const basePatch: Record<string, any> = {
    status: nextStatus,  // status baru
    retry_count: nextRetry,  // jumlah percobaan baru
    error_message: errorMessage,  // pesan galat bersih
    scheduled_at: scheduledAt,  // jadwal ulang atau waktu selesai
    ...(nextStatus === 'failed' ? { completed_at: iso } : { processed_at: null }),  // failed: waktu selesai; pending: kosongkan waktu proses
  }
  // Tambahan kolom lease: mengosongkan `heartbeat_at` dan `claimed_by` sehingga lease dilepas.
  const fullPatch = { ...basePatch, heartbeat_at: null, claimed_by: null }

  const runUpdate = (patch: Record<string, any>, withLeaseFilter: boolean) => {  // pembangun UPDATE (dipakai dua kali)
    // Padanan SQL: `UPDATE automation_queue SET status = ?, retry_count = ?, error_message = ?, scheduled_at = ?,
    // [completed_at = ? | processed_at = NULL], [heartbeat_at = NULL, claimed_by = NULL] WHERE id = ? AND user_id = ?
    // AND job_type = 'extension_apply' AND status = ? [AND claimed_by = ?] RETURNING id, status`.
    let q = db  // query UPDATE (belum dijalankan)
      .from('automation_queue')  // tabel antrean
      .update(patch)  // nilai yang diubah
      .eq('id', queueJobId)  // baris ini
      .eq('user_id', userId)  // milik pengguna ini
      .eq('job_type', EXTENSION_QUEUE_JOB_TYPE)  // tugas ekstensi
      // Hanya mengubah bila status baris masih sama dengan saat dibaca (cegah menimpa perubahan yang terjadi di antaranya).
      // `as string` = penegasan tipe untuk TypeScript, tidak mengubah nilai.
      .eq('status', existing.status as string)
    if (withLeaseFilter && lease.kind === 'present') q = q.eq('claimed_by', lease.leaseId)  // pasang filter lease bila perlu
    return q.select('id, status')  // minta id dan status baris yang berubah
  }

  // Filter lease hanya dipasang bila kolom `claimed_by` memang ada di database (`hasLeaseColumn`).
  let res = await runUpdate(fullPatch, lookup.hasLeaseColumn)
  if (res.error && isMissingQueueSchemaError(res.error)) {  // kolom baru belum ada
    res = await runUpdate(basePatch, false)  // ulangi dengan patch lama
  }
  if (res.error) throw new ExtensionRunnerError(500, 'release_failed', res.error.message)  // galat lain: 500
  if (!Array.isArray(res.data) || res.data.length === 0) {  // tidak ada baris yang berubah
    throw new ExtensionRunnerError(409, 'release_conflict', 'Status tugas berubah sebelum dilepas')  // 409: status berubah sebelum dilepas
  }
  // Menyimpulkan alasan menunggu dari status baru (hanya bermakna bila `pending`); hasilnya digabung ke balasan lewat spread.
  const wait = describeExtensionWait(
    { job_type: EXTENSION_QUEUE_JOB_TYPE, status: nextStatus, error_message: errorMessage, scheduled_at: scheduledAt },  // keadaan baru untuk menyimpulkan alasan menunggu
    now.getTime()  // waktu sekarang (ms)
  )
  return { ok: true, queueJobId, status: nextStatus, retryCount: nextRetry, ...wait }  // kembalikan hasil dan alasan menunggu
}
