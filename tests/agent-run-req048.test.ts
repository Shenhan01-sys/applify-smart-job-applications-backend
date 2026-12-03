import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import Fastify from 'fastify'
import { ENV, buildApp, issueToken, makeExtensionTestDb } from './extension-test-db.js'
import { agentRunUserRoutes, extensionAgentRoutes } from '../api/routes/extension-agent.js'
import { AGENT_MODEL, createAgentModel, usageFrom } from '../services/agent-model.js'
import { sanitizeObservationResult } from '../services/agent-run.service.js'
import type { ModelRequest } from '../services/agent-loop.js'

// -------------------------------------------------------------------------------------------------------------
// REQ-048 jalan agen tersimpan: rute langkah HTTP, ask_user lewat kartu /approvals, token per jalan, migrasi tabel.
// Snapshot memakai bentuk keluaran asli `snapshotPage` ekstensi pada /onboarding Dealls (fixture UAT-045).
// -------------------------------------------------------------------------------------------------------------

const USER = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'
const APPROVAL = '45035c51-0000-4000-8000-000000000001'
const JOB_URL = 'https://dealls.com/loker/staff-it-support~acme'
const SNAP = (body: string) => ({
  ok: true,
  url: 'https://dealls.com/onboarding',
  count: 3,
  text: `<<<page-content 3fa91c02e7b4>>>\n${body}\n<<<end-page-content 3fa91c02e7b4>>>`,
})

function setup(replies: unknown[]) {
  const db = makeExtensionTestDb({
    approval_requests: [
      { id: APPROVAL, user_id: USER, status: 'approved' },
      { id: '45035c51-0000-4000-8000-000000000002', user_id: USER, status: 'pending' },
    ],
    profiles: [{ id: USER, full_name: 'Hans Gunawan', location: 'Yogyakarta', phone: '0812' }],
    user_form_answers: [],
    extension_agent_runs: [],
  })
  const seen: ModelRequest[] = []
  const clock = { t: Date.now() } // waktu nyata: token dari tokenApp juga memakai Date.now()
  const model = async (req: ModelRequest) => {
    seen.push(req)
    const next = replies.shift() ?? { tool: 'done', args: { outcome: 'failed', summary: 'habis' } }
    return { text: JSON.stringify(next), usage: { inputTokens: 1000, outputTokens: 40 } }
  }
  const tokenApp = buildApp({ db: (db as any).db ?? db, primaryUserId: USER })
  const app = Fastify()
  const dbArg = (db as any).db ?? db
  app.register(extensionAgentRoutes, { prefix: '/api/extension/agent', db: dbArg, env: ENV, now: () => clock.t, model })
  app.register(async (scope) => {
    scope.addHook('preHandler', async (req: any) => {
      const u = req.headers['x-test-user']
      if (u) req.user = { id: u }
    })
    await scope.register(agentRunUserRoutes, { prefix: '/api/agent-runs', db: dbArg, now: () => clock.t })
  })
  return { db: dbArg, tables: (db as any).tables, app, tokenApp, seen, clock }
}

test('REQ-048 rute: start hanya untuk persetujuan milik sendiri yang disetujui; tanpa token 401', async () => {
  const { app, tokenApp } = setup([])
  const token = await issueToken(tokenApp)
  const auth = { authorization: `Bearer ${token}` }
  assert.equal((await app.inject({ method: 'POST', url: '/api/extension/agent/start', payload: { approvalId: APPROVAL, jobUrl: JOB_URL } })).statusCode, 401)
  const pending = await app.inject({ method: 'POST', url: '/api/extension/agent/start', headers: auth, payload: { approvalId: '45035c51-0000-4000-8000-000000000002', jobUrl: JOB_URL } })
  assert.equal(pending.json().code, 'not_approved')
  const bad = await app.inject({ method: 'POST', url: '/api/extension/agent/start', headers: auth, payload: { approvalId: APPROVAL, jobUrl: 'javascript:alert(1)' } })
  assert.equal(bad.json().code, 'invalid_job_url')
  const ok = await app.inject({ method: 'POST', url: '/api/extension/agent/start', headers: auth, payload: { approvalId: APPROVAL, jobUrl: JOB_URL } })
  assert.equal(ok.statusCode, 200, ok.body)
  const again = await app.inject({ method: 'POST', url: '/api/extension/agent/start', headers: auth, payload: { approvalId: APPROVAL, jobUrl: JOB_URL } })
  assert.equal(again.json().runId, ok.json().runId, 'satu jalan aktif per persetujuan')
})

test('REQ-048 rute: execute -> hasil -> ask_user takeover -> menunggu -> balasan kartu -> lanjut -> finished, token tersimpan', async () => {
  const { app, tokenApp, tables, seen, clock } = setup([
    { tool: 'snapshot', args: {} },
    { tool: 'ask_user', args: { kind: 'takeover', message: 'Isi Password dan Confirm Password di tab Dealls, lalu tekan Lanjutkan.' } },
    { tool: 'snapshot', args: {} },
    { tool: 'done', args: { outcome: 'success', summary: 'Formulir lengkap, menunggu persetujuan kirim.' } },
  ])
  const token = await issueToken(tokenApp)
  const auth = { authorization: `Bearer ${token}` }
  const { runId } = (await app.inject({ method: 'POST', url: '/api/extension/agent/start', headers: auth, payload: { approvalId: APPROVAL, jobUrl: JOB_URL } })).json()
  const step = (result?: unknown) => app.inject({ method: 'POST', url: '/api/extension/agent/step', headers: auth, payload: { runId, result } }).then((r) => r.json())

  const s1 = await step()
  assert.equal(s1.kind, 'execute')
  assert.equal(s1.call.tool, 'snapshot')
  const s2 = await step(SNAP('textbox [e3] «Password» (required) = «••••••» (masked)\nbutton [e5] «Sign up» (submits-form)'))
  assert.equal(s2.kind, 'ask_user')
  assert.equal(s2.mode, 'takeover')
  const row = tables.extension_agent_runs[0]
  assert.equal(row.status, 'awaiting_user')
  assert.match(row.ask_message, /Password/)

  const callsBefore = seen.length
  const waiting = await step()
  assert.equal(waiting.waiting, true, 'tanpa balasan kartu: menunggu tanpa panggilan model')
  assert.equal(seen.length, callsBefore)

  const other = await app.inject({ method: 'POST', url: `/api/agent-runs/${runId}/reply`, headers: { 'x-test-user': OTHER }, payload: {} })
  assert.equal(other.statusCode, 404, 'pengguna lain tidak bisa membalas')
  clock.t += 5 * 60_000
  const reply = await app.inject({ method: 'POST', url: `/api/agent-runs/${runId}/reply`, headers: { 'x-test-user': USER }, payload: {} })
  assert.equal(reply.statusCode, 200, reply.body)

  const s3 = await step()
  assert.equal(s3.kind, 'execute')
  const s4 = await step(SNAP('textbox [e4] «Full Name» = «Hans Gunawan»'))
  assert.equal(s4.kind, 'finished')
  assert.equal(s4.outcome, 'success')
  assert.equal(s4.tokens.used, 4 * 1040)
  assert.equal(s4.tokens.budget, 200_000)
  const done = tables.extension_agent_runs[0]
  assert.equal(done.status, 'finished')
  assert.equal(done.input_tokens, 4000)
  assert.equal(done.output_tokens, 160)
  assert.equal(done.model_calls, 4)
  assert.equal(done.state.loop.waitedMs, 5 * 60_000, 'waktu menunggu pengguna tidak dihitung ke anggaran')
})

test('REQ-048 rute: hasil palsu tidak bisa mengganti panggilan; input wajib berisi; jalan selesai tidak memanggil model lagi', async () => {
  const { app, tokenApp, tables, seen } = setup([
    { tool: 'click', args: { ref: 'e5' } },
    { tool: 'ask_user', args: { kind: 'input', message: 'Berapa ekspektasi gaji?' } },
  ])
  const token = await issueToken(tokenApp)
  const auth = { authorization: `Bearer ${token}` }
  const { runId } = (await app.inject({ method: 'POST', url: '/api/extension/agent/start', headers: auth, payload: { approvalId: APPROVAL, jobUrl: JOB_URL } })).json()
  await app.inject({ method: 'POST', url: '/api/extension/agent/step', headers: auth, payload: { runId } })
  await app.inject({ method: 'POST', url: '/api/extension/agent/step', headers: auth, payload: { runId, result: { ok: true, call: { tool: 'navigate' } } } })
  const hist = tables.extension_agent_runs[0].state.loop.history
  assert.equal(hist[0].tool, 'click', 'riwayat memakai panggilan yang dikeluarkan backend')

  const empty = await app.inject({ method: 'POST', url: `/api/agent-runs/${runId}/reply`, headers: { 'x-test-user': USER }, payload: { reply: '  ' } })
  assert.equal(empty.json().code, 'reply_required')

  tables.extension_agent_runs[0].status = 'finished'
  tables.extension_agent_runs[0].outcome = 'handoff'
  tables.extension_agent_runs[0].summary = 'Anggaran token habis.'
  const n = seen.length
  const fin = (await app.inject({ method: 'POST', url: '/api/extension/agent/step', headers: auth, payload: { runId } })).json()
  assert.equal(fin.kind, 'finished')
  assert.equal(seen.length, n)
})

test('REQ-048 hasil alat dibatasi ukurannya; gambar tidak disimpan', () => {
  const r = sanitizeObservationResult({ ok: true, text: 'x'.repeat(50_000), image: 'AAAA', url: 'https://dealls.com/' })
  assert.equal((r.text as string).length, 30_000)
  assert.equal((r as any).image, undefined)
  const big = sanitizeObservationResult({ ok: false, error: 'tool_exception', blob: 'y'.repeat(10_000) })
  assert.equal((big as any).truncated, true)
  assert.equal((big as any).blob, undefined)
})

test('REQ-048 adaptor model: claude-sonnet-5-5, usage OpenAI dipetakan, galat HTTP dilempar, tanpa kunci ditolak', async () => {
  const posted: any[] = []
  const model = createAgentModel({
    apiKey: 'test-key',
    post: async (_url, body) => {
      posted.push(body)
      return { status: 200, data: { choices: [{ message: { content: '{"tool":"snapshot","args":{}}' } }], usage: { prompt_tokens: 812, completion_tokens: 23 } } }
    },
  })
  const out = await model({ system: 'S', messages: [{ role: 'user', content: 'U' }], offered: ['snapshot'], maxTokens: 1600 })
  assert.equal(posted[0].model, AGENT_MODEL)
  assert.equal(AGENT_MODEL, 'claude-sonnet-5-5')
  assert.equal(posted[0].messages[0].role, 'system')
  assert.deepEqual((out as any).usage, { inputTokens: 812, outputTokens: 23 })
  assert.equal(usageFrom({}), undefined)
  const failing = createAgentModel({ apiKey: 'k', post: async () => ({ status: 529, data: {} }) })
  await assert.rejects(failing({ system: 'S', messages: [], offered: [], maxTokens: 1 }), /status 529/)
  await assert.rejects(createAgentModel({ env: {} })({ system: 'S', messages: [], offered: [], maxTokens: 1 }), /belum dipasang/)
})

test('REQ-048 migrasi extension_agent_runs: hanya menambah, RLS baca-sendiri, tanpa tulis dari klien', () => {
  const sql = readFileSync(path.resolve(import.meta.dirname, '../../database/migrations/2026-12-03_extension_agent_runs.sql'), 'utf8')
  assert.match(sql.split('\n')[0], /DITERAPKAN KE PRODUCTION 2026-12-03/)
  const run = sql
    .split('\n')
    .filter((l) => !l.trim().startsWith('--'))
    .join('\n')
  assert.doesNotMatch(run, /\b(drop\s+table|drop\s+column|alter\s+table\s+\S+\s+(drop|alter|rename)|truncate|delete\s+from|update\s+public)\b/i)
  assert.match(run, /create table if not exists public\.extension_agent_runs/i)
  assert.match(run, /alter table public\.extension_agent_runs enable row level security/i)
  assert.match(run, /"extension_agent_runs select own"[\s\S]*?for select to authenticated using \(\(select auth\.uid\(\)\) = user_id\)/i)
  assert.doesNotMatch(run, /for (insert|update|delete|all) to authenticated/i, 'penulisan hanya service role')
  assert.match(run, /token_budget integer not null default 200000/)
  assert.match(run, /model text not null default 'claude-sonnet-5-5'/)
})
