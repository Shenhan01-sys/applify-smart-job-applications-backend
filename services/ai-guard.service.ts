/**
 * services/ai-guard.service.ts: penjaga akses AI: batas laju per pengguna dan kuota draf AI bulanan, diperiksa SEBELUM model AI dipanggil.
 *
 * PERAN FILE
 * Setiap permintaan yang memicu AI (surat lamaran, jawaban formulir, CV, tulis ulang, impor PDF LinkedIn, ekstraksi poster) memakan biaya. Penjaga ini menolak banjir permintaan (429 `rate_limited`), menolak pengguna yang kuota drafnya bulan ini habis (429 `quota_exhausted`), dan menolak bila pemeriksaannya sendiri gagal (503, gagal tertutup, tidak diloloskan).
 * Batas laju disimpan di tabel `application_logs` (bukan di memori), karena backend berjalan dalam mode cluster PM2 sehingga memori tiap proses berbeda. Pemeriksaan "hitung lalu catat" dibuat atomik lewat RPC database `consume_ai_rate_slot`;
 * bila RPC itu belum ada di sebuah database, penjaga kembali ke jalur lama (baca hitungan lalu insert) di bawah mutex dalam proses. Kuota bulanan dibaca lewat RPC `get_quota_status`, dan "reservasi dalam proses" mencegah permintaan paralel melewati kuota.
 *
 * POSISI DI ALUR APPLIFY
 * - api/routes/ai.ts: `check` (dengan `reserve` untuk POST /api/ai/cover-letter) sebelum pipeline AI, dan `recordDraft` sesudah surat berhasil dibuat.
 * - api/routes/approval.ts: `checkActionRateLimit` pada POST /api/approvals (action `ai_approval_prepare`) dan POST /api/approvals/:id/regenerate (action `ai_regenerate`).
 * - api/routes/profile-import.ts: `checkImportRate` pada POST /api/profile/import/linkedin-pdf.
 * - api/routes/jobs.ts dan services/off-portal-ai.service.ts: `checkActionRateLimit` untuk unggahan poster lowongan (POST /api/jobs/off-portal/parse). api/routes/extension.ts membuat pengklasifikasi submit dengan penjaga ini.
 * - Memanggil services/quota-status.ts (`parseQuotaStatus`) dan services/keyed-mutex.ts (`KeyedMutex`).
 *
 * ANALOGI LARAVEL
 * Gabungan `RateLimiter::attempt()` (batas per menit dan per jam per pengguna, disimpan di database seperti throttle berbasis tabel) dan Policy/Gate yang memeriksa kuota langganan, ditambah `lockForUpdate()` yang diganti RPC atomik di database.
 *
 * DAFTAR ISI
 * - AI_REQUEST_ACTION, AI_DRAFT_ACTION, PROFILE_IMPORT_ACTION, DEFAULT_AI_LIMITS, DEFAULT_IMPORT_LIMITS, RATE_SLOT_RPC: konstanta.
 * - AiLimits, AiCheckOptions, AiCheckResult, AiGuardDb, RateSlot, NOOP_RELEASE: tipe dan pembantu.
 * - isRpcMissing, logMissingRpcOnce, resetRateSlotRpcWarningForTests, rateLimitedError: pembantu RPC dan galat.
 * - AiAccessCode, AiAccessError: galat penolakan (429 atau 503).
 * - positiveInt, aiLimitsFromEnv, importLimitsFromEnv, sharedLocks: konfigurasi dan mutex bersama.
 * - AiGuardService: db, inFlightDrafts, reserveDraft, check, checkLocked, checkImportRate, checkActionRateLimit, checkActionLocked, recordDraft, consumeRateSlot, legacyWait, retryAfterSec.
 * - aiGuardService: instans bersama.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa batas laju tidak disimpan di memori? Backend berjalan multi-proses (PM2 cluster); memori tiap proses terpisah sehingga batas bisa dilampaui. Database satu untuk semua.
 * 2. Kenapa ada RPC atomik? Membaca hitungan lalu menulis catatan adalah dua langkah. Lima permintaan paralel bisa sama-sama membaca hitungan lama dan lolos semuanya. RPC memeriksa dan mencatat dalam satu langkah di bawah kunci advisory per (pengguna, action).
 * 3. Kenapa gagal tertutup? Bila pemeriksaan gagal (galat RPC atau tidak terbaca), permintaan ditolak 503 daripada diloloskan: lebih baik menolak sementara daripada membuka pintu biaya AI tanpa batas.
 * 4. Apa fungsi reservasi `reserve` dan `release`? Kuota bulanan baru berkurang setelah `recordDraft` (surat selesai). Selama surat dibuat, permintaan lain tidak akan melihat pengurangannya; reservasi dalam proses menahan satu kuota sampai `release()` dipanggil di finally.
 */
// Dari quota-status.ts: `parseQuotaStatus` (membaca jawaban RPC `get_quota_status` menjadi ringkasan kuota) dan tipe `QuotaSummary` (jumlah kuota, terpakai, sisa, apakah masih boleh).
import { parseQuotaStatus, type QuotaSummary } from './quota-status.js'
// Dari keyed-mutex.ts: `KeyedMutex` (antrean "satu per satu" per kunci teks untuk pekerjaan async) dan tipe `KeyedLock` (bentuk minimal: hanya `run`).
import { KeyedMutex, type KeyedLock } from './keyed-mutex.js'

/**
 * Penjaga rute /api/ai/*: batas laju per pengguna dan kuota draf AI bulanan, diperiksa SEBELUM pipeline AI
 * dipanggil. Sebelumnya rute ini hanya memeriksa login, sehingga pengguna yang kuotanya habis di Edge Function
 * masih bisa menghasilkan surat lamaran dan CV lewat backend.
 *
 * Urutan: (1) batas laju, murah dan menolak banjir permintaan lebih dulu; (2) kuota bulanan lewat RPC
 * get_quota_status, RPC dan pembaca hasil (parseQuotaStatus) yang sama dengan Edge Function generate-application;
 * (3) permintaan yang lolos dicatat. Galat membaca batas laju atau kuota ditolak (503), bukan diloloskan.
 *
 * Batas laju disimpan di application_logs (action 'ai_request'), bukan di memori proses, karena PM2 menjalankan
 * backend dalam mode cluster (ecosystem.config.cjs) dan memori tiap proses berbeda. Bawaan 10 permintaan per
 * menit dan 60 per jam per pengguna; ubah lewat AI_RATE_LIMIT_PER_MINUTE dan AI_RATE_LIMIT_PER_HOUR.
 *
 * Balapan periksa-lalu-catat: membaca hitungan dan menulis baris catatan adalah dua panggilan database terpisah.
 * Tanpa pengaman, N permintaan paralel dari satu pengguna sama-sama membaca hitungan lama, lalu semuanya lolos
 * sebelum satu pun baris tertulis, sehingga batas bisa dilampaui jauh. Ada dua lapis pengaman:
 * (1) jalur utama: RPC `consume_ai_rate_slot` (database/migrations/DRAFT_2026-11-26_ai_rate_limit_atomic.sql, sudah
 *     diterapkan di production). Satu panggilan memeriksa kedua jendela dan menulis baris catatan di bawah kunci
 *     advisory per (pengguna, action), jadi atomik lintas proses (PM2 mode cluster, lebih dari satu replika).
 *     Jawabannya `{allowed: true}` atau `{allowed: false, retry_after_sec}`.
 * (2) mutex per (pengguna, action) di dalam proses ini (services/keyed-mutex.ts), tetap dipasang sebagai lapis
 *     tambahan. Mutex ini hanya terlihat oleh SATU proses.
 * Bila fungsi RPC belum ada di database (PGRST202 / 42883), penjaga kembali ke jalur lama: baca hitungan lalu
 * insert, di bawah mutex (hanya aman untuk satu proses), dan mencatat satu peringatan per proses tanpa data
 * pengguna. Galat RPC lain, atau jawaban yang bukan bentuk di atas, ditolak 503 rate_limit_check_failed (gagal
 * tertutup, sama dengan galat membaca di jalur lama); permintaan tidak diloloskan.
 * Catatan urutan: di jalur RPC permintaan sudah tercatat sebelum kuota bulanan diperiksa (RPC memeriksa dan
 * mencatat dalam satu langkah), jadi permintaan yang lalu ditolak karena kuota bulanan tetap memakai satu slot
 * batas laju. Di jalur lama permintaan seperti itu tidak dicatat.
 * Kuota bulanan lewat get_quota_status dibaca di sini tetapi baru berkurang saat recordDraft (setelah pipeline
 * selesai), jadi jendela balapan kuota bulanan lebih lebar dan tidak ditutup oleh mutex di atas. Jendela itu
 * ditutup oleh reservasi dalam-proses (lihat `reserve` di check dan `inFlight`): permintaan yang akan memakai
 * kuota (cover-letter) menaikkan hitungan "sedang berjalan" per pengguna begitu lolos periksa, dan pemeriksaan
 * berikutnya memakai sisa = sisa RPC dikurangi hitungan itu. Pemanggil wajib memanggil `release()` di finally,
 * SESUDAH recordDraft (sebelum itu draf yang sedang berjalan belum terlihat di get_quota_status).
 * Asumsi satu instans: hitungan hanya ada di memori SATU proses Node, jadi dua proses (PM2 cluster, replika) tidak
 * saling melihat reservasi. Lonjakan paralel lintas proses tetap dibatasi oleh RPC consume_ai_rate_slot (batas
 * laju per menit atomik di database), tetapi kuota bulanan lintas proses baru berkurang saat recordDraft.
 *
 * Konsumsi kuota: Edge Function menghitung kuota dari baris ai_applications bulan berjalan. Rute backend tidak
 * membuat baris itu, jadi satu surat lamaran yang berhasil dibuat lewat /api/ai/cover-letter dicatat sebagai
 * application_logs action 'ai_draft' (recordDraft). Migrasi database/migrations/2026-11-18_ai_draft_quota_backend.sql
 * membuat get_quota_status dan consume_monthly_apply ikut menghitung baris itu. Tanpa migrasi, yang berlaku
 * adalah pemeriksaan sisa kuota dan batas laju.
 */

// Nama `action` di tabel `application_logs`: 'ai_request' untuk permintaan AI yang lolos, 'ai_draft' untuk draf yang berhasil dibuat (menghitung kuota bulanan). `DEFAULT_AI_LIMITS`: bawaan 10 per menit dan 60 per jam per pengguna. `as const` membuat nilainya hanya-baca dengan tipe literal.
export const AI_REQUEST_ACTION = 'ai_request'
export const AI_DRAFT_ACTION = 'ai_draft'  // nama action pada log untuk draf yang berhasil dibuat
export const DEFAULT_AI_LIMITS = { perMinute: 10, perHour: 60 } as const  // batas bawaan AI: 10 per menit dan 60 per jam; `as const` membuat nilainya hanya-baca

/**
 * Impor profil dari PDF LinkedIn (/api/profile/import/linkedin-pdf). Memanggil model AI, tetapi BUKAN draf lamaran:
 * tidak memeriksa kuota draf bulanan dan tidak mencatat 'ai_draft'. Hanya batas laju sendiri (action terpisah,
 * jadi tidak berbagi hitungan dengan 'ai_request'): bawaan 3 per menit dan 10 per jam per pengguna; ubah lewat
 * PROFILE_IMPORT_RATE_LIMIT_PER_MINUTE dan PROFILE_IMPORT_RATE_LIMIT_PER_HOUR.
 */
export const PROFILE_IMPORT_ACTION = 'profile_import'
// Bawaan batas impor PDF: 3 per menit dan 10 per jam per pengguna.
export const DEFAULT_IMPORT_LIMITS = { perMinute: 3, perHour: 10 } as const

// AiLimits: dua batas jendela waktu: `perMinute` (jendela 1 menit) dan `perHour` (jendela 1 jam).
export interface AiLimits {
  perMinute: number  // batas untuk jendela 1 menit
  perHour: number  // batas untuk jendela 1 jam
}

/** Opsi `check`. `reserve`: permintaan ini akan menghasilkan satu draf, jadi tahan satu kuota sampai `release()`. */
export interface AiCheckOptions {
  reserve?: boolean  // true bila permintaan akan menghasilkan satu draf (tahan satu kuota)
}

export interface AiCheckResult {  // hasil pemeriksaan yang lolos
  quota: QuotaSummary  // ringkasan kuota bulanan dari database
  /** Lepas reservasi (aman dipanggil berulang; tidak berbuat apa-apa bila `reserve` tidak diminta). Panggil di finally. */
  release: () => void
}

// NOOP_RELEASE: fungsi pelepas yang tidak berbuat apa-apa, dipakai bila permintaan tidak meminta reservasi (`reserve` bukan true).
const NOOP_RELEASE = (): void => {}

// AiGuardDb: antarmuka klien database yang dipakai di sini: `from(tabel)` untuk query dan `rpc(nama, argumen)` untuk fungsi database. Tes memberi tiruan; produksi memakai klien Supabase.
/** Minimal shape of the Supabase client used here (a fake is passed in tests). */
export interface AiGuardDb {
  from(table: string): any  // query tabel biasa (SELECT atau INSERT)
  rpc(fn: string, args: Record<string, unknown>): PromiseLike<{ data: any; error: { message: string; code?: string } | null }>  // panggil fungsi database (RPC); jawabannya berisi data atau galat
}

// RATE_SLOT_RPC: nama fungsi database `consume_ai_rate_slot(p_user_id, p_action, p_per_minute, p_per_hour, p_route)`. Satu panggilan memeriksa kedua jendela dan menulis baris catatan; jawaban `{ allowed: true }` atau `{ allowed: false, retry_after_sec }`.
/** RPC atomik batas laju (database/migrations/DRAFT_2026-11-26_ai_rate_limit_atomic.sql), hanya untuk service_role. */
export const RATE_SLOT_RPC = 'consume_ai_rate_slot'

// Dua pesan 503 bila batas laju tidak bisa diperiksa: versi untuk rute AI dan versi umum.
const RATE_CHECK_FAILED_AI = 'Batas permintaan AI tidak dapat diperiksa sekarang. Coba lagi nanti.'
const RATE_CHECK_FAILED = 'Batas permintaan tidak dapat diperiksa sekarang. Coba lagi nanti.'  // pesan 503 versi umum (bukan khusus rute AI)

// RateSlot: hasil pemakaian satu slot: 'allowed' (lolos), 'denied' (ditolak, dengan detik tunggu `wait`), atau 'missing' (fungsi RPC belum ada: pemanggil memakai jalur lama).
type RateSlot = { status: 'allowed' } | { status: 'denied'; wait: number } | { status: 'missing' }

// isRpcMissing: mengenali galat "fungsi tidak ada": kode PostgREST `PGRST202`, kode Postgres `42883`, atau pesan yang memuat "could not find the function" atau "function ... does not exist" (regex `i` tidak peduli huruf besar/kecil; `.*` = karakter apa saja di tengah).
/** Galat "fungsi tidak ada": kode PostgREST PGRST202 atau Postgres 42883, atau teks pesannya. */
function isRpcMissing(err: { message?: string; code?: string }): boolean {
  if (err.code === 'PGRST202' || err.code === '42883') return true  // kode PostgREST PGRST202 atau Postgres 42883 berarti fungsi tidak ada
  return /could not find the function|function .* does not exist/i.test(err.message ?? '')  // atau pesan galat yang menyebut fungsi tidak ada
}

// Penanda per proses: peringatan "RPC belum ada" hanya dicatat sekali (`logMissingRpcOnce`), supaya log tidak penuh. Pesannya tidak memuat data pengguna.
let missingRpcLogged = false
function logMissingRpcOnce(): void {  // catat peringatan hanya sekali per proses
  if (missingRpcLogged) return  // sudah pernah dicatat: keluar
  missingRpcLogged = true  // tandai sudah dicatat
  console.warn(`[ai-guard] fungsi ${RATE_SLOT_RPC} belum ada di database; memakai jalur baca-lalu-catat di bawah mutex proses (tidak atomik lintas proses).`)  // pesan peringatan tanpa data pengguna
}

// resetRateSlotRpcWarningForTests: mereset penanda di atas agar tes bisa memeriksa peringatan lagi. Tidak dipakai kode produksi.
/** Hanya untuk tes: izinkan peringatan "fungsi tidak ada" tercatat lagi. */
export function resetRateSlotRpcWarningForTests(): void {
  missingRpcLogged = false  // reset penanda untuk tes
}

// rateLimitedError: membuat galat 429 `rate_limited` dengan pesan "<awalan>. Coba lagi dalam N detik." Menyertakan `retryAfterSec` dan `limits` agar rute dapat mengirim header `Retry-After`.
function rateLimitedError(messagePrefix: string, wait: number, limits: AiLimits): AiAccessError {
  return new AiAccessError(429, 'rate_limited', `${messagePrefix}. Coba lagi dalam ${wait} detik.`, { retryAfterSec: wait, limits })  // galat 429 dengan pesan, detik tunggu, dan batas
}

// AiAccessCode: empat kode penolakan: `rate_limited`, `quota_exhausted` (keduanya 429), serta `quota_check_failed` dan `rate_limit_check_failed` (keduanya 503).
export type AiAccessCode = 'rate_limited' | 'quota_exhausted' | 'quota_check_failed' | 'rate_limit_check_failed'

// AiAccessError: galat penolakan akses AI. `statusCode` 429 atau 503, `code` dari `AiAccessCode`, `message` aman ditampilkan ke pengguna, `extra` berisi detail (detik tunggu, ringkasan kuota, batas). Parameter konstruktor berawalan `readonly` otomatis menjadi properti kelas.
/** Ditolak sebelum pipeline AI dipanggil. statusCode: 429 (batas tercapai) atau 503 (pemeriksaan gagal). */
export class AiAccessError extends Error {
  constructor(
    readonly statusCode: 429 | 503,  // status HTTP: 429 (batas tercapai) atau 503 (pemeriksaan gagal)
    readonly code: AiAccessCode,  // kode penolakan mesin
    message: string,  // pesan aman untuk ditampilkan ke pengguna
    readonly extra: { retryAfterSec?: number; quota?: QuotaSummary; limits?: AiLimits } = {},  // detail tambahan: detik tunggu, kuota, dan batas
  ) {
    super(message)  // teruskan pesan ke kelas induk `Error`
    this.name = 'AiAccessError'  // nama galat, dipakai rute untuk mengenalinya
  }
}

// positiveInt: membaca bilangan bulat dari teks lingkungan. Sah bila bilangan bulat 1 sampai 100.000; selain itu memakai nilai bawaan (`fallback`). `Number(undefined)` bernilai NaN sehingga bawaan dipakai.
function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw)  // ubah teks menjadi angka (undefined menjadi NaN)
  return Number.isInteger(n) && n >= 1 && n <= 100000 ? n : fallback  // sah bila bilangan bulat 1 sampai 100.000; selain itu nilai bawaan
}

// aiLimitsFromEnv: batas AI dari env `AI_RATE_LIMIT_PER_MINUTE` dan `AI_RATE_LIMIT_PER_HOUR`; nilai tidak sah memakai bawaan 10 dan 60. Parameter `env` bawaan `process.env` (disuntikkan di tes).
/** Batas dari lingkungan; nilai kosong, nol, negatif, atau bukan bilangan bulat memakai bawaan. */
export function aiLimitsFromEnv(env: Record<string, string | undefined> = process.env): AiLimits {
  return {  // batas AI dari lingkungan
    perMinute: positiveInt(env.AI_RATE_LIMIT_PER_MINUTE, DEFAULT_AI_LIMITS.perMinute),  // per menit
    perHour: positiveInt(env.AI_RATE_LIMIT_PER_HOUR, DEFAULT_AI_LIMITS.perHour),  // per jam
  }
}

// importLimitsFromEnv: batas impor dari env `PROFILE_IMPORT_RATE_LIMIT_PER_MINUTE` dan `PROFILE_IMPORT_RATE_LIMIT_PER_HOUR`; nilai tidak sah memakai bawaan 3 dan 10.
/** Batas impor profil dari lingkungan; nilai yang tidak sah memakai bawaan. */
export function importLimitsFromEnv(env: Record<string, string | undefined> = process.env): AiLimits {
  return {  // batas impor dari lingkungan
    perMinute: positiveInt(env.PROFILE_IMPORT_RATE_LIMIT_PER_MINUTE, DEFAULT_IMPORT_LIMITS.perMinute),  // per menit
    perHour: positiveInt(env.PROFILE_IMPORT_RATE_LIMIT_PER_HOUR, DEFAULT_IMPORT_LIMITS.perHour),  // per jam
  }
}

// sharedLocks: satu `KeyedMutex` bersama per proses. Mutex ini hanya terlihat oleh SATU proses, jadi hanya lapisan pengaman tambahan; kebenaran lintas proses dijaga RPC atomik.
/** Satu mutex per proses, dipakai bersama semua AiGuardService (rute AI, approval, impor profil). */
const sharedLocks = new KeyedMutex()

// AiGuardService: kelas penjaga. `client`, `limits`, `clock`, dan `locks` pada konstruktor hanya diisi di tes (tiruan database, batas khusus, jam palsu, mutex palsu); produksi memakai bawaan.
export class AiGuardService {
  // inFlight: kamus `userId -> jumlah draf yang sedang dibuat` (reservasi yang belum dilepas). Hanya satu proses; kuncinya dihapus saat hitungan kembali ke 0. `Map` = kamus kunci-nilai.
  /**
   * Draf yang sedang dibuat per pengguna (sudah lolos check dengan reserve, belum release). Hanya satu proses;
   * lihat catatan "Asumsi satu instans" di atas. Kunci dihapus saat hitungan kembali ke 0.
   */
  private readonly inFlight = new Map<string, number>()

  /** `client`, `limits`, dan `clock` hanya diisi di tes; produksi memuat klien Supabase server saat pertama dipakai. */
  // `private readonly` di daftar parameter adalah singkatan TypeScript: tiap parameter otomatis menjadi properti kelas. `clock: () => Date = () => new Date()` = fungsi jam dengan nilai bawaan jam sistem.
  constructor(
    private readonly client?: AiGuardDb,  // klien database opsional (diisi tes)
    private readonly limits?: AiLimits,  // batas khusus opsional (diisi tes)
    private readonly clock: () => Date = () => new Date(),  // jam bawaan = waktu sekarang; tes memberi jam palsu
    private readonly locks: KeyedLock = sharedLocks,  // mutex bawaan = `sharedLocks`
  ) {}  // tubuh kosong: parameter di atas otomatis menjadi properti kelas

  // db: mengembalikan klien database. Bila tidak disuntikkan, klien Supabase server dimuat lewat impor dinamis saat pertama dipakai, agar berkas ini bisa diimpor tanpa menyalakan server.
  private async db(): Promise<AiGuardDb> {
    return this.client ?? ((await import('../api/index.js')).supabase as unknown as AiGuardDb)  // pakai klien suntikan, atau muat klien Supabase server lewat impor dinamis
  }

  // inFlightDrafts: jumlah reservasi aktif pengguna (0 bila tidak ada).
  /** Jumlah draf yang sedang dibuat untuk pengguna ini (reservasi yang belum dilepas). */
  inFlightDrafts(userId: string): number {
    return this.inFlight.get(userId) ?? 0  // jumlah reservasi, 0 bila tidak ada
  }

  // reserveDraft: menambah satu reservasi lalu mengembalikan fungsi pelepasnya. Pelepas idempoten (aman dipanggil berkali-kali; hanya panggilan pertama yang mengurangi). Berjalan sinkron tanpa `await`, sehingga atomik di dalam satu proses Node.
  /** Tambah satu reservasi dan kembalikan pelepasnya (idempoten). Sinkron, tanpa await, jadi atomik dalam proses. */
  private reserveDraft(userId: string): () => void {
    this.inFlight.set(userId, this.inFlightDrafts(userId) + 1)  // tambah satu reservasi untuk pengguna ini
    let released = false  // penanda pelepasan agar pelepas idempoten
    return () => {  // fungsi pelepas yang dikembalikan
      if (released) return  // sudah dilepas: abaikan
      released = true  // tandai sudah dilepas
      const left = this.inFlightDrafts(userId) - 1  // sisa reservasi setelah dikurangi satu
      if (left > 0) this.inFlight.set(userId, left)  // masih ada sisa: simpan
      else this.inFlight.delete(userId)  // nol: hapus kunci supaya peta tidak menggembung
    }
  }

  // check: memeriksa dan mengizinkan satu permintaan AI, atau melempar `AiAccessError`.
  //
  // Parameter: `userId`, `route` (pola rute untuk catatan), `options.reserve` (tahan satu kuota sampai `release()`). Nilai kembali: `{ quota, release }`: kuota bulanan terkini dan fungsi pelepas reservasi (panggil di blok finally, SESUDAH `recordDraft`).
  // Pemeriksaan dibungkus kunci per (pengguna, action 'ai_request') supaya periksa-lalu-catat tidak terpisahkan untuk pengguna yang sama dalam satu proses.
  /**
   * Izinkan satu permintaan AI atau lempar AiAccessError. Mengembalikan kuota bulanan terkini untuk antarmuka.
   * Dengan `reserve: true`, satu kuota ditahan sampai `release()` dipanggil (di finally, sesudah recordDraft).
   */
  async check(userId: string, route: string, options: AiCheckOptions = {}): Promise<AiCheckResult> {
    // Periksa lalu catat harus tak terpisahkan untuk pengguna ini (lihat balapan periksa-lalu-catat di atas).
    return this.locks.run(`${userId}|${AI_REQUEST_ACTION}`, () => this.checkLocked(userId, route, options.reserve === true))
  }

  // checkLocked: isi pemeriksaan di bawah kunci. Langkah: (1) batas laju lewat RPC atomik; bila RPC tidak ada, jalur lama (`legacyWait`); ditolak = 429. (2) kuota bulanan lewat RPC `get_quota_status` dan `parseQuotaStatus`; galat = 503 `quota_check_failed`; sisa dikurangi reservasi dalam proses; tidak tersisa = 429 `quota_exhausted`.
  // (3) tahan reservasi bila diminta. (4) jalur lama saja: catat permintaan yang lolos ke `application_logs` (RPC sudah mencatat sendiri); gagal mencatat = 503 dan reservasi dilepas.
  private async checkLocked(userId: string, route: string, reserve: boolean): Promise<AiCheckResult> {
    const db = await this.db()  // klien database
    const limits = this.limits ?? aiLimitsFromEnv()  // batas dari konstruktor atau lingkungan
    const now = this.clock()  // waktu sekarang dari jam yang disuntikkan

    // Penyebutan "jalur lama": bila fungsi RPC belum ada di database, batas laju dihitung dari baris `application_logs` terbaru (bukan atomik lintas proses).
    // 1) Batas laju. Jalur utama: RPC atomik (periksa dan catat sekaligus). RPC belum ada: baca dulu, catat di langkah 3.
    const slot = await this.consumeRateSlot(db, userId, AI_REQUEST_ACTION, route, limits, RATE_CHECK_FAILED_AI)
    if (slot.status === 'denied') throw rateLimitedError('Terlalu banyak permintaan AI', slot.wait, limits)  // batas laju terlampaui: 429 dengan detik tunggu
    if (slot.status === 'missing') {  // RPC belum ada: pakai jalur lama
      const wait = await this.legacyWait(db, userId, AI_REQUEST_ACTION, limits, now)  // hitung detik tunggu dari baris `application_logs`
      if (wait > 0) throw rateLimitedError('Terlalu banyak permintaan AI', wait, limits)  // perlu menunggu: 429
    }

    // 2) Kuota bulanan: RPC dan parser yang sama dengan Edge Function generate-application.
    // Destrukturisasi `{ data, error }` dari jawaban RPC; `error` berisi pesan dan kode bila gagal.
    const { data, error } = await db.rpc('get_quota_status', { p_user_id: userId })
    if (error) {  // RPC kuota gagal
      console.error(`[ai-guard] get_quota_status gagal untuk ${route}: ${error.message}`)  // catat di log server
      throw new AiAccessError(503, 'quota_check_failed', 'Kuota AI tidak dapat diperiksa sekarang. Coba lagi nanti.')  // 503: kuota tidak bisa diperiksa, permintaan ditolak (gagal tertutup, bukan lolos diam-diam)
    }
    const quota = parseQuotaStatus(data)  // urai jawaban RPC menjadi ringkasan kuota
    // `pending` = draf yang sedang berjalan di proses ini dan belum tampil di `get_quota_status`; kuota efektif = sisa dari database dikurangi `pending`.
    // Sisa efektif = sisa RPC dikurangi draf yang sedang dibuat (belum tercatat di get_quota_status).
    const pending = this.inFlightDrafts(userId)  // draf yang sedang berjalan di proses ini
    if (quota.remaining - pending <= 0) {  // sisa efektif sudah habis
      // Bentuk galat sama dengan kuota habis biasa. Bila yang menahan hanya draf yang sedang berjalan, angka
      // `used` ikut menghitungnya supaya pesan dan angkanya konsisten.
      // `shown`: ringkasan yang ditampilkan di pesan galat. Bila kuota di database sudah habis, dipakai apa adanya; bila hanya reservasi yang menahan, `used` dinaikkan sebanyak `pending` supaya pesan dan angkanya konsisten. `{ ...quota, used: ... }` menyalin objek sambil mengganti beberapa properti.
      const shown = quota.remaining <= 0 ? quota : { ...quota, used: quota.used + pending, remaining: 0, allowed: false }
      throw new AiAccessError(  // lempar galat 429
        429,  // status HTTP
        'quota_exhausted',  // kode penolakan
        `Kuota draf AI bulan ini habis (${shown.used} dari ${shown.quota} terpakai). Kuota diperbarui di awal bulan depan.`,  // pesan dengan angka terpakai dari kuota
        { quota: shown },  // ringkasan kuota untuk rute
      )
    }
    // Reservasi dibuat di baris yang sama dengan pemeriksaan di atas (tanpa await di antaranya), jadi tidak ada
    // permintaan lain dalam proses ini yang bisa menyelip di antara periksa dan tahan.
    // Reservasi dibuat hanya bila diminta; selain itu dipakai `NOOP_RELEASE`.
    const release = reserve ? this.reserveDraft(userId) : NOOP_RELEASE

    try {  // dari sini reservasi sudah dipegang; galat harus melepasnya
      // 3) Jalur lama saja: catat permintaan yang lolos supaya batas laju bisa menghitungnya (RPC sudah mencatat).
      if (slot.status === 'missing') {
        // Padanan SQL: `INSERT INTO application_logs (user_id, action, platform, status, details) VALUES (?,
        // 'ai_request', 'ai', 'success', '{"route": ...}')`.
        const { error: logErr } = await db.from('application_logs').insert({  // hanya galat yang dipakai
          user_id: userId,  // pemilik catatan
          action: AI_REQUEST_ACTION,  // jenis: permintaan AI
          platform: 'ai',  // platform: ai
          status: 'success',  // status sukses
          details: { route },  // rute yang dipanggil
        })
        if (logErr) {  // pencatatan gagal
          console.error(`[ai-guard] pencatatan permintaan gagal: ${logErr.message}`)  // catat di log server
          throw new AiAccessError(503, 'rate_limit_check_failed', RATE_CHECK_FAILED_AI)  // 503: gagal tertutup
        }
      }
    // Bila pencatatan gagal setelah reservasi dibuat, reservasi dilepas dulu (permintaan ditolak, tidak menahan kuota), baru galatnya dilempar ulang.
    } catch (e) {
      release() // permintaan ditolak: jangan menahan kuota
      throw e  // lempar ulang galat asli
    }
    return { quota, release }  // lolos: kembalikan kuota dan pelepas reservasi
  }

  // checkImportRate: batas laju khusus impor PDF LinkedIn, tanpa pemeriksaan kuota draf. Menjalankan `checkActionRateLimit` dengan action 'profile_import' dan batas impor. Melewati batas = 429; gagal membaca atau mencatat = 503.
  /**
   * Batas laju untuk impor profil dari PDF, tanpa pemeriksaan kuota draf. Permintaan yang lolos dicatat sebagai
   * application_logs action 'profile_import' (satu-satunya tulisan ke database oleh rute impor; tabel profil
   * tidak disentuh). Melewati batas: AiAccessError 429 rate_limited. Gagal membaca atau mencatat: 503.
   */
  async checkImportRate(userId: string, route: string): Promise<void> {
    return this.checkActionRateLimit(userId, PROFILE_IMPORT_ACTION, route, this.limits ?? importLimitsFromEnv(), 'Terlalu banyak impor PDF')  // jalankan pemeriksaan umum dengan action impor dan batas impor
  }

  // checkActionRateLimit: batas laju umum untuk rute AI tambahan (tulis ulang, siapkan jawaban persetujuan, poster) tanpa menyentuh kuota draf bulanan.
  //
  // Parameter: `userId`, `action` (nama hitungan terpisah), `route`, `customLimits` (opsional), `messagePrefix` (awalan pesan 429). Nilai kembali: `Promise<void>`; melempar `AiAccessError` bila ditolak. Dikunci per (pengguna, action) sehingga action berbeda tidak saling menunggu.
  /**
   * Batas laju umum untuk rute AI tambahan (`/api/approvals/:id/regenerate`, `/api/approvals` autofill)
   * tanpa mengurangi atau memeriksa kuota draf bulanan.
   */
  async checkActionRateLimit(
    userId: string,  // id pengguna
    action: string,  // nama action pada catatan
    route: string,  // rute untuk catatan
    customLimits?: AiLimits,  // batas khusus (opsional)
    messagePrefix: string = 'Terlalu banyak permintaan AI'  // awalan pesan 429
  ): Promise<void> {  // tidak mengembalikan nilai; melempar `AiAccessError` bila ditolak
    // Kunci per action: hitungan tiap action terpisah, jadi action berbeda tidak perlu saling menunggu.
    return this.locks.run(`${userId}|${action}`, () => this.checkActionLocked(userId, action, route, customLimits, messagePrefix))
  }

  // checkActionLocked: isi pemeriksaan batas laju per action. RPC atomik dahulu: 'allowed' = selesai; 'denied' = 429; 'missing' = jalur lama (hitung lalu catat satu baris `application_logs`; gagal mencatat = 503).
  private async checkActionLocked(
    userId: string,  // id pengguna
    action: string,  // nama action
    route: string,  // rute
    customLimits: AiLimits | undefined,  // batas khusus atau undefined
    messagePrefix: string,  // awalan pesan 429
  ): Promise<void> {  // tidak mengembalikan nilai
    const db = await this.db()  // klien database
    const limits = customLimits ?? this.limits ?? aiLimitsFromEnv()  // prioritas batas: khusus, konstruktor, lingkungan
    const now = this.clock()  // waktu sekarang
    // Jalur utama: RPC atomik (periksa dan catat sekaligus). RPC belum ada: jalur lama di bawah mutex proses.
    const slot = await this.consumeRateSlot(db, userId, action, route, limits, RATE_CHECK_FAILED)
    if (slot.status === 'denied') throw rateLimitedError(messagePrefix, slot.wait, limits)  // ditolak: 429
    if (slot.status === 'allowed') return  // lolos: selesai (RPC sudah mencatat)
    const wait = await this.legacyWait(db, userId, action, limits, now)  // RPC tidak ada: hitung dengan jalur lama
    if (wait > 0) throw rateLimitedError(messagePrefix, wait, limits)  // perlu menunggu: 429
    // Padanan SQL: `INSERT INTO application_logs (user_id, action, platform, status, details) VALUES (?, ?, 'ai',
    // 'success', '{"route": ...}')`.
    const { error: logErr } = await db.from('application_logs').insert({  // hanya galat yang dipakai
      user_id: userId,  // pemilik catatan
      action,  // nama action
      platform: 'ai',  // platform: ai
      status: 'success',  // status sukses
      details: { route },  // rute yang dipanggil
    })
    if (logErr) {  // gagal mencatat
      console.error(`[ai-guard] pencatatan batas laju ${action} gagal: ${logErr.message}`)  // catat di log server
      throw new AiAccessError(503, 'rate_limit_check_failed', RATE_CHECK_FAILED)  // 503: gagal tertutup
    }
  }

  // recordDraft: mencatat satu draf berhasil lewat backend sebagai `application_logs` dengan action 'ai_draft' (platform 'ai', status 'success', detail rute), supaya ikut terhitung di kuota bulanan lewat fungsi database. Kegagalan mencatat tidak menggagalkan respons (surat sudah dibuat), galatnya hanya dicatat di log server.
  /**
   * Catat satu draf yang berhasil dibuat lewat backend agar ikut terhitung di kuota bulanan (lihat migrasi).
   * Kegagalan mencatat tidak menggagalkan respons: surat sudah dibuat, dan galatnya masuk log server.
   */
  async recordDraft(userId: string, route: string): Promise<void> {
    try {  // pencatatan tidak boleh menggagalkan permintaan, jadi galat ditelan
      const db = await this.db()  // klien database
      // Padanan SQL: `INSERT INTO application_logs (user_id, action, platform, status, details) VALUES (?, 'ai_draft',
      // 'ai', 'success', '{"route": ...}')`.
      const { error } = await db.from('application_logs').insert({  // hanya galat yang dipakai
        user_id: userId,  // pemilik catatan
        action: AI_DRAFT_ACTION,  // action: draf berhasil dibuat
        platform: 'ai',  // platform: ai
        status: 'success',  // status sukses
        details: { route },  // rute yang dipanggil
      })
      if (error) console.error(`[ai-guard] pencatatan draf gagal: ${error.message}`)  // galat insert hanya dicatat di log server, tidak dilempar
    } catch (e: any) {  // galat tak terduga (misalnya klien gagal dimuat)
      console.error(`[ai-guard] pencatatan draf gagal: ${e?.message ?? e}`)  // catat di log server
    }
  }

  // consumeRateSlot: jalur utama batas laju: satu RPC atomik yang memeriksa jendela 1 menit dan 1 jam lalu menulis catatan bila lolos.
  //
  // Parameter: `db`, `userId`, `action`, `route`, `limits`, `failMessage` (pesan 503). Nilai kembali: `Promise<RateSlot>`. Langkah: panggil RPC; galat "fungsi tidak ada" = 'missing' (peringatan sekali); galat lain = 503; `allowed === true` = 'allowed'; `allowed === false` = 'denied' dengan detik tunggu `retry_after_sec` (dibulatkan ke atas, minimal 1, 60 bila tidak terbaca); bentuk jawaban lain = 503 (gagal tertutup).
  /**
   * Jalur utama batas laju: satu RPC atomik yang memeriksa jendela 1 menit dan 1 jam lalu menulis baris catatan
   * bila lolos. 'missing' = fungsi belum ada di database (pemanggil memakai jalur lama). Galat lain atau jawaban
   * yang tidak dikenal: 503 rate_limit_check_failed (gagal tertutup, sama dengan galat membaca di jalur lama).
   */
  private async consumeRateSlot(db: AiGuardDb, userId: string, action: string, route: string, limits: AiLimits, failMessage: string): Promise<RateSlot> {
    const { data, error } = await db.rpc(RATE_SLOT_RPC, {  // panggil RPC atomik
      p_user_id: userId,  // id pengguna
      p_action: action,  // nama action
      p_per_minute: limits.perMinute,  // batas per menit
      p_per_hour: limits.perHour,  // batas per jam
      p_route: route,  // rute
    })
    if (error) {  // RPC mengembalikan galat
      if (isRpcMissing(error)) {  // fungsi belum ada di database
        logMissingRpcOnce()  // catat peringatan sekali
        return { status: 'missing' }  // pakai jalur lama
      }
      console.error(`[ai-guard] ${RATE_SLOT_RPC} gagal untuk ${action}: ${error.message}`)  // galat lain: catat tanpa data pengguna
      throw new AiAccessError(503, 'rate_limit_check_failed', failMessage)  // 503: gagal tertutup
    }
    if (data && data.allowed === true) return { status: 'allowed' }  // jawaban `allowed: true`: lolos
    if (data && data.allowed === false) {  // jawaban `allowed: false`: ditolak
      const sec = Math.ceil(Number(data.retry_after_sec))  // detik tunggu dari jawaban, dibulatkan ke atas
      return { status: 'denied', wait: Number.isFinite(sec) ? Math.max(1, sec) : 60 }  // bukan angka: tunggu 60 detik; minimum 1 detik
    }
    console.error(`[ai-guard] ${RATE_SLOT_RPC} menjawab bentuk yang tidak dikenal untuk ${action}`)  // bentuk jawaban tidak dikenal: catat
    throw new AiAccessError(503, 'rate_limit_check_failed', failMessage)  // 503: gagal tertutup
  }

  // legacyWait: jalur lama: hitung detik tunggu terpanjang dari dua jendela (1 menit dan 1 jam) secara paralel; 0 bila keduanya masih di bawah batas. `Math.max(0, ...daftar)` memakai operator sebar agar fungsi menerima banyak argumen.
  /** Jalur lama: detik tunggu terpanjang dari jendela 1 menit dan 1 jam (0 bila keduanya masih di bawah batas). */
  private async legacyWait(db: AiGuardDb, userId: string, action: string, limits: AiLimits, now: Date): Promise<number> {
    const waits = await Promise.all([  // dua jendela dihitung paralel
      this.retryAfterSec(db, userId, 60_000, limits.perMinute, now, action),  // jendela 1 menit
      this.retryAfterSec(db, userId, 3_600_000, limits.perHour, now, action),  // jendela 1 jam
    ])
    return Math.max(0, ...waits.map((w) => w ?? 0))  // ambil yang terpanjang; null dihitung 0
  }

  // retryAfterSec: untuk satu jendela waktu, berapa detik harus menunggu. SQL: `SELECT created_at FROM application_logs WHERE user_id = ? AND action = ? AND created_at >= (sekarang - jendela) ORDER BY created_at DESC LIMIT <max>`.
  // Jumlah baris kurang dari batas = null (masih boleh). Selain itu menunggu sampai permintaan tertua di antara `max` terbaru keluar dari jendela: `ceil((tertua + jendela - sekarang) / 1000)`, minimal 1 detik; waktu tak terbaca = seluruh jendela. Galat membaca = 503 (gagal tertutup).
  /**
   * null bila permintaan masih di bawah batas pada jendela itu; selain itu detik sampai satu slot bebas
   * (permintaan ke-`max` terbaru keluar dari jendela).
   */
  private async retryAfterSec(db: AiGuardDb, userId: string, windowMs: number, max: number, now: Date, action: string = AI_REQUEST_ACTION): Promise<number | null> {
    const since = new Date(now.getTime() - windowMs).toISOString()  // batas awal jendela waktu
    const { data, error } = await db  // ambil waktu catatan terbaru dalam jendela
      .from('application_logs')  // tabel log
      .select('created_at')  // hanya kolom waktu
      .eq('user_id', userId)  // milik pengguna ini
      .eq('action', action)  // action sama
      .gte('created_at', since)  // di dalam jendela
      .order('created_at', { ascending: false })  // terbaru dulu
      .limit(max)  // paling banyak `max` baris
    if (error) {  // galat database
      console.error(`[ai-guard] pembacaan batas laju gagal: ${error.message}`)  // catat di log server
      throw new AiAccessError(503, 'rate_limit_check_failed', 'Batas permintaan AI tidak dapat diperiksa sekarang. Coba lagi nanti.')  // 503: gagal tertutup
    }
    const rows: Array<{ created_at: string }> = data ?? []  // baris hasil (kosong bila `data` null)
    if (rows.length < max) return null  // jumlah di bawah batas: boleh
    const oldest = Date.parse(rows[rows.length - 1].created_at)  // waktu permintaan tertua di antara `max` terbaru
    if (!Number.isFinite(oldest)) return Math.ceil(windowMs / 1000)  // waktu tak terbaca: tunggu seluruh jendela
    return Math.max(1, Math.ceil((oldest + windowMs - now.getTime()) / 1000))  // tunggu sampai yang tertua keluar dari jendela, minimum 1 detik
  }
}

// Instans bersama yang dipakai rute; klien Supabase server dimuat saat pertama dipakai.
export const aiGuardService = new AiGuardService()
