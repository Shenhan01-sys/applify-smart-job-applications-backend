// Tipe Fastify (`FastifyInstance` = lingkup server tempat rute dipasang; `FastifyPluginOptions` = tipe opsi plugin).
/*
 * RUTE OTOMASI (api/routes/automation.ts)
 *
 * PERAN FILE
 * Kumpulan endpoint di bawah /api/automation yang dipakai halaman Pengaturan Agen, halaman Lowongan, dan riwayat log di
 * frontend: membaca dan menyimpan pengaturan otomasi pengguna (GET/PUT /settings), membaca log lamaran (GET /logs), membaca
 * dan menambah antrean tugas (GET/POST /queue), dan mencari lowongan lintas portal (POST /search).
 *
 * POSISI DI ALUR APPLIFY
 * - Pemanggil: frontend (src/services/automationApi.ts dan sejenisnya). Didaftarkan di api/index.ts dengan prefix
 *   `/api/automation` di dalam blok ber-auth, jadi `request.user` sudah ada.
 * - Memanggil: services/automation.service.ts (pencarian lowongan lintas sumber lewat klien MCP di folder mcp/, lalu simpan ke
 *   tabel jobs), services/queue.service.ts (memasukkan tugas ke automation_queue), services/automation-settings.ts
 *   (daftar putih kolom pengaturan), services/extension-planner.ts (membuang cache konteks ekstensi), serta Supabase langsung
 *   untuk tabel user_automation_settings, application_logs, dan automation_queue.
 * - Hasilnya dipakai: halaman /jobs (hasil pencarian), worker (membaca automation_queue), dan ekstensi (membaca pengaturan).
 *
 * ANALOGI LARAVEL
 * File ini setara `AutomationController` dengan lima method (settings, updateSettings, logs, queue, search, addToQueue) beserta
 * baris-baris routes/api.php-nya. Query Supabase setara Eloquent: `UserAutomationSetting::where('user_id', $id)->first()`.
 * `sanitizeSettingsPatch` setara `$request->only([...daftar kolom])` / `$fillable` di model Laravel (mass assignment protection).
 *
 * SIKLUS REQUEST FASTIFY UNTUK RUTE DI FILE INI
 * request masuk -> onRequest (CORS, penjaga JSON kosong) -> parsing badan JSON / query string -> preHandler `authMiddleware`
 * -> handler (validasi manual di dalam handler, lalu panggil service atau Supabase) -> objek yang di-return jadi JSON ->
 * onSend (header keamanan) -> respons. Bila handler memanggil `reply.status(...).send(...)` lalu `return`, jawaban itu yang dikirim.
 *
 * DAFTAR ISI
 * - `AutomationRoutesOptions` : opsi plugin untuk tes (`db`, `service` tiruan).
 * - `automationRoutes` : plugin yang mendaftarkan semua rute di bawah.
 *   - GET /settings : baca pengaturan otomasi milik pengguna.
 *   - PUT /settings : simpan pengaturan (hanya kolom daftar putih).
 *   - GET /logs : riwayat application_logs, dengan paging dan filter.
 *   - GET /queue : isi automation_queue milik pengguna.
 *   - POST /search : cari lowongan lintas portal, beri skor, simpan ke tabel jobs.
 *   - POST /queue : tambah tugas ke antrean (jenis tugas dibatasi daftar izin).
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * - "Kenapa PUT /settings tidak langsung `update(request.body)`?" Rute menulis dengan kunci service-role yang melewati RLS.
 *   Kalau badan disebar langsung, klien bisa mengirim `user_id` orang lain atau kolom yang tidak boleh diubah.
 *   `sanitizeSettingsPatch` hanya meloloskan kolom daftar putih dan memaksa tipenya; `user_id` selalu diisi server dari token.
 * - "Kenapa semua query diberi `.eq('user_id', userId)`?" Karena klien Supabase di server memakai service role (tanpa RLS),
 *   filter ini satu-satunya pagar antarpengguna. Menghapusnya membuat satu pengguna bisa membaca log dan antrean pengguna lain.
 * - "Apa yang terjadi kalau klien mengirim `job_type: 'company_insight'` ke POST /queue?" Ditolak 400 `job_type_not_allowed`
 *   oleh `queueService.addUserJob`, karena jenis itu hanya untuk sistem (biaya LLM global). Prioritas tugas juga selalu
 *   ditentukan server, tidak diambil dari badan permintaan.
 */
import { FastifyInstance, FastifyPluginOptions } from 'fastify'
// `automationService` = objek tunggal pencari lowongan (memanggil klien MCP tiap portal, memberi skor relevansi, menyimpan ke jobs).
// `SearchInputError` = kelas galat untuk masukan pencarian yang kurang (mis. tanpa kata kunci); dijawab 400.
import { automationService, SearchInputError } from '../../services/automation.service.js'
// `queueService` = objek tunggal yang menulis tugas ke tabel automation_queue (dipakai POST /queue lewat `addUserJob`).
import { queueService } from '../../services/queue.service.js'
// Mengubah galat bisnis antrean (persetujuan tidak sah 403, konflik 409, payload salah 400) menjadi `{ statusCode, body }`; `null` bila bukan salah klien.
import { clientErrorReply } from '../../services/queue-guard.js'
// Membuang cache konteks perencana ekstensi (masa berlaku 90 detik) untuk satu pengguna, supaya data pribadi yang baru disimpan langsung dipakai.
import { invalidatePlannerContextCache } from '../../services/extension-planner.js'
// Dari services/automation-settings.ts: `isMissingColumnError` = apakah galat database berarti "kolom belum ada";
// `OPTIONAL_SETTINGS_COLUMNS` = kolom yang baru ada setelah migrasi tertentu (saat ini `extension_auto_use`);
// `sanitizeSettingsPatch` = menyaring badan permintaan menjadi objek yang hanya berisi kolom boleh-edit dengan tipe yang benar.
import {
  isMissingColumnError,  // cek apakah galat database berarti "kolom belum ada"
  OPTIONAL_SETTINGS_COLUMNS,  // daftar kolom opsional yang baru ada setelah migrasi
  sanitizeSettingsPatch,  // saring badan permintaan menjadi objek kolom yang boleh diedit
} from '../../services/automation-settings.js'

// Opsi plugin. Menambah dua properti opsional ke `FastifyPluginOptions` (kata kunci `extends`). Dua-duanya hanya diisi tes
// (dependency injection) supaya tes tidak butuh Supabase atau portal sungguhan.
export interface AutomationRoutesOptions extends FastifyPluginOptions {
  /** Hanya tes yang mengisinya. Produksi memakai klien service-role dari api/index.ts (dimuat saat dipakai). */
  db?: any
  /** Hanya tes yang mengisinya. Produksi memakai automationService. */
  service?: { searchJobs: (params: any) => Promise<any> }
}  // akhir: export interface AutomationRoutesOptions extends Fastif...

/**
 * Plugin Fastify untuk kelompok /api/automation (didaftarkan di api/index.ts dengan prefix itu).
 * Parameter: `app` (lingkup server), `opts` (opsi; bawaan `{}` bila tidak diberi).
 * Nilai kembali: Promise kosong; efeknya mendaftarkan enam rute.
 * Efek samping saat plugin dimuat: tidak ada. Efek baru terjadi saat tiap rute dipanggil (baca/tulis Supabase).
 */
export async function automationRoutes(
  app: FastifyInstance,  // instance Fastify tempat rute dipasang
  opts: AutomationRoutesOptions = {}  // opsi untuk tes
) {
  // Dimuat di dalam handler agar meng-import file ini di tes tidak menyalakan server.
  // `getDb` = fungsi kecil untuk mendapat klien Supabase. `opts.db ?? ...` : pakai `db` tiruan bila diberikan (tes); bila tidak,
  // muat klien asli lewat dynamic import `import('../index.js')`. Dibuat malas (di dalam handler) agar meng-import file ini di
  // tes tidak menyalakan server. Hasil `any` karena klien tiruan di tes bentuknya bebas.
  const getDb = async (): Promise<any> => opts.db ?? (await import('../index.js')).supabase

  // GET /api/automation/settings
  // Mengembalikan satu baris pengaturan otomasi pengguna (data pribadi untuk mengisi formulir, preferensi pencarian, dst.) atau `{}` bila belum ada.
  // Padanan SQL: SELECT * FROM user_automation_settings WHERE user_id = :userId LIMIT 1.
  // Galat 500 dengan `code: 'settings_load_failed'` bila database bermasalah.
  // Get user's automation settings
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.get('/settings', async (request, reply) => {
    // Setiap handler di file ini mulai dengan pola yang sama: ambil id pengguna dari `request.user` (diisi authMiddleware), tolak 401 bila
    // kosong. `(request as any)` melewati pengecekan tipe karena `user` ditambahkan manual. Pola ini lalu dipakai sebagai filter `user_id` pada semua query.
    const userId = (request as any).user?.id
    // Kalau userId kosong berarti pengguna belum login (token tidak sah), jadi hentikan di sini.
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })  // balas 401 Unauthorized
    }

    // Klien Supabase; di file ini variabelnya bernama `supabase`.
    const supabase = await getDb()
    // Query: SELECT * FROM user_automation_settings WHERE user_id = :u LIMIT 1. Hasilnya dipecah menjadi `data` (baris)
    // dan `error`.
    const { data, error } = await supabase
      .from('user_automation_settings')  // FROM user_automation_settings
      .select('*')  // SELECT * (semua kolom)
      .eq('user_id', userId)  // WHERE user_id = :userId (hanya milik pengguna ini)
      // `.maybeSingle()` = harapkan 0 atau 1 baris: bila tidak ada, `data` bernilai null tanpa galat (berbeda dengan `.single()` yang menganggap 0 baris sebagai galat).
      .maybeSingle()

    // PGRST116 = kode galat PostgREST untuk "hasil bukan tepat satu baris". Kode itu diabaikan di sini (dianggap "belum ada pengaturan"), galat lain dicatat dan dijawab 500.
    if (error && error.code !== 'PGRST116') {
      // Galat database selain "bukan tepat satu baris": catat kode Postgres dan pesannya ke log.
      request.log.error({ dbCode: error.code, err: String(error.message ?? '') }, 'automation settings read failed')
      return reply.status(500).send({ error: 'Pengaturan belum bisa dimuat. Coba lagi.', code: 'settings_load_failed' })  // 500 settings_load_failed
    }  // akhir: if (error && error.code !== 'PGRST116')

    // Sebelum migrasi DRAFT_2026-11-24b kolom `extension_auto_use` belum ada: dianggap mati.
    // Spread `...data` menyalin semua kolom baris; `extension_auto_use: false` ditaruh DI DEPAN sebagai nilai bawaan, sehingga bila kolomnya
    // ada di `data`, nilai database yang menang. Berguna bila kolom itu belum ada di database lama.
    return data ? { extension_auto_use: false, ...data } : {}
  })  // akhir: app.get('/settings', async (request, reply) =>

  // PUT /api/automation/settings
  // Parameter: badan JSON berisi kolom pengaturan. Jawaban: baris pengaturan terbaru (atau `{}`).
  // Langkah kerja:
  // 1. Ambil userId; saring badan dengan `sanitizeSettingsPatch` (daftar putih + paksa tipe).
  // 2. Cari apakah pengguna sudah punya baris (`select id ... maybeSingle`).
  // 3. Fungsi `write` memilih UPDATE (bila baris ada) atau INSERT (bila belum). Ini "upsert" manual. Alasan tidak memakai `upsert()` Supabase tidak tercatat di kode.
  // 4. Bila gagal karena kolom opsional belum ada di database, ulangi tanpa kolom itu.
  // 5. Buang cache konteks ekstensi, lalu kembalikan baris yang tersimpan.
  // Efek samping: INSERT atau UPDATE pada user_automation_settings; membuang cache perencana ekstensi.
  // Kalau diubah: menyebar `request.body` langsung ke insert/update membuka celah menimpa `user_id`; menghapus langkah 5 membuat
  // data baru baru terpakai ekstensi setelah cache 90 detik habis.
  // Update automation settings.
  // Hanya kolom yang boleh diedit pengguna yang ditulis (daftar putih di automation-settings.ts): badan permintaan
  // tidak pernah disebar ke insert/update, karena penulisan memakai kunci service-role.
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.put('/settings', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Kalau userId kosong berarti pengguna belum login (token tidak sah), jadi hentikan di sini.
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })  // balas 401 Unauthorized
    }

    // Klien Supabase.
    const supabase = await getDb()
    // Saring badan permintaan (sanitizeSettingsPatch di services/automation-settings.ts) menjadi kolom yang boleh diedit
    // dengan tipe benar.
    const patch = sanitizeSettingsPatch(request.body)

    // Cek apakah pengguna sudah punya baris pengaturan: SELECT id FROM user_automation_settings WHERE user_id = :u.
    const { data: existing, error: lookupError } = await supabase
      .from('user_automation_settings')  // FROM user_automation_settings
      .select('id')  // SELECT id
      .eq('user_id', userId)  // WHERE user_id = :userId
      .maybeSingle()  // 0 atau 1 baris
    // Galat pencarian (selain "bukan tepat satu baris"): catat lalu balas 500.
    if (lookupError && lookupError.code !== 'PGRST116') {
      request.log.error({ dbCode: lookupError.code, err: String(lookupError.message ?? '') }, 'automation settings lookup failed')  // catat galat dengan kode Postgres
      return reply.status(500).send({ error: 'Pengaturan belum bisa disimpan. Coba lagi.', code: 'settings_save_failed' })  // 500 settings_save_failed
    }

    // `write` = fungsi penolong (closure) yang menangkap `existing`, `supabase`, dan `userId`. `Record<string, unknown>` = objek dengan kunci string dan nilai apa pun.
    // Setara SQL: `UPDATE user_automation_settings SET ..., updated_at = now() WHERE user_id = :userId` bila baris ada,
    // atau `INSERT INTO user_automation_settings (..., user_id) VALUES (...)` bila belum. `.select()` di ujung membuat Supabase mengembalikan baris hasilnya.
    const write = (values: Record<string, unknown>) =>
      existing  // baris pengaturan sudah ada?
        ? supabase  // ya: UPDATE
            .from('user_automation_settings')  // tabel user_automation_settings
            .update({ ...values, updated_at: new Date().toISOString() })  // SET kolom dari values + updated_at = sekarang
            .eq('user_id', userId)  // WHERE user_id = :userId
            .select()  // RETURNING * (lewat .select)
        : supabase  // belum: INSERT
            .from('user_automation_settings')  // tabel user_automation_settings
            .insert({ ...values, user_id: userId })  // VALUES kolom dari values + user_id
            .select()  // RETURNING *

    // `let` karena hasilnya mungkin diganti oleh percobaan ulang di bawah.
    let result = await write(patch)
    // Kolom opsional (extension_auto_use) belum ada sebelum migrasi dijalankan: ulangi tanpa kolom itu.
    if (result.error && isMissingColumnError(result.error)) {
      // Salin objek (spread) agar `patch` asli tidak berubah, lalu hapus kolom opsional satu per satu dengan `delete`.
      const withoutOptional = { ...patch }
      // Penanda apakah ada kolom opsional yang dibuang.
      let dropped = false
      // Telusuri tiap nama kolom opsional (saat ini extension_auto_use).
      for (const col of OPTIONAL_SETTINGS_COLUMNS) {
        // Kalau kolom itu ada di patch, buang dari salinan.
        if (col in withoutOptional) {
          delete withoutOptional[col]  // buang kolom dari salinan patch
          dropped = true  // catat bahwa ada yang dibuang
        }
      }  // akhir: for (const col of OPTIONAL_SETTINGS_COLUMNS)
      // Ada yang dibuang: tulis ulang tanpa kolom itu. Bila tidak ada yang dibuang, galat aslinya tetap dipakai.
      if (dropped) result = await write(withoutOptional)
    }  // akhir: if (result.error && isMissingColumnError(result.error))

    // Penulisan tetap gagal: catat lalu balas 500.
    if (result.error) {
      request.log.error({ dbCode: result.error.code, err: String(result.error.message ?? '') }, 'automation settings save failed')  // catat galat
      return reply.status(500).send({ error: 'Pengaturan belum bisa disimpan. Coba lagi.', code: 'settings_save_failed' })  // 500 settings_save_failed
    }

    // STATUS REQ-053: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/automation-settings.test.ts) | E2E BELUM
    // Data pribadi yang baru diisi di Pengaturan (atau form inline kartu persetujuan) harus langsung dipakai perencana
    // ekstensi, bukan menunggu cache konteks 90 detik habis.
    invalidatePlannerContextCache(userId)

    // Baris hasil tulis (elemen pertama array); `?.` aman bila kosong.
    const row = result.data?.[0]
    // Kembalikan baris itu, dengan extension_auto_use = false bila kolomnya belum ada; `{}` bila tidak ada baris.
    return row ? { extension_auto_use: false, ...row } : {}
  })  // akhir: app.put('/settings', async (request, reply) =>

  // GET /api/automation/logs
  // Query string: `limit` (bawaan 50), `offset` (bawaan 0), `action`, `status` (filter opsional). Jawaban: array baris application_logs terbaru lebih dulu.
  // Padanan SQL: SELECT * FROM application_logs WHERE user_id = :userId [AND action = :action] [AND status = :status]
  // ORDER BY created_at DESC LIMIT :limit OFFSET :offset.
  // Catatan: `limit` dari klien tidak dibatasi nilai maksimumnya di kode ini.
  // Get application logs
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.get('/logs', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Kalau userId kosong berarti pengguna belum login (token tidak sah), jadi hentikan di sini.
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })  // balas 401 Unauthorized
    }

    // Destructuring dengan nilai bawaan: bila `limit` tidak dikirim, jadi 50. Nilai dari query string selalu berupa teks, maka dikonversi dengan `Number(...)` di bawah.
    const { limit = 50, offset = 0, action, status } = request.query as any

    // Klien Supabase.
    const supabase = await getDb()
    // Mulai merakit query (`let` karena filter bisa ditambah di bawah): SELECT * FROM application_logs WHERE user_id =
    // :u ORDER BY created_at DESC LIMIT/OFFSET.
    let query = supabase
      .from('application_logs')  // FROM application_logs
      .select('*')  // SELECT *
      .eq('user_id', userId)  // WHERE user_id = :userId
      .order('created_at', { ascending: false })  // ORDER BY created_at DESC (terbaru dulu)
      // `.range(from, to)` memakai indeks inklusif: offset 0 dan limit 50 menjadi range(0, 49) = 50 baris pertama.
      .range(Number(offset), Number(offset) + Number(limit) - 1)

    // Query dirakit bertahap (query builder): filter hanya ditambahkan bila parameternya dikirim. Mirip `->when($action, fn($q) => $q->where('action', $action))` di Laravel.
    if (action) query = query.eq('action', action)
    // Filter status: AND status = :status, hanya bila dikirim.
    if (status) query = query.eq('status', status)

    // Jalankan query yang sudah dirakit.
    const { data, error } = await query

    // Galat database: catat lalu balas 500.
    if (error) {
      request.log.error({ dbCode: error.code, err: String(error.message ?? '') }, 'application logs read failed')  // catat galat
      return reply.status(500).send({ error: 'Log belum bisa dimuat. Coba lagi.', code: 'logs_load_failed' })  // 500 logs_load_failed
    }

    // Kembalikan array log.
    return data
  })  // akhir: app.get('/logs', async (request, reply) =>

  // GET /api/automation/queue
  // Query string: `status` (opsional). Jawaban: tugas antrean milik pengguna, diurut menurut `scheduled_at` naik.
  // Padanan SQL: SELECT * FROM automation_queue WHERE user_id = :userId [AND status = :status] ORDER BY scheduled_at ASC.
  // Get queue status
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.get('/queue', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Kalau userId kosong berarti pengguna belum login (token tidak sah), jadi hentikan di sini.
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })  // balas 401 Unauthorized
    }

    // Ambil filter status dari query string (opsional).
    const { status } = request.query as any

    // Klien Supabase.
    const supabase = await getDb()
    // Mulai merakit query: SELECT * FROM automation_queue WHERE user_id = :u ORDER BY scheduled_at ASC.
    let query = supabase
      .from('automation_queue')  // FROM automation_queue
      .select('*')  // SELECT *
      .eq('user_id', userId)  // WHERE user_id = :userId
      .order('scheduled_at', { ascending: true })  // ORDER BY scheduled_at ASC (yang paling awal dijadwalkan dulu)

    // Filter status: AND status = :status, hanya bila dikirim.
    if (status) query = query.eq('status', status)

    // Jalankan query.
    const { data, error } = await query

    // Galat database: catat lalu balas 500.
    if (error) {
      request.log.error({ dbCode: error.code, err: String(error.message ?? '') }, 'queue read failed')  // catat galat
      return reply.status(500).send({ error: 'Antrean belum bisa dimuat. Coba lagi.', code: 'queue_load_failed' })  // 500 queue_load_failed
    }

    // Kembalikan array tugas antrean.
    return data
  })  // akhir: app.get('/queue', async (request, reply) =>

  // POST /api/automation/search : jalur yang dipakai tombol "Cari lowongan baru" di /jobs.
  // Langkah kerja di handler:
  // 1. Ambil userId; baca badan (`?? {}` agar badan kosong tidak membuat galat).
  // 2. Bersihkan masukan: `platforms` harus array dan diubah ke huruf kecil; `limit` dibatasi 1..100 per sumber; `pages` dibatasi 1..5 dan dibulatkan ke bawah.
  // 3. `persist: body.persist !== false` berarti bawaan TRUE (hasil disimpan ke tabel jobs) kecuali klien mengirim persis `false`.
  // 4. Panggil `automationService.searchJobs` (atau `opts.service` di tes). Service itu yang menjalankan klien MCP tiap portal
  //    (folder mcp/), menyaring blacklist/tipe kerja, memberi skor relevansi, lalu menyimpan ke jobs.
  // 5. Susun jawaban: format baru (`jobs`, `total`, `stats`, `hints`, `ingest`, `query`, `durationMs`) plus format lama (`results`, `total_jobs`) demi kompatibilitas.
  // Galat: `SearchInputError` (mis. kata kunci kosong dan profil kosong) dijawab 400 dengan pesan yang bisa ditindaklanjuti; galat lain 500.
  // Kalau diubah: menaikkan batas `limit`/`pages` membuat pencarian lebih lama dan membebani portal; mengganti `persist` bawaan ke false membuat hasil tidak muncul di /jobs.
  // Cari & agregasi lowongan lintas sumber (klien MCP) -> ranking relevansi -> simpan ke tabel jobs.
  // Body: { keywords?, location? (kosong = Pengaturan Agen, lalu bawaan 'Indonesia, Remote' = Indonesia atau remote yang tidak
  //         dibatasi ke negara lain; 'any' = tanpa filter; daftar dipisah koma), platforms?: string[],
  //         companies?: { [platform]: string[] }, persist?: boolean (default true), limit?: number }
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.post('/search', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Kalau userId kosong berarti pengguna belum login (token tidak sah), jadi hentikan di sini.
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })  // balas 401 Unauthorized
    }

    // `??` (nullish coalescing) memberi objek kosong bila badan tidak ada, supaya `body.platforms` dst. tidak melempar galat.
    const body = (request.body ?? {}) as any
    // Ternary: bila `platforms` benar-benar array, ubah tiap elemen jadi teks huruf kecil; kalau bukan array hasilnya `undefined` (artinya semua platform bawaan).
    const platforms = Array.isArray(body.platforms)
      ? body.platforms.map((p: any) => String(p).toLowerCase())  // ubah tiap elemen jadi teks huruf kecil
      : undefined  // bukan array: undefined (pakai semua platform bawaan)
    // `Number(undefined)` menghasilkan NaN; NaN dan angka <= 0 ditolak oleh `Number.isFinite(limit) && limit > 0` di bawah sehingga hasilnya undefined (pakai bawaan service).
    const limit = Number(body.limit)
    // Jumlah halaman yang diminta; NaN atau angka nol ke bawah akan dibuang di bawah.
    const pages = Number(body.pages)

    // Pencarian dibungkus try karena SearchInputError (masukan kurang) harus dijawab 400.
    try {
      // Jalankan pencarian (automationService.searchJobs di services/automation.service.ts; `opts.service` hanya diisi
      // tes). Hasil: lowongan, statistik per platform, petunjuk.
      const result = await (opts.service ?? automationService).searchJobs({
        userId,  // pengguna yang mencari
        // Setiap bidang dari klien dicek tipenya sebelum diteruskan (validasi manual). Nilai bertipe salah dibuang menjadi `undefined`, tidak ditolak.
        keywords: typeof body.keywords === 'string' ? body.keywords : undefined,
        location: typeof body.location === 'string' ? body.location : undefined,  // lokasi (teks) atau undefined
        platforms,  // daftar platform (undefined = semua)
        companies: body.companies && typeof body.companies === 'object' ? body.companies : undefined,  // daftar perusahaan untuk portal ATS (objek) atau undefined
        persist: body.persist !== false,  // simpan hasil ke tabel jobs kecuali klien mengirim false
        limitPerSource: Number.isFinite(limit) && limit > 0 ? Math.min(limit, 100) : undefined,  // batas lowongan per sumber, maksimal 100
        pages: Number.isFinite(pages) && pages > 0 ? Math.min(Math.floor(pages), 5) : undefined,  // jumlah halaman, dibulatkan ke bawah, maksimal 5
      })  // akhir: const result = await (opts.service ?? automationService...

      // Bentuk lama ({ results: [{platform, jobs}], total_jobs }) tetap disertakan demi kompatibilitas.
      // Menyusun bentuk lama: untuk tiap platform di `stats`, kelompokkan lowongan dengan `platform` yang sama (`filter`). Hanya untuk kompatibilitas klien lama.
      const results = result.stats.map((s) => ({
        platform: s.platform,  // nama platform
        jobs: result.jobs.filter((j) => j.platform === s.platform),  // lowongan milik platform itu
        errors: s.errors,  // galat pencarian di platform itu
      }))  // akhir: const results = result.stats.map((s) => (

      // Kembalikan hasil pencarian ke frontend.
      return {
        jobs: result.jobs,  // daftar lowongan
        total: result.total,  // jumlah total
        results,  // bentuk lama per platform
        total_jobs: result.total,  // jumlah total (nama lama)
        stats: result.stats,  // statistik per platform
        // Petunjuk cara melonggarkan pencarian bila hasil sedikit (lokasi terlalu sempit, kata jabatan tidak ada di judul).
        hints: result.hints ?? [],
        ingest: result.ingest,  // ringkasan penyimpanan ke database
        query: result.query,  // kata kunci dan lokasi yang akhirnya dipakai
        durationMs: result.durationMs,  // lama pencarian dalam milidetik
      }  // akhir: return
    // Tangkap galat dari pencarian.
    } catch (err: any) {
      // Masukan kurang (mis. belum ada kata kunci dan profil kosong): 400 dengan pesan yang bisa ditindaklanjuti.
      // `instanceof` memeriksa apakah galat berasal dari kelas `SearchInputError` (galat masukan, bukan galat server).
      if (err instanceof SearchInputError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })  // 400 dengan kode dari SearchInputError
      }
      // Galat tak terduga: catat lengkap di log.
      request.log.error(err)
      return reply.status(500).send({ error: err?.message ?? 'Search failed' })  // 500 dengan pesan galat
    }  // akhir: catch (err: any)
  })  // akhir: app.post('/search', async (request, reply) =>

  // POST /api/automation/queue
  // Badan: `{ job_type, payload }`. Jawaban: baris antrean yang dibuat (hasil `queueService.addUserJob`).
  // Langkah kerja: ambil `job_type` dan `payload` (properti `priority` dari klien sengaja diabaikan), lalu serahkan ke
  // `addUserJob`, yang menolak jenis tugas di luar daftar izin dan melewatkan payload ke guard persetujuan (klien tidak bisa menyetel `approved`).
  // Galat klien (400/403/409) diterjemahkan `clientErrorReply`; galat lain 500 dengan `code: 'queue_add_failed'`.
  // Kalau diubah: membaca `priority` dari badan membuat pengguna bisa menyerobot antrean worker (worker mengurutkan menurut priority).
  // Add job to queue
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.post('/queue', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Kalau userId kosong berarti pengguna belum login (token tidak sah), jadi hentikan di sini.
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })  // balas 401 Unauthorized
    }

    // `priority` dari klien sengaja tidak dibaca: prioritas ditentukan server per job type (addUserJob),
    // dan job_type di luar daftar izin (mis. company_insight) ditolak 400 (job_type_not_allowed).
    const { job_type, payload } = (request.body ?? {}) as any

    // Same guard as /api/queue/apply: the client cannot set `approved`, email_apply needs a verified approval
    // row (403), and its apply_email must be one plain address (400, invalid_apply_email).
    try {
      // `return await` di dalam `try` penting: tanpa `await`, galat dari Promise tidak tertangkap oleh `catch` di bawahnya.
      return await queueService.addUserJob(userId, job_type, payload)
    // Tangkap galat dari antrean.
    } catch (error: any) {
      // Ubah galat bisnis (persetujuan tidak sah, konflik, payload salah) menjadi status dan badan siap kirim; null bila
      // bukan salah klien.
      const clientError = clientErrorReply(error)
      // Kalau galat salah klien, balas dengan status dan badan siap kirim itu (403, 409, atau 400).
      if (clientError) return reply.status(clientError.statusCode).send(clientError.body)
      // Galat lain: catat di log.
      request.log.error({ err: String(error?.message ?? error) }, 'queue add failed')
      return reply.status(500).send({ error: 'Pekerjaan belum bisa dimasukkan ke antrean. Coba lagi.', code: 'queue_add_failed' })  // 500 queue_add_failed
    }  // akhir: catch (error: any)
  })  // akhir: app.post('/queue', async (request, reply) =>
}  // akhir: 
