// Tipe Fastify: `FastifyInstance` (lingkup server), `FastifyPluginOptions` (opsi plugin), `FastifyReply`/`FastifyRequest` (jawaban dan permintaan).
/*
 * RUTE EKSTENSI CHROME/EDGE (api/routes/extension.ts)
 *
 * PERAN FILE
 * Semua endpoint di bawah /api/extension yang dipanggil ekstensi browser Applify, jalur kirim "manual berbantuan" untuk portal yang
 * butuh login atau tidak bisa dijalankan worker. Alurnya: pengguna menyetujui lamaran di /approvals, lalu ekstensi (a) menukar JWT
 * pengguna dengan token khusus ekstensi, (b) mengambil daftar persetujuan atau tugas antrean `extension_apply`, (c) meminta rencana
 * pengisian formulir ke backend (`plan-form`), (d) mengisi formulir di tab pengguna, (e) meminta izin akhir sebelum menekan Submit
 * (`authorize-submit`), dan (f) melaporkan hasilnya (`report-run`). Backend memegang aturan, ekstensi hanya menjalankan.
 *
 * POSISI DI ALUR APPLIFY
 * - Pemanggil: ekstensi (folder extension/, service worker dan content script) dan frontend (kartu "Hubungkan ekstensi", yang
 *   memanggil POST /token dan POST /revoke-all dengan JWT pengguna).
 * - Didaftarkan di api/index.ts dengan prefix `/api/extension` DI LUAR blok ber-auth, karena rute selain /token dan /revoke-all
 *   memakai token ekstensi (berawalan `ext_tok_v1.`), bukan JWT Supabase. Verifikasinya dilakukan fungsi lokal `requireExtensionUser`.
 * - Memanggil (services/): extension-token.ts (buat dan verifikasi token), extension-runner.ts (aturan persetujuan, otorisasi kirim,
 *   laporan hasil, pencabutan token), extension-planner.ts (rencana pengisian formulir dengan AI), extension-documents.ts (berkas
 *   CV/surat), extension-answers.ts (bank jawaban), extension-queue.ts (antrean extension_apply), extension-presence.ts (tanda
 *   ekstensi hidup), submit-classifier.service.ts (AI penggolong hasil kirim), ai-guard.service.ts (batas laju).
 * - Pasangan di api/routes/extension-agent.ts: loop agen ekstensi (`/api/extension/agent/*`) memakai pola autentikasi yang sama.
 *
 * ANALOGI LARAVEL
 * Seperti satu `ExtensionController` dengan guard khusus (token abilities Sanctum `extension:apply`) dan beberapa method yang
 * dipanggil klien non-browser. `requireExtensionUser` setara middleware yang ditulis sebagai fungsi biasa dan dipanggil di awal
 * setiap method (bukan didaftarkan lewat routes). Rute /token memakai `preHandler: [primaryAuth]` pada rute itu sendiri, setara
 * `Route::post(...)->middleware('auth')` pada satu rute saja.
 *
 * SIKLUS REQUEST FASTIFY UNTUK RUTE EKSTENSI
 * request masuk -> onRequest (CORS; origin `chrome-extension://...` diizinkan oleh services/cors-options.ts) -> parsing JSON ->
 * (tidak ada preHandler global untuk plugin ini) -> untuk /token dan /revoke-all: preHandler `primaryAuth` (authMiddleware) ->
 * handler -> `requireExtensionUser` (bearer -> verifikasi tanda tangan token -> cek pencabutan) -> service -> JSON -> onSend -> respons.
 * Pada rute yang mengirim jawaban dari fungsi bantu lalu `return reply`, Fastify tahu jawaban sudah ditangani.
 *
 * DAFTAR ISI
 * - `ExtensionRoutesOptions` : opsi plugin untuk tes (db, authenticatePrimary, planner, now, env, submitClassifier tiruan).
 * - `parseSubmitSignals` : membersihkan sinyal hasil kirim dari ekstensi.
 * - `extensionRoutes` : plugin; berisi `requireExtensionUser` dan 13 rute, bernomor di komentar: /token, /revoke-all, /pending-approvals,
 *   /plan-form, /documents/:approvalId/:kind, /answers, /authorize-submit, /classify-submit, /report-run, /auto-submit-stop,
 *   /jobs/claim, /jobs/:id/heartbeat, /jobs/:id/release.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * - "Kenapa ekstensi memakai token sendiri, bukan JWT Supabase?" Token khusus ekstensi (scope `extension:apply`, masa berlaku
 *   paling lama 8 jam) bila bocor hanya bisa dipakai untuk rute ekstensi, tidak untuk seluruh API. Pengguna bisa mencabutnya lewat
 *   "Putuskan semua perangkat" (menaikkan versi minimum token; token dengan versi lebih lama ditolak `token_revoked`).
 * - "Bagaimana lamaran tidak terkirim tanpa persetujuan?" Setiap rute yang menyentuh lamaran memanggil `verifyExtensionApproval`
 *   (persetujuan harus milik pengguna, berstatus approved, belum dipakai dan belum kedaluwarsa), dan `authorize-submit` memeriksa
 *   sekali lagi tepat sebelum klik Submit, termasuk kuota harian.
 * - "Kenapa berkas CV lewat backend, bukan langsung dari Supabase Storage?" Supaya ekstensi tidak butuh izin host Supabase;
 *   backend memeriksa kepemilikan dulu, lalu mengirim berkas dengan header `no-store` dan `nosniff`.
 * - "Kenapa /classify-submit tidak pernah 500 saat AI gagal?" Kegagalan AI dijawab 200 dengan `verdict: 'unknown'`, supaya
 *   ekstensi tidak salah menganggap lamaran gagal (dan pengguna menekan Kirim lagi) hanya karena penggolong bermasalah.
 */
import { FastifyInstance, FastifyPluginOptions, FastifyReply, FastifyRequest } from 'fastify'
// Hanya tipe klien Supabase (`import type` dibuang saat kompilasi); dipakai pada opsi `db` dan fungsi `getDb`.
import type { SupabaseClient } from '@supabase/supabase-js'
// Dipakai sebagai autentikasi JWT pengguna pada dua rute saja (POST /token dan POST /revoke-all), lewat opsi `preHandler` rute.
import { authMiddleware } from '../middleware/auth.js'
// Utilitas "kerjakan sesudah balasan terkirim": `afterReplyFor(request)` mendaftarkan tugas (mis. notifikasi), `runAfterReplyTasks` (hook onResponse) menjalankannya.
import { afterReplyFor, runAfterReplyTasks } from '../../services/after-reply.js'
// Dari services/extension-token.ts: `createExtensionToken` (membuat token `ext_tok_v1.*` bertanda tangan HMAC), `verifyExtensionToken` (memeriksa tanda tangan dan masa berlaku),
// `extractBearerToken` (mengambil token dari header Authorization), `ExtensionTokenConfigError` (galat bila kunci penandatangan belum diatur).
import {
  createExtensionToken,  // membuat token ekstensi bertanda tangan
  ExtensionTokenConfigError,  // galat bila kunci penandatangan belum diatur
  extractBearerToken,  // ambil token dari header Authorization
  verifyExtensionToken,  // periksa tanda tangan dan masa berlaku token
} from '../../services/extension-token.js'
// Dari services/extension-planner.ts: `extensionPlanner` (objek tunggal perencana isian formulir berbasis AI), `ExtensionPlanner` (tipe/kelasnya, untuk opsi tes),
// `ExtensionPlanRateLimitError` (galat batas laju perencana, dijawab 429).
import {
  extensionPlanner,  // objek perencana isian formulir berbasis AI
  ExtensionPlanRateLimitError,  // galat batas laju perencana (dijawab 429)
  ExtensionPlanner,  // kelas perencana (untuk opsi tes)
} from '../../services/extension-planner.js'
// Dari services/extension-runner.ts, inti aturan sisi server untuk ekstensi: `verifyExtensionApproval` (persetujuan sah?), `authorizeExtensionSubmit` (izin akhir sebelum Submit),
// `reportExtensionRun` (menyimpan hasil), `recordAutoSubmitStop` (alasan berhenti kirim otomatis), `listPendingExtensionApprovals`, `getUserMinTokenVersion` + `revokeAllExtensionTokens` (pencabutan token),
// `isUuid` (type guard UUID), `REPORT_RUN_BODY_LIMIT` (batas badan laporan 8 MB), `ExtensionRunnerError` (galat dengan status dan kode).
import {
  authorizeExtensionSubmit,  // izin akhir sebelum menekan Submit
  ExtensionRunnerError,  // galat dengan status dan kode
  getUserMinTokenVersion,  // versi token minimum milik pengguna
  isUuid,  // type guard format UUID
  listPendingExtensionApprovals,  // daftar persetujuan yang bisa dikerjakan ekstensi
  REPORT_RUN_BODY_LIMIT,  // batas ukuran badan laporan (8 MB)
  recordAutoSubmitStop,  // catat alasan kirim otomatis berhenti
  reportExtensionRun,  // simpan hasil jalan ekstensi
  revokeAllExtensionTokens,  // cabut semua token ekstensi pengguna
  verifyExtensionApproval,  // periksa persetujuan sah untuk ekstensi
} from '../../services/extension-runner.js'
// Berkas lamaran untuk ekstensi: `isExtDocumentKind` (type guard jenis berkas: resume, cover_letter, transcript, portfolio) dan `loadExtensionDocument` (membaca isi berkas milik pemilik persetujuan).
import { isExtDocumentKind, loadExtensionDocument } from '../../services/extension-documents.js'
// Menyimpan jawaban dari panel ekstensi ke bank jawaban pengguna (tabel user_form_answers).
import { saveExtensionAnswers } from '../../services/extension-answers.js'
// Mengambil jawaban "mengapa tertarik" yang disunting pengguna di kartu persetujuan, agar dipakai apa adanya oleh perencana.
import { editedInterestAnswer } from '../../services/approval-answer-edit.js'
// Antrean `extension_apply`: klaim satu tugas, kirim detak (heartbeat) agar klaim tidak dianggap mati, dan lepaskan tugas.
import { claimNextExtensionJob, heartbeatExtensionJob, releaseExtensionJob } from '../../services/extension-queue.js'
// Mencatat bahwa ekstensi pengguna sedang hidup (kolom extension_last_seen_at), dibatasi sekali per 30 detik per pengguna.
import { recordExtensionSeen } from '../../services/extension-presence.js'
// Penjaga akses AI (batas laju); diberikan ke penggolong hasil kirim.
import { aiGuardService } from '../../services/ai-guard.service.js'
// Dari services/submit-classifier.service.ts: `createSubmitClassifier` (membuat penggolong AI), `clampSubmitText` (memotong teks halaman ke batas aman),
// `SubmitClassifier` dan `SubmitSignals` (tipe fungsi penggolong dan bentuk sinyal hasil kirim).
import {
  clampSubmitText,  // potong teks halaman ke batas aman
  createSubmitClassifier,  // buat penggolong hasil kirim berbasis AI
  type SubmitClassifier,  // tipe fungsi penggolong
  type SubmitSignals,  // tipe sinyal hasil kirim
} from '../../services/submit-classifier.service.js'

// Opsi plugin; semuanya hanya diisi tes (injeksi dependensi): database tiruan, autentikasi primer tiruan, perencana tiruan, jam tiruan, env tiruan, dan penggolong tiruan.
export interface ExtensionRoutesOptions extends FastifyPluginOptions {
  /** Injeksi tes offline (DB tiruan). */
  db?: SupabaseClient
  /** Injeksi autentikasi JWT primer untuk POST /token di tes. */
  authenticatePrimary?: (request: FastifyRequest, reply: FastifyReply) => Promise<void>
  /** Injeksi planner tiruan di tes. */
  planner?: ExtensionPlanner
  /** Jam tiruan di tes. */
  now?: () => number
  /** Env tiruan di tes (untuk EXTENSION_TOKEN_SECRET / SESSION_ENCRYPTION_KEY). */
  env?: Record<string, string | undefined>
  /** Penggolong hasil kirim tiruan di tes (bawaan: AI produksi dengan batas laju ai-guard). */
  submitClassifier?: SubmitClassifier
}  // akhir: export interface ExtensionRoutesOptions extends Fastify...

// (Dokumentasi tambahan `parseSubmitSignals`.)
// Parameter: `raw` bertipe `unknown` (apa pun dari klien). Nilai kembali: `SubmitSignals` yang sudah aman.
// Langkah: bila `raw` bukan objek biasa (null atau array juga ditolak), anggap `{}`; lalu `controlPresent` dan `urlChanged` hanya diterima bila boolean (selain itu null),
// dan `network` hanya 'accepted' atau 'rejected' (selain itu 'none'). Hasilnya dipakai untuk log, bukan keputusan akses.
/** `signals` kiriman ekstensi: hanya bentuk yang dikenal; nilai lain jadi netral (`null` / `none`). Dipakai untuk log. */
function parseSubmitSignals(raw: unknown): SubmitSignals {
  // Pastikan `raw` objek biasa (bukan null atau array); selain itu pakai objek kosong.
  const rec = (typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>
  // Ambil field `network` yang dikirim ekstensi.
  const net = rec.network
  // Kembalikan sinyal yang sudah aman.
  return {
    controlPresent: typeof rec.controlPresent === 'boolean' ? rec.controlPresent : null,  // ada tombol kirim di halaman? (true, false, atau null bila tidak dikirim)
    urlChanged: typeof rec.urlChanged === 'boolean' ? rec.urlChanged : null,  // URL berubah setelah klik? (true, false, atau null)
    network: net === 'accepted' || net === 'rejected' ? net : 'none',  // status jaringan: 'accepted', 'rejected', atau 'none'
  }  // akhir: return
}  // akhir: function parseSubmitSignals(raw: unknown): SubmitSignals

/**
 * Plugin Fastify untuk kelompok /api/extension (prefix dipasang di api/index.ts, di luar blok ber-auth).
 * Parameter: `app` (lingkup server), `opts` (opsi tes). Nilai kembali: Promise kosong. Efek samping: mendaftarkan 13 rute.
 */
export async function extensionRoutes(app: FastifyInstance, opts: ExtensionRoutesOptions) {
  // Dependensi plugin, semuanya dapat diganti lewat opsi untuk tes: `now` (fungsi jam dalam milidetik; bawaan `Date.now`), `planner`, `env` (bawaan `process.env`),
  // `getDb` (klien Supabase malas lewat dynamic import api/index.ts), `primaryAuth` (autentikasi JWT pengguna; bawaan authMiddleware), `submitClassifier` (penggolong hasil kirim).
  const now = opts.now ?? Date.now
  const planner = opts.planner ?? extensionPlanner  // perencana: dari opsi tes atau perencana produksi
  const env = opts.env ?? process.env  // variabel lingkungan: dari opsi tes atau process.env
  const getDb = async (): Promise<SupabaseClient> => opts.db ?? ((await import('../index.js')).supabase as SupabaseClient)  // klien Supabase malas (dimuat saat dipakai)
  const primaryAuth = opts.authenticatePrimary ?? authMiddleware  // autentikasi JWT utama (bawaan authMiddleware)
  const submitClassifier = opts.submitClassifier ?? createSubmitClassifier({ guard: aiGuardService })  // penggolong hasil kirim (bawaan AI produksi dengan batas laju)

  /**
   * Autentikasi token ekstensi, dipanggil manual di awal tiap handler (padanan authMiddleware untuk jalur ekstensi).
   * Nilai kembali: `userId` bila token sah; `null` bila gagal (jawaban 401 atau 503 SUDAH dikirim di dalam fungsi ini, sehingga pemanggil cukup `return reply`).
   * Langkah kerja:
   * 1. `extractBearerToken` mengambil token; kosong -> 401.
   * 2. `verifyExtensionToken` memeriksa tanda tangan HMAC, masa berlaku, dan scope. Hasil gagal punya properti `reason` (dipakai sebagai `code` jawaban).
   * 3. Bandingkan `tokenVersion` token dengan versi minimum milik pengguna (dari database). Lebih kecil = token sudah dicabut -> 401 `token_revoked`.
   * 4. Lolos: kembalikan `verified.userId`.
   * Galat: kunci penandatangan belum diatur -> 503; galat modul runner -> statusnya sendiri; galat lain dilempar ulang.
   * Kalau diubah: menghapus langkah 3 membuat token yang sudah dicabut tetap berlaku sampai kedaluwarsa.
   */
  async function requireExtensionUser(request: FastifyRequest, reply: FastifyReply): Promise<string | null> {
    // Ambil token dari header Authorization.
    const bearer = extractBearerToken(request.headers.authorization)
    // Tidak ada token:
    if (!bearer) {
      reply.status(401).send({ error: 'Token ekstensi diperlukan' })  // balas 401: token ekstensi diperlukan
      return null  // kembalikan null
    }
    // Verifikasi dibungkus try karena kunci penandatangan bisa belum diatur.
    try {
      // Periksa tanda tangan, masa berlaku, dan scope token.
      const verified = verifyExtensionToken(bearer, { now: new Date(now()), env })
      // Type guard `'reason' in verified`: hanya hasil verifikasi yang gagal punya properti `reason`; ini membedakan dua bentuk hasil (sukses vs gagal).
      if ('reason' in verified) {
        reply.status(401).send({ error: 'Token ekstensi tidak sah atau sudah kedaluwarsa', code: verified.reason })  // balas 401 dengan alasan penolakan
        return null  // kembalikan null
      }
      // Versi minimum token pengguna dari database.
      const minVer = await getUserMinTokenVersion(await getDb(), verified.userId)
      // Token lebih lama dari versi minimum berarti sudah dicabut.
      if (verified.tokenVersion < minVer) {
        // Balas 401 dengan kode token_revoked.
        reply.status(401).send({
          error: 'Token ekstensi sudah dicabut dari Pengaturan. Buat token baru untuk menghubungkan ulang.',  // pesan untuk pengguna
          code: 'token_revoked',  // kode galat
        })
        return null  // kembalikan null
      }  // akhir: if (verified.tokenVersion < minVer)
      // Token sah: kembalikan id pengguna.
      return verified.userId
    // Tangkap galat dari verifikasi atau pembacaan versi token.
    } catch (err: any) {
      // Kunci penandatangan belum diatur di server: balas 503.
      if (err instanceof ExtensionTokenConfigError) {
        reply.status(503).send({ error: err.message, code: err.code })  // 503 dengan pesan galat
        return null  // kembalikan null
      }
      // Galat dari modul runner ekstensi: balas status dan kode galat itu.
      if (err instanceof ExtensionRunnerError) {
        reply.status(err.statusCode).send({ error: err.message, code: err.code })  // status dan kode dari galat
        return null  // kembalikan null
      }
      // Galat lain dilempar ulang.
      throw err
    }  // akhir: catch (err: any)
  }  // akhir: async function requireExtensionUser(request: FastifyReq...

  // POST /api/extension/token : menukar JWT pengguna (lewat `preHandler: [primaryAuth]`) dengan token ekstensi. Badan opsional: `{ ttlSeconds }`.
  // `typeof rawTtl === 'number' ? rawTtl : undefined` = TTL hanya dipakai bila berupa angka (batas minimum dan maksimum diatur `createExtensionToken`).
  // Token membawa versi (`ver`) dari database supaya pencabutan massal bekerja. Jawaban: objek token dari `createExtensionToken`.
  // Galat: konfigurasi kunci 503; galat runner statusnya sendiri; selain itu 400.
  // 1. Terbitkan token scoped `extension:apply` hanya untuk pengguna yang terautentikasi JWT Supabase utama.
  // Auth: preHandler primaryAuth (authMiddleware) memverifikasi JWT Supabase pengguna, bukan token ekstensi; handler
  // memeriksa ulang userId. Validasi: hanya ttlSeconds opsional yang dibaca, batasnya diatur createExtensionToken.
  app.post('/token', { preHandler: [primaryAuth] }, async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Belum login: balas 401.
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })
    // Ambil masa berlaku token yang diminta (detik), bila ada.
    const rawTtl = (request.body as any)?.ttlSeconds
    // Pembuatan token dibungkus try.
    try {
      // Versi minimum token pengguna dari database.
      const ver = await getUserMinTokenVersion(await getDb(), userId)
      // Buat token ekstensi bertanda tangan (createExtensionToken di services/extension-token.ts); nilai kembaliannya
      // dikirim ke ekstensi.
      return createExtensionToken(userId, {
        ttlSec: typeof rawTtl === 'number' ? rawTtl : undefined,  // TTL dipakai hanya bila berupa angka
        ver,  // versi token
        now: new Date(now()),  // waktu sekarang
        env,  // env penandatangan
      })  // akhir: return createExtensionToken(userId,
    // Tangkap galat.
    } catch (err: any) {
      // Kunci penandatangan belum diatur: balas 503.
      if (err instanceof ExtensionTokenConfigError) {
        return reply.status(503).send({ error: err.message, code: err.code })  // 503 dengan pesan galat
      }
      // Galat dari modul runner ekstensi: balas status dan kode galat itu.
      if (err instanceof ExtensionRunnerError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })  // status dan kode dari galat
      }
      // Galat lain: balas 400.
      return reply.status(400).send({ error: err?.message ?? 'Gagal membuat token ekstensi' })
    }  // akhir: catch (err: any)
  })  // akhir: app.post('/token', { preHandler: [primaryAuth] }, async...

  // POST /api/extension/revoke-all : menaikkan versi minimum token pengguna di database; semua token ekstensi lama langsung ditolak (`token_revoked`).
  // 1b. Cabut seluruh token ekstensi lama ("Putuskan semua perangkat"), wajib JWT utama.
  // Auth: preHandler primaryAuth memverifikasi JWT pengguna (bukan token ekstensi); handler memeriksa ulang userId.
  // Validasi: tidak ada badan yang dibaca.
  app.post('/revoke-all', { preHandler: [primaryAuth] }, async (request, reply) => {
    // Ambil id pengguna yang diisi authMiddleware di request.user. `(request as any)` melewati pengecekan tipe
    // TypeScript, dan `?.` aman bila user kosong.
    const userId = (request as any).user?.id
    // Belum login: balas 401.
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })
    // Pencabutan dibungkus try.
    try {
      // Naikkan versi minimum token pengguna (revokeAllExtensionTokens di services/extension-runner.ts): semua token
      // lama langsung tidak sah.
      return await revokeAllExtensionTokens(await getDb(), userId, new Date(now()))
    // Tangkap galat.
    } catch (err: any) {
      // Galat dari modul runner ekstensi: balas status dan kode galat itu.
      if (err instanceof ExtensionRunnerError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })  // status dan kode dari galat
      }
      return reply.status(500).send({ error: err?.message ?? 'Gagal mencabut token ekstensi' })  // 500 dengan pesan galat
    }  // akhir: catch (err: any)
  })  // akhir: app.post('/revoke-all', { preHandler: [primaryAuth] },...

  // GET /api/extension/pending-approvals : daftar persetujuan yang sudah disetujui dan masih bisa dikerjakan ekstensi (belum kedaluwarsa, belum dipakai kirim, bukan LinkedIn). Jawaban: `{ items }`.
  // 2. Daftar persetujuan aktif (`approved`, belum dipakai submit, bukan LinkedIn).
  // Auth: rute ini di luar blok authMiddleware di api/index.ts; requireExtensionUser memverifikasi token ekstensi di
  // awal handler. Validasi: tanpa skema JSON Fastify, badan dicek manual di handler dan di service.
  app.get('/pending-approvals', async (request, reply) => {
    // Pola awal setiap handler ekstensi: `requireExtensionUser` mengembalikan `userId` atau null. Bila null, jawaban galat sudah dikirim, jadi cukup `return reply`.
    const userId = await requireExtensionUser(request, reply)
    // Tidak lolos verifikasi: hentikan di sini, balasan sudah dikirim.
    if (!userId) return reply
    // Pengambilan daftar dibungkus try.
    try {
      // Ambil persetujuan aktif milik pengguna (listPendingExtensionApprovals di services/extension-runner.ts).
      const items = await listPendingExtensionApprovals(await getDb(), userId, new Date(now()))
      // Kembalikan `{ items }`.
      return { items }
    // Tangkap galat.
    } catch (err: any) {
      // Galat dari service aturan ekstensi (ExtensionRunnerError): balas dengan status dan kode dari galat itu.
      if (err instanceof ExtensionRunnerError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })
      }
      return reply.status(500).send({ error: err?.message ?? 'Gagal mengambil daftar persetujuan' })  // 500 dengan pesan galat
    }  // akhir: catch (err: any)
  })  // akhir: app.get('/pending-approvals', async (request, reply) =>

  // POST /api/extension/plan-form : ekstensi mengirim daftar kontrol formulir terstruktur dari tab aktif (bukan HTML mentah dan bukan cookie), backend mengembalikan rencana isian.
  // Badan penting: `approvalId`, `pageUrl` (wajib), `jobId`, `controls`, `noticeText`, `hasPasswordInput`, `hasCaptchaIframe`, dan petunjuk lain.
  // Langkah: validasi dua kolom wajib (400), `verifyExtensionApproval` (persetujuan sah, kalau tidak jawab status dan kode galatnya), ambil email pengguna dari Supabase Auth bila bisa,
  // lalu `planner.planForm(...)`, yang membaca profil dan jawaban tersimpan dan memakai AI. Batas laju perencana dijawab 429 + Retry-After.
  // Efek samping: memanggil model AI (berbiaya) dan membaca profil; tidak menulis lamaran.
  // 3. Rencanakan isian formulir dari kontrol terstruktur tab aktif (tanpa raw HTML / cookie).
  // Auth: rute ini di luar blok authMiddleware di api/index.ts; requireExtensionUser memverifikasi token ekstensi di
  // awal handler. Validasi: tanpa skema JSON Fastify, badan dicek manual di handler dan di service.
  app.post('/plan-form', async (request, reply) => {
    // Verifikasi token ekstensi; hasilnya id pengguna atau null (jawaban 401 atau 503 sudah terkirim).
    const userId = await requireExtensionUser(request, reply)
    // Tidak lolos verifikasi: hentikan di sini, balasan sudah dikirim.
    if (!userId) return reply
    // Badan sebagai objek bebas yang belum divalidasi; `?? {}` bila kosong.
    const body = (request.body ?? {}) as Record<string, unknown>
    // Id persetujuan dari badan; selain string jadi teks kosong.
    const approvalId = typeof body.approvalId === 'string' ? body.approvalId : ''
    // URL halaman formulir dari badan.
    const pageUrl = typeof body.pageUrl === 'string' ? body.pageUrl : ''
    // Salah satu kosong: tolak 400.
    if (!approvalId || !pageUrl) {
      return reply.status(400).send({ error: 'approvalId dan pageUrl wajib diisi' })  // 400 Bad Request
    }

    // Perencanaan dibungkus try.
    try {
      // Klien database.
      const db = await getDb()
      // Pastikan persetujuan sah untuk ekstensi (milik pengguna, sudah disetujui, belum kedaluwarsa) lewat
      // verifyExtensionApproval.
      const approvalCheck = await verifyExtensionApproval(db, {
        userId,  // pengguna
        approvalId,  // id persetujuan
        jobId: typeof body.jobId === 'string' ? body.jobId : undefined,  // id lowongan bila string
        now: new Date(now()),  // waktu sekarang
      })  // akhir: const approvalCheck = await verifyExtensionApproval(db,
      // Verifikasi gagal (hasilnya membawa `code`): balas status dan kode dari verifikasi.
      if ('code' in approvalCheck) {
        return reply.status(approvalCheck.statusCode).send({ error: approvalCheck.error, code: approvalCheck.code })  // status, pesan, dan kode dari verifikasi
      }

      // IIFE (fungsi yang langsung dipanggil) untuk mengambil email pengguna dari API admin Supabase Auth. Dibungkus try/catch dan mengembalikan undefined bila gagal atau bila DB tiruan di tes tidak punya `auth.admin`.
      // `?.` berantai aman terhadap objek yang tidak ada.
      const authEmail = await (async () => {
        // Ambil email dalam try; bila gagal hasilnya undefined.
        try {
          // Akses admin API Supabase Auth (db tiruan di tes bisa tidak punya).
          const admin = (db as any)?.auth?.admin
          // Bila method getUserById ada:
          if (admin && typeof admin.getUserById === 'function') {
            // Ambil data pengguna dari Supabase Auth.
            const res = await admin.getUserById(userId)
            // Kembalikan email bila berupa string.
            return typeof res?.data?.user?.email === 'string' ? res.data.user.email : undefined
          }  // akhir: if (admin && typeof admin.getUserById === 'function')
        // Galat diabaikan; email dianggap tidak diketahui.
        } catch {
          // Abaikan bila mock DB tidak menyertakan auth.admin
        }
        // Tidak ada email: kembalikan undefined.
        return undefined
      })()

      // Minta perencana menyusun rencana isian dari kontrol formulir (planForm di services/extension-planner.ts).
      return await planner.planForm({
        db,  // database
        userId,  // pengguna
        userEmail: authEmail,  // email pengguna
        jobId: approvalCheck.row.job_id,  // lowongan dari baris persetujuan
        approvalId,  // id persetujuan
        approvalCreatedAt: typeof approvalCheck.row.created_at === 'string' ? approvalCheck.row.created_at : null,  // waktu persetujuan dibuat
        coverLetter: approvalCheck.row.cover_letter ?? null,  // surat lamaran tersimpan
        // STATUS UAT-062: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/extension-planner-edited-interest.test.ts) | E2E BELUM
        // Jawaban "mengapa tertarik" yang disunting pengguna di kartu persetujuan dipakai apa adanya di kolom yang menanyakannya.
        editedInterestAnswer: editedInterestAnswer(approvalCheck.row.answers),
        pageUrl,  // URL halaman formulir
        noticeText: typeof body.noticeText === 'string' ? body.noticeText : '',  // teks pemberitahuan di halaman
        hasPasswordInput: Boolean(body.hasPasswordInput),  // ada kolom sandi?
        hasCaptchaIframe: Boolean(body.hasCaptchaIframe),  // ada iframe captcha?
        // Spread kondisional: properti hanya ditambahkan bila ekstensi mengirim boolean; selain itu tidak ada (nilai bawaan perencana dipakai).
        ...(typeof body.hasOpeningCta === 'boolean' ? { hasOpeningCta: body.hasOpeningCta } : {}),
        ...(typeof body.formRootFound === 'boolean' ? { formRootFound: body.formRootFound } : {}),  // akar formulir ditemukan?
        sectionHeadings: body.sectionHeadings,  // judul bagian halaman
        validationErrors: body.validationErrors,  // galat validasi di halaman
        repeatableSections: body.repeatableSections,  // bagian berulang (mis. pengalaman kerja)
        rawControls: body.controls,  // kontrol formulir mentah dari ekstensi
        retryHints: body.retryHints,  // petunjuk percobaan ulang
      })  // akhir: return await planner.planForm(
    // Tangkap galat.
    } catch (err: any) {
      // Batas laju perencana terlampaui:
      if (err instanceof ExtensionPlanRateLimitError) {
        reply.header('Retry-After', String(err.retryAfterSec))  // beri tahu klien berapa detik harus menunggu
        return reply.status(429).send({ error: err.message, code: err.code, retryAfterSec: err.retryAfterSec })  // 429 dengan detik menunggu
      }
      // Status dari galat bila angka, kalau tidak 400.
      const status = typeof err?.statusCode === 'number' ? err.statusCode : 400
      // Balas dengan status itu, pesan galat, dan kode bila ada.
      return reply.status(status).send({ error: err?.message ?? 'Gagal merencanakan pengisian', ...(err?.code ? { code: err.code } : {}) })
    }  // akhir: catch (err: any)
  })  // akhir: app.post('/plan-form', async (request, reply) =>

  // GET /api/extension/documents/:approvalId/:kind : mengirim berkas bagi ekstensi untuk dipasang ke kolom unggah. `:kind` = resume | cover_letter | transcript | portfolio.
  // Langkah: validasi id (UUID) dan jenis berkas (400), `verifyExtensionApproval`, lalu `loadExtensionDocument`. Persetujuan milik orang lain dijawab 404 (sama dengan berkas tak ada, tidak membocorkan keberadaan); belum disetujui 409.
  // 3b. Berkas lamaran (CV, surat lamaran PDF, transkrip, portofolio) untuk dipasang ekstensi ke kontrol file.
  //     Lewat backend supaya ekstensi tidak butuh izin host Supabase. Hanya milik pemilik persetujuan yang sudah disetujui.
  // Auth: rute ini di luar blok authMiddleware di api/index.ts; requireExtensionUser memverifikasi token ekstensi di
  // awal handler. Validasi: tanpa skema JSON Fastify, badan dicek manual di handler dan di service.
  app.get('/documents/:approvalId/:kind', async (request, reply) => {
    // Verifikasi token ekstensi; hasilnya id pengguna atau null (jawaban 401 atau 503 sudah terkirim).
    const userId = await requireExtensionUser(request, reply)
    // Tidak lolos verifikasi: hentikan di sini, balasan sudah dikirim.
    if (!userId) return reply
    // Ambil id persetujuan dan jenis berkas dari URL.
    const { approvalId, kind } = request.params as { approvalId: string; kind: string }
    // Id bukan UUID: tolak 400.
    if (!isUuid(approvalId)) {
      return reply.status(400).send({ error: 'approvalId tidak valid', code: 'invalid_id' })  // 400 invalid_id
    }
    // Jenis berkas tidak dikenal: tolak 400.
    if (!isExtDocumentKind(kind)) {
      return reply.status(400).send({ error: 'Jenis berkas tidak dikenal. Pilih resume, cover_letter, transcript, atau portfolio.', code: 'invalid_kind' })  // 400 invalid_kind
    }
    // Pengambilan berkas dibungkus try.
    try {
      // Klien database.
      const db = await getDb()
      // Pastikan persetujuan sah untuk ekstensi.
      const check = await verifyExtensionApproval(db, { userId, approvalId, now: new Date(now()) })
      // Verifikasi gagal:
      if ('code' in check) {
        // Persetujuan milik pengguna lain tampil sama dengan berkas yang tidak ada (404), tanpa membocorkan keberadaannya.
        if (check.code === 'approval_not_found') {
          return reply.status(404).send({ error: 'Berkas tidak ditemukan', code: 'document_not_found' })  // 404 document_not_found
        }
        // Persetujuan belum disetujui: balas 409.
        if (check.code === 'approval_not_approved') {
          return reply.status(409).send({ error: check.error, code: 'not_approved' })  // 409 not_approved
        }
        // Gagal karena sebab lain: kirim status dan kode dari verifikasi.
        return reply.status(check.statusCode).send({ error: check.error, code: check.code })
      }  // akhir: if ('code' in check)
      // Berkas dikirim sebagai unduhan (`Content-Disposition: attachment`), tidak boleh disimpan di cache (`no-store`), dan browser dilarang menebak tipe isi (`nosniff`).
      // Pemanggilan `reply.header(...)` berantai menyetel beberapa header sekaligus; `reply.send(doc.bytes)` mengirim isi berkas (bytes mentah).
      const doc = await loadExtensionDocument(db, { userId, kind, approval: check.row })
      // Siapkan header unduhan berantai.
      reply
        .header('Content-Type', doc.contentType)  // tipe isi berkas
        .header('Content-Disposition', `attachment; filename="${doc.filename}"`)  // unduh sebagai lampiran dengan nama berkas
        .header('Cache-Control', 'no-store')  // jangan disimpan di cache
        .header('X-Content-Type-Options', 'nosniff')  // larang browser menebak tipe isi
      // Kirim isi berkas (bytes mentah).
      return reply.send(doc.bytes)
    // Tangkap galat.
    } catch (err: any) {
      // Galat dari modul runner ekstensi: balas status dan kode galat itu.
      if (err instanceof ExtensionRunnerError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })  // status dan kode dari galat
      }
      return reply.status(500).send({ error: 'Gagal mengambil berkas', code: 'documents_failed' })  // 500 documents_failed
    }  // akhir: catch (err: any)
  })  // akhir: app.get('/documents/:approvalId/:kind', async (request,...

  // POST /api/extension/answers : badan `{ approvalId, answers }`. Menyimpan jawaban yang diketik pengguna di panel ekstensi ke bank jawaban supaya dipakai ulang.
  // 3c. Jawaban dari panel ekstensi -> bank jawaban (`user_form_answers`), dipakai ulang untuk isi ulang dan lowongan lain.
  // Auth: rute ini di luar blok authMiddleware di api/index.ts; requireExtensionUser memverifikasi token ekstensi di
  // awal handler. Validasi: tanpa skema JSON Fastify, badan dicek manual di handler dan di service.
  app.post('/answers', async (request, reply) => {
    // Verifikasi token ekstensi; hasilnya id pengguna atau null (jawaban 401 atau 503 sudah terkirim).
    const userId = await requireExtensionUser(request, reply)
    // Tidak lolos verifikasi: hentikan di sini, balasan sudah dikirim.
    if (!userId) return reply
    // Badan sebagai objek bebas yang belum divalidasi; `?? {}` bila kosong.
    const body = (request.body ?? {}) as Record<string, unknown>
    // Penyimpanan dibungkus try.
    try {
      // Simpan jawaban ke bank jawaban pengguna (saveExtensionAnswers di services/extension-answers.ts).
      return await saveExtensionAnswers(await getDb(), userId, { approvalId: body.approvalId, answers: body.answers }, new Date(now()))
    // Tangkap galat.
    } catch (err: any) {
      // Galat dari service aturan ekstensi (ExtensionRunnerError): balas dengan status dan kode dari galat itu.
      if (err instanceof ExtensionRunnerError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })  // status dan kode dari galat
      }
      return reply.status(500).send({ error: 'Jawaban belum bisa disimpan. Coba lagi.', code: 'answers_save_failed' })  // 500 answers_save_failed
    }  // akhir: catch (err: any)
  })  // akhir: app.post('/answers', async (request, reply) =>

  // POST /api/extension/authorize-submit : GERBANG TERAKHIR sebelum ekstensi menekan Submit. `authorizeExtensionSubmit` memeriksa persetujuan, jumlah kolom wajib yang belum terisi (`missingRequiredCount`),
  // kuota harian, dan mengklaim persetujuan agar tidak terkirim dua kali. `Number(body.missingRequiredCount ?? 0)` = angka bawaan 0 bila tidak dikirim.
  // 4. Gate akhir sebelum ekstensi mengklik tombol Submit (HITL + approval + kuota harian).
  // Auth: rute ini di luar blok authMiddleware di api/index.ts; requireExtensionUser memverifikasi token ekstensi di
  // awal handler. Validasi: tanpa skema JSON Fastify, badan dicek manual di handler dan di service.
  app.post('/authorize-submit', async (request, reply) => {
    // Verifikasi token ekstensi; hasilnya id pengguna atau null (jawaban 401 atau 503 sudah terkirim).
    const userId = await requireExtensionUser(request, reply)
    // Tidak lolos verifikasi: hentikan di sini, balasan sudah dikirim.
    if (!userId) return reply
    // Badan sebagai objek bebas yang belum divalidasi; `?? {}` bila kosong.
    const body = (request.body ?? {}) as Record<string, unknown>
    // Pemeriksaan dibungkus try.
    try {
      // Gerbang akhir sebelum Submit (authorizeExtensionSubmit di services/extension-runner.ts): periksa persetujuan,
      // kolom wajib, kuota harian, lalu klaim persetujuan.
      return await authorizeExtensionSubmit(
        await getDb(),  // database
        userId,  // pengguna
        {  // masukan dari ekstensi
          approvalId: typeof body.approvalId === 'string' ? body.approvalId : '',  // id persetujuan
          jobId: typeof body.jobId === 'string' ? body.jobId : '',  // id lowongan
          pageUrl: typeof body.pageUrl === 'string' ? body.pageUrl : '',  // URL halaman
          missingRequiredCount: Number(body.missingRequiredCount ?? 0),  // jumlah kolom wajib yang belum terisi
          runId: typeof body.runId === 'string' ? body.runId : null,  // id jalan agen
        },
        new Date(now())  // waktu sekarang
      )  // akhir: return await authorizeExtensionSubmit
    // Tangkap galat.
    } catch (err: any) {
      // Galat dari service aturan ekstensi (ExtensionRunnerError): balas dengan status dan kode dari galat itu.
      if (err instanceof ExtensionRunnerError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })  // status dan kode dari galat
      }
      return reply.status(500).send({ error: err?.message ?? 'Gagal memverifikasi otorisasi kirim' })  // 500 dengan pesan galat
    }  // akhir: catch (err: any)
  })  // akhir: app.post('/authorize-submit', async (request, reply) =>

  // POST /api/extension/classify-submit : badan `{ approvalId, pageUrl, newText, signals }`. AI menggolongkan apakah teks halaman sesudah klik Submit berarti terkirim atau gagal.
  // Validasi: id dan URL wajib (400), id UUID (400), teks tidak kosong setelah dipotong `clampSubmitText` (422). Lalu `verifyExtensionApproval` dengan `afterSend: true` (persetujuan yang baru kedaluwarsa tidak menolak karena klik sudah terjadi).
  // 4b. Lapis terakhir penentu hasil kirim: AI menggolongkan teks yang muncul sesudah klik Submit. Dipanggil ekstensi
  //     hanya bila sinyal jaringan, struktur DOM, dan kata kunci tidak memutuskan. Kegagalan AI (habis waktu, batas
  //     laju, kunci kosong, jawaban rusak) tetap 200 dengan `verdict: 'unknown'` dan `reason`, tidak pernah 500.
  // Auth: rute ini di luar blok authMiddleware di api/index.ts; requireExtensionUser memverifikasi token ekstensi di
  // awal handler. Validasi: tanpa skema JSON Fastify, badan dicek manual di handler dan di service.
  app.post('/classify-submit', async (request, reply) => {
    // Verifikasi token ekstensi; hasilnya id pengguna atau null (jawaban 401 atau 503 sudah terkirim).
    const userId = await requireExtensionUser(request, reply)
    // Tidak lolos verifikasi: hentikan di sini, balasan sudah dikirim.
    if (!userId) return reply
    // Badan sebagai objek bebas yang belum divalidasi; `?? {}` bila kosong.
    const body = (request.body ?? {}) as Record<string, unknown>
    // Id persetujuan dari badan, dirapikan.
    const approvalId = typeof body.approvalId === 'string' ? body.approvalId.trim() : ''
    // URL halaman dari badan, dirapikan.
    const pageUrl = typeof body.pageUrl === 'string' ? body.pageUrl.trim() : ''
    // Salah satu kosong: tolak 400.
    if (!approvalId || !pageUrl) {
      return reply.status(400).send({ error: 'approvalId dan pageUrl wajib diisi', code: 'invalid_request' })  // 400 invalid_request
    }
    // Id bukan UUID: tolak 400.
    if (!isUuid(approvalId)) {
      return reply.status(400).send({ error: 'approvalId tidak valid', code: 'invalid_approval_id' })  // 400 invalid_approval_id
    }
    // Potong teks halaman ke batas aman.
    const newText = clampSubmitText(body.newText)
    // Teks kosong: tolak 422.
    if (!newText) {
      return reply.status(422).send({ error: 'Teks halaman kosong, tidak ada yang bisa digolongkan', code: 'empty_text' })  // 422 empty_text
    }
    // Penggolongan dibungkus try.
    try {
      // `afterSend`: klik Submit sudah terjadi, jadi masa berlaku yang baru lewat tidak menolak. Milik pengguna lain
      // tampil 404 (`approval_not_found`), persetujuan yang sudah dipakai kirim 409.
      const check = await verifyExtensionApproval(await getDb(), { userId, approvalId, now: new Date(now()), afterSend: true })
      // Verifikasi gagal: kirim status dan kode dari verifikasi.
      if ('code' in check) {
        return reply.status(check.statusCode).send({ error: check.error, code: check.code })  // status dan kode dari verifikasi
      }
      // Persetujuan belum disetujui: balas 409.
      if (check.late.notApproved) {
        return reply.status(409).send({ error: 'Persetujuan belum disetujui', code: 'approval_not_approved' })  // 409 approval_not_approved
      }
      // Golongkan hasil kirim dengan AI (submitClassifier) dari teks halaman dan sinyal.
      return await submitClassifier({ userId, newText, signals: parseSubmitSignals(body.signals) })
    // Tangkap galat.
    } catch (err: any) {
      // Galat dari service aturan ekstensi (ExtensionRunnerError): balas dengan status dan kode dari galat itu.
      if (err instanceof ExtensionRunnerError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })  // status dan kode dari galat
      }
      return reply.status(500).send({ error: 'Gagal memeriksa hasil kirim', code: 'classify_submit_failed' })  // 500 classify_submit_failed
    }  // akhir: catch (err: any)
  })  // akhir: app.post('/classify-submit', async (request, reply) =>

  // POST /api/extension/report-run : ekstensi melaporkan hasil (terkirim, gagal, butuh login, dst.) beserta isian, log aksi, pertanyaan yang tersisa, dan dua tangkapan layar.
  // Opsi rute: `bodyLimit: REPORT_RUN_BODY_LIMIT` (8 MB, karena PNG base64) dan `onResponse: runAfterReplyTasks` (notifikasi dijalankan sesudah balasan).
  // Handler hanya menyaring tipe tiap kolom (`typeof x === 'string' ? x : ''`), lalu `reportExtensionRun` menyimpan log, memperbarui status lamaran, dan mengunggah bukti ke bucket privat.
  // 5. Laporkan hasil eksekusi ekstensi + unggah bukti PNG privat ke agent-screenshots.
  //    Batas badan diperbesar hanya di sini: dua PNG base64 melewati 1 MiB bawaan Fastify, dan laporan kirim yang
  //    ditolak 413 sesudah klik Submit membuat pengguna menekan Kirim lagi (temuan keamanan 3).
  // Auth: rute ini di luar blok authMiddleware di api/index.ts; requireExtensionUser memverifikasi token ekstensi di
  // awal handler. Validasi: tanpa skema JSON Fastify, badan dicek manual di handler dan di service.
  app.post('/report-run', { bodyLimit: REPORT_RUN_BODY_LIMIT, onResponse: runAfterReplyTasks }, async (request, reply) => {
    // Verifikasi token ekstensi; hasilnya id pengguna atau null (jawaban 401 atau 503 sudah terkirim).
    const userId = await requireExtensionUser(request, reply)
    // Tidak lolos verifikasi: hentikan di sini, balasan sudah dikirim.
    if (!userId) return reply
    // Badan sebagai objek bebas yang belum divalidasi; `?? {}` bila kosong.
    const body = (request.body ?? {}) as Record<string, unknown>
    // Penyimpanan dibungkus try.
    try {
      // Simpan laporan hasil jalan ekstensi (reportExtensionRun di services/extension-runner.ts); notifikasi dijalankan
      // sesudah balasan lewat afterReplyFor.
      return await reportExtensionRun(
        await getDb(),  // database
        userId,  // pengguna
        {
          approvalId: typeof body.approvalId === 'string' ? body.approvalId : '',  // id persetujuan
          jobId: typeof body.jobId === 'string' ? body.jobId : '',  // id lowongan
          pageUrl: typeof body.pageUrl === 'string' ? body.pageUrl : '',  // URL halaman
          outcome: body.outcome as any,  // hasil: terkirim, gagal, butuh login, dsb.
          runId: typeof body.runId === 'string' ? body.runId : null,  // id jalan agen
          queueJobId: typeof body.queueJobId === 'string' ? body.queueJobId : null,  // id tugas antrean
          leaseId: body.lease_id,  // bukti kepemilikan tugas
          awaitingUntil: typeof body.awaitingUntil === 'string' ? body.awaitingUntil : null,  // batas waktu menunggu
          loginUrl: typeof body.loginUrl === 'string' ? body.loginUrl : null,  // URL login
          handoffKind: body.handoffKind,  // jenis serah-terima
          reason: typeof body.reason === 'string' ? body.reason : null,  // alasan
          filledCount: typeof body.filledCount === 'number' ? body.filledCount : 0,  // jumlah kolom terisi
          filledFields: Array.isArray(body.filledFields) ? body.filledFields : [],  // daftar kolom terisi
          autoConsents: body.autoConsents,  // persetujuan otomatis
          filesAttached: body.filesAttached,  // berkas terlampir
          actionLog: body.actionLog,  // log aksi
          nextSteps: body.nextSteps,  // langkah berikutnya
          remainingRequired:  // sisa kolom wajib (daftar atau angka)
            Array.isArray(body.remainingRequired) || typeof body.remainingRequired === 'number' ? body.remainingRequired : 0,
          questions: Array.isArray(body.questions) ? body.questions : [],  // pertanyaan yang tersisa
          stepsCount: typeof body.stepsCount === 'number' ? body.stepsCount : undefined,  // jumlah langkah
          submitCheck: body.submitCheck,  // pemeriksaan hasil kirim
          filledScreenshot: body.filledScreenshot,  // tangkapan layar saat terisi
          afterScreenshot: body.afterScreenshot,  // tangkapan layar sesudah kirim
        },  // akhir: 
        new Date(now()),  // waktu sekarang
        afterReplyFor(request)  // pendaftar tugas yang dijalankan sesudah balasan
      )  // akhir: return await reportExtensionRun
    // Tangkap galat.
    } catch (err: any) {
      // Galat dari service aturan ekstensi (ExtensionRunnerError): balas dengan status dan kode dari galat itu.
      if (err instanceof ExtensionRunnerError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })  // status dan kode dari galat
      }
      return reply.status(500).send({ error: err?.message ?? 'Gagal menyimpan laporan ekstensi' })  // 500 dengan pesan galat
    }  // akhir: catch (err: any)
  })  // akhir: app.post('/report-run', { bodyLimit: REPORT_RUN_BODY_LI...

  // POST /api/extension/auto-submit-stop : mencatat satu baris log berisi alasan kirim otomatis berhenti. Badan diteruskan mentah ke `recordAutoSubmitStop` (yang memvalidasi sendiri).
  // 5b. Kirim otomatis tidak jalan sesudah pengisian `ready`: ekstensi menyebut alasannya (satu baris log, tanpa efek samping lain).
  // Auth: rute ini di luar blok authMiddleware di api/index.ts; requireExtensionUser memverifikasi token ekstensi di
  // awal handler. Validasi: tanpa skema JSON Fastify, badan dicek manual di handler dan di service.
  app.post('/auto-submit-stop', async (request, reply) => {
    // Verifikasi token ekstensi; hasilnya id pengguna atau null (jawaban 401 atau 503 sudah terkirim).
    const userId = await requireExtensionUser(request, reply)
    // Tidak lolos verifikasi: hentikan di sini, balasan sudah dikirim.
    if (!userId) return reply
    // Badan sebagai objek bebas yang belum divalidasi; `?? {}` bila kosong.
    const body = (request.body ?? {}) as Record<string, unknown>
    // Pencatatan dibungkus try.
    try {
      // Catat alasan kirim otomatis berhenti (recordAutoSubmitStop di services/extension-runner.ts).
      return await recordAutoSubmitStop(
        await getDb(),  // database
        userId,  // pengguna
        {
          approvalId: body.approvalId,  // id persetujuan
          jobId: body.jobId,  // id lowongan
          code: body.code,  // kode alasan
          message: body.message,  // pesan
          gate: body.gate,  // gerbang yang menahan
          queueJobId: body.queueJobId,  // id tugas antrean
        },  // akhir: 
        new Date(now())  // waktu sekarang
      )  // akhir: return await recordAutoSubmitStop
    // Tangkap galat.
    } catch (err: any) {
      // Galat dari service aturan ekstensi (ExtensionRunnerError): balas dengan status dan kode dari galat itu.
      if (err instanceof ExtensionRunnerError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })  // status dan kode dari galat
      }
      return reply.status(500).send({ error: 'Gagal menyimpan alasan kirim otomatis', code: 'auto_submit_stop_failed' })  // 500 auto_submit_stop_failed
    }  // akhir: catch (err: any)
  })  // akhir: app.post('/auto-submit-stop', async (request, reply) =>

  // POST /api/extension/jobs/claim : ekstensi memanggil ini secara berkala (polling) untuk mengambil satu tugas `extension_apply` dari automation_queue milik pengguna.
  // Jawaban 204 (tanpa isi) bila tidak ada tugas; bila ada: `{ job }` yang memuat `lease_id` (bukti kepemilikan tugas, wajib dikirim kembali pada heartbeat, release, dan report-run).
  // 6. Antrean ekstensi (Fase 2): klaim satu tugas `extension_apply` milik pemegang token, heartbeat, dan lepas.
  // Auth: rute ini di luar blok authMiddleware di api/index.ts; requireExtensionUser memverifikasi token ekstensi di
  // awal handler. Validasi: tanpa skema JSON Fastify, badan dicek manual di handler dan di service.
  app.post('/jobs/claim', async (request, reply) => {
    // Verifikasi token ekstensi; hasilnya id pengguna atau null (jawaban 401 atau 503 sudah terkirim).
    const userId = await requireExtensionUser(request, reply)
    // Tidak lolos verifikasi: hentikan di sini, balasan sudah dikirim.
    if (!userId) return reply
    // Badan sebagai objek bebas yang belum divalidasi; `?? {}` bila kosong.
    const body = (request.body ?? {}) as Record<string, unknown>
    // STATUS REQ-056: DIPERBAIKI 2026-12-05 | unit+integrasi LOLOS (tests/extension-presence.test.ts) | E2E BELUM
    // Polling klaim = tanda ekstensi pengguna hidup (dibatasi 30 detik per pengguna, tidak pernah menggagalkan klaim).
    await recordExtensionSeen(await getDb(), userId, new Date(now()))
    // Klaim dibungkus try.
    try {
      // Respons `job.lease_id` = kepemilikan tugas; kirim kembali pada heartbeat, release, dan report-run.
      const job = await claimNextExtensionJob(await getDb(), userId, { now: new Date(now()) })
      // 204 No Content = permintaan sukses tetapi tidak ada tugas untuk dikerjakan; badan jawaban kosong.
      if (!job) return reply.status(204).send()
      // Kembalikan `{ job }` yang membawa lease_id.
      return { job }
    // Tangkap galat.
    } catch (err: any) {
      // Galat dari service aturan ekstensi (ExtensionRunnerError): balas dengan status dan kode dari galat itu.
      if (err instanceof ExtensionRunnerError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })  // status dan kode dari galat
      }
      return reply.status(500).send({ error: 'Gagal mengambil antrean ekstensi', code: 'extension_claim_failed' })  // 500 extension_claim_failed
    }  // akhir: catch (err: any)
  })  // akhir: app.post('/jobs/claim', async (request, reply) =>

  // POST /api/extension/jobs/:id/heartbeat : memperpanjang klaim tugas selama ekstensi masih bekerja (`lease_id` harus cocok). Tanpa detak, tugas dianggap mati dan boleh diambil ulang.
  // Auth: rute ini di luar blok authMiddleware di api/index.ts; requireExtensionUser memverifikasi token ekstensi di
  // awal handler. Validasi: tanpa skema JSON Fastify, badan dicek manual di handler dan di service.
  app.post('/jobs/:id/heartbeat', async (request, reply) => {
    // Verifikasi token ekstensi; hasilnya id pengguna atau null (jawaban 401 atau 503 sudah terkirim).
    const userId = await requireExtensionUser(request, reply)
    // Tidak lolos verifikasi: hentikan di sini, balasan sudah dikirim.
    if (!userId) return reply
    // Ambil id tugas dari parameter URL `/:id`.
    const { id } = request.params as { id: string }
    // Badan sebagai objek bebas yang belum divalidasi; `?? {}` bila kosong.
    const body = (request.body ?? {}) as Record<string, unknown>
    // STATUS REQ-056: DIPERBAIKI 2026-12-05 | unit+integrasi LOLOS (tests/extension-presence.test.ts) | E2E BELUM
    await recordExtensionSeen(await getDb(), userId, new Date(now()))
    // Perpanjangan dibungkus try.
    try {
      // Perpanjang klaim tugas (heartbeatExtensionJob di services/extension-queue.ts); lease_id harus cocok dengan
      // pemegang klaim.
      return await heartbeatExtensionJob(await getDb(), userId, id, new Date(now()), body.lease_id)
    // Tangkap galat.
    } catch (err: any) {
      // Galat dari service aturan ekstensi (ExtensionRunnerError): balas dengan status dan kode dari galat itu.
      if (err instanceof ExtensionRunnerError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })  // status dan kode dari galat
      }
      return reply.status(500).send({ error: 'Gagal memperbarui heartbeat antrean', code: 'heartbeat_failed' })  // 500 heartbeat_failed
    }  // akhir: catch (err: any)
  })  // akhir: app.post('/jobs/:id/heartbeat', async (request, reply) =>

  // POST /api/extension/jobs/:id/release : melepas klaim tugas. Opsi badan: `terminal` (selesai permanen bila true), `error`, `countRetry` (bawaan true; `!== false` berarti hanya false eksplisit yang tidak menghitung percobaan), `delaySeconds` (tunda sebelum bisa diambil lagi), `lease_id`.
  // Auth: rute ini di luar blok authMiddleware di api/index.ts; requireExtensionUser memverifikasi token ekstensi di
  // awal handler. Validasi: tanpa skema JSON Fastify, badan dicek manual di handler dan di service.
  app.post('/jobs/:id/release', async (request, reply) => {
    // Verifikasi token ekstensi; hasilnya id pengguna atau null (jawaban 401 atau 503 sudah terkirim).
    const userId = await requireExtensionUser(request, reply)
    // Tidak lolos verifikasi: hentikan di sini, balasan sudah dikirim.
    if (!userId) return reply
    // Ambil id tugas dari parameter URL `/:id`.
    const { id } = request.params as { id: string }
    // Badan sebagai objek bebas yang belum divalidasi; `?? {}` bila kosong.
    const body = (request.body ?? {}) as Record<string, unknown>
    // Pelepasan dibungkus try.
    try {
      // Lepas klaim tugas (releaseExtensionJob di services/extension-queue.ts).
      return await releaseExtensionJob(
        await getDb(),  // database
        userId,  // pengguna
        id,  // id tugas
        {
          terminal: body.terminal === true,  // true berarti selesai permanen
          error: typeof body.error === 'string' ? body.error : undefined,  // pesan galat bila ada
          countRetry: body.countRetry !== false,  // dihitung sebagai percobaan ulang kecuali bernilai false
          delaySeconds: typeof body.delaySeconds === 'number' ? body.delaySeconds : undefined,  // jeda sebelum dicoba lagi (detik)
          leaseId: body.lease_id,  // bukti kepemilikan tugas
        },  // akhir: 
        new Date(now())  // waktu sekarang
      )  // akhir: return await releaseExtensionJob
    // Tangkap galat.
    } catch (err: any) {
      // Galat dari service aturan ekstensi (ExtensionRunnerError): balas dengan status dan kode dari galat itu.
      if (err instanceof ExtensionRunnerError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })  // status dan kode dari galat
      }
      return reply.status(500).send({ error: 'Gagal melepas antrean ekstensi', code: 'release_failed' })  // 500 release_failed
    }  // akhir: catch (err: any)
  })  // akhir: app.post('/jobs/:id/release', async (request, reply) =>
}  // akhir: export async function extensionRoutes(app: FastifyInsta...
