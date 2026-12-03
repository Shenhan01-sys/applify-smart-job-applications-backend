import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import path from 'node:path'
import Fastify from 'fastify'
import { ENV, buildApp, issueToken, makeExtensionTestDb } from './extension-test-db.js'
import { agentRunUserRoutes, extensionAgentRoutes } from '../api/routes/extension-agent.js'
import { createProfileFact } from '../services/agent-run.service.js'
import type { ModelRequest } from '../services/agent-loop.js'

// -------------------------------------------------------------------------------------------------------------
// REQ-048 uji rantai lokal: pengemudi ekstensi SUNGGUHAN (agentDriver + agentExecutor + agentTools) -> rute backend
// SUNGGUHAN (/api/extension/agent/*, /api/agent-runs/:id/reply) -> DOM asli /onboarding Dealls (fixture UAT-045).
// Hanya model yang tiruan: ia membaca snapshot halaman di prompt untuk memilih ref, seperti model sungguhan.
// Dilewati bila repo ekstensi tidak ada di sebelah backend.
// -------------------------------------------------------------------------------------------------------------

const EXT = path.resolve(import.meta.dirname, '../../extension')
const hasExtension = existsSync(path.join(EXT, 'src/background/agentDriver.ts'))
const USER = '11111111-1111-4111-8111-111111111111'
const APPROVAL = '45035c51-0000-4000-8000-000000000001'
const JOB_URL = 'https://dealls.com/loker/staff-it-support~acme'

test('REQ-048 rantai lokal: isi Full Name dari profil, password diserahkan ke pengguna lewat kartu, lanjut, selesai', { skip: !hasExtension && 'repo ekstensi tidak ada' }, async () => {
  const { runAgentFallback } = await import(path.join(EXT, 'src/background/agentDriver.ts'))
  const { runAgentTool } = await import(path.join(EXT, 'src/content/agentTools.ts'))
  const { loadFlatShadowFixture } = await import(path.join(EXT, 'tests/helpers/flatShadow.ts'))
  const doc = loadFlatShadowFixture(new URL(`file://${path.join(EXT, 'tests/fixtures/dealls-uat045/dealls-onboarding-signup.flat.html')}`)).doc

  const t = makeExtensionTestDb({
    approval_requests: [{ id: APPROVAL, user_id: USER, status: 'approved' }],
    profiles: [{ id: USER, full_name: 'Hans Gunawan', location: 'Yogyakarta' }],
    extension_agent_runs: [],
  })
  const clock = { t: Date.now() } // waktu nyata: token dari tokenApp juga memakai Date.now()
  const prompts: ModelRequest[] = []
  const lastUser = (req: ModelRequest) => req.messages.map((m) => m.content).join('\n')
  // Model tiruan: urutan keputusan tetap, tetapi ref diambil dari snapshot halaman yang ada di prompt.
  const plan: Array<(req: ModelRequest) => unknown> = [
    () => ({ tool: 'profile_fact', args: { key: 'full_name' } }),
    () => ({ tool: 'snapshot', args: {} }),
    (req) => {
      const ref = /textbox \[(e\d+)\] «Full Name»/.exec(lastUser(req))?.[1]
      return { tool: 'set', args: { ref, value: 'Hans Gunawan' } }
    },
    () => ({ tool: 'snapshot', args: {} }),
    () => ({ tool: 'ask_user', args: { kind: 'takeover', message: 'Isi Password dan Confirm Password di tab Dealls, lalu tekan Lanjutkan.' } }),
    () => ({ tool: 'snapshot', args: {} }),
    () => ({ tool: 'done', args: { outcome: 'success', summary: 'Full Name terisi; password diisi pengguna.' } }),
  ]
  const model = async (req: ModelRequest) => {
    prompts.push(req)
    const next = plan.shift()!(req)
    return { text: JSON.stringify(next), usage: { inputTokens: Math.ceil(lastUser(req).length / 4), outputTokens: 30 } }
  }

  const app = Fastify()
  app.register(extensionAgentRoutes, { prefix: '/api/extension/agent', db: t.db, env: ENV, now: () => clock.t, model })
  app.register(async (scope) => {
    scope.addHook('preHandler', async (req: any) => {
      req.user = { id: USER }
    })
    await scope.register(agentRunUserRoutes, { prefix: '/api/agent-runs', db: t.db, now: () => clock.t })
  })
  const token = await issueToken(buildApp({ db: t.db, primaryUserId: USER }))
  const auth = { authorization: `Bearer ${token}` }
  const post = async (url: string, payload: unknown) => {
    const res = await app.inject({ method: 'POST', url, headers: auth, payload: payload as any })
    if (res.statusCode >= 400) throw Object.assign(new Error(res.body), { code: res.json().code })
    return res.json()
  }

  let runId = ''
  const out = await runAgentFallback(
    {
      client: {
        agentStart: async (p: unknown) => {
          const r = await post('/api/extension/agent/start', p)
          runId = r.runId
          return r
        },
        agentStep: (p: unknown) => post('/api/extension/agent/step', p),
        agentStop: (p: unknown) => post('/api/extension/agent/stop', p),
      },
      executor: {
        sendToTab: async (_tabId: number, m: any) => runAgentTool(doc, { tool: m.tool, args: m.args, nonce: m.nonce, policy: m.policy }),
        ensureContentScript: async () => undefined,
        getTab: async (id: number) => ({ id, url: 'https://dealls.com/onboarding' }),
        updateTab: async () => undefined,
        createTab: async (url: string) => ({ id: 2, url }),
        removeTab: async () => undefined,
        goBack: async () => undefined,
        waitTabComplete: async () => true,
      },
      // Pengguna menekan Lanjutkan di kartu /approvals saat ekstensi menunggu.
      sleep: async (ms: number) => {
        clock.t += ms
        await app.inject({ method: 'POST', url: `/api/agent-runs/${runId}/reply`, payload: {} })
      },
      now: () => clock.t,
      highlightSecrets: async () => undefined,
    },
    { approvalId: APPROVAL, jobUrl: JOB_URL, tabId: 1, pollMs: 5_000 },
  )

  assert.equal(out.outcome, 'success', JSON.stringify(out))
  const row = t.tables.extension_agent_runs[0]
  assert.equal(row.status, 'finished')
  assert.equal(row.model_calls, 7)
  assert.ok(row.input_tokens > 0 && row.input_tokens + row.output_tokens < 200_000)
  assert.equal(row.state.loop.waitedMs, 5_000, 'waktu menunggu kartu tidak dihitung ke anggaran')

  const setEntry = row.state.loop.history.find((h: any) => h.tool === 'set')
  assert.match(String(setEntry?.args?.ref), /^e\d+$/, 'ref diambil dari snapshot')
  assert.match(setEntry.result, /"ok":true/, 'Full Name benar-benar terisi di DOM asli')
  const read = await runAgentTool(doc, { tool: 'read', args: { ref: setEntry.args.ref } })
  assert.match(JSON.stringify(read), /Hans Gunawan/)
  for (const el of Array.from(doc.querySelectorAll('input[type="password"]') as ArrayLike<any>)) assert.equal(el.value ?? '', '', 'password tidak pernah diisi')

  const seenPrompt = prompts.map(lastUser).join('\n')
  assert.match(seenPrompt, /<<<page-content [0-9a-f]{12}>>>/, 'teks halaman dibungkus penanda ber-nonce')
  assert.match(seenPrompt, /"value":"Hans Gunawan"/, 'fakta profil dari DB, bukan karangan model')
  assert.doesNotMatch(JSON.stringify(row.state), /rahasia|secret123/)
  const last = prompts.at(-1)!.messages.map((m) => m.content).join('\n')
  assert.equal((last.match(/<<<page-content/g) ?? []).length, 1, 'hanya snapshot terbaru utuh di konteks')
})

test('REQ-048 stop: alasan dari daftar tetap menutup jalan; alasan lain ditolak', async () => {
  const t = makeExtensionTestDb({ approval_requests: [{ id: APPROVAL, user_id: USER, status: 'approved' }], extension_agent_runs: [] })
  const app = Fastify()
  app.register(extensionAgentRoutes, { prefix: '/api/extension/agent', db: t.db, env: ENV, model: async () => '{}' })
  const token = await issueToken(buildApp({ db: t.db, primaryUserId: USER }))
  const headers = { authorization: `Bearer ${token}` }
  const { runId } = (await app.inject({ method: 'POST', url: '/api/extension/agent/start', headers, payload: { approvalId: APPROVAL, jobUrl: JOB_URL } })).json()
  const bad = await app.inject({ method: 'POST', url: '/api/extension/agent/stop', headers, payload: { runId, reason: '<script>' } })
  assert.equal(bad.json().code, 'invalid_reason')
  const ok = await app.inject({ method: 'POST', url: '/api/extension/agent/stop', headers, payload: { runId, reason: 'queue_time_limit' } })
  assert.equal(ok.statusCode, 200)
  const row = t.tables.extension_agent_runs[0]
  assert.deepEqual([row.status, row.outcome, row.reason], ['finished', 'handoff', 'queue_time_limit'])
})

test('REQ-048 profile_fact: email dari akun, pendidikan terbaru dari tabel education, fakta pribadi hanya dari jawaban tersimpan', async () => {
  const t = makeExtensionTestDb(
    {
      profiles: [{ id: USER, full_name: 'Hans Gunawan' }],
      education: [
        { user_id: USER, institution: 'SMA 1', degree: 'SMA', field_of_study: null, end_year: 2020, is_current: false },
        { user_id: USER, institution: 'Universitas Kristen Duta Wacana', degree: 'S1', field_of_study: 'Sistem Informasi', end_year: 2026, is_current: true },
      ],
      user_form_answers: [{ user_id: USER, question_key: 'expected salary', answer: '8 juta' }],
    },
    { authUsers: { [USER]: { email: 'hans@example.test' } } } as any,
  )
  const fact = createProfileFact(t.db, USER)
  assert.equal(await fact('email'), 'hans@example.test')
  assert.equal(await fact('university'), 'Universitas Kristen Duta Wacana')
  assert.equal(await fact('major'), 'Sistem Informasi')
  assert.equal(await fact('education_level'), 'S1')
  assert.equal(await fact('expected_salary'), '8 juta')
  assert.equal(await fact('citizenship'), null, 'tidak tersimpan: tidak dikarang')
})
