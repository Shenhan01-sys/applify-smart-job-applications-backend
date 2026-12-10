/**
 * services/extension-lease.ts: "lease" (hak sewa) kepemilikan tugas antrean `extension_apply` oleh satu Ekstensi Browser.
 *
 * PERAN FILE
 * Saat ekstensi mengklaim tugas, server membuat `lease_id` (UUID acak) dan menyimpannya di `automation_queue.claimed_by`. Heartbeat, release, dan report-run mengirim `lease_id` itu kembali.
 * Bila tugas sudah direklaim ekstensi lain (heartbeat lama > 5 menit), nilai `claimed_by` berbeda dan pemilik lama tidak boleh lagi menyentuh barisnya (409 `lease_lost`). Tujuannya mencegah dua ekstensi (atau dua tab) mengerjakan dan melaporkan tugas yang sama.
 * Kolom `claimed_by` baru ada setelah migrasi; sebelumnya lease tetap dikirim tetapi tidak disimpan dan pemeriksaan dilewati. Permintaan tanpa `lease_id` (ekstensi versi lama) tetap diterima dan dicatat di log.
 *
 * POSISI DI ALUR APPLIFY
 * - Dipakai services/extension-queue.ts (klaim/heartbeat/release tugas) dan services/extension-runner.ts (`reportExtensionRun` memakai `parseLeaseId`, `settleExtensionQueueRow`, `warnMissingLease`), yang dipanggil api/routes/extension.ts (/jobs/claim, /jobs/:id/heartbeat, /jobs/:id/release, /report-run).
 * - Sengaja tidak mengimpor extension-runner.ts atau extension-queue.ts karena keduanya saling memanggil (cegah impor melingkar). Memakai `isUuid` dari services/uuid.ts dan tipe `GuardDb` dari services/queue-guard.ts.
 *
 * ANALOGI LARAVEL
 * Mirip lock pada job queue Laravel (`reserved_at` / `reserved_by` pada tabel `jobs`) dan optimistic locking: UPDATE hanya berhasil bila token kepemilikan masih sama.
 *
 * DAFTAR ISI
 * - EXTENSION_JOB_TYPE, newLeaseId: konstanta dan pembuat lease.
 * - LeaseInput, parseLeaseId: membaca lease dari permintaan.
 * - isMissingLeaseColumn, warnMissingLease: penanganan kolom belum ada dan ekstensi lama.
 * - LeaseRow, readQueueRow, leaseHolds: membaca baris dan memeriksa kepemilikan.
 * - SettleParams, SettleResult, settleExtensionQueueRow: memperbarui baris antrean sesudah laporan hasil.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Apa yang terjadi bila dua ekstensi mengerjakan tugas yang sama? Yang lease-nya sama dengan `claimed_by` boleh melapor; yang lain dijawab `lease_lost` dan barisnya tidak diubah.
 * 2. Kenapa syarat kepemilikan ditaruh di UPDATE juga, bukan hanya diperiksa sebelumnya? Di antara pembacaan dan penulisan, tugas bisa direklaim ekstensi lain; syarat di UPDATE membuat pembaruan atomik di database.
 * 3. Bagaimana kompatibilitas ekstensi lama? Tanpa `lease_id` pemeriksaan dilewati dan hanya dicatat di log (paling sering sekali per menit per rute).
 */
/**
 * Kepemilikan lease antrean `extension_apply`.
 *
 * Saat ekstensi mengklaim tugas, server membuat `lease_id` (UUID acak) dan menyimpannya di
 * `automation_queue.claimed_by`. Heartbeat, release, dan report-run mengirim `lease_id` itu kembali. Bila
 * tugas sudah direklaim ekstensi lain (heartbeat lama > 5 menit) nilai `claimed_by` berbeda, dan pemilik lama
 * tidak boleh lagi menyentuh barisnya (409 `lease_lost`).
 *
 * Kolom `claimed_by` baru ada setelah migrasi DRAFT_2026-11-24. Sebelum itu lease tetap dikirim ke ekstensi
 * tetapi tidak disimpan, dan pemeriksaan dilewati. Permintaan tanpa `lease_id` (ekstensi versi lama) tetap
 * diterima dan dicatat di log.
 *
 * Berkas ini sengaja tidak mengimpor extension-runner.ts / extension-queue.ts (mereka saling memanggil).
 */
// Modul bawaan Node `crypto`: dipakai `randomUUID()` untuk membuat id lease.
import crypto from 'crypto'
// Tipe klien database sempit (hanya tipe; hilang saat kompilasi).
import type { GuardDb } from './queue-guard.js'
// `isUuid(nilai)` dari uuid.ts: pemeriksa UUID (type guard).
import { isUuid } from './uuid.js'

// Nilai kolom `job_type` untuk tugas yang dikerjakan ekstensi.
export const EXTENSION_JOB_TYPE = 'extension_apply'

// newLeaseId: membuat lease baru = UUID acak (`crypto.randomUUID()`). Disimpan di `claimed_by` saat klaim; sulit ditebak sehingga tidak bisa dipalsukan ekstensi lain.
export function newLeaseId(): string {
  return crypto.randomUUID()  // UUID acak sebagai id lease
}

// LeaseInput: tiga kemungkinan isi `lease_id` pada permintaan: `absent` (tidak dikirim; ekstensi lama), `invalid` (ada tetapi bukan UUID), `present` (UUID sah, dibawa di `leaseId`). Union dengan penanda `kind`.
export type LeaseInput =
  | { kind: 'absent' }  // `lease_id` tidak dikirim (ekstensi lama)
  | { kind: 'invalid' }  // `lease_id` ada tetapi bukan UUID
  | { kind: 'present'; leaseId: string }  // `lease_id` UUID sah (huruf kecil)

// parseLeaseId: mengklasifikasi `lease_id`. Parameter: `raw` (apa saja). Langkah: undefined/null/'' = absent; bukan UUID = invalid; selain itu present dengan huruf kecil (`toLowerCase()`, agar perbandingan tidak peka huruf besar/kecil).
/** `lease_id` dari badan permintaan: tidak ada (ekstensi lama), rusak (bukan UUID), atau sah. */
export function parseLeaseId(raw: unknown): LeaseInput {
  if (raw === undefined || raw === null || raw === '') return { kind: 'absent' }  // tidak ada: absent
  if (!isUuid(raw)) return { kind: 'invalid' }  // bukan UUID: invalid
  return { kind: 'present', leaseId: raw.toLowerCase() }  // UUID sah: present, dinormalkan ke huruf kecil
}

// isMissingLeaseColumn: true bila galat berarti kolom `claimed_by`/`heartbeat_at` belum ada: kode `42703` (Postgres undefined_column) atau `PGRST204` (PostgREST), atau pesan memuat salah satu nama kolom itu (regex `claimed_by|heartbeat_at`, tidak peduli huruf besar/kecil).
/** Galat PostgREST/Postgres karena kolom antrean belum ada (migrasi belum dijalankan). */
export function isMissingLeaseColumn(err: { code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false  // tanpa galat: bukan kasus kolom hilang
  if (err.code === '42703' || err.code === 'PGRST204') return true  // kode Postgres 42703 atau PostgREST PGRST204: kolom tidak ada
  return /claimed_by|heartbeat_at/i.test(String(err.message ?? ''))  // atau pesan galat menyebut kolom lease
}

// Peta `rute -> waktu peringatan terakhir (ms)` di memori, untuk membatasi frekuensi log.
const warnedAt = new Map<string, number>()

// warnMissingLease: mencatat peringatan bahwa ekstensi versi lama mengirim permintaan tanpa lease_id, paling sering sekali per menit per rute (`now - last < 60_000` = lewati). Parameter: `route` (nama rute), `now` (disuntikkan untuk tes). Efek samping: `console.warn` dan memperbarui `warnedAt`.
/** Catat (paling sering sekali per menit per rute) permintaan ekstensi lama yang belum mengirim lease_id. */
export function warnMissingLease(route: string, now: number = Date.now()): void {
  const last = warnedAt.get(route) ?? 0  // waktu peringatan terakhir untuk rute ini
  if (now - last < 60_000) return  // kurang dari semenit: diam
  warnedAt.set(route, now)  // catat waktu peringatan
  console.warn(`[extension-lease] ${route}: permintaan tanpa lease_id (ekstensi versi lama), diterima tanpa pemeriksaan kepemilikan`)  // peringatan ke log server
}

// LeaseRow: bagian baris `automation_queue` yang dibaca: id, job_type, status, retry_count, max_retries, error_message, payload (JSON), claimed_by (pemilik lease). Semua opsional kecuali `id`.
export interface LeaseRow {
  id: string  // id baris antrean
  job_type?: string | null  // jenis tugas
  status?: string | null  // status tugas
  retry_count?: number | null  // jumlah percobaan ulang
  max_retries?: number | null  // batas percobaan ulang
  // STATUS BL-008: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/extension-queue.test.ts, tests/integration/approvals.test.ts) | E2E BELUM
  error_message?: string | null
  payload?: Record<string, any> | null  // payload JSON tugas
  claimed_by?: string | null  // pemilik lease (id lease)
}

// readQueueRow: membaca satu baris antrean milik pengguna.
//
// Parameter: `db`, `userId`, `queueJobId`, `columns` (kolom yang dipilih; bawaan id, job_type, status, retry_count, max_retries, payload). Nilai kembali: `{ row, hasLeaseColumn }`.
// Padanan SQL: `SELECT <columns>, claimed_by FROM automation_queue WHERE id = ? AND user_id = ? LIMIT 1`. Bila kolom `claimed_by` belum ada (galat), diulang tanpa kolom itu dan `hasLeaseColumn` = false.
// Galat database lain dilempar sebagai `Error` dengan `dbCode`. `Object.assign(new Error(...), { dbCode })` = membuat Error lalu menambah properti `dbCode`.
/**
 * Baca baris antrean milik pengguna beserta `claimed_by`. `hasLeaseColumn` false bila kolom belum ada
 * (barisnya tetap dikembalikan tanpa `claimed_by`).
 */
export async function readQueueRow(
  db: GuardDb,  // klien database
  userId: string,  // pemilik antrean
  queueJobId: string,  // id baris antrean
  columns = 'id, job_type, status, retry_count, max_retries, payload'  // kolom yang dibaca (bawaan)
): Promise<{ row: LeaseRow | null; hasLeaseColumn: boolean }> {  // hasil: baris (atau null) dan penanda kolom lease ada
  // Fungsi pembantu `run(cols)` membangun query dan menjalankannya; dipakai dua kali (dengan dan tanpa `claimed_by`).
  // Padanan SQL: `SELECT <kolom> FROM automation_queue WHERE id = ? AND user_id = ? LIMIT 1`.
  const run = (cols: string) => db.from('automation_queue').select(cols).eq('id', queueJobId).eq('user_id', userId).maybeSingle()
  let res = await run(`${columns}, claimed_by`)  // coba dengan kolom `claimed_by`
  let hasLeaseColumn = true  // anggap kolom lease ada
  if (res.error && isMissingLeaseColumn(res.error)) {  // kolom lease belum ada (migrasi belum jalan)
    hasLeaseColumn = false  // tandai tidak ada
    res = await run(columns)  // ulangi tanpa kolom lease
  }
  if (res.error) throw Object.assign(new Error(String(res.error.message ?? 'queue lookup failed')), { dbCode: res.error.code })  // galat lain dilempar bersama kode database
  return { row: (res.data as LeaseRow | null) ?? null, hasLeaseColumn }  // kembalikan baris dan penanda kolom
}

// leaseHolds: apakah lease dari klien sah. Aturan: tanpa kolom `claimed_by` = lolos (kompatibilitas); `absent` = lolos; `invalid` = TIDAK lolos; `present` = lolos hanya bila baris ada dan `claimed_by` (huruf kecil) sama dengan lease klien.
// Kalau diubah: bila `absent` dibuat tidak lolos, semua ekstensi versi lama langsung ditolak.
/** Pemilik lease sah? Tanpa kolom atau tanpa lease_id dari klien: lolos (kompatibilitas). */
export function leaseHolds(input: LeaseInput, row: LeaseRow | null, hasLeaseColumn: boolean): boolean {
  if (!hasLeaseColumn) return true  // tanpa kolom lease: lolos (kompatibilitas)
  if (input.kind === 'absent') return true  // klien lama tanpa lease_id: lolos
  if (input.kind === 'invalid') return false  // lease_id rusak: tolak
  return Boolean(row) && String(row?.claimed_by ?? '').toLowerCase() === input.leaseId  // lease sah bila sama dengan pemilik di baris
}

// SettleParams: masukan `settleExtensionQueueRow`: `approvalId`, `queueJobId` (null untuk ekstensi lama), `lease`, `fullPatch` (kolom yang diubah termasuk kolom lease seperti `heartbeat_at`; dicoba dulu), `basePatch` (tanpa kolom baru; dipakai bila kolom belum ada).
export interface SettleParams {
  approvalId: string  // id persetujuan
  queueJobId: string | null  // id tugas antrean (null untuk ekstensi lama)
  lease: LeaseInput  // lease dari klien
  /** Patch dengan kolom lease (heartbeat_at); dicoba dulu. */
  fullPatch: Record<string, any>
  /** Patch tanpa kolom baru; dipakai bila kolom belum ada. */
  basePatch: Record<string, any>
}

// SettleResult: `{ touched: true, queueJobId }` bila baris diperbarui, atau `{ touched: false, reason }` dengan alasan: not_found, lease_lost, approval_mismatch, not_active.
export type SettleResult =
  | { touched: true; queueJobId: string }  // baris diperbarui
  | { touched: false; reason: 'not_found' | 'lease_lost' | 'approval_mismatch' | 'not_active' }  // tidak diperbarui, dengan alasan

// settleExtensionQueueRow: memperbarui baris `extension_apply` sesudah laporan hasil (report-run).
//
// Parameter: `db`, `userId`, `p` (SettleParams). Nilai kembali: `SettleResult`. Hanya baris `pending`/`processing` yang `payload.approval_request_id`-nya sama dengan persetujuan yang dilaporkan, dan (bila lease dikirim dan kolomnya ada) yang `claimed_by`-nya sama dengan lease, yang disentuh.
// Langkah kerja:
// 1. Bila `queueJobId` ada: baca barisnya; harus bertipe `extension_apply` (not_found), berstatus pending/processing (not_active), dan milik persetujuan itu (approval_mismatch).
// 2. Bila tidak ada (ekstensi lama): cari baris aktif persetujuan ini. Padanan SQL: `SELECT id, status, payload, claimed_by FROM automation_queue WHERE user_id=? AND job_type='extension_apply' AND payload->>'approval_request_id'=? AND status IN ('pending','processing') LIMIT 1`.
// 3. `leaseHolds` harus benar, kalau tidak `lease_lost`.
// 4. UPDATE dengan syarat yang sama diulang (id, user, job_type, status aktif, approval) dan, bila lease dikirim, `claimed_by = lease` (syarat kepemilikan ikut di UPDATE).
// 5. Bila kolom lease belum ada, ulang dengan `basePatch` tanpa filter lease. Tidak ada baris ter-update = `lease_lost`.
// Efek samping: MENULIS tabel `automation_queue`. Kalau diubah: bila filter `claimed_by` di UPDATE dibuang, reklamasi di antara pembacaan dan penulisan bisa menimpa pemilik baru.
/**
 * Perbarui baris `extension_apply` sesudah laporan hasil (report-run). Hanya baris `pending`/`processing`
 * yang `payload.approval_request_id`-nya sama dengan persetujuan yang dilaporkan, dan (bila lease dikirim dan
 * kolomnya ada) yang `claimed_by`-nya sama dengan lease itu. Selain itu baris tidak disentuh.
 */
export async function settleExtensionQueueRow(db: GuardDb, userId: string, p: SettleParams): Promise<SettleResult> {
  let target: LeaseRow | null = null  // baris antrean target
  let hasLeaseColumn = true  // anggap kolom lease ada

  if (p.queueJobId) {  // ekstensi baru mengirim id tugas
    const read = await readQueueRow(db, userId, p.queueJobId)  // baca baris tugas
    hasLeaseColumn = read.hasLeaseColumn  // simpan penanda kolom
    target = read.row  // baris target
    if (!target || target.job_type !== EXTENSION_JOB_TYPE) return { touched: false, reason: 'not_found' }  // bukan tugas ekstensi: not_found
    if (target.status !== 'pending' && target.status !== 'processing') return { touched: false, reason: 'not_active' }  // tugas sudah tidak aktif: not_active
    if (target.payload?.approval_request_id !== p.approvalId) return { touched: false, reason: 'approval_mismatch' }  // milik persetujuan lain: approval_mismatch
  } else {  // ekstensi lama: cari baris aktif persetujuan
    // Ekstensi lama tanpa queueJobId: cari baris aktif persetujuan ini.
    const find = (cols: string) =>
      db  // query tabel antrean
        .from('automation_queue')  // tabel antrean
        .select(cols)  // kolom yang diminta
        .eq('user_id', userId)  // milik pengguna ini
        .eq('job_type', EXTENSION_JOB_TYPE)  // jenis tugas ekstensi
        // Operator `->>` PostgREST = ambil field JSON sebagai teks: padanan SQL `payload->>'approval_request_id' = ?` (kolom `payload` bertipe jsonb).
        .eq('payload->>approval_request_id', p.approvalId)  // untuk persetujuan ini (`payload->>approval_request_id`)
        .in('status', ['pending', 'processing'])  // hanya tugas aktif
        .limit(1)  // satu baris cukup
    let res = await find('id, status, payload, claimed_by')  // coba dengan kolom lease
    if (res.error && isMissingLeaseColumn(res.error)) {  // kolom lease belum ada
      hasLeaseColumn = false  // tandai
      res = await find('id, status, payload')  // ulangi tanpa kolom lease
    }
    if (res.error) throw Object.assign(new Error(String(res.error.message ?? 'queue lookup failed')), { dbCode: res.error.code })  // galat lain dilempar
    target = Array.isArray(res.data) ? (res.data[0] ?? null) : null  // ambil baris pertama
    if (!target) return { touched: false, reason: 'not_found' }  // tidak ada baris aktif: not_found
  }

  if (!leaseHolds(p.lease, target, hasLeaseColumn)) return { touched: false, reason: 'lease_lost' }  // bukan pemilik lease: lease_lost

  // Fungsi pembantu `update(patch, withLeaseFilter)`: membangun UPDATE bersyarat. `.select('id')` meminta baris yang diubah dikembalikan sehingga jumlahnya bisa dihitung. `target!.id` (tanda seru) = jaminan `target` tidak null pada titik ini.
  const update = (patch: Record<string, any>, withLeaseFilter: boolean) => {
    // Padanan SQL: `UPDATE automation_queue SET <patch> WHERE id = ? AND user_id = ? AND job_type = 'extension_apply'
    // AND status IN ('pending', 'processing') AND payload->>'approval_request_id' = ?`, ditambah `AND claimed_by = ?`
    // bila lease dibawa.
    let q = db
      .from('automation_queue')  // tabel antrean
      .update(patch)  // kolom yang diubah
      .eq('id', target!.id)  // baris target
      .eq('user_id', userId)  // milik pengguna ini
      .eq('job_type', EXTENSION_JOB_TYPE)  // tugas ekstensi
      .in('status', ['pending', 'processing'])  // hanya yang masih aktif
      .eq('payload->>approval_request_id', p.approvalId)  // untuk persetujuan ini
    // Syarat kepemilikan ikut di UPDATE supaya reklamasi di antara pembacaan dan penulisan tidak menimpa pemilik baru.
    if (withLeaseFilter && p.lease.kind === 'present') q = q.eq('claimed_by', p.lease.leaseId)
    return q.select('id')  // minta id baris yang diubah
  }

  let res = await update(p.fullPatch, hasLeaseColumn)  // coba patch lengkap (dengan kolom lease)
  if (res.error && isMissingLeaseColumn(res.error)) res = await update(p.basePatch, false)  // kolom lease belum ada: patch dasar tanpa filter lease
  if (res.error) throw Object.assign(new Error(String(res.error.message ?? 'queue update failed')), { dbCode: res.error.code })  // galat lain dilempar
  if (!Array.isArray(res.data) || res.data.length === 0) return { touched: false, reason: 'lease_lost' }  // tidak ada baris berubah: lease sudah pindah
  return { touched: true, queueJobId: String(target.id) }  // berhasil
}
