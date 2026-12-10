/*
 * MIDDLEWARE AUTENTIKASI (api/middleware/auth.ts)
 *
 * PERAN FILE
 * Memeriksa token login pengguna pada setiap permintaan ke rute yang dilindungi. Frontend mengirim header
 * `Authorization: Bearer <JWT>` (JWT = JSON Web Token, token yang diterbitkan Supabase Auth saat pengguna login).
 * Middleware ini menanyakan token itu ke Supabase Auth; kalau sah, data pengguna disimpan di `request.user` supaya handler
 * rute tahu siapa yang memanggil. Kalau tidak sah, permintaan dihentikan dengan 401 (token salah) atau 503 (Supabase Auth
 * tidak terjangkau) dan handler rute tidak pernah dijalankan.
 *
 * POSISI DI ALUR APPLIFY
 * - Dipasang di api/index.ts lewat `addHook` bertipe 'preHandler' di dalam blok register yang membungkus
 *   rute /api/automation, /api/sessions, /api/ai, /api/queue, /api/approvals, /api/rate-limits, /api/linkedin,
 *   /api/notifications, /api/jobs, /api/profile, /api/agent, /api/llm-keys, dan /api/agent-runs.
 * - Rute publik (/health, /api/platforms, /api/oauth, /api/extension, webhook) tidak melewati file ini.
 * - Setiap handler lalu membaca `(request as any).user?.id` sebagai `userId`, dan memakainya untuk menyaring query ke
 *   Supabase (`.eq('user_id', userId)`).
 * - Dipanggil: Fastify (hook). Memanggil: Supabase Auth (`auth.getUser`). Tes: tests/auth-middleware.test.ts memakai `verifyToken`.
 *
 * ANALOGI LARAVEL
 * Ini setara middleware `auth:sanctum` / `auth:api` di Laravel: dijalankan sebelum Controller, mengisi `$request->user()`,
 * dan menjawab 401 bila gagal. Bedanya, Laravel Sanctum memeriksa token ke tabel personal_access_tokens milik aplikasi
 * sendiri, sedangkan di sini token diperiksa ke layanan Supabase Auth lewat HTTP.
 *
 * SIKLUS REQUEST (bagian auth)
 * request masuk -> onRequest (CORS) -> parsing badan -> hook preHandler = `authMiddleware` -> handler rute -> respons.
 * Hook ini bertipe `preHandler`, jadi berjalan sesudah badan JSON dibaca. Kalau hook mengirim jawaban sendiri
 * (`return reply.status(401).send(...)`), Fastify menghentikan siklus dan melewati handler.
 *
 * DAFTAR ISI
 * - `GetUser` (tipe) : bentuk fungsi pencari pengguna dari token, supaya mudah diganti tiruan di tes.
 * - `TokenCheck` (tipe, export) : hasil pemeriksaan, `{ ok: true, user }` atau `{ ok: false, status, error }`.
 * - `verifyToken` (export) : memeriksa token dengan satu kali percobaan ulang bila galatnya sementara.
 * - `authClient` : klien Supabase khusus auth, dibuat malas (lazy) sekali saja.
 * - `authMiddleware` (export) : hook Fastify yang dipasang di api/index.ts.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * - "Apakah backend memverifikasi tanda tangan JWT sendiri?" Tidak. Backend menanyakan ke Supabase Auth lewat
 *   `auth.getUser(token)`, jadi setiap permintaan ber-auth menambah satu panggilan jaringan ke Supabase. Keuntungannya
 *   token yang sudah dicabut (logout) langsung ditolak; kerugiannya sedikit lebih lambat.
 * - "Kenapa jawabannya 503, bukan 401, kalau Supabase tidak terjangkau?" Token pengguna sebenarnya sah. Menjawab 401
 *   membuat frontend mengira sesi habis dan bisa mengeluarkan pengguna. 503 berarti "layanan sedang bermasalah, coba lagi".
 * - "Apa yang terjadi kalau baris `(request as any).user = check.user` dihapus?" Middleware tetap lolos, tetapi
 *   `request.user` kosong sehingga handler yang memeriksa `if (!userId)` menjawab 401 'Unauthorized' untuk semua pengguna.
 */
// Tipe `FastifyRequest` (permintaan masuk: header, body, params, query) dan `FastifyReply` (objek untuk menjawab) dari Fastify.
// Hanya dipakai sebagai tipe, jadi hilang saat dikompilasi ke JavaScript.
import { FastifyRequest, FastifyReply } from 'fastify'
// supabase-js = pustaka resmi klien Supabase. `createClient` membuat klien; `type SupabaseClient` hanya tipe (kata kunci `type`
// di dalam kurung berarti "import khusus tipe", dibuang saat kompilasi).
import { createClient, type SupabaseClient } from '@supabase/supabase-js'

// Tipe fungsi: menerima token string, mengembalikan Promise berisi `{ data: { user }, error }`. Bentuknya sengaja
// dibuat sama dengan `supabase.auth.getUser`, sehingga tes bisa memberi fungsi tiruan tanpa jaringan.
// `any` dipakai pada `user` karena bentuk objek pengguna Supabase tidak ditulis ulang di sini.
type GetUser = (token: string) => Promise<{ data: { user: any | null }; error: { message?: string; status?: number } | null }>

// Tipe gabungan (discriminated union): kalau `ok` bernilai true, ada `user`; kalau false, ada `status` (401 atau 503) dan `error`.
// Lihat `'status' in check` di authMiddleware untuk cara TypeScript membedakan keduanya.
export type TokenCheck =
  | { ok: true; user: any }  // berhasil: membawa objek pengguna
  | { ok: false; status: 401 | 503; error: string }  // gagal: status 401 (token tidak sah) atau 503 (Supabase Auth tidak terjangkau) beserta pesan

// Penjelasan tambahan `verifyToken`.
// Parameter: `getUser` = fungsi pencari pengguna (di produksi membungkus `sb.auth.getUser`), `token` = JWT mentah tanpa kata
// "Bearer ", `retryDelayMs` = jeda antar percobaan (300 ms; tes memberi 0 agar cepat).
// Nilai kembali: `TokenCheck`.
// Langkah kerja:
// 1. Loop paling banyak 2 kali percobaan (`attempt` 0 dan 1).
// 2. Panggil `getUser(token)`. Bila ada `data.user` dan tidak ada `error`, kembalikan `{ ok: true, user }`.
// 3. Bila ada galat, tentukan apakah galat itu sementara (`transient`): status tidak ada, 0 (galat jaringan yang dibungkus
//    pustaka auth), atau 500 ke atas (server Supabase bermasalah). Selain itu (mis. 401/403 "invalid JWT") token memang
//    ditolak, jadi langsung kembalikan 401 tanpa mengulang.
// 4. `catch {}` menangkap galat jaringan yang dilempar (mis. `TypeError: fetch failed`); langkah berikutnya sama: coba lagi.
// 5. Setelah percobaan pertama gagal sementara, tunggu `retryDelayMs` lalu ulangi. Setelah percobaan kedua gagal, kembalikan 503.
// Efek samping: satu atau dua panggilan HTTP ke Supabase Auth. Tidak menulis database.
// Kalau diubah: menaikkan batas loop menambah ketahanan tetapi memperlambat jawaban 503; menghapus pengecekan `transient`
// membuat token yang salah ikut diulang (lambat dan sia-sia); mengganti 503 menjadi 401 mengembalikan bug lama saat jaringan putus.
/**
 * Verifikasi token ke Supabase Auth.
 *
 * Uji klik 20 November 2026: `getUser` sempat gagal dengan `TypeError: fetch failed` (jaringan Railway ke Supabase),
 * lalu middleware lama menjawab 401 sesudah 10 detik. Token pengguna sebenarnya sah, sehingga 401 menyesatkan.
 * Sekarang galat jaringan dicoba sekali lagi; bila tetap gagal jawabannya 503 (layanan login tidak terjangkau).
 * Token yang memang ditolak Supabase tetap 401.
 */
// `for (let attempt...)` = loop percobaan. `data?.user` = optional chaining: aman bila `data` undefined (tidak melempar galat).
export async function verifyToken(getUser: GetUser, token: string, retryDelayMs = 300): Promise<TokenCheck> {
  // Maksimal dua percobaan memanggil Supabase Auth (percobaan kedua hanya untuk galat sementara).
  for (let attempt = 0; attempt < 2; attempt++) {
    // Percobaan dibungkus try: galat jaringan yang dilempar ditangkap di catch lalu dicoba lagi.
    try {
      // Minta Supabase Auth mengembalikan pengguna untuk token ini.
      const { data, error } = await getUser(token)
      // Ada pengguna dan tidak ada galat: token sah, kembalikan.
      if (data?.user && !error) return { ok: true, user: data.user }
      // Galat dari server auth (5xx) atau galat jaringan yang dibungkus auth-js: boleh dicoba lagi.
      // `!!error` mengubah objek error menjadi boolean (true bila ada error). `&&` lalu memeriksa status; operator `||` memberi tiga
      // alasan "sementara": tidak ada status, status 0, atau status >= 500.
      const transient = !!error && (error.status === undefined || error.status === 0 || error.status >= 500)
      // Galat bukan sementara (mis. token ditolak): langsung balas 401.
      if (!transient) return { ok: false, status: 401, error: 'Invalid token' }
    // Galat jaringan yang dilempar (bukan balasan error): diabaikan, lanjut ke percobaan berikutnya.
    } catch {
      // galat jaringan yang dilempar (TypeError: fetch failed): coba lagi
    }
    // Jeda sebelum percobaan kedua: `new Promise((r) => setTimeout(r, ms))` adalah cara menulis "sleep" di JavaScript. `await` menunggunya.
    // Hanya setelah percobaan pertama (`attempt === 0`); setelah percobaan terakhir tidak perlu menunggu.
    if (attempt === 0) await new Promise((r) => setTimeout(r, retryDelayMs))
  }  // akhir: for (let attempt = 0; attempt < 2; attempt++)
  // Dua percobaan gagal karena gangguan: balas 503, bukan 401, karena token belum tentu salah.
  return { ok: false, status: 503, error: 'Layanan login sedang tidak terjangkau. Coba lagi sebentar.' }
}  // akhir: export async function verifyToken(getUser: GetUser, tok...

// Klien Supabase untuk auth disimpan di variabel modul agar dibuat sekali saja (singleton), mirip binding singleton di service container Laravel.
let client: SupabaseClient | null = null
/**
 * Mengembalikan klien Supabase untuk memverifikasi token, dibuat pada pemanggilan pertama.
 *
 * Langkah kerja: `client ??= createClient(...)` artinya "isi `client` hanya bila masih null/undefined" (nullish assignment).
 * Opsi `persistSession: false` dan `autoRefreshToken: false` karena ini server: tidak ada sesi login yang perlu disimpan
 * atau di-refresh; kerjanya cuma memeriksa token milik orang lain.
 * Memakai env SUPABASE_SERVICE_ROLE_KEY yang sama dengan klien utama. `getUser(token)` sendiri tidak butuh hak admin; alasan
 * memilih kunci ini tidak tercatat di kode. Dugaan: klien ini dibuat terpisah dari `supabase`
 * di api/index.ts agar file middleware tidak mengimpor index.ts (yang mengimpor file ini) dan menimbulkan impor melingkar.
 * Alasan pastinya tidak tercatat di kode.
 */
function authClient(): SupabaseClient {
  // Buat klien sekali saja: `??=` mengisi variabel hanya bila masih null.
  client ??= createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },  // jangan simpan sesi dan jangan perbarui token otomatis (klien ini hanya untuk memverifikasi)
  })
  // Kembalikan klien tunggal.
  return client
}  // akhir: function authClient(): SupabaseClient

/**
 * Hook Fastify untuk melindungi rute. Dipasang sebagai `preHandler` di api/index.ts.
 *
 * Parameter: `request` (permintaan masuk) dan `reply` (objek untuk menjawab).
 * Nilai kembali: tidak ada bila lolos (Fastify lanjut ke handler); bila gagal mengembalikan `reply` yang sudah dikirim
 * sehingga Fastify berhenti. Menulis `return reply.status(...).send(...)` di hook async adalah cara Fastify yang benar
 * untuk memutus siklus (padanan `abort(401)` atau `return response()->json(..., 401)` di middleware Laravel).
 *
 * Langkah kerja:
 * 1. Ambil header `authorization` (Node otomatis mengecilkan nama header).
 * 2. Bila tidak ada atau tidak diawali "Bearer ", jawab 401 'Missing or invalid authorization header'.
 * 3. Potong 7 karakter pertama ("Bearer " = 7 karakter) untuk mendapat token.
 * 4. Panggil `verifyToken` memakai klien auth. `as any` dipakai karena tipe balikan `getUser` pustaka lebih kaya daripada tipe `GetUser`.
 * 5. Bila gagal, jawab dengan status 401 atau 503 dari `verifyToken` (503 juga dicatat sebagai peringatan di log).
 * 6. Bila lolos, simpan objek pengguna di `request.user` agar handler bisa membaca `user.id`.
 *
 * Efek samping: memanggil Supabase Auth; mengubah objek `request` (menambah properti `user`).
 * Kalau diubah: mengganti `'Bearer '` ke skema lain membuat frontend yang mengirim "Bearer" ditolak; melewatkan langkah 2
 * membuat `substring(7)` memotong token yang salah. Menghapus hook ini dari api/index.ts membuat semua rute /api/* terbuka.
 */
export async function authMiddleware(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  // Ambil header Authorization dari permintaan.
  const authHeader = request.headers.authorization

  // `authHeader?.startsWith(...)`: tanda `?.` mencegah galat bila header tidak ada (hasilnya undefined, dianggap false setelah `!`).
  if (!authHeader?.startsWith('Bearer ')) {
    // Header tidak ada atau bukan 'Bearer': balas 401.
    return reply.status(401).send({ error: 'Missing or invalid authorization header' })
  }

  // Ambil token: buang 7 karakter pertama ("Bearer ").
  const token = authHeader.substring(7)
  // Ambil klien Supabase untuk verifikasi.
  const sb = authClient()
  // Verifikasi token (verifyToken di atas); hasilnya objek pengguna atau status galat.
  const check = await verifyToken((t) => sb.auth.getUser(t) as any, token)
  // `'status' in` dipakai karena tsconfig tidak strict, sehingga `!check.ok` tidak mempersempit tipe.
  if ('status' in check) {
    // Supabase Auth tidak terjangkau sesudah dua percobaan: catat peringatan di log.
    if (check.status === 503) request.log.warn('[auth] Supabase Auth tidak terjangkau sesudah dua percobaan')
    // Balas 401 atau 503 sesuai hasil pemeriksaan.
    return reply.status(check.status).send({ error: check.error })
  }  // akhir: if ('status' in check)
  // `;` di awal baris sengaja: gaya kode tanpa titik koma di proyek ini memakai `;` pelindung ketika baris diawali tanda kurung
  // (`(`) supaya JavaScript tidak menyambungnya dengan baris sebelumnya. `(request as any)` = melewati pengecekan tipe karena
  // properti `user` tidak dideklarasikan pada tipe FastifyRequest.
  ;(request as any).user = check.user
}  // akhir: export async function authMiddleware(request: FastifyRe...
