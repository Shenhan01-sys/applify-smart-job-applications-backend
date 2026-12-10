// Tipe Fastify: `FastifyInstance` (lingkup server), `FastifyPluginOptions` (opsi plugin), `FastifyRequest`/`FastifyReply` (permintaan dan jawaban).
/*
 * RUTE SESI PLATFORM TERENKRIPSI (api/routes/sessions.ts)
 *
 * PERAN FILE
 * Menyimpan, melihat, dan menonaktifkan "sesi login" ke portal lowongan (cookie LinkedIn, JobStreet, Kalibrr, Glints, Dealls).
 * Data sesi (objek JSON berisi cookie) dienkripsi di server (AES-256-GCM, services/session-crypto.ts) lalu disimpan di tabel
 * platform_sessions kolom session_data. Cookie yang sudah terenkripsi TIDAK PERNAH dikirim balik ke browser: jawaban rute hanya
 * memuat metadata (id, platform, is_active, expires_at, last_used_at, created_at).
 *
 * POSISI DI ALUR APPLIFY
 * - Pemanggil: frontend (halaman pengaturan akun platform) dan api/routes/linkedin-session.ts (rute /import memanggil POST
 *   /api/sessions/linkedin lewat HTTP ke server sendiri).
 * - Didaftarkan di api/index.ts dengan prefix `/api/sessions` di dalam blok ber-auth.
 * - Memanggil: services/session-crypto.ts (`encryptSession`, `sessionKeyProblem`, `SessionKeyConfigError`) dan Supabase (tabel platform_sessions).
 * - Yang membaca/mendekripsi sesi nanti adalah worker/service lain (bukan rute ini): file ini sengaja tidak punya endpoint baca-isi.
 *
 * ANALOGI LARAVEL
 * Mirip `PlatformSessionController` dengan `index`, `store`, `destroy`, ditambah `Crypt::encryptString()` Laravel untuk enkripsi
 * kolom. `$hidden = ['session_data']` di model Laravel setara dengan konstanta `SESSION_PUBLIC_COLUMNS` di sini (hanya kolom aman
 * yang di-select).
 *
 * SIKLUS REQUEST FASTIFY UNTUK RUTE DI FILE INI
 * request masuk -> onRequest -> parsing badan JSON -> preHandler `authMiddleware` -> handler (validasi `:platform` dari daftar
 * izin, cek kunci enkripsi, enkripsi, INSERT/UPDATE) -> JSON metadata -> onSend -> respons.
 *
 * DAFTAR ISI
 * - `ALLOWED_SESSION_PLATFORMS` (export) : daftar izin platform yang boleh punya sesi.
 * - `SESSION_PUBLIC_COLUMNS` : kolom yang boleh dikembalikan ke klien.
 * - `normalizeAllowedPlatform` : membersihkan dan memvalidasi parameter `:platform`.
 * - `SessionRoutesOptions` : opsi plugin untuk tes (`db` tiruan).
 * - `replyConfigError` : jawaban 503 bila kunci enkripsi tidak layak.
 * - `sessionRoutes` : plugin; GET /, POST /:platform, DELETE /:platform.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * - "Kenapa `:platform` dibatasi daftar izin?" Mencegah nilai sembarang (mis. `gmail`, yang punya jalur OAuth sendiri) masuk ke
 *   tabel platform_sessions. Daftar izin = whitelist; nilai lain dijawab 400 `invalid_platform`.
 * - "Apa yang terjadi bila kunci enkripsi kosong atau pendek?" Rute POST menjawab 503 `session_encryption_not_configured`
 *   dan tidak ada yang disimpan; GET (daftar sesi tanpa isi) tetap jalan. Tidak ada kunci bawaan (fail closed).
 * - "Kenapa DELETE tidak menghapus baris?" Kodenya hanya menandai `is_active: false` dan mengosongkan `session_data`, sehingga
 *   ciphertext cookie tidak tertinggal di database, tetapi riwayat barisnya tetap ada. Alasan memilih nonaktifkan, bukan
 *   DELETE, tidak tercatat di kode.
 */
import { FastifyInstance, FastifyPluginOptions, FastifyReply, FastifyRequest } from 'fastify'
// Dari services/session-crypto.ts: `encryptSession` = mengenkripsi objek JSON menjadi string "v2:..." (AES-256-GCM);
// `sessionKeyProblem` = mengembalikan teks masalah bila kunci SESSION_ENCRYPTION_KEY tidak layak, atau null bila layak;
// `SessionKeyConfigError` = kelas galat yang dilempar `encryptSession` bila kunci tidak layak.
import {
  SessionKeyConfigError,
  encryptSession,
  sessionKeyProblem,
} from '../../services/session-crypto.js'

/**
 * Sesi platform (cookie LinkedIn dll.) disimpan terenkripsi di platform_sessions. Kunci hanya dari
 * SESSION_ENCRYPTION_KEY dan tidak ada kunci bawaan (services/session-crypto.ts): tanpa kunci yang sah (kosong,
 * kurang dari 32 karakter, atau nilai contoh .env.example) rute yang menyimpan sesi menjawab
 * 503 `session_encryption_not_configured` dan galatnya dicatat di log server. Daftar sesi (tanpa data) tetap jalan.
 *
 * Keamanan (F-01, BS-08):
 *   - Endpoint `GET /:platform/data` dihapus supaya cookie terdekripsi tidak pernah dikembalikan lewat HTTP.
 *   - Parameter `:platform` dibatasi ke daftar izin eksplisit (menolak `gmail` milik OAuth dan nilai sembarang).
 *   - Respons POST hanya mengembalikan metadata baris (tanpa ciphertext `session_data`).
 */

/**
 * Daftar izin platform yang boleh memiliki sesi tersimpan. `Set` = kumpulan nilai unik dengan pencarian cepat (`.has()`).
 * Menambah platform baru ke sini berarti rute POST/DELETE menerima nilai itu; file lain (mis. worker) perlu tahu cara memakainya.
 */
export const ALLOWED_SESSION_PLATFORMS = new Set([
  'linkedin',
  'jobstreet',
  'kalibrr',
  'glints',
  'dealls',
])

// Daftar kolom (dipisah koma, format yang dimengerti `.select()` Supabase) yang aman dikirim ke klien. `session_data` (ciphertext) sengaja tidak termasuk.
// Padanan SQL: SELECT id, platform, is_active, expires_at, last_used_at, created_at FROM platform_sessions.
const SESSION_PUBLIC_COLUMNS = 'id, platform, is_active, expires_at, last_used_at, created_at'

/**
 * Membersihkan dan memeriksa nama platform dari URL.
 * Parameter: `raw` bertipe `unknown` (nilai apa pun; harus dicek dulu sebelum dipakai).
 * Nilai kembali: nama platform huruf kecil bila ada di daftar izin; `null` bila bukan teks atau tidak diizinkan.
 * Langkah: (1) bukan string -> null; (2) `trim()` dan `toLowerCase()`; (3) cocokkan dengan `ALLOWED_SESSION_PLATFORMS`.
 * Kalau diubah: menghapus `toLowerCase()` membuat "LinkedIn" ditolak; memperlonggar pemeriksaan membuat platform sembarang tersimpan.
 */
function normalizeAllowedPlatform(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const p = raw.trim().toLowerCase()
  return ALLOWED_SESSION_PLATFORMS.has(p) ? p : null
}

// Tipe opsi plugin. `db?: { from(table: string): any }` = bentuk minimal klien database (hanya butuh method `from`), supaya tes cukup memberi tiruan sederhana.
/** Hanya tes yang mengisi `db`; produksi memuat klien Supabase server saat pertama dipakai. */
export interface SessionRoutesOptions extends FastifyPluginOptions {
  db?: { from(table: string): any }
}

// Penolong untuk menjawab 503 bila kunci enkripsi tidak layak. Mencatat masalah ke log server (tanpa nilai kunci), lalu mengirim
// `{ error, code: 'session_encryption_not_configured' }`. Mengembalikan objek `reply` supaya pemanggil bisa `return` langsung.
/** 503 untuk kunci yang tidak layak; galat konfigurasi masuk ke log server (tanpa nilai kunci). */
function replyConfigError(request: FastifyRequest, reply: FastifyReply, problem: string) {
  request.log.error(`[config] ${problem}`)
  return reply.status(503).send({ error: problem, code: 'session_encryption_not_configured' })
}

/**
 * Plugin Fastify untuk kelompok /api/sessions (prefix dipasang di api/index.ts).
 * Parameter: `app` (lingkup server), `opts` (opsi; `opts.db` hanya diisi tes).
 * Nilai kembali: Promise kosong. Efek samping: mendaftarkan tiga rute.
 */
export async function sessionRoutes(
  app: FastifyInstance,
  opts: SessionRoutesOptions
) {
  // Mengambil klien Supabase secara malas. `??` = pakai `opts.db` bila ada (tes), kalau tidak muat klien asli lewat dynamic import
  // (`import()` yang mengembalikan Promise; dipakai agar modul ini bisa di-import tanpa menyalakan server).
  const getDb = async () => opts.db ?? (await import('../index.js')).supabase

  // GET /api/sessions : daftar sesi platform milik pengguna (metadata saja).
  // Padanan SQL: SELECT id, platform, is_active, expires_at, last_used_at, created_at FROM platform_sessions WHERE user_id = :userId.
  // Jawaban: array baris. Galat database dicatat (dipotong 200 karakter) dan dijawab 500.
  // Get user's platform sessions
  app.get('/', async (request, reply) => {
    // Pola tiap handler: `userId` dari token yang sudah diverifikasi authMiddleware (`request.user`); kosong berarti 401.
    // Semua query di file ini disaring `.eq('user_id', userId)`, karena klien Supabase server memakai service role (melewati RLS).
    const userId = (request as any).user?.id
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })
    }

    const supabase = await getDb()
    const { data, error } = await supabase
      .from('platform_sessions')
      .select(SESSION_PUBLIC_COLUMNS)
      .eq('user_id', userId)

    if (error) {
      request.log.error({ err: String(error.message ?? error).slice(0, 200) }, 'sessions: list failed')
      return reply.status(500).send({ error: 'Gagal memuat sesi platform' })
    }

    return data
  })

  // POST /api/sessions/:platform
  // Badan: `{ session_data: object, expires_at?: string }`. Jawaban: metadata baris yang tersimpan (tanpa `session_data`).
  // Langkah kerja:
  // 1. Validasi `:platform` dengan `normalizeAllowedPlatform` (400 `invalid_platform` bila tidak diizinkan).
  // 2. Baca `session_data` dan `expires_at` dari badan (`?? {}` agar badan kosong tidak membuat galat).
  // 3. Cek kunci enkripsi (`sessionKeyProblem`); bila tidak layak jawab 503 SEBELUM apa pun disimpan.
  // 4. `session_data` wajib berupa objek (400 bila tidak).
  // 5. Enkripsi dengan `encryptSession`; hasilnya disimpan sebagai `{ encrypted: "v2:..." }`.
  // 6. Cari baris yang sudah ada untuk (user_id, platform); bila ada UPDATE, bila belum INSERT (upsert manual).
  // 7. Buang kolom `session_data` dari baris hasil sebelum dikirim balik.
  // Efek samping: menulis tabel platform_sessions. Kalau diubah: menyimpan `session_data` tanpa `encryptSession` menaruh cookie
  // LinkedIn sebagai teks biasa di database; mengubah urutan langkah 3 dan 4 hanya mengubah pesan galat yang muncul lebih dulu.
  // Create/update session for a platform
  app.post('/:platform', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })
    }

    // `:platform` di path rute dibaca dari `request.params`. Sintaks `{ platform: rawPlatform }` = destructuring dengan ganti nama
    // (properti `platform` dimasukkan ke variabel `rawPlatform`). `as { platform: string }` = pernyataan tipe TypeScript, tanpa cek saat runtime.
    const { platform: rawPlatform } = request.params as { platform: string }
    const platform = normalizeAllowedPlatform(rawPlatform)
    if (!platform) {
      return reply.status(400).send({ error: 'Platform sesi tidak didukung', code: 'invalid_platform' })
    }
    // `(request.body ?? {})`: bila badan kosong pakai objek kosong supaya destructuring tidak melempar galat.
    const { session_data, expires_at } = (request.body ?? {}) as any

    // Tanpa kunci yang sah, tidak ada yang disimpan.
    const problem = sessionKeyProblem()
    if (problem) return replyConfigError(request, reply, problem)
    if (!session_data || typeof session_data !== 'object') {
      return reply.status(400).send({ error: 'session_data (object) is required' })
    }

    // Dideklarasikan dulu tanpa nilai, diisi di dalam `try`. Galat kunci (`SessionKeyConfigError`) dijawab 503; galat lain dilempar ulang (`throw err`) dan ditangani Fastify sebagai 500.
    let encryptedData: string
    try {
      encryptedData = encryptSession(session_data)
    } catch (err: any) {
      if (err instanceof SessionKeyConfigError) return replyConfigError(request, reply, err.message)
      throw err
    }

    const supabase = await getDb()
    // Mencari baris sesi yang sudah ada. `{ data: existing }` = destructuring dengan ganti nama. Galatnya sengaja diabaikan: bila `.single()` tidak menemukan baris,
    // `existing` bernilai null dan alur jatuh ke INSERT. Setara SQL: SELECT id FROM platform_sessions WHERE user_id = :u AND platform = :p.
    const { data: existing } = await supabase
      .from('platform_sessions')
      .select('id')
      .eq('user_id', userId)
      .eq('platform', platform)
      .single()

    // `result` dibiarkan tanpa tipe (TypeScript menyimpulkannya `any` karena tsconfig tidak ketat); diisi oleh cabang UPDATE atau INSERT di bawah.
    let result
    // UPDATE bila sesi platform ini sudah ada: ganti ciphertext, aktifkan lagi (`is_active: true`), perbarui `expires_at`, `last_used_at`, `updated_at`.
    // `.select(SESSION_PUBLIC_COLUMNS)` di ujung membuat Supabase mengembalikan baris hasilnya (hanya kolom aman).
    if (existing) {
      result = await supabase
        .from('platform_sessions')
        .update({
          session_data: { encrypted: encryptedData },
          is_active: true,
          expires_at,
          last_used_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .eq('user_id', userId)
        .eq('platform', platform)
        .select(SESSION_PUBLIC_COLUMNS)
    } else {
      result = await supabase
        .from('platform_sessions')
        .insert({
          user_id: userId,
          platform,
          session_data: { encrypted: encryptedData },
          is_active: true,
          expires_at,
        })
        .select(SESSION_PUBLIC_COLUMNS)
    }

    if (result.error) {
      request.log.error({ err: String(result.error.message ?? result.error).slice(0, 200) }, 'sessions: save failed')
      return reply.status(500).send({ error: 'Gagal menyimpan sesi platform' })
    }

    const row = result.data?.[0]
    if (row && typeof row === 'object') {
      // Rest destructuring: ambil `session_data` ke variabel `_omitted` (tidak dipakai) dan kumpulkan sisa properti ke `safeRow`.
      // Lapisan pengaman kedua: `SESSION_PUBLIC_COLUMNS` sebenarnya sudah tidak memilih `session_data`.
      const { session_data: _omitted, ...safeRow } = row as Record<string, unknown>
      return safeRow
    }
    return row
  })

  // DELETE /api/sessions/:platform : menonaktifkan sesi (bukan menghapus baris).
  // Padanan SQL: UPDATE platform_sessions SET is_active = false, session_data = '{}', updated_at = now() WHERE user_id = :u AND platform = :p.
  // Jawaban: `{ success: true }`. Galat database dijawab 500.
  // Deactivate session
  app.delete('/:platform', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })
    }

    const { platform: rawPlatform } = request.params as { platform: string }
    const platform = normalizeAllowedPlatform(rawPlatform)
    if (!platform) {
      return reply.status(400).send({ error: 'Platform sesi tidak didukung', code: 'invalid_platform' })
    }

    const supabase = await getDb()
    // F-06: bersihkan ciphertext cookie saat sesi dinonaktifkan agar tidak tertinggal di DB.
    const { error } = await supabase
      .from('platform_sessions')
      .update({
        is_active: false,
        session_data: {},
        updated_at: new Date().toISOString(),
      })
      .eq('user_id', userId)
      .eq('platform', platform)

    if (error) {
      request.log.error({ err: String(error.message ?? error).slice(0, 200) }, 'sessions: delete failed')
      return reply.status(500).send({ error: 'Gagal menonaktifkan sesi platform' })
    }

    return { success: true }
  })
}
