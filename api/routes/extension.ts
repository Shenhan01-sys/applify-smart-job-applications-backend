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
  createExtensionToken,
  ExtensionTokenConfigError,
  extractBearerToken,
  verifyExtensionToken,
} from '../../services/extension-token.js'
// Dari services/extension-planner.ts: `extensionPlanner` (objek tunggal perencana isian formulir berbasis AI), `ExtensionPlanner` (tipe/kelasnya, untuk opsi tes),
// `ExtensionPlanRateLimitError` (galat batas laju perencana, dijawab 429).
import {
  extensionPlanner,
  ExtensionPlanRateLimitError,
  ExtensionPlanner,
} from '../../services/extension-planner.js'
// Dari services/extension-runner.ts, inti aturan sisi server untuk ekstensi: `verifyExtensionApproval` (persetujuan sah?), `authorizeExtensionSubmit` (izin akhir sebelum Submit),
// `reportExtensionRun` (menyimpan hasil), `recordAutoSubmitStop` (alasan berhenti kirim otomatis), `listPendingExtensionApprovals`, `getUserMinTokenVersion` + `revokeAllExtensionTokens` (pencabutan token),
// `isUuid` (type guard UUID), `REPORT_RUN_BODY_LIMIT` (batas badan laporan 8 MB), `ExtensionRunnerError` (galat dengan status dan kode).
import {
  authorizeExtensionSubmit,
  ExtensionRunnerError,
  getUserMinTokenVersion,
  isUuid,
  listPendingExtensionApprovals,
  REPORT_RUN_BODY_LIMIT,
  recordAutoSubmitStop,
  reportExtensionRun,
  revokeAllExtensionTokens,
  verifyExtensionApproval,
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
  clampSubmitText,
  createSubmitClassifier,
  type SubmitClassifier,
  type SubmitSignals,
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
}

// (Dokumentasi tambahan `parseSubmitSignals`.)
// Parameter: `raw` bertipe `unknown` (apa pun dari klien). Nilai kembali: `SubmitSignals` yang sudah aman.
// Langkah: bila `raw` bukan objek biasa (null atau array juga ditolak), anggap `{}`; lalu `controlPresent` dan `urlChanged` hanya diterima bila boolean (selain itu null),
// dan `network` hanya 'accepted' atau 'rejected' (selain itu 'none'). Hasilnya dipakai untuk log, bukan keputusan akses.
/** `signals` kiriman ekstensi: hanya bentuk yang dikenal; nilai lain jadi netral (`null` / `none`). Dipakai untuk log. */
function parseSubmitSignals(raw: unknown): SubmitSignals {
  const rec = (typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>
  const net = rec.network
  return {
    controlPresent: typeof rec.controlPresent === 'boolean' ? rec.controlPresent : null,
    urlChanged: typeof rec.urlChanged === 'boolean' ? rec.urlChanged : null,
    network: net === 'accepted' || net === 'rejected' ? net : 'none',
  }
}

/**
 * Plugin Fastify untuk kelompok /api/extension (prefix dipasang di api/index.ts, di luar blok ber-auth).
 * Parameter: `app` (lingkup server), `opts` (opsi tes). Nilai kembali: Promise kosong. Efek samping: mendaftarkan 13 rute.
 */
export async function extensionRoutes(app: FastifyInstance, opts: ExtensionRoutesOptions) {
  // Dependensi plugin, semuanya dapat diganti lewat opsi untuk tes: `now` (fungsi jam dalam milidetik; bawaan `Date.now`), `planner`, `env` (bawaan `process.env`),
  // `getDb` (klien Supabase malas lewat dynamic import api/index.ts), `primaryAuth` (autentikasi JWT pengguna; bawaan authMiddleware), `submitClassifier` (penggolong hasil kirim).
  const now = opts.now ?? Date.now
  const planner = opts.planner ?? extensionPlanner
  const env = opts.env ?? process.env
  const getDb = async (): Promise<SupabaseClient> => opts.db ?? ((await import('../index.js')).supabase as SupabaseClient)
  const primaryAuth = opts.authenticatePrimary ?? authMiddleware
  const submitClassifier = opts.submitClassifier ?? createSubmitClassifier({ guard: aiGuardService })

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
    const bearer = extractBearerToken(request.headers.authorization)
    if (!bearer) {
      reply.status(401).send({ error: 'Token ekstensi diperlukan' })
      return null
    }
    try {
      const verified = verifyExtensionToken(bearer, { now: new Date(now()), env })
      // Type guard `'reason' in verified`: hanya hasil verifikasi yang gagal punya properti `reason`; ini membedakan dua bentuk hasil (sukses vs gagal).
      if ('reason' in verified) {
        reply.status(401).send({ error: 'Token ekstensi tidak sah atau sudah kedaluwarsa', code: verified.reason })
        return null
      }
      const minVer = await getUserMinTokenVersion(await getDb(), verified.userId)
      if (verified.tokenVersion < minVer) {
        reply.status(401).send({
          error: 'Token ekstensi sudah dicabut dari Pengaturan. Buat token baru untuk menghubungkan ulang.',
          code: 'token_revoked',
        })
        return null
      }
      return verified.userId
    } catch (err: any) {
      if (err instanceof ExtensionTokenConfigError) {
        reply.status(503).send({ error: err.message, code: err.code })
        return null
      }
      if (err instanceof ExtensionRunnerError) {
        reply.status(err.statusCode).send({ error: err.message, code: err.code })
        return null
      }
      throw err
    }
  }

  // POST /api/extension/token : menukar JWT pengguna (lewat `preHandler: [primaryAuth]`) dengan token ekstensi. Badan opsional: `{ ttlSeconds }`.
  // `typeof rawTtl === 'number' ? rawTtl : undefined` = TTL hanya dipakai bila berupa angka (batas minimum dan maksimum diatur `createExtensionToken`).
  // Token membawa versi (`ver`) dari database supaya pencabutan massal bekerja. Jawaban: objek token dari `createExtensionToken`.
  // Galat: konfigurasi kunci 503; galat runner statusnya sendiri; selain itu 400.
  // 1. Terbitkan token scoped `extension:apply` hanya untuk pengguna yang terautentikasi JWT Supabase utama.
  app.post('/token', { preHandler: [primaryAuth] }, async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })
    const rawTtl = (request.body as any)?.ttlSeconds
    try {
      const ver = await getUserMinTokenVersion(await getDb(), userId)
      return createExtensionToken(userId, {
        ttlSec: typeof rawTtl === 'number' ? rawTtl : undefined,
        ver,
        now: new Date(now()),
        env,
      })
    } catch (err: any) {
      if (err instanceof ExtensionTokenConfigError) {
        return reply.status(503).send({ error: err.message, code: err.code })
      }
      if (err instanceof ExtensionRunnerError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })
      }
      return reply.status(400).send({ error: err?.message ?? 'Gagal membuat token ekstensi' })
    }
  })

  // POST /api/extension/revoke-all : menaikkan versi minimum token pengguna di database; semua token ekstensi lama langsung ditolak (`token_revoked`).
  // 1b. Cabut seluruh token ekstensi lama ("Putuskan semua perangkat"), wajib JWT utama.
  app.post('/revoke-all', { preHandler: [primaryAuth] }, async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })
    try {
      return await revokeAllExtensionTokens(await getDb(), userId, new Date(now()))
    } catch (err: any) {
      if (err instanceof ExtensionRunnerError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })
      }
      return reply.status(500).send({ error: err?.message ?? 'Gagal mencabut token ekstensi' })
    }
  })

  // GET /api/extension/pending-approvals : daftar persetujuan yang sudah disetujui dan masih bisa dikerjakan ekstensi (belum kedaluwarsa, belum dipakai kirim, bukan LinkedIn). Jawaban: `{ items }`.
  // 2. Daftar persetujuan aktif (`approved`, belum dipakai submit, bukan LinkedIn).
  app.get('/pending-approvals', async (request, reply) => {
    // Pola awal setiap handler ekstensi: `requireExtensionUser` mengembalikan `userId` atau null. Bila null, jawaban galat sudah dikirim, jadi cukup `return reply`.
    const userId = await requireExtensionUser(request, reply)
    if (!userId) return reply
    try {
      const items = await listPendingExtensionApprovals(await getDb(), userId, new Date(now()))
      return { items }
    } catch (err: any) {
      if (err instanceof ExtensionRunnerError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })
      }
      return reply.status(500).send({ error: err?.message ?? 'Gagal mengambil daftar persetujuan' })
    }
  })

  // POST /api/extension/plan-form : ekstensi mengirim daftar kontrol formulir terstruktur dari tab aktif (bukan HTML mentah dan bukan cookie), backend mengembalikan rencana isian.
  // Badan penting: `approvalId`, `pageUrl` (wajib), `jobId`, `controls`, `noticeText`, `hasPasswordInput`, `hasCaptchaIframe`, dan petunjuk lain.
  // Langkah: validasi dua kolom wajib (400), `verifyExtensionApproval` (persetujuan sah, kalau tidak jawab status dan kode galatnya), ambil email pengguna dari Supabase Auth bila bisa,
  // lalu `planner.planForm(...)`, yang membaca profil dan jawaban tersimpan dan memakai AI. Batas laju perencana dijawab 429 + Retry-After.
  // Efek samping: memanggil model AI (berbiaya) dan membaca profil; tidak menulis lamaran.
  // 3. Rencanakan isian formulir dari kontrol terstruktur tab aktif (tanpa raw HTML / cookie).
  app.post('/plan-form', async (request, reply) => {
    const userId = await requireExtensionUser(request, reply)
    if (!userId) return reply
    const body = (request.body ?? {}) as Record<string, unknown>
    const approvalId = typeof body.approvalId === 'string' ? body.approvalId : ''
    const pageUrl = typeof body.pageUrl === 'string' ? body.pageUrl : ''
    if (!approvalId || !pageUrl) {
      return reply.status(400).send({ error: 'approvalId dan pageUrl wajib diisi' })
    }

    try {
      const db = await getDb()
      const approvalCheck = await verifyExtensionApproval(db, {
        userId,
        approvalId,
        jobId: typeof body.jobId === 'string' ? body.jobId : undefined,
        now: new Date(now()),
      })
      if ('code' in approvalCheck) {
        return reply.status(approvalCheck.statusCode).send({ error: approvalCheck.error, code: approvalCheck.code })
      }

      // IIFE (fungsi yang langsung dipanggil) untuk mengambil email pengguna dari API admin Supabase Auth. Dibungkus try/catch dan mengembalikan undefined bila gagal atau bila DB tiruan di tes tidak punya `auth.admin`.
      // `?.` berantai aman terhadap objek yang tidak ada.
      const authEmail = await (async () => {
        try {
          const admin = (db as any)?.auth?.admin
          if (admin && typeof admin.getUserById === 'function') {
            const res = await admin.getUserById(userId)
            return typeof res?.data?.user?.email === 'string' ? res.data.user.email : undefined
          }
        } catch {
          // Abaikan bila mock DB tidak menyertakan auth.admin
        }
        return undefined
      })()

      return await planner.planForm({
        db,
        userId,
        userEmail: authEmail,
        jobId: approvalCheck.row.job_id,
        approvalId,
        approvalCreatedAt: typeof approvalCheck.row.created_at === 'string' ? approvalCheck.row.created_at : null,
        coverLetter: approvalCheck.row.cover_letter ?? null,
        // STATUS UAT-062: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/extension-planner-edited-interest.test.ts) | E2E BELUM
        // Jawaban "mengapa tertarik" yang disunting pengguna di kartu persetujuan dipakai apa adanya di kolom yang menanyakannya.
        editedInterestAnswer: editedInterestAnswer(approvalCheck.row.answers),
        pageUrl,
        noticeText: typeof body.noticeText === 'string' ? body.noticeText : '',
        hasPasswordInput: Boolean(body.hasPasswordInput),
        hasCaptchaIframe: Boolean(body.hasCaptchaIframe),
        // Spread kondisional: properti hanya ditambahkan bila ekstensi mengirim boolean; selain itu tidak ada (nilai bawaan perencana dipakai).
        ...(typeof body.hasOpeningCta === 'boolean' ? { hasOpeningCta: body.hasOpeningCta } : {}),
        ...(typeof body.formRootFound === 'boolean' ? { formRootFound: body.formRootFound } : {}),
        sectionHeadings: body.sectionHeadings,
        validationErrors: body.validationErrors,
        repeatableSections: body.repeatableSections,
        rawControls: body.controls,
        retryHints: body.retryHints,
      })
    } catch (err: any) {
      if (err instanceof ExtensionPlanRateLimitError) {
        reply.header('Retry-After', String(err.retryAfterSec))
        return reply.status(429).send({ error: err.message, code: err.code, retryAfterSec: err.retryAfterSec })
      }
      const status = typeof err?.statusCode === 'number' ? err.statusCode : 400
      return reply.status(status).send({ error: err?.message ?? 'Gagal merencanakan pengisian', ...(err?.code ? { code: err.code } : {}) })
    }
  })

  // GET /api/extension/documents/:approvalId/:kind : mengirim berkas bagi ekstensi untuk dipasang ke kolom unggah. `:kind` = resume | cover_letter | transcript | portfolio.
  // Langkah: validasi id (UUID) dan jenis berkas (400), `verifyExtensionApproval`, lalu `loadExtensionDocument`. Persetujuan milik orang lain dijawab 404 (sama dengan berkas tak ada, tidak membocorkan keberadaan); belum disetujui 409.
  // 3b. Berkas lamaran (CV, surat lamaran PDF, transkrip, portofolio) untuk dipasang ekstensi ke kontrol file.
  //     Lewat backend supaya ekstensi tidak butuh izin host Supabase. Hanya milik pemilik persetujuan yang sudah disetujui.
  app.get('/documents/:approvalId/:kind', async (request, reply) => {
    const userId = await requireExtensionUser(request, reply)
    if (!userId) return reply
    const { approvalId, kind } = request.params as { approvalId: string; kind: string }
    if (!isUuid(approvalId)) {
      return reply.status(400).send({ error: 'approvalId tidak valid', code: 'invalid_id' })
    }
    if (!isExtDocumentKind(kind)) {
      return reply.status(400).send({ error: 'Jenis berkas tidak dikenal. Pilih resume, cover_letter, transcript, atau portfolio.', code: 'invalid_kind' })
    }
    try {
      const db = await getDb()
      const check = await verifyExtensionApproval(db, { userId, approvalId, now: new Date(now()) })
      if ('code' in check) {
        // Persetujuan milik pengguna lain tampil sama dengan berkas yang tidak ada (404), tanpa membocorkan keberadaannya.
        if (check.code === 'approval_not_found') {
          return reply.status(404).send({ error: 'Berkas tidak ditemukan', code: 'document_not_found' })
        }
        if (check.code === 'approval_not_approved') {
          return reply.status(409).send({ error: check.error, code: 'not_approved' })
        }
        return reply.status(check.statusCode).send({ error: check.error, code: check.code })
      }
      // Berkas dikirim sebagai unduhan (`Content-Disposition: attachment`), tidak boleh disimpan di cache (`no-store`), dan browser dilarang menebak tipe isi (`nosniff`).
      // Pemanggilan `reply.header(...)` berantai menyetel beberapa header sekaligus; `reply.send(doc.bytes)` mengirim isi berkas (bytes mentah).
      const doc = await loadExtensionDocument(db, { userId, kind, approval: check.row })
      reply
        .header('Content-Type', doc.contentType)
        .header('Content-Disposition', `attachment; filename="${doc.filename}"`)
        .header('Cache-Control', 'no-store')
        .header('X-Content-Type-Options', 'nosniff')
      return reply.send(doc.bytes)
    } catch (err: any) {
      if (err instanceof ExtensionRunnerError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })
      }
      return reply.status(500).send({ error: 'Gagal mengambil berkas', code: 'documents_failed' })
    }
  })

  // POST /api/extension/answers : badan `{ approvalId, answers }`. Menyimpan jawaban yang diketik pengguna di panel ekstensi ke bank jawaban supaya dipakai ulang.
  // 3c. Jawaban dari panel ekstensi -> bank jawaban (`user_form_answers`), dipakai ulang untuk isi ulang dan lowongan lain.
  app.post('/answers', async (request, reply) => {
    const userId = await requireExtensionUser(request, reply)
    if (!userId) return reply
    const body = (request.body ?? {}) as Record<string, unknown>
    try {
      return await saveExtensionAnswers(await getDb(), userId, { approvalId: body.approvalId, answers: body.answers }, new Date(now()))
    } catch (err: any) {
      if (err instanceof ExtensionRunnerError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })
      }
      return reply.status(500).send({ error: 'Jawaban belum bisa disimpan. Coba lagi.', code: 'answers_save_failed' })
    }
  })

  // POST /api/extension/authorize-submit : GERBANG TERAKHIR sebelum ekstensi menekan Submit. `authorizeExtensionSubmit` memeriksa persetujuan, jumlah kolom wajib yang belum terisi (`missingRequiredCount`),
  // kuota harian, dan mengklaim persetujuan agar tidak terkirim dua kali. `Number(body.missingRequiredCount ?? 0)` = angka bawaan 0 bila tidak dikirim.
  // 4. Gate akhir sebelum ekstensi mengklik tombol Submit (HITL + approval + kuota harian).
  app.post('/authorize-submit', async (request, reply) => {
    const userId = await requireExtensionUser(request, reply)
    if (!userId) return reply
    const body = (request.body ?? {}) as Record<string, unknown>
    try {
      return await authorizeExtensionSubmit(
        await getDb(),
        userId,
        {
          approvalId: typeof body.approvalId === 'string' ? body.approvalId : '',
          jobId: typeof body.jobId === 'string' ? body.jobId : '',
          pageUrl: typeof body.pageUrl === 'string' ? body.pageUrl : '',
          missingRequiredCount: Number(body.missingRequiredCount ?? 0),
          runId: typeof body.runId === 'string' ? body.runId : null,
        },
        new Date(now())
      )
    } catch (err: any) {
      if (err instanceof ExtensionRunnerError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })
      }
      return reply.status(500).send({ error: err?.message ?? 'Gagal memverifikasi otorisasi kirim' })
    }
  })

  // POST /api/extension/classify-submit : badan `{ approvalId, pageUrl, newText, signals }`. AI menggolongkan apakah teks halaman sesudah klik Submit berarti terkirim atau gagal.
  // Validasi: id dan URL wajib (400), id UUID (400), teks tidak kosong setelah dipotong `clampSubmitText` (422). Lalu `verifyExtensionApproval` dengan `afterSend: true` (persetujuan yang baru kedaluwarsa tidak menolak karena klik sudah terjadi).
  // 4b. Lapis terakhir penentu hasil kirim: AI menggolongkan teks yang muncul sesudah klik Submit. Dipanggil ekstensi
  //     hanya bila sinyal jaringan, struktur DOM, dan kata kunci tidak memutuskan. Kegagalan AI (habis waktu, batas
  //     laju, kunci kosong, jawaban rusak) tetap 200 dengan `verdict: 'unknown'` dan `reason`, tidak pernah 500.
  app.post('/classify-submit', async (request, reply) => {
    const userId = await requireExtensionUser(request, reply)
    if (!userId) return reply
    const body = (request.body ?? {}) as Record<string, unknown>
    const approvalId = typeof body.approvalId === 'string' ? body.approvalId.trim() : ''
    const pageUrl = typeof body.pageUrl === 'string' ? body.pageUrl.trim() : ''
    if (!approvalId || !pageUrl) {
      return reply.status(400).send({ error: 'approvalId dan pageUrl wajib diisi', code: 'invalid_request' })
    }
    if (!isUuid(approvalId)) {
      return reply.status(400).send({ error: 'approvalId tidak valid', code: 'invalid_approval_id' })
    }
    const newText = clampSubmitText(body.newText)
    if (!newText) {
      return reply.status(422).send({ error: 'Teks halaman kosong, tidak ada yang bisa digolongkan', code: 'empty_text' })
    }
    try {
      // `afterSend`: klik Submit sudah terjadi, jadi masa berlaku yang baru lewat tidak menolak. Milik pengguna lain
      // tampil 404 (`approval_not_found`), persetujuan yang sudah dipakai kirim 409.
      const check = await verifyExtensionApproval(await getDb(), { userId, approvalId, now: new Date(now()), afterSend: true })
      if ('code' in check) {
        return reply.status(check.statusCode).send({ error: check.error, code: check.code })
      }
      if (check.late.notApproved) {
        return reply.status(409).send({ error: 'Persetujuan belum disetujui', code: 'approval_not_approved' })
      }
      return await submitClassifier({ userId, newText, signals: parseSubmitSignals(body.signals) })
    } catch (err: any) {
      if (err instanceof ExtensionRunnerError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })
      }
      return reply.status(500).send({ error: 'Gagal memeriksa hasil kirim', code: 'classify_submit_failed' })
    }
  })

  // POST /api/extension/report-run : ekstensi melaporkan hasil (terkirim, gagal, butuh login, dst.) beserta isian, log aksi, pertanyaan yang tersisa, dan dua tangkapan layar.
  // Opsi rute: `bodyLimit: REPORT_RUN_BODY_LIMIT` (8 MB, karena PNG base64) dan `onResponse: runAfterReplyTasks` (notifikasi dijalankan sesudah balasan).
  // Handler hanya menyaring tipe tiap kolom (`typeof x === 'string' ? x : ''`), lalu `reportExtensionRun` menyimpan log, memperbarui status lamaran, dan mengunggah bukti ke bucket privat.
  // 5. Laporkan hasil eksekusi ekstensi + unggah bukti PNG privat ke agent-screenshots.
  //    Batas badan diperbesar hanya di sini: dua PNG base64 melewati 1 MiB bawaan Fastify, dan laporan kirim yang
  //    ditolak 413 sesudah klik Submit membuat pengguna menekan Kirim lagi (temuan keamanan 3).
  app.post('/report-run', { bodyLimit: REPORT_RUN_BODY_LIMIT, onResponse: runAfterReplyTasks }, async (request, reply) => {
    const userId = await requireExtensionUser(request, reply)
    if (!userId) return reply
    const body = (request.body ?? {}) as Record<string, unknown>
    try {
      return await reportExtensionRun(
        await getDb(),
        userId,
        {
          approvalId: typeof body.approvalId === 'string' ? body.approvalId : '',
          jobId: typeof body.jobId === 'string' ? body.jobId : '',
          pageUrl: typeof body.pageUrl === 'string' ? body.pageUrl : '',
          outcome: body.outcome as any,
          runId: typeof body.runId === 'string' ? body.runId : null,
          queueJobId: typeof body.queueJobId === 'string' ? body.queueJobId : null,
          leaseId: body.lease_id,
          awaitingUntil: typeof body.awaitingUntil === 'string' ? body.awaitingUntil : null,
          loginUrl: typeof body.loginUrl === 'string' ? body.loginUrl : null,
          handoffKind: body.handoffKind,
          reason: typeof body.reason === 'string' ? body.reason : null,
          filledCount: typeof body.filledCount === 'number' ? body.filledCount : 0,
          filledFields: Array.isArray(body.filledFields) ? body.filledFields : [],
          autoConsents: body.autoConsents,
          filesAttached: body.filesAttached,
          actionLog: body.actionLog,
          nextSteps: body.nextSteps,
          remainingRequired:
            Array.isArray(body.remainingRequired) || typeof body.remainingRequired === 'number' ? body.remainingRequired : 0,
          questions: Array.isArray(body.questions) ? body.questions : [],
          stepsCount: typeof body.stepsCount === 'number' ? body.stepsCount : undefined,
          submitCheck: body.submitCheck,
          filledScreenshot: body.filledScreenshot,
          afterScreenshot: body.afterScreenshot,
        },
        new Date(now()),
        afterReplyFor(request)
      )
    } catch (err: any) {
      if (err instanceof ExtensionRunnerError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })
      }
      return reply.status(500).send({ error: err?.message ?? 'Gagal menyimpan laporan ekstensi' })
    }
  })

  // POST /api/extension/auto-submit-stop : mencatat satu baris log berisi alasan kirim otomatis berhenti. Badan diteruskan mentah ke `recordAutoSubmitStop` (yang memvalidasi sendiri).
  // 5b. Kirim otomatis tidak jalan sesudah pengisian `ready`: ekstensi menyebut alasannya (satu baris log, tanpa efek samping lain).
  app.post('/auto-submit-stop', async (request, reply) => {
    const userId = await requireExtensionUser(request, reply)
    if (!userId) return reply
    const body = (request.body ?? {}) as Record<string, unknown>
    try {
      return await recordAutoSubmitStop(
        await getDb(),
        userId,
        {
          approvalId: body.approvalId,
          jobId: body.jobId,
          code: body.code,
          message: body.message,
          gate: body.gate,
          queueJobId: body.queueJobId,
        },
        new Date(now())
      )
    } catch (err: any) {
      if (err instanceof ExtensionRunnerError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })
      }
      return reply.status(500).send({ error: 'Gagal menyimpan alasan kirim otomatis', code: 'auto_submit_stop_failed' })
    }
  })

  // POST /api/extension/jobs/claim : ekstensi memanggil ini secara berkala (polling) untuk mengambil satu tugas `extension_apply` dari automation_queue milik pengguna.
  // Jawaban 204 (tanpa isi) bila tidak ada tugas; bila ada: `{ job }` yang memuat `lease_id` (bukti kepemilikan tugas, wajib dikirim kembali pada heartbeat, release, dan report-run).
  // 6. Antrean ekstensi (Fase 2): klaim satu tugas `extension_apply` milik pemegang token, heartbeat, dan lepas.
  app.post('/jobs/claim', async (request, reply) => {
    const userId = await requireExtensionUser(request, reply)
    if (!userId) return reply
    const body = (request.body ?? {}) as Record<string, unknown>
    // STATUS REQ-056: DIPERBAIKI 2026-12-05 | unit+integrasi LOLOS (tests/extension-presence.test.ts) | E2E BELUM
    // Polling klaim = tanda ekstensi pengguna hidup (dibatasi 30 detik per pengguna, tidak pernah menggagalkan klaim).
    await recordExtensionSeen(await getDb(), userId, new Date(now()))
    try {
      // Respons `job.lease_id` = kepemilikan tugas; kirim kembali pada heartbeat, release, dan report-run.
      const job = await claimNextExtensionJob(await getDb(), userId, { now: new Date(now()) })
      // 204 No Content = permintaan sukses tetapi tidak ada tugas untuk dikerjakan; badan jawaban kosong.
      if (!job) return reply.status(204).send()
      return { job }
    } catch (err: any) {
      if (err instanceof ExtensionRunnerError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })
      }
      return reply.status(500).send({ error: 'Gagal mengambil antrean ekstensi', code: 'extension_claim_failed' })
    }
  })

  // POST /api/extension/jobs/:id/heartbeat : memperpanjang klaim tugas selama ekstensi masih bekerja (`lease_id` harus cocok). Tanpa detak, tugas dianggap mati dan boleh diambil ulang.
  app.post('/jobs/:id/heartbeat', async (request, reply) => {
    const userId = await requireExtensionUser(request, reply)
    if (!userId) return reply
    const { id } = request.params as { id: string }
    const body = (request.body ?? {}) as Record<string, unknown>
    // STATUS REQ-056: DIPERBAIKI 2026-12-05 | unit+integrasi LOLOS (tests/extension-presence.test.ts) | E2E BELUM
    await recordExtensionSeen(await getDb(), userId, new Date(now()))
    try {
      return await heartbeatExtensionJob(await getDb(), userId, id, new Date(now()), body.lease_id)
    } catch (err: any) {
      if (err instanceof ExtensionRunnerError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })
      }
      return reply.status(500).send({ error: 'Gagal memperbarui heartbeat antrean', code: 'heartbeat_failed' })
    }
  })

  // POST /api/extension/jobs/:id/release : melepas klaim tugas. Opsi badan: `terminal` (selesai permanen bila true), `error`, `countRetry` (bawaan true; `!== false` berarti hanya false eksplisit yang tidak menghitung percobaan), `delaySeconds` (tunda sebelum bisa diambil lagi), `lease_id`.
  app.post('/jobs/:id/release', async (request, reply) => {
    const userId = await requireExtensionUser(request, reply)
    if (!userId) return reply
    const { id } = request.params as { id: string }
    const body = (request.body ?? {}) as Record<string, unknown>
    try {
      return await releaseExtensionJob(
        await getDb(),
        userId,
        id,
        {
          terminal: body.terminal === true,
          error: typeof body.error === 'string' ? body.error : undefined,
          countRetry: body.countRetry !== false,
          delaySeconds: typeof body.delaySeconds === 'number' ? body.delaySeconds : undefined,
          leaseId: body.lease_id,
        },
        new Date(now())
      )
    } catch (err: any) {
      if (err instanceof ExtensionRunnerError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code })
      }
      return reply.status(500).send({ error: 'Gagal melepas antrean ekstensi', code: 'release_failed' })
    }
  })
}
