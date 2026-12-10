/**
 * services/approval-claim-recovery.ts: membaca dan memulihkan "klaim kirim" persetujuan yang macet (`approval_submit_claims`).
 *
 * PERAN FILE
 * Sebelum worker atau ekstensi menekan Submit di situs lowongan, ia lebih dulu mengklaim persetujuan di tabel `approval_submit_claims` (satu persetujuan satu klaim, sehingga lamaran tidak terkirim dua kali). Bila worker atau ekstensi mati setelah mengklaim tetapi sebelum menulis hasil ke `application_logs`,
 * persetujuan itu terkunci selamanya tanpa tanda yang jelas di layar. File ini menghitung status klaim yang jujur (`getClaimStatuses`) dan menyediakan dua jalan pulih yang disadari pengguna (`resolveLockedClaim`).
 * Prinsip keamanan mutlak: klaim TIDAK PERNAH dihapus saat status kirim tidak pasti (tombol Submit mungkin sudah terklik di situs lowongan). Pemulihan hanya diterima bila status klaim SAAT ITU `locked_stuck`; status dihitung ulang di server, bukan dipercaya dari klien.
 *
 * POSISI DI ALUR APPLIFY
 * - Dipakai api/routes/approval.ts: POST /api/approvals/claim-statuses (`getClaimStatuses`, untuk banner "terkunci" di kartu persetujuan) dan POST /api/approvals/:id/resolve-claim (`resolveLockedClaim`, bila pengguna memilih "Sudah terkirim" atau "Belum terkirim, ulangi"). Rute memakai `ClaimRecoveryError` untuk balasan HTTP.
 * - Memanggil: services/extension-runner.ts (`APPROVAL_CLAIM_TABLE`), services/approval-shared.ts (alasan, `APPROVAL_TTL_MS`, `EXTENSION_CLAIM_STALE_MS`, `CONFIRMED_BY_USER`, `freshApprovalId`), tipe `GuardDb` dari services/queue-guard.ts.
 * - Tes tests/approval-claim-recovery.test.ts menguji perilakunya.
 *
 * ANALOGI LARAVEL
 * Mirip pemulihan "job macet" pada tabel kunci (seperti `queue:retry` tetapi dengan persetujuan manusia): ada tabel kunci, ada status turunan yang dihitung dari beberapa tabel (log, antrean), dan dua aksi pemulihan yang divalidasi ulang di server (Policy).
 *
 * DAFTAR ISI
 * - UUID_RE, MAX_CLAIM_STATUS_IDS: pemeriksa dan batas id.
 * - ClaimStatusKind, ClaimStatusInfo, ClaimResolution, ClaimRecoveryError: tipe.
 * - getClaimStatuses: menghitung status klaim.
 * - resolveLockedClaim: menjalankan pemulihan (`mark_sent` atau `create_fresh_approval`).
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa klaim tidak dihapus saat pemulihan? Bila Submit sudah terklik tetapi hasilnya tidak tercatat, menghapus klaim memungkinkan lamaran ganda. Klaim lama tetap terkunci; persetujuan baru memakai id turunan.
 * 2. Kapan sebuah klaim dianggap `locked_stuck`? Untuk ekstensi: klaim lebih tua dari 2 menit tanpa bukti hasil. Untuk worker: tidak ada tugas antrean aktif untuk persetujuan itu. Bila bukti (log atau antrean) tidak terbaca, statusnya `in_progress` (tidak ada tombol pemulihan) karena pengiriman mungkin masih berjalan.
 * 3. Apa bedanya dua jalan pulih? `mark_sent`: pengguna sudah memeriksa dan memastikan lamaran terkirim; dicatat log `success` bertanda manual. `create_fresh_approval`: lamaran belum terkirim; dibuat persetujuan baru, klaim lama dibiarkan.
 * 4. Bagaimana mencegah dua klik paralel membuat dua persetujuan? Id persetujuan baru diturunkan dari id lama (`freshApprovalId`), sehingga permintaan kedua bentrok di kunci utama (kode Postgres 23505) dan dijawab 409.
 */
// Tipe `GuardDb` (services/queue-guard.ts): antarmuka klien database minimal; `import type` = hanya tipe.
import type { GuardDb } from './queue-guard.js'  // tipe `GuardDb`: bentuk minimal klien database (di tes diganti database tiruan)
// `APPROVAL_CLAIM_TABLE` (services/extension-runner.ts): nama tabel klaim kirim, yaitu `approval_submit_claims`.
import { APPROVAL_CLAIM_TABLE } from './extension-runner.js'  // nama tabel klaim kirim (`approval_submit_claims`)
// Dari approval-shared.ts: `ABANDONED_REASON` (alasan log "klaim terkunci ditinggalkan"), `APPROVAL_TTL_MS` (masa berlaku persetujuan, 24 jam), `CONFIRMED_BY_USER` (penanda konfirmasi dari pengguna), `EXTENSION_CLAIM_STALE_MS` (2 menit), `USER_CLOSED_REASON` dan `USER_NOT_SENT_REASON` (alasan log dari pilihan pengguna), `freshApprovalId` (id turunan).
import {
  ABANDONED_REASON,  // alasan log "klaim terkunci ditinggalkan"
  APPROVAL_TTL_MS,  // masa berlaku persetujuan baru: 24 jam
  CONFIRMED_BY_USER,  // penanda konfirmasi dari pengguna ("user")
  EXTENSION_CLAIM_STALE_MS,  // batas umur klaim ekstensi: 2 menit
  USER_CLOSED_REASON,  // alasan log "pengguna menutup persetujuan"
  USER_NOT_SENT_REASON,  // alasan log "pengguna menyatakan belum terkirim"
  freshApprovalId,  // pembuat id persetujuan baru dari id lama (deterministik)
} from './approval-shared.js'

// Ekspor ulang dua konstanta supaya pemanggil cukup mengimpor dari file ini. `export { A, B }` mengekspor nama yang sudah diimpor di atas.
export { ABANDONED_REASON, EXTENSION_CLAIM_STALE_MS }

/**
 * Penanganan klaim persetujuan yang macet (`approval_submit_claims`) — Catatan 16 section 4.4.
 *
 * Masalah: bila worker atau ekstensi crash/putus sesudah mengklaim `approval_submit_claims` sebelum sempat
 * menulis `application_logs`, baris persetujuan terkunci selamanya tanpa tanda yang jelas di UI.
 *
 * Prinsip keamanan mutlak:
 *   - JANGAN pernah menghapus klaim dari `approval_submit_claims` saat status pengiriman tidak pasti (tombol
 *     Submit mungkin sudah terklik di situs lowongan).
 *   - Sajikan status `locked_stuck` secara jujur beserta dua jalan pulih sadar sesudah pengguna memeriksa
 *     kotak masuk / portal lowongan:
 *       1) `mark_sent`: catat log `success` (`manual_recovery`) & majukan lamaran ke `submitted` (klaim tetap).
 *       2) `create_fresh_approval`: biarkan klaim lama tetap terkunci selamanya, catat log `incomplete`
 *          (`reason: abandoned_locked_claim`), dan buat `approval_requests` baru berstatus `pending`.
 *
 * Penjaga pemulihan (temuan keamanan review v2):
 *   - Kedua jalan hanya diterima bila status klaim SAAT ITU `locked_stuck`. Klaim `in_progress` (worker atau ekstensi
 *     masih mengirim) ditolak 409, supaya pemulihan tidak menimbulkan lamaran ganda.
 *   - Log `abandoned_locked_claim` dihitung sebagai klaim yang sudah diselesaikan (`abandoned`), jadi banner hilang
 *     dan klik ulang dijawab 409, bukan membuat persetujuan baru lagi.
 *   - Persetujuan baru memakai id turunan dari id lama, sehingga dua permintaan paralel tidak bisa membuat dua.
 */

// Regex UUID: 8-4-4-4-12 karakter heksadesimal, dari awal sampai akhir, tidak peduli huruf besar/kecil. `MAX_CLAIM_STATUS_IDS` (baris di bawah) = 50 id per permintaan.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i  // regex format UUID (8-4-4-4-12 heksadesimal), tak peka huruf besar/kecil
export const MAX_CLAIM_STATUS_IDS = 50  // maksimal 50 id persetujuan per permintaan status

/**
 * ClaimStatusKind: enam kemungkinan status klaim sebuah persetujuan. `none` = belum ada klaim; `in_progress` = sedang atau mungkin masih berjalan; `submitted` = ada bukti terkirim; `abandoned` = diganti persetujuan baru; `closed` = ditutup pengguna; `locked_stuck` = klaim macet, boleh dipulihkan pengguna.
 */
/**
 * `abandoned` = persetujuan diganti persetujuan baru (klaim dilepas, atau pengguna memilih "Belum terkirim, ulangi").
 * `closed` = pengguna menutupnya ("Tutup"). Keduanya bisa terjadi pada persetujuan tanpa baris klaim sama sekali,
 * misalnya kirim yang belum terkonfirmasi atau persetujuan yang kedaluwarsa tanpa tugas agen.
 */
export type ClaimStatusKind = 'none' | 'in_progress' | 'submitted' | 'abandoned' | 'closed' | 'locked_stuck'

/**
 * ClaimStatusInfo: status satu persetujuan: id, `state`, `channel` ('worker' atau 'extension', null bila tidak ada klaim), waktu klaim, id tugas antrean, dan id run.
 */
export interface ClaimStatusInfo {
  approvalId: string  // id persetujuan
  state: ClaimStatusKind  // status klaim (salah satu dari enam)
  channel: 'worker' | 'extension' | null  // kanal klaim; null bila tak ada klaim
  claimedAt: string | null  // waktu klaim dibuat
  queueJobId: string | null  // id tugas antrean terkait
  runId: string | null  // id eksekusi (run) terkait
}

/**
 * ClaimResolution: dua pilihan pemulihan: `mark_sent` (catat terkirim manual) atau `create_fresh_approval` (buat persetujuan baru).
 */
export type ClaimResolution = 'mark_sent' | 'create_fresh_approval'

/**
 * ClaimRecoveryError: galat bisnis dengan `statusCode` HTTP dan `code` (teks pendek untuk klien). Parameter konstruktor berawalan `readonly` otomatis menjadi properti kelas (singkatan TypeScript). Rute menangkapnya dan membalas dengan status dan kode itu.
 */
export class ClaimRecoveryError extends Error {
  constructor(  // status HTTP galat
    readonly statusCode: number,  // kode galat untuk klien
    readonly code: string,  // pesan galat
    message: string
  ) {
    super(message)  // panggil konstruktor `Error` dengan pesan
  }
}

/**
 * getClaimStatuses: menghitung status klaim untuk beberapa persetujuan sekaligus.
 *
 * Parameter: `db`, `userId`, `rawIds` (nilai mentah dari badan permintaan), `now` (jam; bawaan sekarang). Nilai kembali: `Promise<Record<approvalId, ClaimStatusInfo>>`. Melempar `ClaimRecoveryError` 500 `claims_lookup_failed` bila tabel klaim gagal dibaca.
 * Langkah kerja:
 * 1. Ambil id yang berupa UUID, paling banyak 50. Kosong = hasil kosong.
 * 2. Baca paralel tiga sumber, semuanya disaring `user_id`: (a) `approval_submit_claims` (kolom approval_request_id, channel, queue_job_id, run_id, created_at); (b) `application_logs` berstatus success, submit_unverified, atau incomplete untuk id itu;
 *    (c) `automation_queue` bertipe apply atau extension_apply yang masih pending atau processing. Filter JSON `details->>approval_request_id` dan `payload->>approval_request_id` memakai operator teks JSON Postgres.
 * 3. Galat tabel klaim: kode `42P01` (tabel belum ada) atau `PGRST205` (tabel tidak ada di schema cache) = hasil kosong tanpa galat (database yang belum dimigrasi); galat lain = 500.
 * 4. `evidenceUnknown` bila log atau antrean gagal dibaca: tidak pernah menyatakan `locked_stuck`.
 * 5. Kelompokkan log: success, `submit_unverified` (kirim belum terkonfirmasi), dan incomplete dengan alasan ditinggalkan/belum terkirim (`abandoned`) atau ditutup (`closed`). Pernyataan pengguna mengalahkan `submit_unverified`, tetapi tidak pernah mengalahkan `success`.
 * 6. Per persetujuan: tanpa klaim = `abandoned`/`closed` bila ada log itu, selain itu `none`; ada klaim dan terkirim = `submitted`; ada klaim dan ditinggalkan/ditutup = status itu; selain itu hitung macet atau tidak (lihat komentar di dalam).
 * Efek samping: hanya membaca database.
 */
export async function getClaimStatuses(
  db: GuardDb,  // klien database
  userId: string,  // id pengguna pemilik persetujuan
  rawIds: unknown,  // daftar id mentah dari klien (belum tentu valid)
  now: Date = new Date()  // waktu patokan (bawaan sekarang; bisa diatur di tes)
): Promise<Record<string, ClaimStatusInfo>> {  // hasil: peta id persetujuan ke info status
  // `Array.isArray(rawIds) ? rawIds : []` menjaga bila masukan bukan larik; `filter((id): id is string => ...)` adalah penjaga tipe (type guard) yang menyaring ke string UUID; `.slice(0, 50)` memotong ke batas.
  const ids = (Array.isArray(rawIds) ? rawIds : [])  // buang elemen yang bukan UUID (penjaga tipe `id is string`), batasi 50
    .filter((id): id is string => typeof id === 'string' && UUID_RE.test(id))  // hanya teks berformat UUID
    .slice(0, MAX_CLAIM_STATUS_IDS)  // potong ke 50 id

  const out: Record<string, ClaimStatusInfo> = {}  // hasil, mulai kosong
  if (ids.length === 0) return out  // tanpa id sah: kembalikan kosong tanpa query

  // Tiga query paralel (`Promise.all`), hasilnya didestruktur menjadi tiga nilai.
  const [claimsRes, logsRes, queueRes] = await Promise.all([  // tiga query berjalan paralel
    db.from(APPROVAL_CLAIM_TABLE).select('approval_request_id, channel, queue_job_id, run_id, created_at').eq('user_id', userId).in('approval_request_id', ids),  // SELECT approval_request_id, channel, queue_job_id, run_id, created_at FROM approval_submit_claims WHERE user_id = ? AND approval_request_id IN (...)
    db.from('application_logs').select('status, details').eq('user_id', userId).in('status', ['success', 'submit_unverified', 'incomplete']).in('details->>approval_request_id', ids),  // SELECT status, details FROM application_logs WHERE user_id = ? AND status IN ('success','submit_unverified','incomplete') AND details->>'approval_request_id' IN (...)
    db.from('automation_queue').select('id, status, payload').eq('user_id', userId).in('job_type', ['apply', 'extension_apply']).in('status', ['pending', 'processing']).in('payload->>approval_request_id', ids),  // SELECT id, status, payload FROM automation_queue WHERE user_id = ? AND job_type IN ('apply','extension_apply') AND status IN ('pending','processing') AND payload->>'approval_request_id' IN (...)
  ])  // akhir query paralel

  // Galat membaca tabel klaim: tabel belum ada di database tertentu = kembalikan kosong; selain itu lempar 500.
  if (claimsRes.error) {  // query klaim gagal
    // Jika tabel klaim belum dimigrasi di DB tertentu, laporkan kosong tanpa melempar error ke UI riwayat.
    if (claimsRes.error.code === '42P01' || claimsRes.error.code === 'PGRST205') return out  // tabel klaim belum ada di database ini (42P01 undefined_table atau PGRST205): kembalikan kosong
    throw new ClaimRecoveryError(500, 'claims_lookup_failed', 'Gagal memeriksa status klaim pengiriman')  // galat lain: lempar 500
  }

  // `evidenceUnknown`: bila log atau antrean tidak terbaca, jangan menyatakan `locked_stuck` (aman: kirim mungkin sudah terjadi atau masih berjalan). `Boolean(x)` mengubah objek galat menjadi true/false.
  // Bukti tidak bisa dibaca (log atau antrean): jangan menyatakan `locked_stuck`, karena pengiriman mungkin sudah
  // terjadi atau masih berjalan. Status jatuh ke `in_progress` (tidak ada tombol pemulihan) sampai bukti terbaca.
  const evidenceUnknown = Boolean(logsRes.error) || Boolean(queueRes.error)  // benar bila log atau antrean tak terbaca

  // Empat himpunan id persetujuan menurut log: sudah terkirim (`success`), kirim belum terkonfirmasi (`unverified`), ditinggalkan (`abandoned`), ditutup (`closed`). `Set` untuk pengecekan keanggotaan cepat.
  const successIds = new Set<string>()  // id yang log-nya `success`
  const unverifiedIds = new Set<string>()  // id yang `submit_unverified` (kirim belum terkonfirmasi)
  const abandonedIds = new Set<string>()  // id yang ditinggalkan pengguna
  const closedIds = new Set<string>()  // id yang ditutup pengguna
  for (const row of Array.isArray(logsRes.data) ? logsRes.data : []) {  // baca tiap baris log
    const aid = row?.details?.approval_request_id  // id persetujuan di rincian log
    if (typeof aid !== 'string') continue  // lewati baris tanpa id teks
    if (row.status === 'success') successIds.add(aid)  // status success: terkirim
    else if (row.status === 'submit_unverified') unverifiedIds.add(aid)  // status submit_unverified: belum terkonfirmasi
    else if (row.status === 'incomplete') {  // status incomplete: lihat alasannya
      const reason = row.details?.reason  // alasan penyelesaian oleh pengguna
      if (reason === ABANDONED_REASON || reason === USER_NOT_SENT_REASON) abandonedIds.add(aid)  // klaim ditinggalkan atau pengguna menyatakan belum terkirim
      else if (reason === USER_CLOSED_REASON) closedIds.add(aid)  // pengguna menutup persetujuan
    }  // akhir pemeriksaan alasan
  }  // akhir pembacaan log
  // `submittedIds` dimulai dari `success`, lalu menambah `submit_unverified` hanya bila pengguna belum menyatakan "belum terkirim" atau "tutup".
  // Pernyataan pengguna ("Belum terkirim, ulangi" atau "Tutup") mengalahkan kirim yang belum terkonfirmasi, tetapi tidak
  // pernah mengalahkan log success: lamaran yang tercatat terkirim tidak bisa ditutup atau diganti.
  const submittedIds = new Set<string>(successIds)  // terkirim = success, ditambah unverified yang belum dibantah pengguna
  for (const aid of unverifiedIds) if (!abandonedIds.has(aid) && !closedIds.has(aid)) submittedIds.add(aid)  // tambahkan unverified hanya bila tidak ditinggalkan atau ditutup

  // Persetujuan yang masih punya tugas antrean aktif (untuk menilai worker masih berjalan).
  const activeQueueIds = new Set<string>()  // id yang masih punya tugas antrean aktif
  for (const row of Array.isArray(queueRes.data) ? queueRes.data : []) {  // baca tiap baris antrean
    const aid = row?.payload?.approval_request_id  // id persetujuan di payload tugas
    if (typeof aid === 'string') activeQueueIds.add(aid)  // catat id yang aktif
  }

  // `Map` id persetujuan ke baris klaim, untuk pencarian cepat saat menyusun hasil.
  const claimByApproval = new Map<string, any>()  // peta id ke baris klaim
  for (const c of Array.isArray(claimsRes.data) ? claimsRes.data : []) {  // baca tiap baris klaim
    if (typeof c?.approval_request_id === 'string') claimByApproval.set(c.approval_request_id, c)  // simpan per id persetujuan
  }

  // Untuk tiap id, tentukan status. Urutan prioritas: tanpa klaim, lalu terkirim, lalu ditinggalkan atau ditutup, lalu hitung macet atau berjalan.
  for (const id of ids) {  // tentukan status tiap id
    const claim = claimByApproval.get(id)  // baris klaim id ini
    if (!claim) {  // tanpa klaim:
      // Tanpa baris klaim, hanya penyelesaian oleh pengguna yang punya keadaan sendiri. Log success tetap dibaca layar
      // lewat daftar "terkirim", bukan lewat status klaim.
      // Operator ternary bersarang: log `success` tanpa baris klaim tidak membuat status (layar membacanya lewat daftar "terkirim"); selain itu `abandoned` atau `closed` bila ada, kalau tidak null.
      const resolved = successIds.has(id) ? null : abandonedIds.has(id) ? 'abandoned' : closedIds.has(id) ? 'closed' : null  // success tanpa klaim: tidak ada status; ditinggalkan atau ditutup bila ada; selain itu tidak ada
      out[id] = { approvalId: id, state: resolved ?? 'none', channel: null, claimedAt: null, queueJobId: null, runId: null }  // status 'none' (atau abandoned/closed), tanpa kanal dan tanpa id tugas
      continue  // lanjut ke id berikutnya
    }  // akhir cabang tanpa klaim
    // Kanal klaim: 'extension' hanya bila tercatat begitu; selain itu dianggap 'worker'.
    const channel = claim.channel === 'extension' ? 'extension' : 'worker'  // 'extension' bila tercatat begitu; selain itu 'worker'
    if (submittedIds.has(id)) {  // terkirim: status submitted
      out[id] = {  // catat status terkirim
        approvalId: id,  // id persetujuan
        state: 'submitted',  // status 'submitted'
        channel,  // kanal klaim
        claimedAt: claim.created_at ?? null,  // waktu klaim
        queueJobId: claim.queue_job_id ?? null,  // id tugas antrean
        runId: claim.run_id ?? null,  // id run
      }
      continue  // id berikutnya
    }  // akhir cabang terkirim

    if (abandonedIds.has(id) || closedIds.has(id)) {  // ditinggalkan atau ditutup pengguna
      out[id] = {  // catat status penyelesaian
        approvalId: id,  // id persetujuan
        state: abandonedIds.has(id) ? 'abandoned' : 'closed',  // 'abandoned' atau 'closed'
        channel,  // kanal klaim
        claimedAt: claim.created_at ?? null,  // waktu klaim
        queueJobId: claim.queue_job_id ?? null,  // id tugas antrean
        runId: claim.run_id ?? null,  // id run
      }
      continue  // id berikutnya
    }  // akhir cabang diselesaikan pengguna

    // Waktu klaim dalam ms (0 bila tidak ada). Ekstensi dianggap macet bila waktunya tak terbaca atau sudah lewat `EXTENSION_CLAIM_STALE_MS` (2 menit). Worker dianggap macet bila tidak ada tugas antrean aktif. Macet hanya bila `evidenceUnknown` salah.
    const claimedMs = claim.created_at ? new Date(claim.created_at).getTime() : 0  // waktu klaim dalam milidetik (0 bila tak ada)
    const staleExt = channel === 'extension' && (!Number.isFinite(claimedMs) || now.getTime() - claimedMs >= EXTENSION_CLAIM_STALE_MS)  // klaim ekstensi macet bila waktunya tak terbaca atau umurnya >= 2 menit
    const workerStillRunning = channel === 'worker' && activeQueueIds.has(id)  // klaim worker masih berjalan bila ada tugas antrean aktif
    const isStuck = !evidenceUnknown && (channel === 'worker' ? !workerStillRunning : staleExt)  // macet bila bukti terbaca dan: worker tanpa tugas aktif, atau ekstensi basi

    out[id] = {  // catat status akhir
      approvalId: id,  // id persetujuan
      state: isStuck ? 'locked_stuck' : 'in_progress',  // 'locked_stuck' (macet) atau 'in_progress' (berjalan)
      channel,  // kanal klaim
      claimedAt: claim.created_at ?? null,  // waktu klaim
      queueJobId: claim.queue_job_id ?? null,  // id tugas antrean
      runId: claim.run_id ?? null,  // id run
    }  // akhir pemeriksaan satu id
  }

  return out  // kembalikan peta status
}

/**
 * resolveLockedClaim: menjalankan salah satu pemulihan untuk klaim yang macet.
 *
 * Parameter: `db`, `userId`, `approvalId`, `resolution` ('mark_sent' atau 'create_fresh_approval'), `now`. Nilai kembali: `{ ok: true, resolution, newApprovalId }`. Melempar `ClaimRecoveryError` untuk semua kegagalan yang diketahui.
 * Langkah kerja:
 * 1. Validasi: id bukan UUID = 400 `invalid_approval_id`; resolution di luar dua pilihan = 400 `invalid_resolution`.
 * 2. Baca persetujuan milik pengguna (SQL: `SELECT ... FROM approval_requests WHERE id = ? AND user_id = ? LIMIT 1`). Galat = 500; tidak ada = 404.
 * 3. Hitung ulang status klaim lewat `getClaimStatuses`. Tidak ada = 503; bukan `locked_stuck` = 409 dengan kode menurut keadaan (`claim_in_progress`, `already_logged`, `already_resolved`, `claim_not_found`).
 * 4. `mark_sent`: tulis log `success` bertanda manual (`channel: manual_recovery`, `confirmed_by: user`); bila persetujuan punya lamaran, ubah `ai_applications` menjadi `submitted` dengan `submitted_at` sekarang dan jadwal tindak lanjut 4 hari lagi. Klaim lama tetap ada.
 * 5. `create_fresh_approval`: buat persetujuan baru berstatus `pending` (isi disalin; berlaku 24 jam) dengan id turunan; lalu tulis log `incomplete` berisi alasan `abandoned_locked_claim`. Klaim lama tidak pernah dihapus.
 * Efek samping: menulis `application_logs`, dan `ai_applications` atau `approval_requests`.
 * Kalau diubah: melonggarkan syarat `locked_stuck` memungkinkan lamaran ganda; menghapus klaim lama membuka jalan pengiriman kedua.
 */
export async function resolveLockedClaim(
  db: GuardDb,  // klien database
  userId: string,  // id pengguna pemilik
  approvalId: string,  // id persetujuan yang dipulihkan
  resolution: ClaimResolution,  // pilihan: 'mark_sent' atau 'create_fresh_approval'
  now: Date = new Date()  // waktu patokan
): Promise<{ ok: true; resolution: ClaimResolution; newApprovalId: string | null }> {  // hasil: sukses beserta id persetujuan baru (null untuk mark_sent)
  if (!UUID_RE.test(approvalId)) {  // id bukan UUID
    throw new ClaimRecoveryError(400, 'invalid_approval_id', 'ID persetujuan tidak valid')  // 400 id tidak valid
  }
  if (resolution !== 'mark_sent' && resolution !== 'create_fresh_approval') {  // pilihan di luar dua opsi sah
    throw new ClaimRecoveryError(400, 'invalid_resolution', 'Pilihan penyelesaian klaim tidak valid')  // 400 pilihan tidak valid
  }

  // Query persetujuan: `.eq('user_id', userId)` memastikan hanya milik pengguna; `.maybeSingle()` = paling banyak satu baris tanpa galat bila kosong (data null).
  const { data: approval, error: appErr } = await db
    .from('approval_requests')  // baca persetujuan: SELECT ... FROM approval_requests WHERE id = ? AND user_id = ? LIMIT 1
    .select('id, user_id, job_id, application_id, job_title, company, platform, cover_letter, answers, resume_url, status')  // kolom yang diperlukan untuk menyalin persetujuan
    .eq('id', approvalId)  // id persetujuan
    .eq('user_id', userId)  // hanya milik pengguna ini (pagar antar-pengguna)
    .maybeSingle()  // 0 atau 1 baris

  if (appErr) throw new ClaimRecoveryError(500, 'approval_lookup_failed', 'Gagal membaca persetujuan')  // galat database: 500
  if (!approval) throw new ClaimRecoveryError(404, 'approval_not_found', 'Persetujuan tidak ditemukan')  // tidak ditemukan atau bukan milik pengguna: 404

  // Status dihitung ulang di server (bukan dipercaya dari klien); hanya `locked_stuck` yang boleh dipulihkan.
  // Status klaim dihitung ulang di sini (bukan dipercaya dari klien): hanya `locked_stuck` yang boleh dipulihkan.
  const statuses = await getClaimStatuses(db, userId, [approvalId], now)  // hitung ulang status klaim di server
  const claim = statuses[approvalId]  // status persetujuan ini
  if (!claim) throw new ClaimRecoveryError(503, 'claim_unavailable', 'Tabel klaim persetujuan belum tersedia')  // tabel klaim tak tersedia: 503
  if (claim.state !== 'locked_stuck') {  // hanya klaim 'locked_stuck' yang boleh dipulihkan
    // Pesan 409 sesuai keadaan: `in_progress` (masih berjalan atau belum pasti), `submitted` (sudah ada catatan terkirim), `abandoned` atau `closed` (sudah diselesaikan), selain itu (`none`) klaim tidak ditemukan.
    switch (claim.state) {  // pilih pesan 409 sesuai status
      case 'in_progress':  // masih berjalan atau belum pasti
        throw new ClaimRecoveryError(409, 'claim_in_progress', 'Pengiriman untuk persetujuan ini masih berjalan atau statusnya belum bisa dipastikan. Coba lagi nanti.')  // 409 klaim masih berjalan
      case 'submitted':  // sudah ada catatan terkirim
        throw new ClaimRecoveryError(409, 'already_logged', 'Persetujuan ini sudah memiliki catatan pengiriman.')  // 409 sudah tercatat
      case 'abandoned':  // sudah ditinggalkan
      case 'closed':  // atau sudah ditutup
        throw new ClaimRecoveryError(409, 'already_resolved', 'Klaim ini sudah ditinggalkan atau ditutup, jadi tidak perlu dipulihkan lagi.')  // 409 sudah diselesaikan
      default:  // status lain (tidak ada klaim)
        throw new ClaimRecoveryError(409, 'claim_not_found', 'Persetujuan ini tidak sedang terkunci oleh klaim aktif')  // 409 klaim tidak ditemukan
    }  // akhir switch
  }  // akhir pemeriksaan status

  // Cabang pertama: pengguna menyatakan lamaran sudah terkirim. Log `success` ini dihitung terkirim oleh penjaga lamaran ganda. `manual: true` dan `confirmed_by` menandai bahwa ini pernyataan pengguna, bukan konfirmasi sistem.
  if (resolution === 'mark_sent') {  // cabang 'mark_sent': pengguna menyatakan sudah terkirim
    const { error: logErr } = await db.from('application_logs').insert({  // INSERT INTO application_logs (...) VALUES (...) status 'success'
      user_id: userId,  // pemilik log
      job_id: approval.job_id,  // id lowongan
      job_title: approval.job_title ?? null,  // judul lowongan
      company: approval.company ?? null,  // perusahaan
      action: 'apply',  // aksi apply
      platform: String(approval.platform ?? 'web'),  // platform (bawaan 'web')
      status: 'success',  // status success
      details: {  // rincian log
        approval_request_id: approvalId,  // id persetujuan
        channel: 'manual_recovery',  // kanal pemulihan manual
        recovered_from_claim: true,  // penanda dipulihkan dari klaim
        previous_channel: claim.channel,  // kanal klaim sebelumnya
        // Atas pernyataan pengguna sesudah memeriksa email atau portal, bukan konfirmasi sistem (data skripsi tetap jujur).
        manual: true,
        confirmed_by: CONFIRMED_BY_USER,  // konfirmasi dari pengguna
        confirmed_from: 'locked_claim',  // asal konfirmasi: klaim terkunci
      },  // akhir rincian
    })  // akhir insert log
    if (logErr) throw new ClaimRecoveryError(500, 'log_insert_failed', 'Gagal menyimpan catatan terkirim manual')  // gagal menulis log: 500

    // `now.getTime() + 4 * 86400 * 1000`: 4 hari dalam milidetik (86.400 detik per hari). Hasil update `ai_applications` pada baris ini tidak diperiksa galatnya; kegagalannya tidak menggagalkan pemulihan.
    if (approval.application_id) {  // bila ada lamaran AI terkait
      await db  // UPDATE ai_applications SET ...
        .from('ai_applications')  // tabel lamaran AI
        .update({  // ubah kolom berikut:
          status: 'submitted',  // status terkirim
          submitted_at: now.toISOString(),  // waktu kirim sekarang
          follow_up_scheduled: new Date(now.getTime() + 4 * 86400 * 1000).toISOString(),  // jadwal tindak lanjut 4 hari lagi (4 x 86400 detik x 1000)
        })  // akhir objek update
        .eq('id', approval.application_id)  // untuk lamaran ini
        .eq('user_id', userId)  // milik pengguna ini
    }
    return { ok: true, resolution, newApprovalId: null }  // sukses tanpa persetujuan baru
  }  // akhir cabang mark_sent

  // Cabang kedua. Urutan sengaja: buat persetujuan baru dulu, baru tulis log pelepasan. Bila log gagal, klaim lama tetap `locked_stuck` dan banner tetap tampil.
  // `create_fresh_approval`: KLAIM LAMA TIDAK PERNAH DIHAPUS. Dibuat dulu permintaan persetujuan baru berstatus `pending`
  // (id turunan dari id lama: permintaan paralel kedua bentrok di kunci utama dan dijawab 409), baru log abandonment
  // eksplisit ditulis. Bila log gagal, klaim tetap `locked_stuck` (banner tetap ada) dan klik ulang dijawab 409.
  // `freshApprovalId` menurunkan id baru secara deterministik dari id lama, sehingga permintaan paralel kedua bentrok di kunci utama.
  const newId = freshApprovalId(approvalId)  // id persetujuan baru turunan dari id lama
  const { data: insertedRows, error: insErr } = await db  // INSERT INTO approval_requests (...) VALUES (...) RETURNING id
    .from('approval_requests')  // tabel persetujuan
    .insert({  // sisipkan baris baru
      id: newId,  // id baru
      user_id: userId,  // pemilik
      job_id: approval.job_id,  // id lowongan
      application_id: approval.application_id ?? null,  // id lamaran AI (bila ada)
      job_title: approval.job_title,  // judul lowongan
      company: approval.company,  // perusahaan
      platform: approval.platform,  // platform
      cover_letter: approval.cover_letter ?? null,  // salin surat lamaran
      answers: Array.isArray(approval.answers) ? approval.answers : [],  // salin jawaban (larik)
      resume_url: approval.resume_url ?? null,  // salin URL CV
      status: 'pending',  // status awal 'pending'
      expires_at: new Date(now.getTime() + APPROVAL_TTL_MS).toISOString(),  // kedaluwarsa 24 jam dari sekarang
    })  // akhir objek insert
    .select('id')  // minta kembali id baris yang dibuat

  // Kode Postgres `23505` = pelanggaran kunci unik: persetujuan baru untuk klaim ini sudah dibuat oleh permintaan lain, dijawab 409.
  if (insErr) {  // gagal membuat persetujuan baru
    if (insErr.code === '23505') {  // kode 23505 = pelanggaran kunci unik (sudah dibuat permintaan lain)
      throw new ClaimRecoveryError(409, 'already_resolved', 'Persetujuan baru untuk klaim ini sudah dibuat.')  // 409 sudah diselesaikan
    }  // akhir cek duplikat
    throw new ClaimRecoveryError(500, 'fresh_approval_failed', 'Gagal membuat permintaan persetujuan baru')  // galat lain: 500
  }  // akhir penanganan galat
  // Hasil `.select('id')` berupa larik; ambil elemen pertama (atau nilainya langsung bila bukan larik).
  const created = Array.isArray(insertedRows) ? insertedRows[0] : insertedRows  // baris yang dibuat (elemen pertama bila larik)

  // Log eksplisit pelepasan klaim: status `incomplete`, alasan `abandoned_locked_claim`, menyimpan kanal, tugas antrean, run, dan id persetujuan pengganti. Log ini yang membuat klaim lama dihitung `abandoned` pada pembacaan berikutnya.
  const { error: abandonErr } = await db.from('application_logs').insert({
    user_id: userId,  // pemilik log
    job_id: approval.job_id,  // id lowongan
    job_title: approval.job_title ?? null,  // judul lowongan
    company: approval.company ?? null,  // perusahaan
    action: 'apply',  // aksi apply
    platform: String(approval.platform ?? 'web'),  // platform (bawaan 'web')
    status: 'incomplete',  // status 'incomplete' (belum selesai)
    details: {  // rincian log
      approval_request_id: approvalId,  // id persetujuan lama
      reason: ABANDONED_REASON,  // alasan: klaim terkunci ditinggalkan
      previous_channel: claim.channel,  // kanal klaim sebelumnya
      queue_job_id: claim.queueJobId ?? null,  // id tugas antrean lama
      run_id: claim.runId ?? null,  // id run lama
      fresh_approval_id: String(created?.id ?? newId),  // id persetujuan pengganti
    },  // akhir rincian
  })  // akhir insert log
  if (abandonErr) {  // gagal menulis log pelepasan
    throw new ClaimRecoveryError(500, 'log_insert_failed', 'Persetujuan baru dibuat, tetapi catatan pelepasan klaim gagal disimpan')  // 500 (persetujuan baru sudah dibuat tetapi log gagal)
  }  // akhir penanganan galat log

  return { ok: true, resolution, newApprovalId: String(created?.id ?? newId) }  // sukses: kembalikan id persetujuan baru
}
