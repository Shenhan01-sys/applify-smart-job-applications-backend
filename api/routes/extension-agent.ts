import type { FastifyInstance, FastifyPluginOptions, FastifyReply, FastifyRequest } from 'fastify'
import { ExtensionTokenConfigError, extractBearerToken, verifyExtensionToken } from '../../services/extension-token.js'
import { ExtensionRunnerError, getUserMinTokenVersion } from '../../services/extension-runner.js'
import { AgentRunError, agentRunStep, createProfileFact, replyToAgentRun, startAgentRun, stopAgentRun } from '../../services/agent-run.service.js'
import { AgentModelError, createAgentModel } from '../../services/agent-model.js'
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

export interface ExtensionAgentRoutesOptions extends FastifyPluginOptions {
  db?: any
  now?: () => number
  env?: Record<string, string | undefined>
  model?: (req: ModelRequest) => Promise<ModelReply>
}

function sendError(reply: FastifyReply, err: any, fallback: string) {
  if (err instanceof AgentRunError) return reply.status(err.statusCode).send({ error: err.message, code: err.code })
  if (err instanceof AgentModelError) return reply.status(503).send({ error: err.message, code: err.code })
  return reply.status(500).send({ error: fallback })
}

export async function extensionAgentRoutes(app: FastifyInstance, opts: ExtensionAgentRoutesOptions) {
  const now = opts.now ?? Date.now
  const env = opts.env ?? process.env
  const getDb = async (): Promise<any> => opts.db ?? (await import('../index.js')).supabase
  const model = opts.model ?? createAgentModel({ env })

  async function requireExtensionUser(request: FastifyRequest, reply: FastifyReply): Promise<string | null> {
    const bearer = extractBearerToken(request.headers.authorization)
    if (!bearer) {
      reply.status(401).send({ error: 'Token ekstensi diperlukan' })
      return null
    }
    try {
      const verified = verifyExtensionToken(bearer, { now: new Date(now()), env })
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

  app.post('/start', async (request, reply) => {
    const userId = await requireExtensionUser(request, reply)
    if (!userId) return reply
    const body = (request.body ?? {}) as Record<string, unknown>
    try {
      return await startAgentRun(await getDb(), userId, { approvalId: body.approvalId, jobUrl: body.jobUrl, goal: body.goal }, new Date(now()))
    } catch (err) {
      return sendError(reply, err, 'Gagal memulai jalan agen')
    }
  })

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

/** Rute JWT pengguna (didaftarkan di dalam lingkup `authMiddleware`). */
export async function agentRunUserRoutes(app: FastifyInstance, opts: ExtensionAgentRoutesOptions) {
  const now = opts.now ?? Date.now
  const getDb = async (): Promise<any> => opts.db ?? (await import('../index.js')).supabase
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
