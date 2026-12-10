/**
 * ============================================================================
 * services/security-code-guard.ts : aturan dan penyimpanan kode keamanan sekali pakai
 * ============================================================================
 * (File berstatus BEKU; hanya komentar dokumentasi ini yang ditambahkan, kode tidak diubah.)
 *
 * PERAN FILE
 * Sebagian formulir lowongan (contoh: Greenhouse) mengirim kode verifikasi ke email pelamar SESUDAH tombol
 * Submit ditekan. Worker (otomasi Playwright) membiarkan formulir terbuka sampai 10 menit dan menunggu kode.
 * Pengguna membaca emailnya, mengetik kode di halaman /approvals, dan frontend mengirimnya ke backend.
 * File ini berisi seluruh aturan penerimaan kode itu: bentuk kode yang sah, apakah worker memang sedang
 * menunggu, batas jumlah kode per tugas, lalu mengenkripsi kode dan menyimpannya di tabel
 * `agent_security_codes`. Worker kemudian mengambil kode itu, mengetiknya ke formulir, dan menghapus barisnya.
 * Kode adalah kredensial: tidak pernah dicatat di log, tidak masuk pesan galat, tidak dikirim balik, dan tidak
 * pernah dikirim ke model AI.
 *
 * POSISI DI ALUR APPLIFY
 * - Pemanggil: api/routes/agent-code.ts, endpoint `POST /api/agent/security-code`
 *   (didaftarkan di api/index.ts dengan prefix `/api/agent`, di dalam blok ber-auth). Rute itu memanggil
 *   `submitSecurityCode(db, userId, request.body)` lalu meneruskan `status` dan `body` hasilnya.
 * - File ini memanggil: services/token-crypto.ts (`encrypt`) dan tipe `GuardDb` dari services/queue-guard.ts.
 * - Tabel yang disentuh: `automation_queue` (membaca), `application_logs` (membaca), `agent_security_codes`
 *   (menghitung dan menulis).
 * - Pembaca kode di sisi lain: worker/src/lib/securityCode.ts (mengklaim baris, dekripsi, mengetik, hapus).
 *
 * ANALOGI LARAVEL
 * Mirip sebuah Service class + Form Request di Laravel: `validateSecurityCodeInput` = aturan validasi,
 * `decide...` = aturan bisnis murni, `submitSecurityCode` = method Service yang membaca DB lalu menyimpan.
 * Sengaja dipisah antara fungsi murni (mudah diuji tanpa database) dan fungsi yang menyentuh database.
 *
 * DAFTAR ISI
 * - SECURITY_CODE_TABLE, MAX_CODES_PER_JOB, CODE_TTL_MS, UUID_RE, CODE_RE : konstanta
 * - isUuid(value) : pengecek UUID (salinan lokal; ada juga di services/uuid.ts)
 * - normaliseCode(raw) : bersihkan dan validasi kode
 * - InputVerdict, validateSecurityCodeInput(body) : validasi badan permintaan
 * - WaitingFacts, Verdict : tipe fakta dan putusan
 * - decideAgentWaiting(facts) : apakah worker sedang menunggu kode
 * - decideCodeQuota(existingCount) : batas jumlah kode per tugas
 * - isMissingTable(err) : pengenal galat "tabel belum ada"
 * - SecurityCodeStoreError, FeatureUnavailableError : kelas galat
 * - SecurityCodeDb : alias tipe klien DB
 * - fetchWaitingFacts(db, userId, queueJobId, now) : ambil fakta dari database
 * - countStoredCodes(db, queueJobId) : hitung kode tersimpan
 * - SecurityCodeReply : bentuk jawaban
 * - submitSecurityCode(db, userId, body, now) : alur lengkap di balik rute
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * T: Kenapa kode dienkripsi di database kalau hanya hidup 15 menit?
 * J: Kode adalah kredensial. Database dapat dibaca banyak pihak (admin, backup, log kueri). Dengan enkripsi
 *    AES-256-GCM (services/token-crypto.ts), isi tabel tidak langsung bisa dipakai. Worker punya kunci
 *    pasangan untuk membukanya.
 * T: Apa yang mencegah pengguna mengirim kode untuk lowongan milik orang lain?
 * J: `fetchWaitingFacts` memfilter `automation_queue` dengan `.eq('user_id', userId)`. Tugas orang lain tidak
 *    ditemukan, jadi jawabannya 404 `job_not_found`.
 * T: Apa arti status 409 dan 429 di rute ini?
 * J: 409 `agent_not_waiting` = worker tidak sedang menunggu kode untuk tugas itu (tugas tidak 'processing',
 *    log terbaru bukan 'awaiting_code', atau batas waktu sudah lewat). 429 `too_many_codes` = tugas itu
 *    sudah punya 3 kode tersimpan (apa pun statusnya).
 * T: Kenapa kode tidak dikembalikan di jawaban?
 * J: Jawaban sukses hanya `{ accepted: true }` dengan status 202 (diterima untuk diproses). Kode tidak perlu
 *    dikembalikan dan memperkecil risiko bocor di log klien atau proxy.
 */
// BEKU sejak 2026-12-02 (fitur security-code): sudah lolos uji. Jangan ubah kecuali tugas menyebut file ini.
// Tes penjaga: tests/security-code.test.ts, tests/integration/agent-code.test.ts. Daftar beku: project/tests-registry.json bagian "frozen"; buka sementara lewat project/frozen-unlock.txt.
/**
 * One-time security code for a job form (POST /api/agent/security-code).
 *
 * Some forms (Greenhouse) email a code to the applicant after Submit. The worker keeps the form open for up to
 * 10 minutes, writes an application_logs row (action 'apply', status 'awaiting_code', details.queue_job_id and
 * details.awaiting_until) and polls agent_security_codes. The user types the code in the web app. This file
 * checks that the agent really waits for it, encrypts the code (AES-256-GCM, same format as token-crypto.ts,
 * which the worker decrypts) and stores it. The worker claims the row, types the code and deletes the row.
 *
 * The code is a credential: it is never logged, never put in an error message, never returned, and never sent to
 * a model. The reply carries only `{ accepted: true }`. Every rule lives in pure functions (validateSecurityCodeInput,
 * decideAgentWaiting, decideCodeQuota) tested without a database, like rerun-guard.ts; submitSecurityCode only
 * fetches the facts and inserts.
 */
// encrypt = enkripsi AES-256-GCM dengan kunci OAUTH_TOKEN_ENCRYPTION_KEY (atau SESSION_ENCRYPTION_KEY); lihat token-crypto.ts.
import { encrypt } from './token-crypto.js'
// `import type` = hanya tipe (hilang saat kompilasi). GuardDb = bentuk minimal klien DB: objek dengan method `from(tabel)`.
import type { GuardDb } from './queue-guard.js'

// Nama tabel penyimpan kode. Satu baris per kode: (user_id, queue_job_id, code_encrypted, expires_at, used_at).
export const SECURITY_CODE_TABLE = 'agent_security_codes'

/**
 * A user can type a wrong code twice and still have one try left; more than that is abuse.
 * Dipakai `decideCodeQuota`. Kalau diubah: angka lebih besar mengizinkan lebih banyak percobaan per tugas; worker
 * punya batas sendiri (komentar di worker/src/lib/securityCode.ts menyebut "backend MAX_CODES_PER_JOB"), jadi
 * angka di kedua sisi sebaiknya tetap sama.
 */
export const MAX_CODES_PER_JOB = 3
/**
 * The worker waits at most 10 minutes; a stored code stays valid a little longer than that.
 * 15 * 60 * 1000 = 15 menit dalam milidetik. Dipakai untuk mengisi kolom `expires_at` saat menyimpan.
 */
export const CODE_TTL_MS = 15 * 60 * 1000

// Regex UUID (lihat services/uuid.ts untuk penjelasan bagian-bagiannya: 8-4-4-4-12 heksadesimal, flag i = tak peduli huruf besar/kecil).
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// Regex bentuk kode: `^[A-Za-z0-9]{4,12}$` = hanya huruf dan angka, panjang 4 sampai 12 karakter, dari awal sampai akhir.
// Rentang ini dipilih agar cocok dengan kode formulir (contoh di worker: 8 karakter), alasan angka 4 dan 12 persisnya
// tidak tercatat di kode.
const CODE_RE = /^[A-Za-z0-9]{4,12}$/

/**
 * True bila `value` string berbentuk UUID. Salinan fungsi `isUuid` di services/uuid.ts (kode kembar; keduanya
 * berperilaku sama). Type guard `value is string`: setelah lolos, TypeScript menganggap `value` string.
 */
export function isUuid(value: unknown): value is string {
  // Benar hanya bila bertipe teks dan cocok pola UUID.
  return typeof value === 'string' && UUID_RE.test(value)
}

/**
 * Trim, drop spaces and dashes ("ab12 cd34" and "AB12-CD34" are how the emails print a code), then accept only
 * 4 to 12 letters or digits. Returns null for anything else. Case is kept: some forms are case sensitive.
 *
 * Parameter : `raw` nilai mentah dari body (bisa apa saja).
 * Kembali   : kode bersih (mis. "AB12CD34") atau null bila tidak sah.
 * Langkah   : 1) bukan string -> null; 2) `trim()` buang spasi tepi; 3) `replace(/[\s-]/g, '')` buang semua
 *             spasi/tab/baris-baru dan tanda hubung di mana pun (kelas karakter `[\s-]` = whitespace atau '-',
 *             flag `g` = semua kemunculan); 4) cocokkan dengan CODE_RE.
 * Kalau diubah: menambahkan `.toUpperCase()` akan merusak formulir yang peka huruf besar/kecil; melonggarkan CODE_RE
 *             membuka kemungkinan teks panjang masuk ke kolom yang dienkripsi.
 */
export function normaliseCode(raw: unknown): string | null {
  // Bukan teks (angka, objek, null): tolak.
  if (typeof raw !== 'string') return null
  // Buang spasi pinggir, lalu semua spasi dan tanda hubung di dalamnya (`[\s-]` = spasi atau tanda hubung), karena kode di layar sering ditulis berkelompok, misalnya "AB12-CD34".
  const cleaned = raw.trim().replace(/[\s-]/g, '')
  // Cocok pola 4 sampai 12 huruf atau angka: kembalikan versi bersih; selain itu null.
  return CODE_RE.test(cleaned) ? cleaned : null
}

/**
 * Hasil validasi badan permintaan: sukses membawa `queueJobId` dan `code` yang sudah bersih; gagal membawa status
 * 400 dan nama galat. `|` di tipe = "union" (salah satu dari bentuk-bentuk itu), pembeda antarbentuk adalah `ok`.
 */
export type InputVerdict =
  | { ok: true; queueJobId: string; code: string }  // sukses: id tugas antrean dan kode yang sudah dibersihkan
  | { ok: false; status: 400; error: 'invalid_code' | 'invalid_job' }  // gagal: status 400 dengan nama galat (kode tidak valid atau id tugas tidak valid)

/**
 * Shape of the request body. The code is checked first, then the job id.
 *
 * Parameter : `body` isi request (JSON hasil parse Fastify) bertipe `unknown`.
 * Kembali   : InputVerdict. Contoh body sah: `{ "code": "AB12-CD34", "queue_job_id": "<uuid>" }`.
 * Langkah   : 1) body bukan objek -> pakai objek kosong `{}` (jadi pasti gagal di kode);
 *             2) `normaliseCode(obj.code)`; null -> 400 `invalid_code`;
 *             3) `queue_job_id` harus UUID, kalau tidak 400 `invalid_job`.
 * Kasus tepi : urutan cek (kode dulu, lalu id tugas) menentukan galat mana yang muncul bila keduanya salah.
 */
export function validateSecurityCodeInput(body: unknown): InputVerdict {
  // Body harus berupa objek; selain itu dianggap objek kosong (kode dan id jadi tidak valid).
  const obj = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
  // Bersihkan kode dari body.
  const code = normaliseCode(obj.code)
  // Kode tidak valid: 400 invalid_code.
  if (code === null) return { ok: false, status: 400, error: 'invalid_code' }
  // Id tugas bukan UUID: 400 invalid_job.
  if (!isUuid(obj.queue_job_id)) return { ok: false, status: 400, error: 'invalid_job' }
  // Input valid: kembalikan id tugas dan kode bersih.
  return { ok: true, queueJobId: obj.queue_job_id, code }
}

/**
 * Fakta yang dibaca dari database untuk memutuskan "apakah worker sedang menunggu kode". Dipisah dari keputusan
 * supaya keputusan (decideAgentWaiting) bisa diuji tanpa database.
 */
export interface WaitingFacts {
  /** automation_queue row of this user, job_type 'apply', with the requested id; null when there is none. */
  queueJob: { status?: string | null } | null  // baris automation_queue milik pengguna (jenis apply) dengan id yang diminta; null bila tidak ada
  /** Newest application_logs row of this user for this queue job (details->>queue_job_id); null when none. */
  latestLog: { status?: string | null; details?: { awaiting_until?: unknown } | null } | null  // log application_logs terbaru untuk tugas ini; null bila tidak ada
  now: Date  // waktu patokan untuk menilai batas tunggu
}

/** Putusan aturan bisnis: lolos (`ok: true`) atau ditolak dengan status HTTP dan nama galat. */
export type Verdict =
  | { ok: true }  // lolos
  | { ok: false; status: 404 | 409 | 429; error: string }  // ditolak: status HTTP (404, 409, atau 429) dan nama galat

/**
 * 404 unknown job, 409 when the agent does not wait for a code right now.
 *
 * Parameter : `facts` hasil fetchWaitingFacts (tugas antrean, log terbaru, waktu sekarang).
 * Kembali   : `{ ok: true }` bila worker sedang menunggu, kalau tidak 404 `job_not_found` atau 409 `agent_not_waiting`.
 * Langkah   : 1) tugas tidak ada (bukan milik pengguna / bukan job_type 'apply') -> 404;
 *             2) status tugas bukan 'processing' -> 409;
 *             3) log terbaru tidak ada atau statusnya bukan 'awaiting_code' -> 409;
 *             4) baca `details.awaiting_until` (batas waktu menunggu); kosong/tidak terbaca/sudah lewat -> 409.
 * Fungsi murni (tanpa database), dijaga tes.
 * Kalau diubah: melonggarkan langkah 2-4 membuat kode bisa disimpan padahal tidak ada worker yang membacanya
 *             (kode tertinggal di tabel sampai kedaluwarsa).
 */
export function decideAgentWaiting(facts: WaitingFacts): Verdict {
  // Ambil tiga fakta dari parameter.
  const { queueJob, latestLog, now } = facts
  // Tugas tidak ditemukan atau bukan milik pengguna: 404 job_not_found.
  if (!queueJob) return { ok: false, status: 404, error: 'job_not_found' }

  // Jawaban yang sama untuk semua alasan "agen tidak sedang menunggu kode": 409.
  const notWaiting: Verdict = { ok: false, status: 409, error: 'agent_not_waiting' }
  // Tugas tidak sedang diproses (belum mulai, sudah selesai, atau gagal): tolak.
  if (queueJob.status !== 'processing') return notWaiting
  // Tidak ada log terbaru, atau status log terbaru bukan awaiting_code (agen tidak sedang meminta kode): tolak.
  if (!latestLog || latestLog.status !== 'awaiting_code') return notWaiting

  // A missing or unparsable deadline counts as passed, the same way approval expiry is read.
  // `?.` = aman bila `details` null. `new Date(raw).getTime()` = epoch milidetik; tipe lain -> NaN (dianggap lewat).
  const raw = latestLog.details?.awaiting_until
  // awaiting_until harus teks atau angka, lalu diubah ke milidetik epoch; tipe lain menghasilkan NaN.
  const until = typeof raw === 'string' || typeof raw === 'number' ? new Date(raw).getTime() : NaN
  // Batas tidak terbaca, atau sudah lewat: tolak (agen sudah berhenti menunggu).
  if (!Number.isFinite(until) || until <= now.getTime()) return notWaiting
  // Agen sedang menunggu kode dan masih dalam batas waktu: lolos.
  return { ok: true }
}

/**
 * 429 when this job already has MAX_CODES_PER_JOB stored codes, whatever their state.
 *
 * Parameter : `existingCount` jumlah baris kode tersimpan untuk tugas itu (dari countStoredCodes).
 * Kembali   : `{ ok: true }` bila masih di bawah batas (< 3), kalau tidak 429 `too_many_codes`.
 * Kalau diubah: mengganti `>=` menjadi `>` mengizinkan satu kode lebih banyak dari batas.
 */
export function decideCodeQuota(existingCount: number): Verdict {
  // Sudah ada MAX_CODES_PER_JOB (3) kode atau lebih untuk tugas ini: tolak 429 too_many_codes, supaya tidak ada tebak-tebakan kode berulang.
  if (existingCount >= MAX_CODES_PER_JOB) return { ok: false, status: 429, error: 'too_many_codes' }
  // Masih di bawah batas: lolos.
  return { ok: true }
}

/**
 * The table is not there yet (migration not applied): Postgres 42P01 or PostgREST PGRST205.
 * 42P01 = undefined_table (Postgres); PGRST205 = tabel tidak ada di schema cache PostgREST (API Supabase).
 * Berbeda dari `isMissingTableError` di replay-guard.service.ts: di sini hanya dua kode itu, tanpa cocok-teks.
 */
export function isMissingTable(err: { code?: string } | null | undefined): boolean {
  // 42P01 = Postgres undefined_table; PGRST205 = PostgREST tabel tidak ada di cache skema: tabel belum dibuat.
  return err?.code === '42P01' || err?.code === 'PGRST205'
}

/**
 * A database or crypto failure. The message names only the stage: never the database message (a failing insert
 * echoes the row) and never the code.
 */
export class SecurityCodeStoreError extends Error {
  // `constructor(readonly stage: string, readonly dbCode?: string)` = parameter properti TypeScript:
  // `stage` dan `dbCode` otomatis menjadi properti objek. `stage` hanya nama tahap ('queue lookup', 'log lookup',
  // 'count', 'encrypt', 'insert'); `dbCode` kode galat database (mis. '23505'), bukan pesannya.
  constructor(readonly stage: string, readonly dbCode?: string) {
    // Pesan baku memuat nama tahap saja, tanpa isi kode dan tanpa pesan database.
    super(`security code ${stage} failed`)
    // Nama galat = nama class.
    this.name = 'SecurityCodeStoreError'
  }
}

/**
 * Dilempar saat tabel agent_security_codes belum ada (migrasi belum diterapkan). submitSecurityCode mengubahnya
 * menjadi jawaban 503 `feature_unavailable`, jadi fitur mati dengan sopan, bukan 500.
 */
export class FeatureUnavailableError extends Error {
  // Konstruktor tanpa parameter.
  constructor() {
    super('agent_security_codes table is not available')  // pesan tetap: tabel agent_security_codes belum tersedia
    this.name = 'FeatureUnavailableError'  // nama galat = nama class
  }
}

// Alias: tipe klien DB untuk modul ini sama dengan GuardDb (objek dengan `from(table)`). Dipakai juga oleh api/routes/agent-code.ts.
export type SecurityCodeDb = GuardDb

/**
 * Baca dari database fakta yang dibutuhkan decideAgentWaiting.
 *
 * Parameter : `db` klien DB; `userId` pemilik; `queueJobId` id tugas di automation_queue; `now` waktu sekarang.
 * Kembali   : WaitingFacts. `queueJob: null` bila tugas tidak ada; `latestLog: null` bila belum ada log.
 * Padanan SQL:
 *   (1) SELECT id, status FROM automation_queue
 *         WHERE id = :queueJobId AND user_id = :userId AND job_type = 'apply' LIMIT 1;
 *       (`maybeSingle()` = boleh tidak ada baris tanpa galat; `.eq` menyaring pemilik, sehingga tugas orang lain tidak terlihat)
 *   (2) SELECT status, details, created_at FROM application_logs
 *         WHERE user_id = :userId AND details->>'queue_job_id' = :queueJobId
 *         ORDER BY created_at DESC LIMIT 1;
 *       (`details->>queue_job_id` = ambil field teks dari kolom JSON `details`; log terbaru menentukan apakah
 *       worker sedang 'awaiting_code')
 * Efek samping: hanya membaca. Galat database dilempar sebagai SecurityCodeStoreError dengan nama tahap saja.
 * Kalau diubah: menghapus `.eq('user_id', userId)` di kueri (1) membuat pengguna bisa mengirim kode ke tugas orang lain.
 */
export async function fetchWaitingFacts(
  db: SecurityCodeDb,  // klien database minimal
  userId: string,  // pemilik tugas
  queueJobId: string,  // id tugas antrean
  now: Date  // waktu patokan
): Promise<WaitingFacts> {
  // Kueri 1: tugas antrean milik pengguna ini, jenis apply, dengan id yang diminta. SQL padanan: SELECT id, status FROM automation_queue WHERE id = :id AND user_id = :user AND job_type = 'apply' LIMIT 1.
  const { data: queueJob, error: jobErr } = await db
    .from('automation_queue')  // tabel antrean tugas
    .select('id, status')  // kolom yang dibutuhkan
    .eq('id', queueJobId)  // WHERE id = :id
    .eq('user_id', userId)  // AND user_id = :user (tugas orang lain tidak terbaca)
    .eq('job_type', 'apply')  // AND job_type = 'apply'
    .maybeSingle()  // nol atau satu baris
  // Galat database: lempar SecurityCodeStoreError (tahap 'queue lookup', hanya kode galat).
  if (jobErr) throw new SecurityCodeStoreError('queue lookup', jobErr.code)
  // Tugas tidak ada: fakta kosong; decideAgentWaiting menjawab 404.
  if (!queueJob) return { queueJob: null, latestLog: null, now }

  // Kueri 2: log terbaru untuk tugas ini. SQL padanan: SELECT status, details, created_at FROM application_logs WHERE user_id = :user AND details->>'queue_job_id' = :id ORDER BY created_at DESC LIMIT 1.
  const { data: logs, error: logErr } = await db
    .from('application_logs')  // tabel log
    .select('status, details, created_at')  // kolom yang dibutuhkan
    .eq('user_id', userId)  // milik pengguna
    .eq('details->>queue_job_id', queueJobId)  // details->>queue_job_id = :id (operator ->> mengambil nilai JSON sebagai teks)
    .order('created_at', { ascending: false })  // terbaru dulu
    .limit(1)  // satu baris
  // Galat database: lempar.
  if (logErr) throw new SecurityCodeStoreError('log lookup', logErr.code)
  // Kembalikan fakta; log terbaru bisa null.
  return { queueJob, latestLog: logs?.[0] ?? null, now }
}

/**
 * Stored codes of this queue job in any state (used, expired or open).
 *
 * Padanan SQL: SELECT count(*) FROM agent_security_codes WHERE queue_job_id = :queueJobId
 * (`select('id', { count: 'exact', head: true })` = minta hanya jumlah baris, tanpa mengambil isinya).
 * Kembali   : jumlah (0 bila `count` null). Tabel tidak ada -> FeatureUnavailableError; galat lain -> SecurityCodeStoreError.
 */
export async function countStoredCodes(db: SecurityCodeDb, queueJobId: string): Promise<number> {
  // Hitung kode yang sudah tersimpan untuk tugas ini. SQL padanan: SELECT count(*) FROM agent_security_codes WHERE queue_job_id = :id. `head: true` = hanya menghitung, tanpa mengambil baris.
  const { count, error } = await db
    .from(SECURITY_CODE_TABLE)  // tabel penyimpan kode
    .select('id', { count: 'exact', head: true })  // hitung persis, tanpa isi baris
    .eq('queue_job_id', queueJobId)  // WHERE queue_job_id = :id
  // Ada galat database.
  if (error) {
    // Tabel belum ada: fitur belum tersedia.
    if (isMissingTable(error)) throw new FeatureUnavailableError()
    // Galat lain: lempar dengan tahap 'count'.
    throw new SecurityCodeStoreError('count', error.code)
  }
  // Jumlah kode (0 bila null).
  return count ?? 0
}

/** Jawaban akhir untuk rute: kode status HTTP, isi JSON, dan catatan log yang aman (tanpa kode dan tanpa pesan DB). */
export interface SecurityCodeReply {
  status: number  // kode status HTTP
  body: Record<string, unknown>  // isi JSON jawaban
  /** Safe text for the server log when the reply is a failure (stage and database code only). */
  logNote?: string
}

/**
 * Whole flow behind the route: input check, facts, decisions, encrypt, insert. First failure wins:
 * 401, 400 (code, then job id), 404, 409, 429, then 202. Database trouble answers 500 with a generic body, or
 * 503 when the table does not exist yet.
 *
 * Parameter : `db` klien DB; `userId` dari token login (kosong -> 401); `body` isi request; `now` waktu (bawaan sekarang, bisa disuntik untuk tes).
 * Kembali   : SecurityCodeReply. Sukses = `{ status: 202, body: { accepted: true } }`.
 * Langkah   : 1) tanpa userId -> 401;
 *             2) validasi input -> 400 bila salah;
 *             3) di dalam try: ambil fakta lalu decideAgentWaiting -> 404/409;
 *             4) countStoredCodes lalu decideCodeQuota -> 429;
 *             5) `encrypt(code)`; galatnya (biasanya kunci belum diatur) dibungkus tanpa pesan asli;
 *             6) INSERT ke agent_security_codes: user_id, queue_job_id, code_encrypted, expires_at = sekarang + 15 menit
 *                (padanan SQL: INSERT INTO agent_security_codes (...) VALUES (...));
 *             7) catch: FeatureUnavailableError -> 503; galat lain -> 500 `internal_error` dengan `logNote` aman.
 * Efek samping: menulis satu baris ke database (hanya di langkah 6).
 * Kalau diubah: memasukkan `input.code` atau pesan galat DB ke `body` atau `logNote` membocorkan kredensial.
 */
export async function submitSecurityCode(
  db: SecurityCodeDb,  // klien database minimal
  userId: string | undefined | null,  // id pengguna dari sesi login (bisa kosong)
  body: unknown,  // body mentah dari permintaan
  now: Date = new Date()  // waktu patokan (bisa disuntikkan tes)
): Promise<SecurityCodeReply> {
  // Tanpa pengguna login: 401.
  if (!userId) return { status: 401, body: { error: 'Unauthorized' } }

  // Validasi dan bersihkan input.
  const input = validateSecurityCodeInput(body)
  // `'error' in` narrows the union; tsconfig is not strict, so `!input.ok` would not.
  if ('error' in input) return { status: input.status, body: { error: input.error } }

  // try: galat tak terduga ditangkap di catch di bawah.
  try {
    // Ambil fakta tugas dan log, lalu putuskan apakah agen sedang menunggu kode.
    const waiting = decideAgentWaiting(await fetchWaitingFacts(db, userId, input.queueJobId, now))
    // Ditolak: jawab dengan status dan nama galat.
    if ('error' in waiting) return { status: waiting.status, body: { error: waiting.error } }

    // Hitung kode yang sudah tersimpan lalu cek batasnya.
    const quota = decideCodeQuota(await countStoredCodes(db, input.queueJobId))
    // Terlalu banyak kode: 429.
    if ('error' in quota) return { status: quota.status, body: { error: quota.error } }

    // Hasil enkripsi kode.
    let codeEncrypted: string
    // try: enkripsi bisa gagal bila kunci belum diatur.
    try {
      // Enkripsi kode dengan AES-256-GCM (token-crypto): kode tidak pernah tersimpan terang.
      codeEncrypted = encrypt(input.code)
    } catch {  // enkripsi gagal
      // Usually a missing OAUTH_TOKEN_ENCRYPTION_KEY. The original message is dropped on purpose.
      throw new SecurityCodeStoreError('encrypt')
    }

    // INSERT satu baris ke agent_security_codes: kode terenkripsi dengan masa berlaku.
    const { error } = await db.from(SECURITY_CODE_TABLE).insert({
      user_id: userId,  // pemilik
      queue_job_id: input.queueJobId,  // tugas antrean yang menunggu
      code_encrypted: codeEncrypted,  // kode terenkripsi
      expires_at: new Date(now.getTime() + CODE_TTL_MS).toISOString(),  // kedaluwarsa = sekarang + CODE_TTL_MS (15 menit)
    })
    // Insert gagal.
    if (error) {
      // Tabel belum ada: fitur belum tersedia.
      if (isMissingTable(error)) throw new FeatureUnavailableError()
      // Galat lain: lempar dengan tahap 'insert' dan kode database saja.
      throw new SecurityCodeStoreError('insert', error.code)
    }
    // Sukses: 202 (diterima). Kode disimpan; agen yang mengambilnya dari tabel.
    return { status: 202, body: { accepted: true } }
  } catch (err) {  // galat dari langkah mana pun di atas
    // Tabel belum ada: 503.
    if (err instanceof FeatureUnavailableError) {
      return { status: 503, body: { error: 'feature_unavailable' }, logNote: 'agent_security_codes table is missing' }
    }
    // Susun catatan log yang aman: nama tahap dan kode database saja, tanpa kode keamanan dan tanpa pesan database.
    const note =
      err instanceof SecurityCodeStoreError  // galat penyimpanan kita sendiri
        ? `${err.message}${err.dbCode ? ` (db code ${err.dbCode})` : ''}`  // pakai pesan tahap, tambah kode database bila ada
        : 'security code request failed unexpectedly'  // galat lain yang tak terduga
    // Jawab 500 dengan pesan umum; detail hanya di log server.
    return { status: 500, body: { error: 'internal_error' }, logNote: note }
  }
}
