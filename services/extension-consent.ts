/**
 * services/extension-consent.ts: izin pengguna agar sebuah persetujuan lamaran dikerjakan oleh Ekstensi Browser (bukan worker).
 *
 * PERAN FILE
 * Lowongan di portal login atau ATS yang hanya bisa dibuka ekstensi tidak otomatis masuk antrean `extension_apply`. Pengguna memberi izin per lamaran (POST /api/approvals/:id/extension-consent) atau sekali untuk seterusnya
 * (`extension_auto_use = true` di `user_automation_settings`). Jalur yang sama dipakai bila worker sudah mencoba dan berhenti karena butuh login: lamaran belum terkirim, jadi pengguna boleh memindahkannya ke ekstensi.
 * File ini memeriksa syaratnya (`decideExtensionConsent`), memindahkan penanda kanal persetujuan ke 'extension', memasukkan tugas ke antrean, dan menyimpan pilihan "selalu pakai ekstensi".
 *
 * POSISI DI ALUR APPLIFY
 * - Dipanggil oleh api/routes/approval.ts (prefix /api/approvals, rute POST /:id/extension-consent): `grantExtensionConsent`, `readExtensionAutoUse`, `saveExtensionAutoUse`.
 * - Memanggil: services/apply-channel.ts (`resolveApplyChannel`: kanal lowongan), services/queue-guard.ts (`ApprovalChannelConflictError`, `clientErrorReply`, tipe `GuardDb`), services/rerun-guard.ts (`fetchRerunFacts`, `MAX_RUNS_PER_APPROVAL`),
 *   services/automation-settings.ts (`isMissingColumnError`), services/duplicate-application-guard.ts (`duplicateReplyForApproval`: tolak lamaran ganda). Antrean (`ExtensionConsentQueue`) disuntikkan rute.
 * - Kolom `extension_auto_use` baru ada sesudah migrasi; sebelum itu nilainya dianggap false dan penyimpanan dilewati tanpa galat.
 *
 * ANALOGI LARAVEL
 * Mirip Controller action `grantConsent` yang memakai Policy/Gate (`decideExtensionConsent`), lock ringan (`Cache::lock` = `inFlight`), lalu `dispatch(new ExtensionApplyJob(...))` ke queue, dengan rollback manual bila dispatch gagal.
 *
 * DAFTAR ISI
 * - SETTINGS_TABLE, AUTO_USE_COLUMN: konstanta.
 * - readExtensionAutoUse, saveExtensionAutoUse: baca/simpan "selalu pakai ekstensi".
 * - ExtensionConsentQueue, ExtensionConsentReply, Verdict: tipe.
 * - decideExtensionConsent(facts): aturan keputusan (aturan pertama yang gagal menang).
 * - setApprovalChannel, inFlight, grantExtensionConsent, runConsent: alur utama.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Bagaimana mencegah dua klik bersamaan memasukkan dua tugas? `inFlight` (Set di memori) mencegah dua permintaan serentak per `(user, persetujuan)` dalam satu proses; antar proses dijaga indeks unik database.
 * 2. Apa yang terjadi bila masuk antrean gagal? Penanda kanal dikembalikan ke nilai lama (rollback manual) agar persetujuan tidak terkunci di kanal yang tidak berjalan.
 * 3. Kenapa LinkedIn ditolak? LinkedIn hanya bisa dilamar manual (`manualOnly`); ekstensi tidak pernah mengerjakannya.
 */
/**
 * Izin memakai Ekstensi Browser untuk persetujuan yang jalurnya ekstensi.
 *
 * Lowongan di portal login atau ATS yang hanya bisa dibuka ekstensi tidak otomatis masuk antrean
 * `extension_apply`. Pengguna memberi izin per lamaran (POST /api/approvals/:id/extension-consent), atau sekali
 * untuk seterusnya (`extension_auto_use = true` di `user_automation_settings`). Jalur yang sama dipakai bila
 * worker sudah mencoba (`apply`) dan berhenti karena butuh login (`auth_required` / `external_redirect`):
 * lamaran belum terkirim, jadi pengguna boleh memindahkannya ke ekstensi.
 *
 * Kolom `extension_auto_use` baru ada setelah migrasi DRAFT_2026-11-24b. Sebelum itu nilainya dianggap false
 * dan penyimpanannya dilewati tanpa galat.
 */
// `resolveApplyChannel(db, jobId, opts)` dari apply-channel.ts: membaca lowongan dan menentukan kanal lamarannya (null bila lowongan tidak ada atau privat milik pengguna lain).
import { resolveApplyChannel } from './apply-channel.js'
// Dari queue-guard.ts: kelas galat konflik kanal, pemetaan galat ke jawaban klien (`clientErrorReply`), dan tipe klien database.
import { ApprovalChannelConflictError, clientErrorReply, type GuardDb } from './queue-guard.js'
// Dari rerun-guard.ts: `fetchRerunFacts` mengumpulkan fakta persetujuan (status, jumlah percobaan), `MAX_RUNS_PER_APPROVAL` batas percobaan, dan tipe `RerunFacts`.
import { fetchRerunFacts, MAX_RUNS_PER_APPROVAL, type RerunFacts } from './rerun-guard.js'
// Dari automation-settings.ts: mengenali galat "kolom belum ada".
import { isMissingColumnError } from './automation-settings.js'
// Dari duplicate-application-guard.ts: bila lowongan yang sama sudah dilamar, mengembalikan jawaban penolakan (409) sebagai objek.
import { duplicateReplyForApproval } from './duplicate-application-guard.js'

const SETTINGS_TABLE = 'user_automation_settings'  // tabel pengaturan otomasi pengguna
const AUTO_USE_COLUMN = 'extension_auto_use'  // kolom pilihan "selalu pakai ekstensi"

// readExtensionAutoUse: membaca apakah pengguna memilih "selalu pakai ekstensi". Padanan SQL: `SELECT extension_auto_use FROM user_automation_settings WHERE user_id = ? LIMIT 1`. Galat apa pun (termasuk kolom belum ada) = false. Tidak pernah melempar.
/** Pengguna sudah memilih "selalu pakai ekstensi". Galat apa pun, termasuk kolom belum ada, berarti false. */
export async function readExtensionAutoUse(db: GuardDb, userId: string): Promise<boolean> {
  try {  // galat apa pun berarti false
    const { data, error } = await db.from(SETTINGS_TABLE).select(AUTO_USE_COLUMN).eq('user_id', userId).maybeSingle()  // ambil satu baris pengaturan pengguna
    if (error) return false  // galat query (misalnya kolom belum ada): false
    return data?.[AUTO_USE_COLUMN] === true  // true hanya bila nilainya tepat true
  } catch {  // galat tak terduga
    return false  // dianggap false
  }
}

// saveExtensionAutoUse: menyimpan pilihan itu. Langkah: cek apakah baris pengaturan pengguna ada (`maybeSingle`; kode `PGRST116` diabaikan); bila ada UPDATE `extension_auto_use` dan `updated_at`, bila belum ada INSERT baris baru.
// Nilai kembali: true bila tersimpan; kolom belum ada atau galat lain = false (tidak pernah melempar) agar izin per lamaran tetap berjalan. `[AUTO_USE_COLUMN]: value` = nama properti dihitung dari konstanta.
/**
 * Simpan pilihan "selalu pakai ekstensi". Mengembalikan true bila tersimpan. Kolom belum ada (migrasi belum
 * dijalankan) atau galat lain: false, tidak pernah melempar, supaya izin per lamaran tetap berjalan.
 */
export async function saveExtensionAutoUse(db: GuardDb, userId: string, value: boolean): Promise<boolean> {
  try {  // tidak melempar galat; false bila gagal
    // Padanan SQL: `SELECT id FROM user_automation_settings WHERE user_id = ? LIMIT 1`.
    const { data: existing, error: lookupErr } = await db.from(SETTINGS_TABLE).select('id').eq('user_id', userId).maybeSingle()  // cek apakah baris pengaturan pengguna sudah ada
    if (lookupErr && lookupErr.code !== 'PGRST116') return false  // galat selain "tidak ada baris" (kode PGRST116): gagal
    // Padanan SQL: bila baris ada, `UPDATE user_automation_settings SET extension_auto_use = ?, updated_at = ? WHERE
    // user_id = ?`; bila belum, `INSERT INTO user_automation_settings (user_id, extension_auto_use) VALUES (?, ?)`.
    const res = existing  // baris ada: UPDATE; belum ada: INSERT
      ? await db.from(SETTINGS_TABLE).update({ [AUTO_USE_COLUMN]: value, updated_at: new Date().toISOString() }).eq('user_id', userId).select('id')  // UPDATE: simpan nilai dan waktu pembaruan
      : await db.from(SETTINGS_TABLE).insert({ user_id: userId, [AUTO_USE_COLUMN]: value }).select('id')  // INSERT: baris baru
    if (res.error) return false  // galat: false
    return true  // tersimpan
  } catch {  // galat tak terduga
    return false  // dianggap gagal
  }
}

// ExtensionConsentQueue: antarmuka antrean yang disuntikkan: `addApprovedExtensionApplyJob(userId, approvalId)` memasukkan tugas `extension_apply` dan mengembalikan `{ id }`.
export interface ExtensionConsentQueue {
  addApprovedExtensionApplyJob(userId: string, approvalId: string): Promise<{ id: string }>  // masukkan tugas `extension_apply` ke antrean; kembalikan id tugas
}

// ExtensionConsentReply: jawaban untuk rute: `status` HTTP dan `body` JSON.
export interface ExtensionConsentReply {
  status: number  // status HTTP
  body: Record<string, unknown>  // isi JSON jawaban
}

// Verdict: keputusan: `{ ok: true }` atau `{ ok: false, status, error, code }` (status 404/409/410/422/429).
type Verdict = { ok: true } | { ok: false; status: 404 | 409 | 410 | 422 | 429; error: string; code: string }

// decideExtensionConsent: memutuskan apakah izin boleh diberikan. Fungsi murni; aturan pertama yang gagal menang (urutan penting).
//
// Aturan berurutan: persetujuan tidak ada = 404 `approval_not_found`; status bukan 'approved' = 409 `not_approved`; kedaluwarsa atau tanggal tidak terbaca = 410 `approval_expired`; tanpa lowongan = 422 `no_job`;
// sudah ada lamaran terkirim = 409 `already_submitted`; ada tugas aktif = 409 `already_active`; sudah ditutup atau diganti persetujuan baru = 409 `already_resolved`; percobaan >= batas = 429 `too_many_runs`.
// Syaratnya persis syarat rerun ditambah kode galat yang dapat dibaca klien. Kalau diubah: mengubah urutan mengubah pesan galat yang dilihat pengguna bila beberapa syarat gagal sekaligus.
/** Aturan pertama yang gagal menang. Persis syarat rerun, ditambah kode galat yang bisa dibaca klien. */
export function decideExtensionConsent(facts: RerunFacts): Verdict {
  const { approval, now, usedCount, activeCount, totalCount } = facts  // fakta persetujuan dari database
  if (!approval) return { ok: false, status: 404, error: 'Persetujuan tidak ditemukan', code: 'approval_not_found' }  // persetujuan tidak ada: 404
  if (approval.status !== 'approved') {  // status bukan approved
    return { ok: false, status: 409, error: 'Persetujuan belum disetujui atau sudah diproses', code: 'not_approved' }  // 409: belum disetujui atau sudah diproses
  }
  const expires = approval.expires_at ? new Date(approval.expires_at).getTime() : NaN  // waktu kedaluwarsa (NaN bila tidak ada)
  if (!Number.isFinite(expires) || expires <= now.getTime()) {  // tanpa waktu sah atau sudah lewat
    return { ok: false, status: 410, error: 'Persetujuan sudah kedaluwarsa', code: 'approval_expired' }  // 410: kedaluwarsa
  }
  if (!approval.job_id) {  // tanpa lowongan
    return { ok: false, status: 422, error: 'Persetujuan tidak memiliki lowongan', code: 'no_job' }  // 422: tidak ada lowongan
  }
  if (usedCount > 0) {  // sudah ada lamaran terkirim
    return { ok: false, status: 409, error: 'Lamaran untuk persetujuan ini sudah terkirim', code: 'already_submitted' }  // 409: sudah terkirim
  }
  if (activeCount > 0) {  // ada percobaan yang sedang berjalan
    return { ok: false, status: 409, error: 'Persetujuan ini sedang dikerjakan', code: 'already_active' }  // 409: sedang dikerjakan
  }
  if ((facts.resolvedCount ?? 0) > 0) {  // persetujuan sudah ditutup atau diganti
    return { ok: false, status: 409, error: 'Persetujuan ini sudah ditutup atau diganti persetujuan baru', code: 'already_resolved' }  // 409: sudah ditutup
  }
  if (totalCount >= MAX_RUNS_PER_APPROVAL) {  // jumlah percobaan mencapai batas
    return { ok: false, status: 429, error: 'Terlalu banyak percobaan untuk persetujuan ini', code: 'too_many_runs' }  // 429: terlalu banyak percobaan
  }
  return { ok: true }  // semua aturan lolos: izin boleh diberikan
}

// setApprovalChannel: mengubah kolom `apply_channel` persetujuan. Padanan SQL: `UPDATE approval_requests SET apply_channel = ? WHERE id = ? AND user_id = ? AND status = 'approved' RETURNING id`.
// Kolom belum ada (galat dikenali `isMissingColumnError`) diabaikan; galat lain dilempar. Syarat `status = 'approved'` mencegah mengubah persetujuan yang sudah diproses.
/** Pindahkan penanda kanal persetujuan; kolom belum ada = tidak ada yang dipindah (sebelum migrasi). */
async function setApprovalChannel(db: GuardDb, userId: string, approvalId: string, channel: 'worker' | 'extension'): Promise<void> {
  const res = await db  // ubah baris persetujuan
    .from('approval_requests')  // tabel persetujuan
    .update({ apply_channel: channel })  // kolom kanal diganti
    .eq('id', approvalId)  // persetujuan ini
    .eq('user_id', userId)  // milik pengguna ini
    .eq('status', 'approved')  // hanya yang masih approved
    .select('id')  // minta baris yang berubah
  if (res?.error && !isMissingColumnError(res.error, 'apply_channel')) {  // galat selain "kolom belum ada": dilempar
    throw new Error(`apply_channel update failed: ${res.error.message}`)  // lempar galat dengan pesan dari database
  }
}

// inFlight: penjaga dalam proses berupa `Set` kunci `userId:approvalId`; dua permintaan bersamaan untuk persetujuan yang sama tidak boleh sama-sama lolos pemeriksaan sebelum salah satunya masuk antrean. Antar proses dijaga indeks unik dari migrasi; sebelum migrasi, pemeriksaan di enqueue menutup sisanya.
/**
 * Penjaga dalam proses: dua permintaan bersamaan untuk persetujuan yang sama tidak boleh sama-sama lolos
 * pemeriksaan sebelum salah satunya sempat masuk antrean. (Antar proses, indeks unik dari migrasi DRAFT yang
 * menjaga; sebelum migrasi, pemeriksaan di enqueue menutup sisanya.)
 */
const inFlight = new Set<string>()

// grantExtensionConsent: alur POST /api/approvals/:id/extension-consent.
//
// Parameter: `db`, `queue`, `userId`, `approvalId`, `opts` ({ always?, now? }). Nilai kembali: `ExtensionConsentReply` (status dan badan HTTP). Langkah: kunci `inFlight` (sudah terkunci = 409 `already_active`); jalankan `runConsent` di dalam `try/finally` agar kunci selalu dilepas.
/**
 * Alur POST /api/approvals/:id/extension-consent: fakta, keputusan, enqueue `extension_apply`, lalu (bila
 * `always`) simpan `extension_auto_use`. Mengembalikan status dan badan jawaban HTTP.
 */
export async function grantExtensionConsent(
  db: GuardDb,  // klien database
  queue: ExtensionConsentQueue,  // antrean tugas
  userId: string,  // id pengguna
  approvalId: string,  // id persetujuan
  opts: { always?: boolean; now?: Date } = {}  // opsi: always (selalu pakai ekstensi) dan jam
): Promise<ExtensionConsentReply> {  // hasil: status HTTP dan badan JSON
  const now = opts.now ?? new Date()  // waktu sekarang
  // Kunci penjaga: gabungan id pengguna dan id persetujuan.
  const lockKey = `${userId}:${approvalId}`
  if (inFlight.has(lockKey)) {  // permintaan yang sama sedang berjalan
    return { status: 409, body: { error: 'Persetujuan ini sedang dikerjakan', code: 'already_active' } }  // 409: tolak permintaan ganda bersamaan
  }
  inFlight.add(lockKey)  // pasang kunci penjaga
  try {  // jalankan alur izin
    return await runConsent(db, queue, userId, approvalId, opts.always === true, now)  // alur izin sebenarnya
  } finally {  // selalu lepas kunci, sukses atau galat
    inFlight.delete(lockKey)  // lepas kunci
  }
}

// runConsent: isi alur izin.
//
// Langkah kerja:
// 1. Kumpulkan fakta (`fetchRerunFacts`) lalu putuskan (`decideExtensionConsent`); gagal = jawaban galat (`'error' in verdict` memeriksa bentuk union).
// 2. Tolak lamaran ganda (`duplicateReplyForApproval`), sama seperti `approve` dan `authorize-submit`, sebelum kanal dipindah.
// 3. Klasifikasikan kanal lowongan (`resolveApplyChannel`): tidak ditemukan = 422 `job_not_found`; hanya manual (LinkedIn) = 409 `manual_only`; kanal email atau host yang tidak didukung ekstensi = 409 `not_extension_channel` (gate J5-02, agar tidak membuang kuota percobaan).
// 4. Bila kanal persetujuan sebelumnya bukan 'extension', pindahkan dulu (karena enqueue menolak persetujuan berkanal lain) dan catat bahwa kanal dipindah.
// 5. Masukkan tugas ke antrean (`queue.addApprovedExtensionApplyJob`) lalu, bila `always`, simpan `extension_auto_use`. Jawaban 200 `{ queued: true, queue_job_id }`.
// 6. `catch`: bila gagal masuk antrean dan kanal sempat dipindah, kembalikan kanal lama (terbaik-upaya); konflik kanal = 409; galat klien dipetakan `clientErrorReply`; lainnya dicatat dan dijawab 500 `consent_failed`.
// Efek samping: MENULIS `approval_requests.apply_channel`, menambah baris antrean, menulis pengaturan. Kalau diubah: bila rollback kanal dihapus, kegagalan antrean meninggalkan persetujuan di kanal ekstensi tanpa tugas.
async function runConsent(
  db: GuardDb,  // klien database
  queue: ExtensionConsentQueue,  // antrean
  userId: string,  // pengguna
  approvalId: string,  // persetujuan
  always: boolean,  // true bila pengguna memilih "selalu pakai ekstensi"
  now: Date  // jam
): Promise<ExtensionConsentReply> {  // hasil jawaban rute
  let previousChannel: string | null = null  // kanal lama (untuk dikembalikan bila gagal)
  let channelMoved = false  // penanda kanal sudah dipindah
  try {  // dari sini kanal bisa berubah; galat harus mengembalikannya
    const facts = await fetchRerunFacts(db, userId, approvalId, now)  // kumpulkan fakta persetujuan
    const verdict = decideExtensionConsent(facts)  // putuskan dengan aturan murni
    if ('error' in verdict) return { status: verdict.status, body: { error: verdict.error, code: verdict.code } }  // aturan gagal: jawab dengan status dan kode galat

    // Lamaran ganda: sama dengan `approve` dan `authorize-submit`. Ditolak sebelum kanal dipindah dan sebelum antre.
    const duplicate = await duplicateReplyForApproval(db, userId, facts.approval ?? {})
    if (duplicate) return { status: duplicate.status, body: duplicate.body }  // duplikat: jawab 409

    // LinkedIn tidak pernah dikerjakan ekstensi (manual saja). Lowongan yang hilang atau privat milik pengguna lain ditolak.
    const classified = await resolveApplyChannel(db, String(facts.approval?.job_id), { userId })
    if (!classified) return { status: 422, body: { error: 'Lowongan tidak ditemukan', code: 'job_not_found' } }  // lowongan tidak ditemukan: 422
    if (classified.manualOnly) {  // hanya manual (LinkedIn dan sejenisnya)
      return { status: 409, body: { error: 'Lowongan ini hanya bisa dilamar manual', code: 'manual_only' } }  // 409: manual saja
    }
    // Gate J5-02: tolak kanal email_direct dan host di luar EXTENSION_HOST_DOMAINS agar tidak membuang kuota percobaan.
    if (classified.channel === 'email_direct' || !classified.extensionSupported) {
      return {  // jawab 409
        status: 409,  // status HTTP
        body: {  // badan jawaban
          error: 'Situs lowongan ini tidak didukung Ekstensi Browser Applify; gunakan panel Email atau lamar manual.',  // pesan untuk pengguna
          code: 'not_extension_channel',  // kode galat mesin
        },  // akhir badan jawaban
      }
    }

    // Persetujuan yang dulu berjalan di worker (mis. berhenti karena butuh login) pindah kanal sebelum antre,
    // karena enqueue menolak persetujuan yang kanalnya bukan 'extension'.
    previousChannel = facts.approval?.apply_channel ?? null
    if (previousChannel !== 'extension') {  // kanal belum ekstensi: pindahkan
      await setApprovalChannel(db, userId, approvalId, 'extension')  // ubah kanal persetujuan ke ekstensi
      channelMoved = true  // tandai sudah dipindah
    }

    const queued = await queue.addApprovedExtensionApplyJob(userId, approvalId)  // masukkan tugas ke antrean
    const body: Record<string, unknown> = { queued: true, queue_job_id: queued.id }  // badan jawaban sukses: id tugas
    if (always) body.extension_auto_use = await saveExtensionAutoUse(db, userId, true)  // bila pengguna memilih "selalu", simpan pilihannya
    return { status: 200, body }  // 200: berhasil masuk antrean
  } catch (err: any) {  // gagal di langkah mana pun
    // Gagal masuk antrean: kembalikan penanda kanal supaya persetujuan tidak terkunci di kanal yang tak berjalan.
    if (channelMoved && previousChannel) {
      try {  // coba kembalikan kanal lama
        await setApprovalChannel(db, userId, approvalId, previousChannel as 'worker' | 'extension')  // pulihkan kanal
      } catch {  // pemulihan gagal: abaikan
        // Pemulihan terbaik-upaya; galat aslinya yang dijawab.
      }
    }
    if (err instanceof ApprovalChannelConflictError) {  // konflik kanal dari antrean
      return { status: 409, body: { error: 'Persetujuan ini sudah aktif di antrean atau sudah dipakai', code: err.code } }  // 409: sudah aktif atau sudah dipakai
    }
    const client = clientErrorReply(err)  // galat yang punya jawaban klien
    if (client) return { status: client.statusCode, body: client.body }  // jawab sesuai galat klien
    console.error('[extension-consent] gagal memasukkan antrean:', String(err?.message ?? err))  // catat galat tak terduga di log server
    return { status: 500, body: { error: 'Gagal memasukkan lamaran ke antrean ekstensi', code: 'consent_failed' } }  // 500: gagal memasukkan ke antrean
  }
}
