// Tipe Fastify: `FastifyInstance` = lingkup server tempat rute didaftarkan, `FastifyPluginOptions` = tipe opsi plugin (di sini tidak dipakai).
/*
 * RUTE DAFTAR PLATFORM LOWONGAN (api/routes/platforms.ts)
 *
 * PERAN FILE
 * Dua endpoint baca-saja (GET) untuk melihat platform lowongan yang didukung Applify (LinkedIn, Glints, Greenhouse, dst.),
 * dibaca dari tabel `job_platforms` di Supabase. Tidak butuh login: ini data referensi, bukan data pribadi.
 *
 * POSISI DI ALUR APPLIFY
 * - Pemanggil: frontend (mis. halaman pengaturan platform/filter) memanggil GET /api/platforms dan GET /api/platforms/:name.
 * - Didaftarkan di api/index.ts DI LUAR blok ber-auth (bagian "Public routes"), dengan prefix `/api/platforms`.
 * - Memanggil: klien `supabase` yang diekspor oleh api/index.ts (query langsung ke tabel job_platforms; tidak lewat services/).
 *
 * ANALOGI LARAVEL
 * Seperti `Route::get('/platforms', [PlatformController::class, 'index'])` dan `show`, tetapi controller-nya hanya dua
 * closure. Query `supabase.from('job_platforms').select('*').eq('is_active', true).order('display_name')` setara dengan
 * `Platform::where('is_active', true)->orderBy('display_name')->get()` di Eloquent, atau
 * `SELECT * FROM job_platforms WHERE is_active = true ORDER BY display_name`.
 *
 * SIKLUS REQUEST FASTIFY UNTUK RUTE INI
 * request masuk -> onRequest (CORS, penjaga JSON kosong) -> (tidak ada hook auth, karena rute publik) -> handler di bawah ->
 * objek yang di-return diubah jadi JSON -> onSend (header keamanan) -> respons. Tidak ada validasi masukan karena tidak ada badan.
 *
 * DAFTAR ISI
 * - `platformRoutes` : plugin Fastify; mendaftarkan GET / dan GET /:name.
 *
 * CATATAN IMPOR MELINGKAR
 * File ini mengimpor `supabase` dari `../index.js`, sedangkan index.ts mengimpor file ini. ES Module mengizinkan hal ini
 * karena `supabase` baru dipakai di dalam handler (saat ada request), bukan saat modul dimuat. Membaca `supabase` di level
 * modul akan gagal ("Cannot access before initialization").
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * - "Kenapa rute ini tanpa auth?" Isinya katalog platform yang sama untuk semua orang. Tidak ada user_id di tabelnya.
 * - "Kenapa `/:name` menjawab 404 untuk semua jenis galat?" Handler memakai `.single()` yang menghasilkan galat bila baris
 *   tidak ada, lalu semua galat disamakan sebagai 404 'Platform not found'. Galat koneksi database pun terbaca 404 (ini
 *   penyederhanaan di kode, bukan keputusan yang tercatat).
 */
import { FastifyInstance, FastifyPluginOptions } from 'fastify'
// Klien Supabase tunggal milik server (dibuat di api/index.ts dengan service role key). `.js` pada path karena proyek memakai ES Modules.
import { supabase } from '../index.js'

/**
 * Plugin Fastify: sebuah fungsi `async (app, opts)` yang mendaftarkan rute ke `app`. Fastify memanggilnya saat
 * `app.register(platformRoutes, { prefix: '/api/platforms' })` di api/index.ts, sehingga path rute di bawah otomatis diawali prefix itu.
 * Parameter: `app` (lingkup server), `_opts` (opsi plugin; awalan `_` berarti sengaja tidak dipakai).
 * Nilai kembali: Promise kosong. Efek samping: mendaftarkan dua rute GET.
 * Kalau diubah: menambah `.eq('user_id', ...)` tidak berarti karena tabel ini tidak punya user_id; menghapus `.eq('is_active', true)`
 * membuat platform nonaktif ikut tampil di daftar.
 */
export async function platformRoutes(
  app: FastifyInstance,  // instance Fastify tempat rute dipasang
  _opts: FastifyPluginOptions  // opsi plugin (tidak dipakai di sini)
) {
  // GET /api/platforms : daftar semua platform AKTIF, diurutkan menurut nama tampilan. Jawaban sukses = array baris (Fastify
  // mengubah array menjadi JSON). Galat database dijawab 500 dengan pesan Supabase.
  // Tanda `{ data, error }` = destructuring: Supabase tidak melempar galat, melainkan mengembalikan objek berisi `data` atau `error`.
  // List all platforms
  // Auth: rute publik (didaftarkan di luar blok authMiddleware di api/index.ts), jadi tanpa pemeriksaan login. Validasi:
  // tidak ada masukan yang dibaca.
  app.get('/', async (_request, reply) => {
    // Query: SELECT * FROM job_platforms WHERE is_active = true ORDER BY display_name. Hasil dipecah menjadi `data` dan
    // `error`.
    const { data, error } = await supabase
      .from('job_platforms')  // FROM job_platforms
      .select('*')  // SELECT * (semua kolom)
      .eq('is_active', true)  // WHERE is_active = true (hanya platform aktif)
      .order('display_name')  // ORDER BY display_name

    // Galat database: balas 500.
    if (error) {
      return reply.status(500).send({ error: error.message })  // 500 dengan pesan dari database
    }

    // Kembalikan daftar platform aktif.
    return data
  })  // akhir: app.get('/', async (_request, reply) =>

  // GET /api/platforms/:name : satu platform menurut kolom `name` (mis. 'linkedin'). `:name` = parameter path, dibaca dari `request.params`.
  // `as { name: string }` = pernyataan tipe TypeScript (type assertion), tanpa validasi saat runtime.
  // `.single()` = harapkan tepat satu baris; bila nol atau lebih dari satu, Supabase mengembalikan galat.
  // Get platform by name
  // Auth: rute publik, tanpa pemeriksaan login. Validasi: tidak ada skema; `name` dari URL langsung dipakai sebagai
  // filter query.
  app.get('/:name', async (request, reply) => {
    // Ambil nama platform dari parameter URL `/:name`.
    const { name } = request.params as { name: string }

    // Query: SELECT * FROM job_platforms WHERE name = :name (tepat satu baris).
    const { data, error } = await supabase
      .from('job_platforms')  // FROM job_platforms
      .select('*')  // SELECT *
      .eq('name', name)  // WHERE name = :name
      .single()  // tepat satu baris; kosong dihitung galat

    // Tidak ditemukan: balas 404.
    if (error) {
      return reply.status(404).send({ error: 'Platform not found' })  // 404 Not Found
    }

    // Kembalikan baris platform.
    return data
  })  // akhir: app.get('/:name', async (request, reply) =>
}  // akhir: 
