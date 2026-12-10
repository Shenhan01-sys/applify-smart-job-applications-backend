// Tipe Fastify (`FastifyInstance` = lingkup server tempat rute dipasang; `FastifyPluginOptions` = tipe opsi plugin).
/*
 * RUTE BATAS LAJU LAMARAN (api/routes/rate-limit.ts)
 *
 * PERAN FILE
 * Dua endpoint baca-saja untuk melihat sisa jatah lamaran: GET /api/rate-limits/status (batas per platform dan kuota
 * harian pengguna) dan GET /api/rate-limits/platform/:name (apakah platform tertentu masih boleh dipakai sekarang).
 * Logika penghitungan ada di services/rate-limit.service.ts (membaca tabel application_logs dan subscriptions); file ini hanya pintu HTTP-nya.
 *
 * POSISI DI ALUR APPLIFY
 * - Pemanggil: frontend (indikator kuota/jatah lamaran di dashboard dan halaman persetujuan).
 * - Didaftarkan di api/index.ts dengan prefix `/api/rate-limits` di dalam blok ber-auth, jadi `request.user` sudah ada.
 * - Memanggil: `rateLimitService` (services/rate-limit.service.ts), yang menghitung baris application_logs dan membaca paket langganan (free/pro) dari tabel subscriptions.
 * - Aturan yang sama dipakai saat lamaran dimasukkan ke antrean (services/queue.service.ts memanggil `checkPlatformLimit`),
 *   jadi angka yang tampil di UI konsisten dengan aturan penolakan di server.
 *
 * ANALOGI LARAVEL
 * Mirip `ThrottleRequests` middleware / `RateLimiter::remaining()`, tetapi dipakai sebagai laporan (GET) untuk ditampilkan
 * di UI, bukan memblokir permintaan HTTP itu sendiri.
 *
 * SIKLUS REQUEST FASTIFY UNTUK RUTE INI
 * request masuk -> onRequest (CORS) -> preHandler `authMiddleware` (isi request.user) -> handler di bawah ->
 * JSON -> onSend (header keamanan) -> respons. Tidak ada badan, jadi tidak ada langkah validasi badan.
 *
 * DAFTAR ISI
 * - `rateLimitRoutes` : plugin Fastify; mendaftarkan GET /status dan GET /platform/:name.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * - "Kenapa `Promise.all` di /status?" Dua pemeriksaan (batas platform, kuota harian) tidak saling bergantung, jadi dijalankan
 *   bersamaan dan hasilnya ditunggu sekaligus. Lebih cepat daripada dua `await` berurutan.
 * - "Kenapa galat dijawab 503, bukan 500?" Kode memakai 503 dengan `code` khusus (quota_check_failed / rate_limit_check_failed)
 *   agar frontend tahu ini kegagalan pemeriksaan sementara, bukan bug rute. Alasan pastinya tidak tercatat di kode.
 * - "Apa yang terjadi kalau userId kosong?" Dijawab 401. Dalam praktik tidak terjadi karena authMiddleware sudah menolak lebih dulu.
 */
import { FastifyInstance, FastifyPluginOptions } from 'fastify'
// Objek tunggal (singleton) berisi logika batas laju: `getRateLimitStatus`, `checkUserQuota`, `checkPlatformLimit`. Seperti Service class di Laravel.
import { rateLimitService } from '../../services/rate-limit.service.js'

/**
 * Plugin Fastify untuk kelompok rute /api/rate-limits. Didaftarkan di api/index.ts dengan `app.register(rateLimitRoutes, { prefix: '/api/rate-limits' })`.
 * Parameter: `app` (lingkup server), `_opts` (tidak dipakai). Nilai kembali: Promise kosong; efeknya mendaftarkan dua rute GET.
 */
export async function rateLimitRoutes(
  app: FastifyInstance,
  _opts: FastifyPluginOptions
) {
  // GET /api/rate-limits/status
  // Jawaban: `{ platforms: [...], quota: { tier, daily_limit, daily_used, daily_remaining, resets_at } }`.
  // `platforms` = per platform: batas per jam (angka tetap di tabel `platformLimits` dalam services/rate-limit.service.ts) dan
  // berapa baris application_logs milik pengguna dalam 1 jam terakhir.
  // `quota` = jatah harian lamaran: paket 'free' 10 dan 'pro' 20 per hari (paket dibaca dari kolom subscriptions.ai_model_tier);
  // yang dihitung hanya lamaran sukses sejak 00:00 UTC; `resets_at` = 00:00 UTC hari berikutnya.
  // Get user's current rate limits
  app.get('/status', async (request, reply) => {
    // `userId` dari token yang sudah diverifikasi authMiddleware. `(request as any)` karena properti `user` ditambahkan manual
    // (tidak ada di tipe bawaan). Bila kosong, jawab 401.
    const userId = (request as any).user?.id
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })
    }

    try {
      // Destructuring array: hasil `Promise.all([a, b])` adalah `[hasilA, hasilB]`. Kedua pemeriksaan jalan paralel; bila salah satu
      // gagal, `Promise.all` melempar dan `catch` di bawah menjawab 503.
      const [platformLimits, userQuota] = await Promise.all([
        rateLimitService.getRateLimitStatus(userId),
        rateLimitService.checkUserQuota(userId),
      ])

      return {
        platforms: platformLimits,
        quota: {
          tier: userQuota.tier,
          daily_limit: userQuota.limit,
          daily_used: userQuota.used,
          daily_remaining: userQuota.remaining,
          resets_at: userQuota.resetsAt,
        },
      }
    // `catch {` tanpa nama variabel = abaikan detail galat (tidak dicatat di log), cukup jawab 503 dengan kode galat yang stabil.
    } catch {
      return reply.status(503).send({ error: 'Gagal memeriksa kuota lamaran harian', code: 'quota_check_failed' })
    }
  })

  // GET /api/rate-limits/platform/:name : apakah platform `name` masih boleh dipakai pengguna ini.
  // `:name` dibaca dari `request.params` dengan type assertion (tanpa validasi runtime); nilainya hanya diteruskan ke service.
  // Jawaban: apa pun yang dikembalikan `checkPlatformLimit` (mis. `{ allowed, remaining, resetAt }`).
  // Check specific platform limit
  app.get('/platform/:name', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })
    }

    const { name } = request.params as { name: string }

    try {
      const result = await rateLimitService.checkPlatformLimit(name, userId)
      return result
    } catch {
      return reply.status(503).send({ error: 'Gagal memeriksa batas platform', code: 'rate_limit_check_failed' })
    }
  })
}
