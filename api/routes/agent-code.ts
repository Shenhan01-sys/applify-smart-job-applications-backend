/*
 * RUTE KODE KEAMANAN SEKALI PAKAI (api/routes/agent-code.ts)
 *
 * PERAN FILE
 * Menyediakan satu endpoint: POST /api/agent/security-code. Sebagian formulir lowongan (mis. Greenhouse) mengirim kode
 * verifikasi ke email pelamar sesudah tombol Submit. Worker membiarkan formulir terbuka dan menunggu; pengguna mengetik kode
 * itu di halaman /approvals, dan frontend mengirimnya ke endpoint ini. Rute ini hanya meneruskan ke
 * `submitSecurityCode` (services/security-code-guard.ts), yang memeriksa, mengenkripsi, dan menyimpan kode ke tabel
 * agent_security_codes. Worker lalu mengambil kode itu, mengetiknya ke formulir, dan menghapus barisnya.
 *
 * POSISI DI ALUR APPLIFY
 * - Pemanggil: frontend (halaman /approvals, kartu "agen menunggu kode"). Didaftarkan di api/index.ts dengan prefix
 *   `/api/agent` di dalam blok ber-auth, jadi `request.user` sudah terisi oleh api/middleware/auth.ts.
 * - Memanggil: services/security-code-guard.ts (aturan dan penyimpanan), services/token-crypto.ts lewat guard itu (enkripsi AES-256-GCM).
 * - Dibaca oleh: worker (tabel agent_security_codes), sehingga ini penghubung pengguna ke worker (human-in-the-loop).
 *
 * ANALOGI LARAVEL
 * Mirip satu method Controller (`SecurityCodeController@store`) beserta rute-nya di routes/api.php. Pemeriksaan isi dan
 * aturan bisnis dipindahkan ke "Service class" (security-code-guard.ts), dan `setErrorHandler` pada plugin ini setara
 * `render()` di Handler.php yang khusus berlaku untuk satu kelompok rute.
 *
 * SIKLUS REQUEST FASTIFY UNTUK RUTE INI
 * 1. Request masuk, CORS dan penjaga JSON kosong (onRequest) berjalan di api/index.ts.
 * 2. Badan JSON dibaca, dibatasi `bodyLimit` 1024 byte (lebih besar dari itu ditolak Fastify dengan 413 sebelum handler).
 * 3. preHandler auth (api/index.ts): token dicek, `request.user` terisi.
 * 4. Handler di bawah: ambil userId, panggil submitSecurityCode, kirim `status` dan `body` dari hasilnya.
 * 5. Bila ada galat tak tertangkap atau badan JSON rusak, `setErrorHandler` milik plugin ini yang menjawab (bukan handler global).
 *
 * DAFTAR ISI
 * - `AgentCodeRouteOptions` : opsi plugin; `db` opsional untuk tes.
 * - `SECURITY_CODE_BODY_LIMIT` : batas ukuran badan permintaan (1024 byte).
 * - `agentCodeRoutes` : plugin Fastify; mendaftarkan error handler khusus dan POST /security-code.
 *
 * CATATAN BEKU
 * File ini berstatus BEKU (lihat dua baris komentar tepat di bawah): sudah lolos uji dan tidak boleh diubah kecuali tugas
 * menyebutnya. Komentar dokumentasi ini tidak mengubah perilaku.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * - "Kenapa kode tidak boleh masuk log?" Kode itu kredensial sementara. Pesan galat bawaan Fastify untuk JSON rusak bisa
 *   mengutip potongan badan, jadi plugin ini memasang error handler sendiri yang hanya mencatat status dan kode galat.
 * - "Kenapa `db` bisa disuntikkan lewat opsi?" Agar tes tidak butuh Supabase asli (dependency injection). Di produksi `opts.db`
 *   kosong dan klien Supabase milik server diambil malas lewat `import('../index.js')`.
 * - "Apa yang terjadi kalau pengguna mengirim kode tanpa agen sedang menunggu?" `submitSecurityCode` menjawab 409
 *   `agent_not_waiting`; kode tidak disimpan. Batas tiga kode per tugas menjawab 429.
 */
// BEKU sejak 2026-12-02 (fitur security-code): sudah lolos uji. Jangan ubah kecuali tugas menyebut file ini.
// Tes penjaga: tests/security-code.test.ts, tests/integration/agent-code.test.ts. Daftar beku: project/tests-registry.json bagian "frozen"; buka sementara lewat project/frozen-unlock.txt.
// Tipe Fastify: `FastifyInstance` = objek server/lingkup tempat rute didaftarkan; `FastifyPluginOptions` = tipe dasar opsi plugin.
import { FastifyInstance, FastifyPluginOptions } from 'fastify'
// `submitSecurityCode` = seluruh logika (validasi kode, cek agen menunggu, kuota, enkripsi, simpan). `SecurityCodeDb` = bentuk
// minimal klien database yang dibutuhkan (hanya tipe), supaya tes bisa memberi database tiruan.
import { submitSecurityCode, type SecurityCodeDb } from '../../services/security-code-guard.js'

// Opsi untuk `app.register(agentCodeRoutes, opts)`. Menambah satu properti `db` ke tipe dasar `FastifyPluginOptions` (`extends`).
export interface AgentCodeRouteOptions extends FastifyPluginOptions {
  /** Tests pass a fake database. Without it the server's Supabase client is loaded on first use. */
  db?: SecurityCodeDb
}

/** A body is a UUID plus a code of at most 12 characters (padded with spaces or dashes at worst). */
// Batas badan permintaan dalam byte. Isi yang sah hanya UUID + kode pendek (puluhan karakter), jadi 1 KB sudah sangat longgar
// dan mencegah orang mengirim badan raksasa ke endpoint ini. Dipakai di opsi `bodyLimit` pada rute di bawah (Fastify menolak
// dengan 413 bila terlampaui).
export const SECURITY_CODE_BODY_LIMIT = 1024

// (Penjelasan tambahan untuk komentar di bawah.)
// Parameter plugin: `app` (lingkup Fastify tempat rute dipasang) dan `opts` (opsi, bisa berisi `db` tiruan).
// Nilai kembali: Promise kosong; hasil kerjanya adalah rute yang terdaftar (efek samping pada `app`).
// Efek samping: memasang error handler khusus plugin ini, dan mendaftarkan POST /security-code; saat request, menulis satu baris
// ke tabel agent_security_codes lewat service.
// Kalau diubah: memindahkan `setErrorHandler` ke luar plugin akan menjadikannya global; menghapusnya membuat pesan galat JSON
// rusak (yang mengutip badan) ikut tercatat di log.
/**
 * POST /api/agent/security-code
 *
 * The user types the one-time code that a job form emailed to them. Same protection as /approvals/:id/rerun: the
 * auth preHandler of the /api scope, a user_id filter on every read, and the caps in security-code-guard.ts
 * (the agent must be waiting, three codes per job at most).
 *
 * The body holds a credential, so nothing here may log it:
 *  - Fastify's request logger writes method, url, host and remote address only, never headers or body.
 *  - The default error handler logs `err.message`, and a body that is not valid JSON produces a message that
 *    quotes part of the body. This plugin therefore sets its own error handler (scoped to this plugin only): it
 *    logs the status and Fastify error code, and answers with a fixed text.
 *  - The handler logs nothing from the body, and submitSecurityCode never puts the code into an error.
 */
export async function agentCodeRoutes(app: FastifyInstance, opts: AgentCodeRouteOptions) {
  // Error handler yang hanya berlaku untuk plugin ini (lingkup/encapsulation Fastify). Dipanggil bila ada galat yang dilempar
  // sebelum atau di dalam handler, mis. JSON tidak valid (400) atau badan terlalu besar (413).
  // `typeof err?.statusCode === 'number' && ...` : hanya percaya status 4xx dari Fastify; selain itu dianggap 500.
  // Log hanya berisi status dan kode galat Fastify (`err.code`), tidak memuat `err.message`, karena pesan itu bisa mengutip badan.
  // Jawaban ke klien teks tetap: 'internal_error' untuk 5xx dan 'invalid_request' untuk 4xx.
  app.setErrorHandler((err: any, request, reply) => {
    // Status: pakai status 4xx dari galat Fastify (mis. 400 JSON rusak, 413 badan terlalu besar), selain itu 500.
    const status = typeof err?.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 500 ? err.statusCode : 500
    // Catat penolakan di log (kode status dan kode galat saja, tanpa isi badan).
    request.log.warn({ statusCode: status, errCode: err?.code }, 'security-code request rejected')
    // Balas pesan generik: 'invalid_request' untuk 4xx dan 'internal_error' untuk 5xx.
    return reply.status(status).send({ error: status >= 500 ? 'internal_error' : 'invalid_request' })
  })  // akhir: app.setErrorHandler((err: any, request, reply) =>

  // Rute POST. Argumen kedua `{ bodyLimit }` adalah opsi rute Fastify (batas ukuran badan khusus rute ini).
  // Handler async: nilai yang di-return dikirim sebagai jawaban; di sini kita selalu memakai `reply.status(...).send(...)`.
  // Auth: authMiddleware (api/index.ts) mengisi request.user lebih dulu; handler memeriksa ulang userId. Validasi: tanpa
  // skema JSON Fastify; isi badan divalidasi di submitSecurityCode (services/security-code-guard.ts).
  app.post('/security-code', { bodyLimit: SECURITY_CODE_BODY_LIMIT }, async (request, reply) => {
    // `request.user` diisi oleh authMiddleware. `(request as any)` melewati tipe karena properti `user` tidak ada di tipe bawaan.
    // `?.` aman bila `user` kosong. Pemeriksaan ulang di bawah adalah sabuk pengaman kedua bila hook auth tidak terpasang.
    const userId = (request as any).user?.id
    // Belum login: hentikan di sini.
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized' })  // 401 Unauthorized
    }

    // `??` (nullish coalescing): pakai `opts.db` kalau ada (tes); kalau tidak, muat klien Supabase server secara dinamis.
    // `await import('../index.js')` = dynamic import: modul api/index.ts baru dimuat saat dibutuhkan, menghindari impor
    // melingkar saat modul ini di-import. `as unknown as SecurityCodeDb` = pemaksaan tipe dua langkah karena klien Supabase
    // jauh lebih besar daripada tipe minimal yang dibutuhkan service.
    const db = opts.db ?? ((await import('../index.js')).supabase as unknown as SecurityCodeDb)
    // Satu panggilan ini mengerjakan semuanya: validasi, cek agen menunggu, kuota, enkripsi, simpan. Hasilnya `{ status, body, logNote? }`.
    const result = await submitSecurityCode(db, userId, request.body)
    // `logNote` hanya berisi tahap dan kode galat database yang aman (tidak pernah berisi kode yang diketik pengguna).
    if (result.logNote) request.log.error(result.logNote)
    // Balas dengan status dan badan dari hasil service.
    return reply.status(result.status).send(result.body)
  })  // akhir: app.post('/security-code', { bodyLimit: SECURITY_CODE_B...
}  // akhir: export async function agentCodeRoutes(app: FastifyInsta...
