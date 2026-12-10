// Tipe Fastify (`FastifyInstance` = lingkup server tempat rute dipasang; `FastifyPluginOptions` = tipe opsi plugin).
/*
 * RUTE IMPOR PROFIL DARI PDF LINKEDIN (api/routes/profile-import.ts)
 *
 * PERAN FILE
 * Satu endpoint: POST /api/profile/import/linkedin-pdf. Pengguna mengunggah PDF profil LinkedIn (atau CV), backend membaca
 * teksnya, mengekstrak data profil (pengalaman kerja, pendidikan, skill, dst.) dengan aturan dan model AI, lalu mengembalikan
 * PRATINJAU. Rute ini HANYA MEMBACA: tidak menulis ke tabel profil. Frontend yang menyimpan data setelah pengguna menyetujui pratinjau.
 *
 * POSISI DI ALUR APPLIFY
 * - Pemanggil: frontend (alur impor profil saat onboarding atau di halaman profil).
 * - Didaftarkan di api/index.ts dengan prefix `/api/profile` di dalam blok ber-auth.
 * - Memanggil: services/linkedin-pdf.ts (validasi dan ekstraksi teks PDF), services/ai-guard.service.ts (batas laju impor,
 *   `checkImportRate`), services/linkedin-import.service.ts (mengubah teks menjadi pratinjau, memakai AI dan OCR bila perlu).
 * - Satu-satunya tulisan ke database oleh rute ini: baris application_logs untuk menghitung batas laju (dilakukan guard).
 *
 * ANALOGI LARAVEL
 * Mirip `ProfileImportController@linkedinPdf` yang memakai `$request->file('pdf')`, tetapi di sini PDF dikirim sebagai badan
 * mentah (bukan multipart/form-data). Hook `onRequest` di bawah setara middleware khusus rute (`->middleware('consent')`) yang
 * berjalan sebelum badan dibaca. `setErrorHandler` setara pemetaan exception di `Handler::render` untuk kelompok rute ini saja.
 *
 * SIKLUS REQUEST FASTIFY UNTUK RUTE INI (urutan di sini penting dan berbeda dari rute lain)
 * 1. Routing mencocokkan POST /api/profile/import/linkedin-pdf.
 * 2. `onRequest` (api/index.ts): CORS dan penjaga JSON kosong. Lalu `onRequest` milik plugin ini: tolak 401 bila tidak ada header
 *    Bearer, tolak 400 bila header `x-ai-consent: true` tidak ada. Ini terjadi SEBELUM badan 5 MB dibaca, sehingga unggahan
 *    besar tanpa token/izin tidak membebani server.
 * 3. Parser konten khusus (`addContentTypeParser`) membaca badan application/pdf menjadi Buffer (maksimal `BODY_LIMIT`).
 * 4. `preHandler` `authMiddleware` (api/index.ts): token benar-benar diverifikasi ke Supabase, `request.user` terisi.
 * 5. Handler: `assertPdfUpload` (cek isi PDF) -> `guard.checkImportRate` (batas laju) -> `importer.importFromPdf` (ekstrak) -> JSON pratinjau.
 * 6. Galat apa pun yang dilempar sebelum/di handler diteruskan ke `setErrorHandler` plugin ini (413/415/4xx/500).
 *
 * DAFTAR ISI
 * - `ProfileImportRoutesOptions` : opsi plugin untuk tes (`guard` dan `importer` tiruan).
 * - `AI_CONSENT_REQUIRED_MESSAGE` (export) : pesan 400 bila persetujuan AI tidak dikirim.
 * - `BODY_LIMIT` : batas ukuran badan (5 MB + 1 byte).
 * - `profileImportRoutes` : plugin; satu rute POST dan tiga pengait (parser, hook, error handler).
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * - "Kenapa ada header x-ai-consent?" Memproses CV oleh AI/OCR memerlukan persetujuan pengguna (privasi). Pesan galatnya meminta pengguna
 *   mencentang persetujuan, jadi frontend diharapkan mengirim header itu hanya setelah dicentang; tanpa itu server menolak 400 sebelum PDF diproses.
 * - "Kenapa token dicek dua kali (hook onRequest dan authMiddleware)?" Hook di plugin ini hanya mengecek keberadaan header
 *   `Bearer` agar menolak murah SEBELUM badan besar dibaca. Verifikasi sebenarnya tetap oleh authMiddleware (preHandler, yang
 *   berjalan sesudah badan dibaca).
 * - "Apakah PDF disimpan?" Tidak. Diproses di memori, tidak ditulis ke disk, Storage, maupun database.
 * - "Kenapa batas ukuran `PDF_MAX_BYTES + 1`?" Supaya berkas tepat 5 MB lolos dari batas Fastify; kelebihan lebih dari itu
 *   ditolak 413 oleh Fastify, kelebihan kecil ditolak `assertPdfUpload`.
 */
import { FastifyInstance, FastifyPluginOptions } from 'fastify'
// `aiGuardService` = penjaga akses AI (batas laju, kuota). `AiAccessError` = galat yang membawa status HTTP, kode, dan `extra.retryAfterSec`.
// `type AiGuardService` hanya tipe, dipakai untuk `Pick<...>` pada opsi tes.
import { AiAccessError, aiGuardService, type AiGuardService } from '../../services/ai-guard.service.js'
// `PDF_MAX_BYTES` = 5 MB. `assertPdfUpload` = memastikan badan adalah PDF yang sah dan tidak kosong (melempar `LinkedInImportError` bila tidak).
import { LinkedInImportError, PDF_MAX_BYTES, assertPdfUpload } from '../../services/linkedin-pdf.js'
// `linkedInImportService` = objek tunggal yang mengubah PDF menjadi pratinjau profil (`importFromPdf`).
import { linkedInImportService, type LinkedInImportService } from '../../services/linkedin-import.service.js'

// Opsi plugin. `Pick<AiGuardService, 'checkImportRate'>` = tipe yang hanya mengambil satu method dari tipe lain; membuat tes cukup memberi objek tiruan dengan satu method.
export interface ProfileImportRoutesOptions extends FastifyPluginOptions {
  /** Hanya tes yang mengisi ini (penjaga dengan database tiruan). */
  guard?: Pick<AiGuardService, 'checkImportRate'>
  /** Hanya tes yang mengisi ini (pengimpor dengan model tiruan). */
  importer?: Pick<LinkedInImportService, 'importFromPdf'>
}  // akhir: export interface ProfileImportRoutesOptions extends Fas...

// Teks yang dikirim ke frontend bila header persetujuan AI tidak ada (kode `ai_consent_required`).
export const AI_CONSENT_REQUIRED_MESSAGE = 'Centang persetujuan pemrosesan CV oleh AI terlebih dahulu sebelum mengimpor profil.'

// Batas badan dalam byte untuk parser dan rute ini (5 MB + 1). Nilai lebih besar ditolak Fastify dengan 413 sebelum handler berjalan.
/** Fastify menolak badan lebih besar dari ini sebelum sampai ke kode; lebihnya sedikit ditolak assertPdfUpload. */
const BODY_LIMIT = PDF_MAX_BYTES + 1

// (Dokumentasi tambahan untuk `profileImportRoutes`; komentar yang sudah ada di bawah menjelaskan kontrak HTTP-nya.)
// Parameter: `app` (lingkup server), `opts` (opsi; `guard` dan `importer` hanya diisi tes).
// Nilai kembali: Promise kosong. Efek samping: mendaftarkan parser konten, hook onRequest, error handler, dan satu rute POST.
// Kalau diubah: menghapus hook onRequest membuat server membaca badan 5 MB dari permintaan tanpa token; menghapus pemeriksaan
// x-ai-consent mengizinkan pemrosesan AI tanpa persetujuan.
/**
 * Impor profil dari PDF LinkedIn. Rute ini hanya MEMBACA: mengembalikan pratinjau, tidak menulis ke tabel profil.
 * Penulisan dilakukan frontend sesudah pengguna menyetujui pratinjau.
 *
 *   POST /api/profile/import/linkedin-pdf
 *     Authorization: Bearer <JWT Supabase>   (dipasang oleh authMiddleware di api/index.ts)
 *     x-ai-consent: true                     (wajib; tanpa itu 400 ai_consent_required, tanpa memproses PDF)
 *     Content-Type: application/pdf          (isi PDF mentah di badan permintaan, maksimal 5 MB, bukan multipart)
 *   200 { success: true, preview: ImportPreview }
 *   400 not_pdf | empty_file   413 file_too_large   415 not_pdf   422 pdf_unreadable | pdf_too_long | pdf_no_text | nothing_found   503 ocr_unavailable
 *   429 rate_limited (+ Retry-After)   503 rate_limit_check_failed
 *
 * Batas laju sendiri (action 'profile_import'), tanpa pemeriksaan atau pemakaian kuota draf AI. PDF diproses di
 * memori dan tidak disimpan. Satu-satunya tulisan ke database adalah baris application_logs untuk batas laju.
 */
export async function profileImportRoutes(app: FastifyInstance, opts: ProfileImportRoutesOptions) {
  // `??` = pakai `opts.guard` bila ada (tes), kalau tidak pakai penjaga asli. Pola yang sama untuk `importer`. Ini dependency injection sederhana.
  const guard = opts.guard ?? aiGuardService
  // Pengimpor PDF: dari opsi tes, kalau tidak ada pakai pengimpor produksi.
  const importer = opts.importer ?? linkedInImportService

  // PDF mentah sebagai badan permintaan: tidak butuh plugin multipart. Hanya berlaku di plugin ini.
  // `addContentTypeParser` mengajari Fastify membaca badan bertipe `application/pdf` atau `application/octet-stream`.
  // `parseAs: 'buffer'` = isi badan diberikan sebagai Buffer (data biner) utuh. Callback `(_req, body, done) => done(null, body)`
  // = "tidak ada galat, hasil parse adalah body itu sendiri". Hanya berlaku di plugin ini (lingkup encapsulation).
  app.addContentTypeParser(['application/pdf', 'application/octet-stream'], { parseAs: 'buffer', bodyLimit: BODY_LIMIT }, (_req, body, done) => done(null, body))

  // Tolak permintaan tanpa token SEBELUM badan sebesar 5 MB dibaca. Token diverifikasi penuh oleh authMiddleware.
  // Hook `onRequest` milik plugin ini: berjalan paling awal, sebelum badan dibaca. Mengirim jawaban (401/400) berarti menghentikan siklus.
  // `return undefined` di akhir berarti "lanjut". `?.startsWith` aman bila header tidak ada.
  app.addHook('onRequest', async (request, reply) => {
    // Header Authorization tidak diawali 'Bearer ': tolak 401 sebelum badan PDF dibaca.
    if (!request.headers.authorization?.startsWith('Bearer ')) {
      return reply.status(401).send({ success: false, error: 'Unauthorized' })  // 401 Unauthorized
    }
    // Persetujuan pemrosesan CV oleh AI/OCR: diperiksa sebelum badan PDF dibaca, sebelum batas laju, dan sebelum importer.
    // Nilai header diubah ke teks, dipotong spasi, dan dikecilkan; hanya 'true' yang diterima (huruf besar-kecil diabaikan, jadi 'TRUE' juga lolos). Header HTTP selalu huruf kecil di `request.headers`.
    if (String(request.headers['x-ai-consent'] ?? '').trim().toLowerCase() !== 'true') {
      return reply.status(400).send({ success: false, code: 'ai_consent_required', error: AI_CONSENT_REQUIRED_MESSAGE })  // 400 ai_consent_required
    }
    // Lolos semua pemeriksaan awal: kembalikan undefined supaya Fastify melanjutkan.
    return undefined
  })  // akhir: app.addHook('onRequest', async (request, reply) =>

  // Penangan galat khusus plugin ini. Memetakan galat Fastify ke jawaban rapi:
  // FST_ERR_CTP_BODY_TOO_LARGE -> 413 (PDF melebihi batas); FST_ERR_CTP_INVALID_MEDIA_TYPE -> 415 (bukan application/pdf atau octet-stream);
  // galat lain: status 4xx dari Fastify dipertahankan, sisanya 500 dengan pesan umum (detail tidak dibocorkan; hanya kode dan nama galat dicatat).
  app.setErrorHandler((error: any, request, reply) => {
    // Badan melebihi batas ukuran: balas 413.
    if (error?.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      return reply.status(413).send({ success: false, code: 'file_too_large', error: 'Ukuran PDF terlalu besar, maksimal 5 MB.' })  // 413 file_too_large
    }
    // Content-Type bukan PDF atau octet-stream: balas 415.
    if (error?.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') {
      return reply.status(415).send({ success: false, code: 'not_pdf', error: 'Kirim berkas sebagai PDF (Content-Type: application/pdf).' })  // 415 not_pdf
    }
    // Status HTTP: pakai status 4xx dari galat Fastify, selain itu 500.
    const status = typeof error?.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 500 ? error.statusCode : 500
    // Untuk 5xx catat hanya kode dan nama galat (detail tidak dibocorkan ke log maupun klien).
    if (status >= 500) request.log.error({ code: error?.code, name: error?.name }, '[profile-import] galat tak terduga')
    // Kembalikan jawaban rapi: pesan umum untuk 5xx, pesan asli galat untuk 4xx.
    return reply.status(status).send({ success: false, error: status >= 500 ? 'Impor PDF gagal. Coba lagi nanti.' : String(error?.message ?? 'Permintaan tidak valid.') })
  })  // akhir: app.setErrorHandler((error: any, request, reply) =>

  // Satu-satunya rute. Opsi `bodyLimit` menaikkan batas badan khusus rute ini (bawaan Fastify hanya 1 MB).
  // Langkah handler:
  // 1. Ambil userId dari `request.user` (diisi authMiddleware); 401 bila kosong.
  // 2. `assertPdfUpload(request.body)` memeriksa berkas lebih dulu (murah) sehingga berkas bukan-PDF tidak memakai jatah batas laju.
  // 3. `guard.checkImportRate(userId, route)` mencatat/memeriksa batas laju impor; melempar `AiAccessError` bila terlampaui (429 + header Retry-After).
  // 4. `importer.importFromPdf(pdf, { userId })` mengekstrak teks (OCR bila PDF hasil pindai) dan menyusun pratinjau.
  // 5. Jawaban `{ success: true, preview }`.
  // Galat: `LinkedInImportError` (status/kode dari service), `AiAccessError` (batas laju, dengan Retry-After), selain itu 500 generik.
  // Kalau diubah: memindahkan langkah 3 sebelum langkah 2 membuat berkas rusak ikut menghabiskan jatah batas laju.
  // Auth: hook onRequest plugin ini menolak permintaan tanpa Bearer (401) dan tanpa header x-ai-consent (400);
  // authMiddleware di api/index.ts lalu memverifikasi token, dan handler memeriksa ulang userId. Validasi: tanpa skema
  // JSON Fastify; berkas dicek assertPdfUpload (services/linkedin-pdf.ts).
  app.post('/import/linkedin-pdf', { bodyLimit: BODY_LIMIT }, async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Kalau userId kosong berarti pengguna belum login (token tidak sah), jadi hentikan di sini. Balas 401.
    if (!userId) return reply.status(401).send({ success: false, error: 'Unauthorized' })

    // Impor dibungkus try: galat khusus diterjemahkan ke status HTTP di catch.
    try {
      // Periksa berkas lebih dulu (murah): berkas yang bukan PDF tidak menghabiskan jatah batas laju.
      const pdf = assertPdfUpload(request.body)
      // `request.routeOptions?.url` = pola rute terdaftar (tanpa parameter nyata); `??` jatuh ke `request.url` bila tidak ada.
      await guard.checkImportRate(userId, request.routeOptions?.url ?? request.url)
      // Ubah PDF menjadi pratinjau profil lewat model AI (importFromPdf di services/linkedin-import.service.ts). Rute
      // ini tidak menulis ke database.
      const preview = await importer.importFromPdf(pdf, { userId })
      // Kembalikan `{ success: true, preview }` ke frontend.
      return { success: true, preview }
    // Tangkap galat dari validasi PDF, batas laju, atau pengimpor.
    } catch (error: any) {
      // Galat impor yang dikenal (PDF rusak, dsb.): balas status dan kode dari galat itu.
      if (error instanceof LinkedInImportError) {
        return reply.status(error.statusCode).send({ success: false, code: error.code, error: error.message })  // status, kode, dan pesan dari LinkedInImportError
      }
      // Batas laju terlampaui (AiAccessError): kirim status dari galat, biasanya 429.
      if (error instanceof AiAccessError) {
        // Header HTTP `Retry-After` memberi tahu klien berapa detik harus menunggu sebelum mencoba lagi (dipakai bersama status 429).
        if (error.extra.retryAfterSec) reply.header('Retry-After', String(error.extra.retryAfterSec))
        // Balas dengan objek berikut.
        return reply.status(error.statusCode).send({
          success: false,  // penanda gagal
          error: error.message,  // pesan galat
          code: error.code,  // kode galat
          // Spread kondisional: bila ada `retryAfterSec`, properti itu ditambahkan ke objek jawaban; bila tidak, yang disebar adalah objek kosong (tidak menambah apa pun).
          ...(error.extra.retryAfterSec ? { retryAfterSec: error.extra.retryAfterSec } : {}),
        })  // akhir: return reply.status(error.statusCode).send(
      }  // akhir: if (error instanceof AiAccessError)
      // Galat tak terduga: catat hanya kode dan nama galat.
      request.log.error({ code: error?.code, name: error?.name }, '[profile-import] impor gagal')
      return reply.status(500).send({ success: false, error: 'Impor PDF gagal. Coba lagi nanti.' })  // 500 dengan pesan umum
    }  // akhir: catch (error: any)
  })  // akhir: app.post('/import/linkedin-pdf', { bodyLimit: BODY_LIMI...
}  // akhir: export async function profileImportRoutes(app: FastifyI...
