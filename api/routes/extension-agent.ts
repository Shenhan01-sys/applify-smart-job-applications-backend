// Tipe Fastify (`import type` = hanya tipe, dibuang saat kompilasi): lingkup server, opsi plugin, jawaban, permintaan.
/*
 * RUTE LOOP AGEN EKSTENSI (api/routes/extension-agent.ts)
 *
 * PERAN FILE
 * Menyediakan endpoint untuk "agen" di ekstensi Chrome/Edge: ekstensi membuka halaman lowongan, lalu bertanya ke backend
 * "langkah apa berikutnya?" berulang-ulang sampai formulir terisi atau agen perlu bertanya ke pengguna (ask_user).
 * Backend memegang otaknya (model AI di services/agent-model.ts); ekstensi hanya mengeksekusi alat (klik, isi kolom, dst.) dan
 * melaporkan hasilnya. Lamaran tetap tidak terkirim tanpa persetujuan pengguna di /approvals.
 *
 * Ada dua plugin di file ini:
 * 1. `extensionAgentRoutes` : rute yang dipanggil EKSTENSI dengan token scoped ekstensi (POST /start, /step, /stop).
 * 2. `agentRunUserRoutes` : rute yang dipanggil FRONTEND dengan JWT pengguna biasa (POST /:id/reply) untuk menjawab pertanyaan agen dari kartu /approvals.
 *
 * POSISI DI ALUR APPLIFY
 * - Pemanggil: ekstensi (folder extension/) untuk plugin 1; halaman /approvals untuk plugin 2.
 * - Di api/index.ts, `extensionAgentRoutes` didaftarkan DI LUAR blok ber-auth dengan prefix `/api/extension/agent` (verifikasi
 *   token dilakukan sendiri di `requireExtensionUser`), sedangkan `agentRunUserRoutes` didaftarkan DI DALAM blok ber-auth
 *   dengan prefix `/api/agent-runs`.
 * - Memanggil: services/agent-run.service.ts (logika jalan agen, tabel extension_agent_runs), services/agent-model.ts (model AI),
 *   services/extension-token.ts (verifikasi token ekstensi), services/extension-runner.ts (versi token minimal untuk pencabutan).
 *
 * ANALOGI LARAVEL
 * Dua controller: satu dengan middleware token khusus (mirip Sanctum token abilities `extension:apply`), satu dengan middleware
 * `auth` biasa. `requireExtensionUser` di sini setara middleware yang ditulis sebagai fungsi biasa lalu dipanggil di awal tiap method.
 *
 * SIKLUS REQUEST FASTIFY UNTUK RUTE EKSTENSI
 * request masuk -> onRequest (CORS; origin `chrome-extension://...` diizinkan di services/cors-options.ts) -> parsing JSON
 * (`/step` boleh sampai 512 KB) -> TIDAK ada preHandler global -> handler memanggil `requireExtensionUser` secara manual
 * (cek bearer, verifikasi token, cek pencabutan) -> service -> JSON.
 *
 * DAFTAR ISI
 * - `ExtensionAgentRoutesOptions` : opsi plugin untuk tes (`db`, `now`, `env`, `model` tiruan).
 * - `sendError` : memetakan galat service ke jawaban HTTP.
 * - `extensionAgentRoutes` : plugin ekstensi; berisi `requireExtensionUser`, POST /start, /step, /stop.
 * - `agentRunUserRoutes` : plugin pengguna; POST /:id/reply.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * - "Bagaimana backend tahu hasil yang dikirim ekstensi tidak dipalsukan?" Backend memakai panggilan alat TERAKHIR yang ia keluarkan
 *   sendiri (`pending` di baris extension_agent_runs), bukan panggilan yang dikirim klien, dan memotong ukuran hasil
 *   (services/agent-run.service.ts).
 * - "Bagaimana token ekstensi dicabut?" Tiap token membawa `tokenVersion`. Bila lebih kecil dari versi minimum milik
 *   pengguna (diubah dari Pengaturan), jawabannya 401 `token_revoked`.
 * - "Kenapa `reply` di-return setelah mengirim 401?" Pada handler async Fastify, jawaban yang sudah dikirim lewat `reply.send`
 *   harus ditandai dengan `return reply` supaya Fastify tidak mencoba mengirim lagi.
 */
import type { FastifyInstance, FastifyPluginOptions, FastifyReply, FastifyRequest } from 'fastify'
// Token ekstensi = string berawalan `ext_tok_v1.` bertanda tangan HMAC, bukan JWT Supabase. `extractBearerToken` = mengambil token dari
// header Authorization; `verifyExtensionToken` = memeriksa tanda tangan, masa berlaku, dan scope; `ExtensionTokenConfigError` = galat bila kunci penandatangan belum diatur.
import { ExtensionTokenConfigError, extractBearerToken, verifyExtensionToken } from '../../services/extension-token.js'
// `getUserMinTokenVersion` = membaca versi token minimum milik pengguna (naik saat pengguna mencabut semua perangkat). `ExtensionRunnerError` = galat dari modul runner ekstensi.
import { ExtensionRunnerError, getUserMinTokenVersion } from '../../services/extension-runner.js'
// Logika jalan agen: `startAgentRun` (buat jalan), `agentRunStep` (langkah berikutnya), `stopAgentRun` (tutup jalan), `replyToAgentRun`
// (simpan jawaban pengguna), `createProfileFact` (pencari fakta profil untuk agen), `AgentRunError` (galat dengan status dan kode).
import { AgentRunError, agentRunStep, createProfileFact, replyToAgentRun, startAgentRun, stopAgentRun } from '../../services/agent-run.service.js'
// `createAgentModel` = membuat fungsi pemanggil model AI untuk agen; `AgentModelError` = galat dari pemanggilan model (dijawab 503).
import { AgentModelError, createAgentModel } from '../../services/agent-model.js'
// Hanya tipe: bentuk permintaan ke model dan balasan model, dipakai di opsi tes `model`.
import type { ModelReply, ModelRequest } from '../../services/agent-loop.js'

// STATUS REQ-048: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/agent-run-req048.test.ts) | E2E BELUM
/**
 * Rute loop agen ekstensi (REQ-040/REQ-048). Berkas sendiri supaya `extension.ts` tidak ikut berubah (sesi utama sedang
 * mengubah area token ekstensi, UAT-048). Autentikasi token ekstensi sama dengan `requireExtensionUser` di
 * `extension.ts`; satukan sesudah kedua cabang digabung.
 *
 * - POST /api/extension/agent/start  {approvalId, jobUrl, goal?}  -> {runId}
 * - POST /api/extension/agent/step   {runId, result?}             -> langkah berikutnya (execute | ask_user | finished)
 * - POST /api/extension/agent/stop   {runId, reason}              -> tutup jalan (alasan dari daftar tetap)
 * - POST /api/agent-runs/:id/reply   {reply?}  (JWT pengguna, kartu /approvals)
 */

// Opsi plugin; semuanya hanya diisi tes: `db` (database tiruan), `now` (jam tiruan, mengembalikan milidetik), `env` (variabel lingkungan tiruan), `model` (model AI tiruan).
export interface ExtensionAgentRoutesOptions extends FastifyPluginOptions {
  db?: any
  now?: () => number
  env?: Record<string, string | undefined>
  model?: (req: ModelRequest) => Promise<ModelReply>
}

/**
 * Memetakan galat service menjadi jawaban HTTP.
 * Parameter: `reply`, `err` (galat yang tertangkap), `fallback` (pesan bila galatnya tak dikenal).
 * Aturan: `AgentRunError` -> status dan kode miliknya sendiri; `AgentModelError` -> 503 (model AI bermasalah); selain itu 500 dengan pesan `fallback`.
 * Nilai kembali: objek `reply` yang sudah dikirim.
 */
function sendError(reply: FastifyReply, err: any, fallback: string) {
  if (err instanceof AgentRunError) return reply.status(err.statusCode).send({ error: err.message, code: err.code })
  if (err instanceof AgentModelError) return reply.status(503).send({ error: err.message, code: err.code })
  return reply.status(500).send({ error: fallback })
}

/**
 * Plugin untuk rute yang dipanggil ekstensi (prefix `/api/extension/agent`, didaftarkan di api/index.ts tanpa authMiddleware).
 * Parameter: `app`, `opts` (opsi tes). Nilai kembali: Promise kosong. Efek samping: mendaftarkan tiga rute POST.
 */
export async function extensionAgentRoutes(app: FastifyInstance, opts: ExtensionAgentRoutesOptions) {
  // `now` = fungsi jam (milidetik); bawaan `Date.now`, bisa diganti jam tiruan di tes. `env` = variabel lingkungan (bawaan `process.env`).
  const now = opts.now ?? Date.now
  const env = opts.env ?? process.env
  // Klien Supabase malas: `opts.db` bila ada (tes), kalau tidak muat klien asli dengan dynamic import agar modul aman di-import tanpa menyalakan server.
  const getDb = async (): Promise<any> => opts.db ?? (await import('../index.js')).supabase
  // Fungsi pemanggil model AI. Dibuat sekali per plugin; tes bisa menggantinya dengan fungsi tiruan agar tidak memanggil API sungguhan.
  const model = opts.model ?? createAgentModel({ env })

  /**
   * Autentikasi token ekstensi (padanan `authMiddleware` untuk jalur ekstensi), dipanggil manual di awal setiap handler.
   * Nilai kembali: `userId` (string) bila token sah; `null` bila gagal (jawaban 401/503 SUDAH dikirim di dalam fungsi ini).
   * Langkah kerja:
   * 1. `extractBearerToken` mengambil token dari header Authorization; kosong -> 401 'Token ekstensi diperlukan'.
   * 2. `verifyExtensionToken` memeriksa tanda tangan, masa berlaku, dan scope. Hasil gagal berbentuk objek dengan properti `reason` -> 401 membawa `code: reason`.
   * 3. Bandingkan `verified.tokenVersion` dengan versi minimum pengguna dari database; lebih kecil berarti token sudah dicabut -> 401 `token_revoked`.
   * 4. Lolos: kembalikan `verified.userId`.
   * Galat: kunci penandatangan belum diatur (`ExtensionTokenConfigError`) -> 503; galat modul runner -> statusnya sendiri; galat lain dilempar ulang.
   * Kalau diubah: menghapus langkah 3 membuat token yang sudah dicabut tetap berlaku sampai kedaluwarsa (maksimal 8 jam menurut services/extension-token.ts).
   */
  async function requireExtensionUser(request: FastifyRequest, reply: FastifyReply): Promise<string | null> {
    const bearer = extractBearerToken(request.headers.authorization)
    if (!bearer) {
      reply.status(401).send({ error: 'Token ekstensi diperlukan' })
      return null
    }
    try {
      const verified = verifyExtensionToken(bearer, { now: new Date(now()), env })
      // `'reason' in verified` = type guard TypeScript: hanya hasil gagal yang punya properti `reason`, jadi blok ini membedakan hasil gagal dari sukses.
      if ('reason' in verified) {
        reply.status(401).send({ error: 'Token ekstensi tidak sah atau sudah kedaluwarsa', code: verified.reason })
        return null
      }
      if (verified.tokenVersion < (await getUserMinTokenVersion(await getDb(), verified.userId))) {
        reply.status(401).send({ error: 'Token ekstensi sudah dicabut dari Pengaturan.', code: 'token_revoked' })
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

  // POST /api/extension/agent/start
  // Badan: `{ approvalId, jobUrl, goal? }`. Jawaban: `{ runId }`.
  // Memulai satu "jalan agen" untuk persetujuan yang sudah disetujui milik pengguna (satu jalan aktif per persetujuan). Efek samping: INSERT baris extension_agent_runs.
  // `if (!userId) return reply` : bila token gagal, jawaban sudah terkirim di `requireExtensionUser`; `return reply` memberi tahu Fastify bahwa jawaban sudah ditangani.
  app.post('/start', async (request, reply) => {
    const userId = await requireExtensionUser(request, reply)
    if (!userId) return reply
    // Badan dibaca sebagai objek bernilai `unknown` (bukan `any`): service wajib memeriksa tipe sendiri. `?? {}` mencegah galat bila badan kosong.
    const body = (request.body ?? {}) as Record<string, unknown>
    try {
      return await startAgentRun(await getDb(), userId, { approvalId: body.approvalId, jobUrl: body.jobUrl, goal: body.goal }, new Date(now()))
    } catch (err) {
      return sendError(reply, err, 'Gagal memulai jalan agen')
    }
  })

  // POST /api/extension/agent/step
  // Badan: `{ runId, result? }` dengan batas 512 KB (hasil halaman bisa besar). Jawaban: langkah berikutnya, salah satu `execute` (jalankan alat di halaman),
  // `ask_user` (tanya pengguna), atau `finished`. Service menyimpan jumlah token yang terpakai dan memberi batas.
  // `createProfileFact(db, userId)` = fungsi pencari fakta profil milik pengguna yang dipakai agen untuk mengisi formulir, bukan mengarang.
  app.post('/step', { bodyLimit: 512 * 1024 }, async (request, reply) => {
    const userId = await requireExtensionUser(request, reply)
    if (!userId) return reply
    const body = (request.body ?? {}) as Record<string, unknown>
    try {
      const db = await getDb()
      return await agentRunStep(db, userId, { runId: body.runId, result: body.result }, { model, profileFact: createProfileFact(db, userId), now })
    } catch (err) {
      return sendError(reply, err, 'Gagal menjalankan langkah agen')
    }
  })

  // POST /api/extension/agent/stop
  // Badan: `{ runId, reason }`; `reason` harus salah satu dari daftar tetap (`EXTENSION_STOP_REASONS` di service). Menutup jalan agen. Jawaban `{ ok: true }`.
  app.post('/stop', async (request, reply) => {
    const userId = await requireExtensionUser(request, reply)
    if (!userId) return reply
    const body = (request.body ?? {}) as Record<string, unknown>
    try {
      return await stopAgentRun(await getDb(), userId, body.runId, body.reason, new Date(now()))
    } catch (err) {
      return sendError(reply, err, 'Gagal menutup jalan agen')
    }
  })
}

// Plugin untuk frontend (prefix `/api/agent-runs`, didaftarkan DI DALAM blok ber-auth di api/index.ts), sehingga `request.user` diisi authMiddleware.
// Parameter: `app`, `opts` (opsi tes). Nilai kembali: Promise kosong. Efek samping: mendaftarkan satu rute POST.
/** Rute JWT pengguna (didaftarkan di dalam lingkup `authMiddleware`). */
export async function agentRunUserRoutes(app: FastifyInstance, opts: ExtensionAgentRoutesOptions) {
  const now = opts.now ?? Date.now
  const getDb = async (): Promise<any> => opts.db ?? (await import('../index.js')).supabase
  // POST /api/agent-runs/:id/reply
  // Badan: `{ reply? }`. Menyimpan jawaban pengguna atas pertanyaan agen (kartu /approvals) supaya loop agen bisa dilanjutkan. Jawaban: `{ ok: true }`.
  // `:id` = id jalan agen, dibaca dari `request.params`. Service memastikan jalan itu milik `userId` ini.
  app.post('/:id/reply', async (request, reply) => {
    const userId = (request as any).user?.id
    if (!userId) return reply.status(401).send({ error: 'Unauthorized' })
    const { id } = request.params as { id: string }
    const body = (request.body ?? {}) as Record<string, unknown>
    try {
      return await replyToAgentRun(await getDb(), userId, id, { reply: body.reply }, new Date(now()))
    } catch (err) {
      return sendError(reply, err, 'Gagal menyimpan jawaban')
    }
  })
}
