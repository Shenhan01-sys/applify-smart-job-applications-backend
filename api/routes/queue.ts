// Tipe Fastify (`FastifyInstance` = lingkup server tempat rute dipasang; `FastifyPluginOptions` = tipe opsi plugin).
/*
 * RUTE ANTREAN TUGAS (api/routes/queue.ts)
 *
 * PERAN FILE
 * Pintu HTTP untuk memasukkan tugas ke antrean otomasi dan melihat statusnya. Antrean = tabel `automation_queue` di Supabase
 * (pola "database sebagai antrean", tanpa Redis). Worker Playwright mengambil baris berstatus 'pending' dari tabel itu dan
 * mengerjakannya. Endpoint: GET /api/queue/status, POST /scan, POST /apply, POST /analyze.
 *
 * POSISI DI ALUR APPLIFY
 * - Pemanggil: frontend. Catatan: jalur utama lamaran dari UI justru lewat POST /api/approvals/:id/approve
 *   (api/routes/approval.ts), yang memanggil `queueService.addApprovedApplyJob` sendiri. Rute di file ini adalah jalur
 *   alternatif/langsung.
 * - Didaftarkan di api/index.ts dengan prefix `/api/queue` di dalam blok ber-auth.
 * - Memanggil: `queueService` (services/queue.service.ts, yang menulis ke automation_queue lewat Supabase) dan
 *   `clientErrorReply` (services/queue-guard.ts, menerjemahkan galat bisnis ke status 4xx).
 * - Worker (folder worker/) membaca tabel automation_queue; backend tidak menjalankan Playwright sama sekali.
 *
 * ANALOGI LARAVEL
 * Seperti Controller yang melakukan `dispatch(new ApplyJob(...))` ke antrean (Laravel Queue dengan driver `database`, yaitu tabel `jobs`).
 * Di sini tabelnya `automation_queue` dan konsumennya proses worker terpisah, bukan `php artisan queue:work`.
 *
 * SIKLUS REQUEST FASTIFY UNTUK RUTE INI
 * request masuk -> onRequest -> parsing badan JSON -> preHandler `authMiddleware` (isi request.user) -> handler ->
 * panggil queueService (INSERT ke automation_queue) -> JSON `{ success, jobId }` -> onSend -> respons.
 * Validasi dilakukan di service (bukan di rute): `addApplyJob` memanggil `guardQueuePayload` yang membuang `approved` dari klien.
 *
 * DAFTAR ISI
 * - `queueRoutes` : plugin Fastify; mendaftarkan empat rute di atas.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * - "Apakah klien bisa mengirim `approved: true` sendiri supaya lamaran terkirim tanpa persetujuan?" Tidak. `addApplyJob`
 *   melewatkan payload ke `guardQueuePayload` (services/queue-guard.ts): `approved` dari klien dibuang, dan `approval_request_id`
 *   hanya diterima bila baris persetujuan milik pengguna itu sah dan berstatus 'approved'. Tanpa persetujuan, tugas hanya
 *   mengisi formulir dan tidak pernah mengirim.
 * - "Kenapa POST /analyze menjawab 501?" Worker tidak punya handler 'analyze'. Analisis kecocokan dijalankan sinkron lewat
 *   POST /api/ai/analyze-match, jadi service melempar `UnsupportedJobTypeError` dan rute menjawab 501 Not Implemented.
 * - "Apa beda 4xx dan 500 di POST /apply?" Persetujuan palsu atau kedaluwarsa (403), konflik kanal (409), payload rusak (400),
 *   dan batas platform tercapai adalah salah klien, diterjemahkan `clientErrorReply`. Galat lain dijawab 500 dan dicatat di log.
 */
import { FastifyInstance, FastifyPluginOptions } from 'fastify'
// `queueService` = objek tunggal berisi operasi antrean (addScanJob, addApplyJob, addAnalyzeJob, getQueueStatus).
// `UnsupportedJobTypeError` = kelas galat khusus untuk job type yang tidak punya handler di worker; dipakai dengan `instanceof` di bawah.
import { queueService, UnsupportedJobTypeError } from '../../services/queue.service.js'
// Fungsi yang mengubah galat bisnis (ApprovalRequiredError 403, ApprovalChannelConflictError 409, InvalidPayloadError 400, dst.)
// menjadi `{ statusCode, body }`, atau `null` bila galatnya bukan kesalahan klien.
import { clientErrorReply } from '../../services/queue-guard.js'

/**
 * Plugin Fastify untuk kelompok rute /api/queue (prefix dipasang di api/index.ts).
 * Parameter: `app`, `_opts` (tidak dipakai). Nilai kembali: Promise kosong. Efek samping: mendaftarkan empat rute.
 */
export async function queueRoutes(
  app: FastifyInstance,  // instance Fastify tempat rute dipasang
  _opts: FastifyPluginOptions  // opsi plugin (tidak dipakai di sini)
) {
  // GET /api/queue/status : ringkasan jumlah tugas milik pengguna per jenis dan status (dari queueService.getQueueStatus,
  // yang membaca `SELECT job_type, status FROM automation_queue WHERE user_id = :userId`).
  // Bila userId kosong jawab 401. Galat service dicatat (dipotong 200 karakter supaya log tidak membengkak) lalu dijawab 500 dengan pesan Indonesia tetap.
  // Get queue status
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.get('/status', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Belum login: hentikan di sini.
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })  // 401 Unauthorized
    }

    // Pembacaan dibungkus try.
    try {
      // Ambil status antrean milik pengguna (getQueueStatus di services/queue.service.ts).
      const status = await queueService.getQueueStatus(userId)
      // Kembalikan status itu.
      return status
    // Tangkap galat.
    } catch (error: any) {
      // `String(error?.message ?? error)` = ambil pesan galat bila ada, kalau tidak ubah galatnya jadi teks; `.slice(0, 200)` memotong
      // agar tidak menulis galat sangat panjang (yang bisa memuat data) ke log.
      request.log.error({ err: String(error?.message ?? error).slice(0, 200) }, 'queue: status failed')
      return reply.status(500).send({ error: 'Gagal memuat status antrean' })  // 500 dengan pesan umum
    }  // akhir: catch (error: any)
  })  // akhir: app.get('/status', async (request, reply) =>

  // POST /api/queue/scan : memasukkan tugas `search` (cari lowongan) ke antrean.
  // Badan: `{ keywords, location, platforms }` (tanpa validasi di rute; dibungkus `request.body as any`).
  // Jawaban: `{ success: true, jobId }`. Efek samping: INSERT satu baris ke automation_queue (status 'pending', job_type 'search')
  // lalu membangunkan host worker tambahan (services/worker-wake.ts) bila dikonfigurasi.
  // Add scan job to queue
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.post('/scan', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Belum login: hentikan di sini.
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })  // 401 Unauthorized
    }

    // Destructuring: mengambil tiga properti dari badan sekaligus. `as any` mematikan pengecekan tipe karena bentuk badan tidak dideklarasikan.
    const { keywords, location, platforms } = request.body as any

    // Penambahan tugas dibungkus try.
    try {
      // Masukkan tugas pemindaian lowongan ke antrean (addScanJob di services/queue.service.ts).
      const job = await queueService.addScanJob(userId, {
        keywords,  // kata kunci
        location,  // lokasi
        platforms,  // daftar platform
      })  // akhir: const job = await queueService.addScanJob(userId,

      // Kembalikan id tugas yang dibuat.
      return { success: true, jobId: job.id }
    // Tangkap galat.
    } catch (error: any) {
      // Catat galat (dipotong 200 karakter).
      request.log.error({ err: String(error?.message ?? error).slice(0, 200) }, 'queue: scan failed')
      return reply.status(500).send({ error: 'Gagal menambahkan tugas pemindaian' })  // 500 dengan pesan umum
    }  // akhir: catch (error: any)
  })  // akhir: app.post('/scan', async (request, reply) =>

  // POST /api/queue/apply : memasukkan tugas `apply` (isi formulir lamaran) ke antrean.
  // Badan diteruskan UTUH ke `queueService.addApplyJob`, yang tidak mempercayai isinya (lihat guardQueuePayload).
  // Jawaban: `{ success: true, jobId }`; 400/403/409 untuk kesalahan klien; 500 untuk galat lain.
  // Kalau diubah: mengganti `request.body` dengan objek yang sudah dipercaya, atau menghapus guard di service, membuka celah
  // lamaran terkirim tanpa persetujuan pengguna.
  // Add apply job to queue
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.post('/apply', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Belum login: hentikan di sini.
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })  // 401 Unauthorized
    }

    // Penambahan tugas dibungkus try.
    try {
      // Masukkan tugas lamaran ke antrean (addApplyJob di services/queue.service.ts); service memeriksa isi badan dan
      // persetujuan.
      const job = await queueService.addApplyJob(userId, request.body)
      // Kembalikan id tugas yang dibuat.
      return { success: true, jobId: job.id }
    // Tangkap galat.
    } catch (error: any) {
      // A forged or stale approval_request_id (403) or a malformed payload (400) is a client error, not a server fault.
      // Terjemahkan galat bisnis ke jawaban 4xx. `null` berarti bukan salah klien, lanjut ke log dan 500 di bawah.
      const clientError = clientErrorReply(error)
      // Galat salah klien (mis. persetujuan tidak sah): balas status dan badan siap kirim.
      if (clientError) return reply.status(clientError.statusCode).send(clientError.body)
      // Galat lain: catat di log.
      request.log.error({ err: String(error?.message ?? error).slice(0, 200) }, 'queue: apply failed')
      return reply.status(500).send({ error: 'Gagal menambahkan tugas lamaran' })  // 500 dengan pesan umum
    }  // akhir: catch (error: any)
  })  // akhir: app.post('/apply', async (request, reply) =>

  // POST /api/queue/analyze : dulunya memasukkan tugas analisis ke antrean. Sekarang `addAnalyzeJob` selalu melempar
  // `UnsupportedJobTypeError`, sehingga rute ini selalu menjawab 501 (kecuali galat lain terjadi). Rute dipertahankan agar
  // klien lama mendapat pesan jelas, bukan 404. Badan `{ jobDescription, userSkills }` hanya diteruskan.
  // Add analyze job to queue
  // Auth dan validasi rute ini: authMiddleware (hook preHandler di api/index.ts) sudah memverifikasi token dan mengisi
  // request.user sebelum handler jalan; handler memeriksa ulang userId. Tidak ada skema JSON Fastify, semua validasi
  // dilakukan manual di dalam handler.
  app.post('/analyze', async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Belum login: hentikan di sini.
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })  // 401 Unauthorized
    }

    // Ambil deskripsi lowongan dan daftar skill dari badan.
    const { jobDescription, userSkills } = request.body as any

    // Penambahan tugas dibungkus try.
    try {
      // Masukkan tugas analisis ke antrean (addAnalyzeJob di services/queue.service.ts).
      const job = await queueService.addAnalyzeJob(userId, jobDescription, userSkills)
      // Kembalikan id tugas yang dibuat.
      return { success: true, jobId: job.id }
    // Tangkap galat.
    } catch (error: any) {
      // `instanceof` memeriksa apakah galat berasal dari kelas tertentu. Dipakai untuk membedakan "fitur tidak ada" (501) dari galat sungguhan (500).
      if (error instanceof UnsupportedJobTypeError) {
        return reply.status(501).send({ error: error.message })  // 501 Not Implemented: jenis tugas belum didukung
      }
      // Galat lain: catat di log.
      request.log.error({ err: String(error?.message ?? error).slice(0, 200) }, 'queue: analyze failed')
      return reply.status(500).send({ error: 'Gagal menambahkan tugas analisis' })  // 500 dengan pesan umum
    }  // akhir: catch (error: any)
  })  // akhir: app.post('/analyze', async (request, reply) =>
}  // akhir: 
