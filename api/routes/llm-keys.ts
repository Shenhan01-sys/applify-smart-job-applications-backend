// Tipe Fastify (`FastifyInstance` = lingkup server tempat rute dipasang; `FastifyPluginOptions` = tipe opsi plugin).
/*
 * RUTE KUNCI API LLM MILIK PENGGUNA / BYOK (api/routes/llm-keys.ts)
 *
 * PERAN FILE
 * BYOK = Bring Your Own Key: pengguna boleh memakai kunci API model AI miliknya sendiri (mis. dari penyedia model pilihan) alih-alih
 * kunci milik Applify. File ini menyediakan endpoint untuk melihat, menyimpan, menguji ulang, dan menghapus kunci itu di bawah
 * /api/llm-keys. Kunci adalah kredensial, jadi disimpan TERENKRIPSI (AES, services/byok-crypto.ts) di tabel `user_llm_keys`, hanya
 * empat karakter terakhirnya yang pernah dikirim balik ke frontend, dan kunci tidak boleh muncul di log.
 *
 * POSISI DI ALUR APPLIFY
 * - Pemanggil: frontend kartu "Kunci AI saya" (src/components/LlmKeysCard.tsx, src/lib/llmKeys.ts) lewat prefix `/api/llm-keys` di dalam blok ber-auth api/index.ts.
 * - Memanggil: services/byok-guard.ts (aturan: fitur menyala?, format kunci, validasi ke penyedia, pembatas percobaan), services/byok-crypto.ts
 *   (enkripsi/dekripsi, kunci enkripsi dari env BYOK_ENCRYPTION_KEY), services/byok-providers.ts (daftar penyedia), dan Supabase (tabel user_llm_keys).
 * - Yang memakai kunci tersimpan: Edge Function `generate-application` di frontend (supabase/functions/generate-application/index.ts) membaca tabel user_llm_keys. Rute ini hanya mengelola penyimpanannya; backend ini tidak memakai kunci itu untuk memanggil model.
 *
 * ANALOGI LARAVEL
 * Mirip `LlmKeyController` (index, update, test, destroy) dengan `Crypt::encryptString()` untuk kolom kunci, `$hidden = ['key_encrypted']`
 * pada model supaya tidak ikut diserialisasi, dan rate limiter `RateLimiter::attempt()` untuk batas percobaan (10 per pengguna per jam).
 *
 * SIKLUS REQUEST FASTIFY UNTUK RUTE DI FILE INI
 * request masuk -> onRequest (CORS) -> parsing badan memakai PARSER JSON BUATAN SENDIRI plugin ini (menerima badan kosong, batas 2 KB) ->
 * preHandler `authMiddleware` -> handler (cek user, cek fitur menyala, validasi, panggil guard/service/Supabase) -> JSON -> onSend -> respons.
 * Galat apa pun diteruskan ke `setErrorHandler` milik plugin ini, yang hanya mencatat status dan kode galat, tidak pernah isi badan.
 *
 * DAFTAR ISI
 * - `LLM_KEYS_TABLE` : nama tabel.
 * - `LLM_KEY_BODY_LIMIT` : batas badan (2048 byte).
 * - `LlmKeysDb`, `LlmKeysRouteOptions` : tipe database minimal dan opsi plugin untuk tes.
 * - `llmKeysRoutes` : plugin; error handler, parser JSON, penolong (`getDb`, `isoNow`, `keyView`, `dbFailure`), dan empat rute GET /, PUT /:provider, POST /:provider/test, DELETE /:provider.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * - "Bagaimana kunci pengguna dilindungi?" Kunci divalidasi ke penyedia, lalu dienkripsi dengan `encryptByokKey` (terikat userId dan provider)
 *   sebelum disimpan. Kolom `key_encrypted` hanya dipilih oleh POST /:provider/test (butuh mendekripsinya) dan tidak pernah dikirim ke klien.
 *   Tidak ada log yang memuat kunci, badan, atau teks galat dari database.
 * - "Kenapa kunci yang tidak valid tidak disimpan?" PUT memanggil penyedia lebih dulu (`validateKeyWithProvider`); hanya hasil 'valid' yang
 *   disimpan. Hasil 'invalid' dijawab 400 `key_invalid`; penyedia tidak terjangkau 503 `validation_unavailable`.
 * - "Kenapa pengguna harus mencentang persetujuan (`consent`)?" Teks CV dan profil akan dikirim ke penyedia pilihan pengguna,
 *   mungkin di luar negeri; persetujuan harus eksplisit (`body.consent === true`) dan waktunya dicatat di `data_consent_at`.
 * - "Kenapa DELETE tetap jalan saat fitur dimatikan?" Supaya pengguna selalu bisa mencabut kuncinya.
 * - "Kenapa galat hanya berupa `code`?" Pesan bebas bisa membocorkan data; frontend menerjemahkan `code` menjadi teks.
 */
import { FastifyInstance, FastifyPluginOptions } from 'fastify'
// Mengambil keterangan satu penyedia dari daftar (mis. apakah wajib memilih model: `requiresModel`).
import { getByokProvider } from '../../services/byok-providers.js'
// Enkripsi kunci pengguna: `byokEncryptionReady` (kunci enkripsi server layak?), `encryptByokKey`/`decryptByokKey` (mengunci dan membuka kunci; terikat userId dan provider sehingga ciphertext satu pengguna tidak bisa dipindah ke pengguna lain).
import { byokEncryptionReady, decryptByokKey, encryptByokKey } from '../../services/byok-crypto.js'
// Dari services/byok-guard.ts: `BYOK_PROVIDERS` (daftar penyedia), `byokEnabled` (apakah fitur dinyalakan oleh env BYOK_ENABLED), `isByokProvider`/`isVerifiedProvider` (type guard nama penyedia),
// `checkKeyFormat` (memeriksa bentuk kunci), `checkModel` (memeriksa nama model), `keyLast4` (empat karakter terakhir untuk ditampilkan), `validateKeyWithProvider` (mengetes kunci ke penyedia: 'valid', 'invalid', atau 'unavailable'),
// `createAttemptLimiter`/`AttemptLimiter` (pembatas percobaan: 10 per pengguna per jam).
import {
  BYOK_PROVIDERS,  // daftar penyedia LLM yang didukung
  byokEnabled,  // apakah fitur BYOK dinyalakan (env BYOK_ENABLED)
  checkKeyFormat,  // periksa bentuk kunci
  checkModel,  // periksa nama model
  createAttemptLimiter,  // buat pembatas percobaan
  isByokProvider,  // type guard: penyedia dikenal
  isVerifiedProvider,  // type guard: penyedia sudah terverifikasi alamatnya
  keyLast4,  // empat karakter terakhir kunci (untuk ditampilkan)
  validateKeyWithProvider,  // tes kunci ke penyedia
  type AttemptLimiter,  // tipe pembatas percobaan
} from '../../services/byok-guard.js'

// Nama tabel Supabase tempat kunci tersimpan (satu baris per pengguna per penyedia). Dijadikan konstanta agar tes dan kode memakai nama yang sama.
export const LLM_KEYS_TABLE = 'user_llm_keys'

// Batas ukuran badan permintaan dalam byte. Dipakai di parser JSON dan di opsi rute PUT.
/** A body is `{ apiKey (at most 300 characters), model (at most 100), consent }`, so 2 KB is plenty. */
export const LLM_KEY_BODY_LIMIT = 2048

/** The query builder surface this route uses (Supabase in production, FakeDb in tests). */
// Bentuk minimal klien database yang dibutuhkan (`from(table)`), supaya tes cukup memberi database tiruan.
export interface LlmKeysDb {
  from(table: string): any  // ambil tabel lewat query builder
}

// Opsi plugin; semuanya untuk tes (dependency injection): database, `fetch` pengganti (agar tes tidak memanggil penyedia sungguhan), jam, pembatas percobaan, dan env.
export interface LlmKeysRouteOptions extends FastifyPluginOptions {
  /** Tests pass a fake database. Without it the server's Supabase client is loaded on first use. */
  db?: LlmKeysDb
  /** Tests pass a fake. Production uses the global fetch. */
  fetchImpl?: typeof fetch
  /** Clock in milliseconds. Tests inject their own. */
  now?: () => number
  /** Attempt limiter for PUT and POST /test. Without it the route builds its own (10 per user per hour). */
  limiter?: AttemptLimiter
  /** Where BYOK_ENABLED is read from. Defaults to process.env. */
  env?: Record<string, string | undefined>
}  // akhir: export interface LlmKeysRouteOptions extends FastifyPlu...

// (Dokumentasi tambahan `llmKeysRoutes`.)
// Parameter: `app` (lingkup server), `opts` (opsi; bawaan `{}`). Nilai kembali: Promise kosong.
// Efek samping saat plugin dimuat: mengganti parser JSON dan error handler di lingkup plugin ini saja (tidak memengaruhi rute lain), lalu mendaftarkan empat rute.
/**
 * Routes for a user's own LLM API key (BYOK). Prefix /api/llm-keys, inside the authenticated scope of api/index.ts.
 *
 *  - GET    /                 flag, providers and the user's keys (last four characters and status only)
 *  - PUT    /:provider        check the key with the provider, store it encrypted (invalid keys are never stored)
 *  - POST   /:provider/test   check the stored key again and record the result
 *  - DELETE /:provider        remove the key (works when the flag is off, so a user can always take a key back)
 *
 * The key is a credential. Rules kept here:
 *  - Every query filters by user_id. The service role bypasses RLS, so this filter is the isolation.
 *  - key_encrypted is selected only by POST /test (it has to decrypt the key) and is never returned. The other
 *    handlers do not select it.
 *  - Nothing logs the key, the body, the ciphertext, a database message or text from the provider. Fastify's request
 *    logger writes method, url, host and remote address only. The default error handler would log `err.message`,
 *    and a JSON syntax error quotes part of the body, so this plugin sets its own scoped error handler that logs
 *    status and Fastify error code only.
 *  - Errors are `{ code }`. The code names the problem; there is no free text.
 */
export async function llmKeysRoutes(app: FastifyInstance, opts: LlmKeysRouteOptions = {}) {
  // `now` = fungsi jam (ms). `limiter` = pembatas percobaan (PUT dan POST /test berbagi satu pembatas per pengguna). `env` = variabel lingkungan tempat BYOK_ENABLED dibaca.
  const now = opts.now ?? Date.now
  // Pembatas percobaan: dari opsi tes, kalau tidak ada buat sendiri.
  const limiter = opts.limiter ?? createAttemptLimiter({ now })
  // Variabel lingkungan: dari opsi tes atau process.env.
  const env = opts.env ?? process.env

  // Penangan galat khusus plugin ini: hanya status 4xx dari Fastify yang dipertahankan (selain itu 500) dan jawabannya hanya `{ code }` tetap. Yang dicatat hanya status dan kode galat Fastify, bukan pesan (pesan JSON rusak bisa mengutip kunci).
  app.setErrorHandler((err: any, request, reply) => {
    // Status: pakai 4xx dari Fastify, selain itu 500.
    const status = typeof err?.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 500 ? err.statusCode : 500
    // Catat penolakan (status dan kode galat saja).
    request.log.warn({ statusCode: status, errCode: err?.code }, 'llm-keys request rejected')
    // Balas hanya `{ code }` yang generik.
    return reply.status(status).send({ code: status >= 500 ? 'internal_error' : 'invalid_request' })
  })  // akhir: app.setErrorHandler((err: any, request, reply) =>

  // Fastify refuses an empty body under `content-type: application/json` (POST /test and DELETE carry none, and
  // browsers' fetch wrappers often set the header anyway). Accept an empty body here; a broken body is refused with
  // a fixed 400 that does not quote it.
  // Mengganti parser JSON bawaan Fastify di lingkup plugin ini. Alasannya (komentar di atas): Fastify menolak badan kosong dengan Content-Type JSON, padahal POST /test dan DELETE tidak punya badan.
  // Parser baru: baca badan sebagai teks (`parseAs: 'string'`), kosong -> `undefined`; berisi -> `JSON.parse`; JSON rusak -> galat 400 tetap yang tidak mengutip badan. Callback `done(err, hasil)` adalah gaya callback Fastify.
  app.removeContentTypeParser('application/json')
  // Parser JSON khusus plugin ini: badan kosong diterima (jadi undefined), JSON rusak ditolak 400. `parseAs: 'string'` =
  // badan dibaca sebagai teks dulu.
  app.addContentTypeParser('application/json', { parseAs: 'string', bodyLimit: LLM_KEY_BODY_LIMIT }, (_req, body, done) => {
    // Badan sebagai teks (bila bukan string, anggap kosong).
    const text = typeof body === 'string' ? body : ''
    // Badan kosong: lanjut tanpa isi.
    if (!text.trim()) return done(null, undefined)
    // Parse JSON dibungkus try.
    try {
      // Teruskan hasil parse ke Fastify.
      done(null, JSON.parse(text))
    // JSON rusak:
    } catch {
      // Buat galat bertipe 400.
      const err: any = new Error('invalid json body')
      err.statusCode = 400  // status HTTP 400
      err.code = 'FST_ERR_CTP_INVALID_JSON_BODY'  // kode galat Fastify standar
      // Kembalikan galat ke Fastify.
      done(err, undefined)
    }  // akhir: catch
  })  // akhir: app.addContentTypeParser('application/json', { parseAs:...

  // Klien Supabase malas: `opts.db` bila ada (tes), kalau tidak dynamic import api/index.ts. `as unknown as LlmKeysDb` = pemaksaan tipe dua langkah karena klien asli jauh lebih besar dari tipe minimal.
  const getDb = async (): Promise<LlmKeysDb> =>
    opts.db ?? ((await import('../index.js')).supabase as unknown as LlmKeysDb)  // db tiruan dari tes atau klien Supabase asli

  // Waktu sekarang berformat ISO (jam bisa diganti oleh tes).
  const isoNow = () => new Date(now()).toISOString()

  // Bentuk kunci yang boleh dikirim ke klien: hanya penyedia, empat karakter terakhir, status, waktu validasi terakhir, dan model. TIDAK ada ciphertext. `?? null` memberi null bila nilai kosong.
  const keyView = (row: {
    provider: string  // penyedia (mis. openai)
    key_last4: string  // empat karakter terakhir kunci
    status: string  // status kunci
    last_validated_at: string | null  // waktu validasi terakhir
    model?: string | null  // model pilihan (opsional)
  }) => ({
    provider: row.provider,  // penyedia
    last4: row.key_last4,  // empat karakter terakhir (bukan kunci utuh)
    status: row.status,  // status
    lastValidatedAt: row.last_validated_at ?? null,  // waktu validasi terakhir atau null
    model: row.model ?? null,  // model atau null
  })  // akhir: ) => (

  // (Penjelasan tambahan.) Penolong galat database seragam: hanya kode galat dan nama operasi ('list', 'update', 'insert', 'find', 'delete') yang dicatat; jawaban ke klien selalu `{ code: 'internal_error' }`.
  /** A database error can quote row values, so only its code is logged. */
  const dbFailure = (request: any, reply: any, op: string, error: any) => {
    // Catat hanya nama operasi dan kode galat database (tanpa nilai baris).
    request.log.error({ op, dbCode: error?.code }, 'llm-keys database error')
    // Balas 500 yang generik.
    return reply.status(500).send({ code: 'internal_error' })
  }  // akhir: const dbFailure = (request: any, reply: any, op: string...

  // GET /api/llm-keys : daftar kunci pengguna (tanpa kunci itu sendiri). Jawaban: `{ enabled, providers, keys }`.
  // Bila fitur dimatikan (env) atau tabel belum dimigrasi (kode Postgres 42P01 atau PostgREST PGRST205), jawabannya `enabled: false` tanpa galat, supaya frontend menyembunyikan fitur.
  // Padanan SQL: SELECT provider, key_last4, status, last_validated_at, updated_at, model FROM user_llm_keys WHERE user_id = :u ORDER BY provider ASC.
  // ---- GET / -------------------------------------------------------------------------------------------------
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.get('/', async (request, reply) => {
    // Pola tiap handler: `userId` dari `request.user` (diisi authMiddleware); kosong dijawab 401 dengan `{ code }`. Semua query di file ini disaring user_id (service role melewati RLS, jadi filter ini satu-satunya pagar antarpengguna).
    const userId = (request as any).user?.id
    // Belum login: balas 401 dengan kode unauthorized.
    if (!userId) return reply.status(401).send({ code: 'unauthorized' })

    // Flag mati: jawab tanpa menyentuh tabel. Tabel `user_llm_keys` belum tentu ada di database yang belum dimigrasi,
    // dan fitur yang dimatikan tidak perlu membaca apa pun (dulu ini 500 `internal_error` untuk setiap pengguna).
    const enabled = byokEnabled(env)
    // Fitur dimatikan: jawab enabled false tanpa membaca tabel.
    if (!enabled) return reply.send({ enabled: false, providers: [...BYOK_PROVIDERS], keys: [] })

    // Klien database.
    const db = await getDb()
    // Query: SELECT provider, key_last4, status, last_validated_at, updated_at, model FROM user_llm_keys WHERE user_id =
    // :u ORDER BY provider ASC.
    const { data, error } = await db
      .from(LLM_KEYS_TABLE)  // FROM user_llm_keys
      .select('provider, key_last4, status, last_validated_at, updated_at, model')  // kolom yang boleh dikirim (tanpa key_encrypted)
      .eq('user_id', userId)  // WHERE user_id = :userId
      .order('provider', { ascending: true })  // ORDER BY provider ASC
    // Tabel belum dimigrasi (42P01 / PGRST205): fitur belum tersedia, bukan galat server.
    if (error && (error.code === '42P01' || error.code === 'PGRST205')) {
      // Tabel belum ada: catat peringatan dan anggap fitur mati.
      request.log.warn({ dbCode: error.code }, 'llm-keys table missing, reporting the feature as disabled')
      return reply.send({ enabled: false, providers: [...BYOK_PROVIDERS], keys: [] })  // jawaban enabled false
    }  // akhir: if (error && (error.code === '42P01' || error.code ===...
    // Galat lain: balas 500 lewat dbFailure.
    if (error) return dbFailure(request, reply, 'list', error)

    // Ubah tiap baris menjadi bentuk yang aman dikirim ke klien.
    const keys = (data ?? []).map((row: any) => ({
      provider: row.provider,  // penyedia
      last4: row.key_last4,  // empat karakter terakhir
      status: row.status,  // status
      lastValidatedAt: row.last_validated_at ?? null,  // waktu validasi terakhir
      updatedAt: row.updated_at ?? null,  // waktu pembaruan
      model: row.model ?? null,  // model
    }))  // akhir: const keys = (data ?? []).map((row: any) => (
    // Kembalikan status fitur, daftar penyedia, dan kunci milik pengguna.
    return reply.send({ enabled: true, providers: [...BYOK_PROVIDERS], keys })
  })  // akhir: app.get('/', async (request, reply) =>

  // PUT /api/llm-keys/:provider : memvalidasi dan menyimpan kunci. Badan: `{ apiKey, model?, consent }`. Jawaban: `{ key: { provider, last4, status, lastValidatedAt, model } }`.
  // Langkah kerja:
  // 1. Cek user, fitur menyala (403), penyedia dikenal dan terverifikasi (400).
  // 2. Persetujuan eksplisit `consent === true` (400 `consent_required`).
  // 3. Cek format kunci dan model; model wajib bagi penyedia yang `requiresModel`.
  // 4. Pastikan server punya kunci enkripsi (500 bila tidak) SEBELUM kunci pengguna dikirim ke penyedia.
  // 5. Konsumsi satu jatah percobaan (429 + Retry-After bila habis).
  // 6. `validateKeyWithProvider` mengetes kunci ke penyedia (400 bila tidak valid, 503 bila penyedia tidak terjangkau).
  // 7. Enkripsi dan simpan: UPDATE dulu; bila tidak ada baris, INSERT; bila INSERT bentrok (kode 23505, permintaan paralel), UPDATE sekali lagi (upsert manual).
  // Efek samping: memanggil API penyedia, menulis user_llm_keys. Kalau diubah: menghapus langkah 4 atau 6 membuat kunci tak sah atau tak bisa dienkripsi tetap diproses; mencatat `apiKey` ke log membocorkan kredensial.
  // ---- PUT /:provider ----------------------------------------------------------------------------------------
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.put('/:provider', { bodyLimit: LLM_KEY_BODY_LIMIT }, async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Belum login: balas 401.
    if (!userId) return reply.status(401).send({ code: 'unauthorized' })
    // Fitur BYOK dimatikan: balas 403.
    if (!byokEnabled(env)) return reply.status(403).send({ code: 'byok_disabled' })

    // Penyedia dari parameter URL `/:provider`.
    const provider = (request.params as any)?.provider
    // Penyedia tidak dikenal: balas 400.
    if (!isByokProvider(provider)) return reply.status(400).send({ code: 'unknown_provider' })
    // A placeholder in the registry has no checked address yet: the key is not looked at, let alone sent anywhere.
    if (!isVerifiedProvider(provider)) return reply.status(400).send({ code: 'provider_unverified' })

    // Badan sebagai objek (bila bukan objek, anggap kosong).
    const body = request.body && typeof request.body === 'object' ? (request.body as Record<string, unknown>) : {}
    // The CV and profile text go to the provider the user picked, possibly abroad: the user must say yes, explicitly.
    if (body.consent !== true) return reply.status(400).send({ code: 'consent_required' })
    // `format.ok === false` dipakai (bukan `!format.ok`) karena tsconfig proyek tidak strict sehingga `!ok` tidak mempersempit tipe gabungan; lihat komentar yang sudah ada. Pola yang sama untuk `modelCheck` dan `attempt`.
    const format = checkKeyFormat(provider, body.apiKey)
    // `=== false` (not `!format.ok`): the project builds with strict off, where `!ok` does not narrow the union.
    if (format.ok === false) return reply.status(400).send({ code: format.code })
    // Kunci yang sudah lolos pemeriksaan bentuk.
    const apiKey = format.key

    // Periksa nama model (opsional).
    const modelCheck = checkModel(body.model)
    // Model tidak sah: balas 400.
    if (modelCheck.ok === false) return reply.status(400).send({ code: modelCheck.code })
    // Model yang lolos pemeriksaan.
    const model = modelCheck.model
    // Penyedia ini mewajibkan model tetapi tidak ada: balas 400.
    if (!model && getByokProvider(provider).requiresModel) return reply.status(400).send({ code: 'model_required' })

    // Fail before the key leaves for the provider when it could not be stored anyway.
    if (!byokEncryptionReady()) {
      // Kunci enkripsi server tidak layak: catat galat.
      request.log.error('llm-keys: BYOK_ENCRYPTION_KEY missing or too short')
      return reply.status(500).send({ code: 'encryption_unavailable' })  // 500 encryption_unavailable
    }  // akhir: if (!byokEncryptionReady())

    // Pakai satu jatah percobaan (10 per pengguna per jam).
    const attempt = limiter.tryConsume(userId)
    // Jatah habis:
    if (attempt.ok === false) {
      return reply.header('Retry-After', String(attempt.retryAfterSec)).status(429).send({ code: 'too_many_attempts' })  // balas 429 dengan header Retry-After
    }

    // Tes kunci ke penyedia (satu panggilan jaringan); hasilnya valid, invalid, atau unavailable.
    const verdict = await validateKeyWithProvider(provider, apiKey, { fetchImpl: opts.fetchImpl })
    // Kunci ditolak penyedia: balas 400.
    if (verdict === 'invalid') return reply.status(400).send({ code: 'key_invalid' })
    // Penyedia tidak bisa dihubungi: balas 503.
    if (verdict === 'unavailable') return reply.status(503).send({ code: 'validation_unavailable' })

    // Kunci terenkripsi, diisi di blok try.
    let keyEncrypted: string
    // Enkripsi dibungkus try.
    try {
      keyEncrypted = encryptByokKey(apiKey, { userId, provider })  // kunci dienkripsi, terikat pada userId dan penyedia
    // Enkripsi gagal:
    } catch {
      request.log.error('llm-keys: encryption failed')  // catat tanpa isi kunci
      return reply.status(500).send({ code: 'encryption_unavailable' })  // 500 encryption_unavailable
    }

    // Satu cap waktu untuk semua kolom waktu.
    const stamp = isoNow()
    // Baris yang akan disimpan.
    const row = {
      key_encrypted: keyEncrypted,  // kunci terenkripsi
      key_last4: keyLast4(apiKey),  // empat karakter terakhir
      status: 'valid',  // status valid
      last_error: null,  // belum ada galat terakhir
      last_validated_at: stamp,  // waktu validasi
      updated_at: stamp,  // waktu pembaruan
      model,  // model
      data_consent_at: stamp,  // waktu persetujuan pemakaian data
    }  // akhir: const row =

    // Klien database.
    const db = await getDb()
    // Upsert on (user_id, provider): update the row when there is one, otherwise insert it. A parallel request can
    // insert between the two steps; the unique constraint then answers 23505 and the update runs once more.
    // `update` adalah fungsi (bukan hasil) supaya bisa dipanggil dua kali: UPDATE pada baris (user_id, provider) dan `.select('id')` mengembalikan id baris yang berubah; daftar kosong berarti belum ada baris, lalu INSERT.
    // Padanan SQL: UPDATE user_llm_keys SET ... WHERE user_id = :u AND provider = :p RETURNING id.
    const update = () =>
      db.from(LLM_KEYS_TABLE).update(row).eq('user_id', userId).eq('provider', provider).select('id')  // UPDATE user_llm_keys SET kolom pada row WHERE user_id = :u AND provider = :p RETURNING id
    // Coba UPDATE dulu.
    let res = await update()
    // Galat database: balas 500.
    if (res.error) return dbFailure(request, reply, 'update', res.error)
    // Tidak ada baris yang berubah berarti kunci belum ada: lakukan INSERT.
    if (!res.data || res.data.length === 0) {
      // INSERT. Spread `...row` menyalin semua kolom nilai (ciphertext, last4, status, dll.) ke objek yang sama. `ins.error?.code === '23505'` = pelanggaran unik: ada permintaan paralel yang menyisipkan lebih dulu.
      const ins = await db.from(LLM_KEYS_TABLE).insert({ user_id: userId, provider, ...row })
      // Kena indeks unik (23505) karena permintaan paralel: ulangi UPDATE.
      if (ins.error?.code === '23505') {
        res = await update()  // ulangi UPDATE
        if (res.error) return dbFailure(request, reply, 'update', res.error)  // gagal: balas 500
      // Galat INSERT lain:
      } else if (ins.error) {
        return dbFailure(request, reply, 'insert', ins.error)  // balas 500
      }
    }  // akhir: if (!res.data || res.data.length === 0)

    // Catat bahwa kunci tersimpan (tanpa isi kunci).
    request.log.info({ provider }, 'llm key stored')
    // Kembalikan ringkasan kunci, tanpa kunci itu sendiri.
    return reply.send({ key: { provider, last4: row.key_last4, status: 'valid', lastValidatedAt: stamp, model } })
  })  // akhir: app.put('/:provider', { bodyLimit: LLM_KEY_BODY_LIMIT }...

  // POST /api/llm-keys/:provider/test : mengetes ulang kunci TERSIMPAN dan mencatat hasilnya. Jawaban: `{ result: 'valid' | 'invalid' | 'unavailable', key }`.
  // Langkah: cek user, fitur, penyedia; baca baris (di sinilah `key_encrypted` dipilih); 404 bila tidak ada; konsumsi jatah percobaan; dekripsi; tes ke penyedia; bila hasil 'unavailable' tidak ada yang diubah; selain itu UPDATE status ('valid' atau 'invalid') dan waktu validasi.
  // ---- POST /:provider/test ----------------------------------------------------------------------------------
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.post('/:provider/test', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Belum login: balas 401.
    if (!userId) return reply.status(401).send({ code: 'unauthorized' })
    // Fitur BYOK dimatikan: balas 403.
    if (!byokEnabled(env)) return reply.status(403).send({ code: 'byok_disabled' })

    // Penyedia dari parameter URL `/:provider`.
    const provider = (request.params as any)?.provider
    // Penyedia tidak dikenal: balas 404.
    if (!isByokProvider(provider)) return reply.status(404).send({ code: 'not_found' })

    // Klien database.
    const db = await getDb()
    // The one place that selects key_encrypted: the stored key has to be decrypted to be checked again.
    const found = await db
      .from(LLM_KEYS_TABLE)  // FROM user_llm_keys
      .select('key_encrypted, key_last4, status, last_validated_at, model')  // kolom yang dibaca, termasuk key_encrypted
      .eq('user_id', userId)  // WHERE user_id = :userId
      .eq('provider', provider)  // AND provider = :provider
      .maybeSingle()  // 0 atau 1 baris
    // Galat database: balas 500.
    if (found.error) return dbFailure(request, reply, 'find', found.error)
    // Tidak ada kunci tersimpan: balas 404.
    if (!found.data) return reply.status(404).send({ code: 'not_found' })

    // Pakai satu jatah percobaan.
    const attempt = limiter.tryConsume(userId)
    // Jatah habis:
    if (attempt.ok === false) {
      return reply.header('Retry-After', String(attempt.retryAfterSec)).status(429).send({ code: 'too_many_attempts' })  // balas 429 dengan header Retry-After
    }

    // Kunci asli hasil dekripsi.
    let apiKey: string
    // Dekripsi dibungkus try.
    try {
      apiKey = decryptByokKey(found.data.key_encrypted, { userId, provider })  // dekripsi terikat pada userId dan penyedia
    // Dekripsi gagal:
    } catch {
      request.log.error({ provider }, 'llm-keys: stored key could not be decrypted')  // catat tanpa isi kunci
      return reply.status(500).send({ code: 'encryption_unavailable' })  // 500 encryption_unavailable
    }

    // Tes ulang kunci ke penyedia.
    const result = await validateKeyWithProvider(provider, apiKey, { fetchImpl: opts.fetchImpl })
    // Penyedia tidak bisa dihubungi: jangan ubah database, kembalikan hasilnya.
    if (result === 'unavailable') {
      return reply.send({ result, key: keyView({ provider, ...found.data }) })  // hasil tanpa mengubah baris
    }

    // Satu cap waktu untuk kolom waktu.
    const stamp = isoNow()
    // Status baru: valid atau invalid.
    const status = result === 'valid' ? 'valid' : 'invalid'
    // Kolom yang diubah.
    const patch = {
      status,  // status baru
      last_error: result === 'valid' ? null : 'key_invalid',  // catatan galat bila tidak valid
      last_validated_at: stamp,  // waktu validasi
      updated_at: stamp,  // waktu pembaruan
    }  // akhir: const patch =
    // key_encrypted filter: if the user replaced the key during the 8 s check, the old result must not land on the new row.
    // Kondisi `.eq('key_encrypted', ...)` pada UPDATE mencegah tabrakan: bila pengguna mengganti kunci selagi tes berjalan (sampai 8 detik), hasil tes kunci lama tidak menimpa baris kunci baru.
    const upd = await db
      .from(LLM_KEYS_TABLE)  // UPDATE user_llm_keys
      .update(patch)  // SET kolom pada patch
      .eq('user_id', userId)  // WHERE user_id = :userId
      .eq('provider', provider)  // AND provider = :provider
      .eq('key_encrypted', found.data.key_encrypted)  // AND key_encrypted masih sama (kunci tidak diganti selama tes)
    // Galat database: balas 500.
    if (upd.error) return dbFailure(request, reply, 'update', upd.error)

    // Catat hasil tes (tanpa isi kunci).
    request.log.info({ provider, result }, 'llm key tested')
    // Kembalikan hasil tes dan ringkasan kunci.
    return reply.send({
      result,  // hasil tes
      key: keyView({ provider, key_last4: found.data.key_last4, status, last_validated_at: stamp, model: found.data.model }),  // ringkasan kunci terbaru
    })
  })  // akhir: app.post('/:provider/test', async (request, reply) =>

  // DELETE /api/llm-keys/:provider : menghapus kunci (baris benar-benar dihapus). Tetap berjalan walau fitur dimatikan. Penyedia tidak dikenal dijawab `{ deleted: false }` tanpa galat. Padanan SQL: DELETE FROM user_llm_keys WHERE user_id = :u AND provider = :p RETURNING id; `deleted` = ada baris yang terhapus.
  // ---- DELETE /:provider -------------------------------------------------------------------------------------
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.delete('/:provider', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Belum login: balas 401.
    if (!userId) return reply.status(401).send({ code: 'unauthorized' })

    // Penyedia dari parameter URL `/:provider`.
    const provider = (request.params as any)?.provider
    // Penyedia tidak dikenal: balas deleted false.
    if (!isByokProvider(provider)) return reply.send({ deleted: false })

    // Klien database.
    const db = await getDb()
    // Hapus: DELETE FROM user_llm_keys WHERE user_id = :u AND provider = :p RETURNING id.
    const { data, error } = await db
      .from(LLM_KEYS_TABLE)  // FROM user_llm_keys
      .delete()  // DELETE
      .eq('user_id', userId)  // WHERE user_id = :userId
      .eq('provider', provider)  // AND provider = :provider
      .select('id')  // RETURNING id
    // Galat database: balas 500.
    if (error) return dbFailure(request, reply, 'delete', error)
    // Kembalikan true bila ada baris yang terhapus.
    return reply.send({ deleted: Array.isArray(data) && data.length > 0 })
  })  // akhir: app.delete('/:provider', async (request, reply) =>
}  // akhir: export async function llmKeysRoutes(app: FastifyInstanc...
