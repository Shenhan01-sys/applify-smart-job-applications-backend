/*
 * =====================================================================================================
 * services/stale-queue-jobs.ts  |  MENUTUP TUGAS ANTREAN YANG SUDAH MATI
 * =====================================================================================================
 *
 * PERAN FILE
 *   Tugas di tabel `automation_queue` kadang tertinggal berstatus `processing` (ekstensi atau worker berhenti di tengah jalan).
 *   Selama itu, semua tombol kartu Persetujuan dijawab 409 "Agent is already working on this application". File ini mengenali
 *   tugas yang sudah mati (tak ada tanda hidup melebihi batasnya) lalu menandainya `failed` agar pengguna bisa bertindak lagi.
 *
 * POSISI DI ALUR APPLIFY
 *   Dipanggil oleh api/routes/approval.ts (prefix /api/approvals) lewat retireStaleApprovalJobsSafe: POST /:id/extension-consent,
 *   POST /:id/mark-sent, POST /:id/not-sent, dan POST /:id/close; serta oleh services/rerun-guard.ts (rerunApproval, rute
 *   POST /:id/rerun). File ini memanggil services/extension-sweep.ts (batas waktu ekstensi dan aturan tugas pending usang) dan memakai
 *   tipe GuardDb dari services/queue-guard.ts. Tes: tests/stale-queue-jobs.test.ts.
 *
 * ANALOGI LARAVEL
 *   Mirip scheduled command "queue:prune-stuck" / pembersih job yang macet (`php artisan queue:retry` atau pemulihan reserved jobs),
 *   tetapi dijalankan sesuai kebutuhan saat pengguna menekan tombol.
 *
 * DAFTAR ISI
 *   EXTENSION_PROCESSING_STALE_MS, WORKER_PROCESSING_STALE_MS   batas waktu mati (5 menit dan 30 menit)
 *   STALE_EXTENSION_MESSAGE, STALE_WORKER_MESSAGE               pesan galat yang disimpan
 *   ProcessingJobRow                tipe satu baris antrean
 *   parseMs(), lastSignOfLifeMs(), staleLimitMs(), isStaleProcessingJob()   penilai "mati atau hidup"
 *   isMissingHeartbeatColumn()      mengenali galat kolom heartbeat_at belum ada
 *   retireStaleApprovalJobs()       menutup tugas mati milik satu persetujuan
 *   retireStaleApprovalJobsSafe()   versi yang tidak melempar galat
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 *   T: Bagaimana mencegah tugas yang sebenarnya masih hidup ikut dimatikan?
 *   J: Update hanya berlaku bila status masih sama dan tanda waktu (processed_at, heartbeat_at) belum berubah sejak dibaca
 *      (compare-and-set). Heartbeat yang tiba di antaranya membuat update tidak mengenai baris itu.
 *   T: Mengapa baris tanpa tanda waktu dianggap hidup?
 *   J: Fail closed: data rusak tidak boleh menyebabkan tugas dimatikan. lastSignOfLifeMs null -> isStaleProcessingJob false.
 *   T: Apa yang terjadi pada kunci kirim (approval_submit_claims)?
 *   J: Tidak disentuh, jadi aturan satu persetujuan satu kiriman tetap utuh walau tugasnya dimatikan.
 */
/**
 * Tugas antrean `processing` yang sudah mati tidak boleh menahan tindakan pengguna di kartu Persetujuan.
 *
 * Gejalanya (BL-001, audit ekstensi): ekstensi atau worker berhenti di tengah tugas, barisnya tetap `processing`, dan
 * semua tindakan kartu ("Coba lagi", "Sudah terkirim", "Belum terkirim, ulangi", "Tutup", "Lanjutkan di ekstensi")
 * dijawab 409 "Agent is already working on this application" sampai sapuan antrean menutup barisnya. Kartu di
 * layar sudah berhenti menyebut tugas itu bekerja (isExtensionJobStale di frontend memakai 5 menit tanpa heartbeat),
 * jadi pengguna melihat tombol yang ditolak server.
 *
 * Tugas dianggap mati bila TIDAK ADA tanda hidup lebih lama dari batasnya:
 *   - `extension_apply`: heartbeat_at, lalu processed_at, lalu created_at, lebih tua dari 5 menit. Angka yang sama dengan
 *     RPC klaim dan sapuan (extension-sweep.ts): sesudah itu ekstensi lain boleh mengambil alih tugasnya.
 *   - `apply` (worker): worker tidak mengirim heartbeat; batasnya jendela reclaimStale worker (WORKER_STALE_MS, 30 menit).
 *     Handler apply selalu selesai jauh di dalam jendela itu (worker/src/handlers/apply.ts).
 * Baris tanpa tanda waktu yang terbaca dianggap hidup (gagal tertutup): tidak pernah dimatikan karena data rusak.
 *
 * Yang dilakukan: baris itu ditandai `failed`, hanya bila masih `processing` dan tanda waktunya belum berubah sejak dibaca
 * (heartbeat yang tiba di antaranya menyelamatkan barisnya). Kunci kirim (`approval_submit_claims`) tidak disentuh, jadi
 * pengaman satu-persetujuan-satu-kiriman tetap utuh: ekstensi yang sempat menekan Submit tetap meninggalkan klaim.
 */
// GuardDb = tipe klien database minimal yang dipakai penjaga antrean (queue-guard.ts), mirip kontrak interface agar mudah ditukar tiruan saat tes.
import type { GuardDb } from './queue-guard.js'
// Dari extension-sweep.ts: EXTENSION_STALE_MS (batas 5 menit tanpa heartbeat), isStalePendingExtensionJob (tugas extension_apply pending yang usang),
// matchPendingExtensionSnapshot (menambahkan syarat "baris belum berubah" ke update), stalePendingExtensionMessage (pesan galat untuk yang pending).
import { EXTENSION_STALE_MS, isStalePendingExtensionJob, matchPendingExtensionSnapshot, stalePendingExtensionMessage } from './extension-sweep.js'

/** Sama dengan EXTENSION_STALE_MS dan `claim_extension_apply_job`: heartbeat lebih tua dari ini = tugas ekstensi tidak aktif. */
// (Konstanta) Alias EXTENSION_STALE_MS agar batas ekstensi di sini selalu sama dengan sapuan dan RPC klaim.
export const EXTENSION_PROCESSING_STALE_MS = EXTENSION_STALE_MS
/** Sama dengan bawaan WORKER_STALE_MS di worker (reclaimStaleJobs). */
// 30 * 60 * 1000 = 30 menit dalam milidetik. Kalau diubah: harus tetap sinkron dengan WORKER_STALE_MS di worker (reclaimStaleJobs), kalau tidak
// satu pihak mengambil alih tugas yang masih dipegang pihak lain.
export const WORKER_PROCESSING_STALE_MS = 30 * 60 * 1000

// Pesan yang disimpan di error_message baris yang ditutup (ditampilkan ke pengguna di kartu). Dua versi: ekstensi (5 menit) dan worker (30 menit).
export const STALE_EXTENSION_MESSAGE =
  'Ekstensi tidak merespons lebih dari 5 menit, jadi tugas ini dihentikan saat kamu memakai tombol di halaman Persetujuan.'  // pesan: ekstensi tidak merespons lebih dari 5 menit
export const STALE_WORKER_MESSAGE =
  'Agen tidak merespons lebih dari 30 menit, jadi tugas ini dihentikan saat kamu memakai tombol di halaman Persetujuan.'  // pesan: agen tidak merespons lebih dari 30 menit

// Kolom baris automation_queue yang dibaca: id, job_type ('apply' atau 'extension_apply'), status, processed_at, heartbeat_at, created_at, dst. Semua opsional/nullable.
export interface ProcessingJobRow {
  id?: string | null  // id tugas
  job_type?: string | null  // jenis tugas (apply atau extension_apply)
  status?: string | null  // status tugas
  processed_at?: string | null  // waktu mulai diproses
  heartbeat_at?: string | null  // detak terakhir dari ekstensi
  created_at?: string | null  // waktu dibuat
  error_message?: string | null  // pesan galat tugas
  scheduled_at?: string | null  // waktu terjadwal
  retry_count?: number | null  // jumlah percobaan ulang
  max_retries?: number | null  // batas percobaan ulang
}

// Mengubah teks tanggal ISO menjadi milidetik (`Date.parse`); bukan string, kosong, atau tidak terbaca -> null.
function parseMs(raw: unknown): number | null {
  // Bukan teks atau kosong: tidak ada waktu.
  if (typeof raw !== 'string' || !raw) return null
  // Ubah teks tanggal ke milidetik epoch.
  const t = Date.parse(raw)
  // Tanggal tidak valid: null.
  return Number.isFinite(t) ? t : null
}

/** Tanda hidup terakhir: heartbeat_at, lalu processed_at, lalu created_at. null bila tidak satu pun terbaca. */
// `a ?? b ?? c`: ambil nilai pertama yang tidak null (heartbeat, lalu waktu diproses, lalu waktu dibuat).
export function lastSignOfLifeMs(row: ProcessingJobRow): number | null {
  // Tanda hidup terakhir: detak, lalu waktu mulai diproses, lalu waktu dibuat (yang pertama ada dipakai).
  return parseMs(row.heartbeat_at) ?? parseMs(row.processed_at) ?? parseMs(row.created_at)
}

// Batas mati menurut jenis tugas: extension_apply = 5 menit, selain itu (apply worker) = 30 menit.
export function staleLimitMs(jobType: string | null | undefined): number {
  // Ekstensi memakai batas 5 menit; worker memakai batas 30 menit.
  return jobType === 'extension_apply' ? EXTENSION_PROCESSING_STALE_MS : WORKER_PROCESSING_STALE_MS
}

/** Tugas `processing` tanpa tanda hidup lebih lama dari batas jenisnya. Selain `processing` selalu false. */
// Langkah: bukan `processing` -> false; tanpa tanda waktu -> false (dianggap hidup); selain itu true bila (sekarang - tanda hidup terakhir) > batas jenisnya.
// Kalau diubah: mengganti `>` menjadi `<` membalik arti dan mematikan tugas yang masih sehat.
export function isStaleProcessingJob(row: ProcessingJobRow, nowMs: number): boolean {
  // Hanya tugas berstatus processing yang bisa basi.
  if (row.status !== 'processing') return false
  // Tanda hidup terakhir.
  const last = lastSignOfLifeMs(row)
  // Tidak ada tanda hidup sama sekali: jangan dianggap basi (tidak bisa dipastikan).
  if (last === null) return false
  // Basi bila sudah lebih lama dari batas jenis tugasnya.
  return nowMs - last > staleLimitMs(row.job_type)
}

// Galat kolom heartbeat_at belum ada: kode Postgres '42703' (undefined_column), PostgREST 'PGRST204', atau pesan menyebut heartbeat_at. `!!err &&` memastikan hasil boolean.
const isMissingHeartbeatColumn = (err: { code?: string; message?: string } | null | undefined): boolean =>
  !!err && (err.code === '42703' || err.code === 'PGRST204' || /heartbeat_at/i.test(String(err.message ?? '')))  // kolom heartbeat_at belum ada di database lama (kode 42703, PGRST204, atau pesan menyebut heartbeat_at)

// Langkah kerja retireStaleApprovalJobs:
//   1. Baca tugas (padanan SQL):
//        SELECT id, job_type, status, processed_at, heartbeat_at, created_at, error_message, scheduled_at, retry_count, max_retries
//        FROM automation_queue
//        WHERE user_id = :user AND job_type IN ('apply','extension_apply') AND status IN ('pending','processing')
//          AND payload->>'approval_request_id' = :approval
//      (`->>` = operator JSON Postgres yang mengambil bidang sebagai teks.) Bila kolom heartbeat_at belum ada, ulangi tanpa kolom itu.
//   2. Saring tugas yang mati: `processing` dengan tanda hidup basi, atau extension_apply `pending` yang usang.
//   3. Untuk tiap tugas mati, update ke status 'failed' dengan completed_at dan error_message, DENGAN syarat baris belum berubah
//      (status sama, processed_at sama, heartbeat_at sama): padanan `UPDATE ... WHERE id=? AND user_id=? AND status=? AND processed_at=? AND heartbeat_at=? RETURNING id`.
//   4. Hitung baris yang benar-benar terupdate (`done.data.length > 0`) dan kembalikan jumlahnya.
// Efek samping: menulis ke automation_queue. Kalau diubah: bila syarat tanda waktu dihapus dari update, heartbeat yang tiba di antaranya tidak menyelamatkan tugas.
// STATUS BL-008: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/stale-queue-jobs.test.ts, tests/approval-rerun.test.ts, tests/integration/approvals.test.ts) | E2E BELUM
/**
 * Tandai `failed` semua tugas apply/extension_apply milik pengguna untuk persetujuan ini yang sudah mati:
 *   - `processing` dengan tanda hidup basi (`isStaleProcessingJob`), atau
 *   - `extension_apply` `pending` yang usang karena galat/jatah habis (`isStalePendingExtensionJob`, mis. "Gagal membuka tab.").
 * Mengembalikan jumlah baris yang benar-benar ditutup. Melempar galat database; pemanggil memakai
 * `retireStaleApprovalJobsSafe` bila galat tidak boleh menggagalkan permintaan.
 */
export async function retireStaleApprovalJobs(
  db: GuardDb,  // klien database minimal
  userId: string,  // pemilik persetujuan
  approvalId: string,  // id persetujuan
  now: Date = new Date()  // waktu patokan (bisa disuntikkan tes)
): Promise<number> {
  // `read(columns)` membangun query baca yang sama dengan kolom berbeda, supaya fallback tanpa heartbeat_at tinggal memanggilnya lagi.
  const read = (columns: string) =>
    // Mulai dari tabel antrean tugas.
    db
      .from('automation_queue')  // tabel antrean tugas
      .select(columns)  // kolom yang diminta
      .eq('user_id', userId)  // milik pengguna ini
      .in('job_type', ['apply', 'extension_apply'])  // jenis apply (worker) atau extension_apply (ekstensi)
      .in('status', ['pending', 'processing'])  // yang belum selesai: pending atau processing
      .eq('payload->>approval_request_id', approvalId)  // payload->>approval_request_id = id persetujuan ini
  // Anggap kolom heartbeat_at ada.
  let hasHeartbeatColumn = true
  // Kueri pertama dengan kolom lengkap termasuk heartbeat_at.
  let res = await read('id, job_type, status, processed_at, heartbeat_at, created_at, error_message, scheduled_at, retry_count, max_retries')
  // Kolom heartbeat_at belum ada: ulangi tanpa kolom itu.
  if (res.error && isMissingHeartbeatColumn(res.error)) {
    // Catat bahwa kolom tidak ada.
    hasHeartbeatColumn = false
    // Ulangi kueri tanpa heartbeat_at.
    res = await read('id, job_type, status, processed_at, created_at, error_message, scheduled_at, retry_count, max_retries')
  }
  // Galat lain: lempar (rute memutuskan).
  if (res.error) throw new Error(`stale job lookup failed: ${res.error.message}`)
  // Baris sebagai larik (kosong bila data bukan larik).
  const rows: ProcessingJobRow[] = Array.isArray(res.data) ? res.data : []
  // Waktu sekarang dalam milidetik.
  const nowMs = now.getTime()
  // Pilih tugas yang basi.
  const stale = rows.filter(
    (r) =>
      r.id &&  // punya id
      (isStaleProcessingJob(r, nowMs) || (r.job_type === 'extension_apply' && isStalePendingExtensionJob(r, nowMs)))  // processing basi, atau pending ekstensi yang basi
  )
  // Tidak ada yang basi: 0.
  if (stale.length === 0) return 0

  // Waktu penutupan (ISO).
  const iso = now.toISOString()
  // Hitung tugas yang berhasil ditutup.
  let retired = 0
  // Untuk tiap tugas basi.
  for (const row of stale) {
    // Tugas ekstensi yang masih pending (belum pernah diambil).
    const isPendingExt = row.status === 'pending' && row.job_type === 'extension_apply'
    // Tanpa updated_at: kolom itu tidak ada di automation_queue production (dicek 2 Des 2026).
    // Isi pembaruan: status 'failed', completed_at sekarang, dan pesan galat menurut jenis tugas (ternary bersarang: pending ekstensi, ekstensi, worker).
    // Kolom updated_at sengaja tidak ditulis karena tidak ada di tabel produksi (menurut komentar di atas).
    const patch = {
      status: 'failed',  // ditutup sebagai gagal
      completed_at: iso,  // waktu selesai
      // Pesan galat: untuk pending ekstensi dari fungsi khusus (dipotong 240 karakter); selain itu pesan tetap menurut jenis tugas.
      error_message: isPendingExt
        ? stalePendingExtensionMessage(row).slice(0, 240)  // pesan untuk pending ekstensi
        : row.job_type === 'extension_apply'  // processing ekstensi
          ? STALE_EXTENSION_MESSAGE  // pesan ekstensi tidak merespons
          : STALE_WORKER_MESSAGE,  // pesan agen tidak merespons
    }
    // Query update dibangun bertahap: `q = ...` menambah syarat. `.is('kolom', null)` = `IS NULL`; `.eq('kolom', nilai)` = `= nilai`.
    let q = db
      .from('automation_queue')  // tabel antrean tugas
      .update(patch)  // ubah baris
      .eq('id', row.id)  // WHERE id = tugas ini
      .eq('user_id', userId)  // AND user_id = pemilik
      .eq('status', row.status)  // AND status = status yang dibaca tadi (kunci optimistis: tidak menimpa perubahan lain)
    // Pending ekstensi: cocokkan keadaan yang dibaca.
    if (isPendingExt) {
      // Gunakan penyesuaian khusus untuk tugas pending ekstensi.
      q = matchPendingExtensionSnapshot(q, row)
    } else {
      // Tanda waktu yang berubah sejak dibaca berarti tugasnya hidup lagi (heartbeat) atau direklaim: jangan dimatikan.
      q = row.processed_at ? q.eq('processed_at', row.processed_at) : q.is('processed_at', null)
      // Detak terakhir sama dengan yang dibaca (bila kolomnya ada).
      if (hasHeartbeatColumn) q = row.heartbeat_at ? q.eq('heartbeat_at', row.heartbeat_at) : q.is('heartbeat_at', null)
    }
    // Jalankan UPDATE dan minta id baris yang berubah.
    const done = await q.select('id')
    // Galat update: lempar.
    if (done.error) throw new Error(`stale job update failed: ${done.error.message}`)
    // Ada baris berubah: hitung.
    if (Array.isArray(done.data) && done.data.length > 0) retired++
  }
  // Kembalikan jumlah tugas yang ditutup.
  return retired
}

/** Seperti retireStaleApprovalJobs, tetapi galat hanya dicatat: tindakan pengguna lalu diputuskan penjaganya seperti sebelumnya. */
// Membungkus retireStaleApprovalJobs dengan try/catch: galat hanya dicatat lewat console.warn dan hasilnya 0, supaya tindakan pengguna tetap diproses penjaga biasa.
export async function retireStaleApprovalJobsSafe(
  db: GuardDb,  // klien database minimal
  userId: string,  // pemilik
  approvalId: string,  // id persetujuan
  now: Date = new Date()  // waktu patokan
): Promise<number> {
  // try: kegagalan di sini tidak boleh menggagalkan permintaan pengguna.
  try {
    // Jalankan penutupan tugas basi.
    return await retireStaleApprovalJobs(db, userId, approvalId, now)
  } catch (err: any) {  // galat tak terduga
    // Catat peringatan.
    console.warn('[stale-jobs] tugas mati belum bisa ditutup:', String(err?.message ?? err))
    // Kembalikan 0.
    return 0
  }
}
