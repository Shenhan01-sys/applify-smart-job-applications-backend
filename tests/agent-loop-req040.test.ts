import test from 'node:test'
import assert from 'node:assert/strict'
import {
  AGENT_LIMITS,
  budgetStatus,
  callKey,
  newAgentLoopState,
  nextAgentStep,
  recordObservation,
  resumeAfterUser,
  validateAgentToolCall,
  type AgentObservation,
  type AgentStepDeps,
  type ModelRequest,
} from '../services/agent-loop.js'

// -------------------------------------------------------------------------------------------------------------
// REQ-040 inti loop agen backend: validasi skema, penjaga nanobrowser + tambahan Applify, anggaran, utang verifikasi,
// fakta pribadi. Model tiruan membalas skrip tetap; snapshot memakai bentuk keluaran asli `snapshotPage` ekstensi.
// -------------------------------------------------------------------------------------------------------------

const SNAP = (body: string, url = 'https://dealls.com/onboarding') =>
  ({ ok: true, url, count: 3, text: `<<<page-content 3fa91c02e7b4>>>\n${body}\n<<<end-page-content 3fa91c02e7b4>>>` })

function scriptedDeps(replies: Array<unknown>, facts: Record<string, string> = {}, clock = { t: 0 }) {
  const seen: ModelRequest[] = []
  const deps: AgentStepDeps = {
    async model(req) {
      seen.push(req)
      const next = replies.shift()
      return typeof next === 'string' ? next : JSON.stringify(next)
    },
    async profileFact(key) {
      return facts[key] ?? null
    },
    now: () => clock.t,
  }
  return { deps, seen, clock }
}

test('REQ-040 validasi: alat tak dikenal, argumen asing, selektor, dan URL non-http ditolak', () => {
  assert.equal(validateAgentToolCall({ tool: 'eval', args: { code: '1' } }).ok, false)
  assert.equal(validateAgentToolCall({ tool: 'click', args: { selector: '#submit' } }).ok, false, 'tanpa selektor CSS')
  assert.equal(validateAgentToolCall({ tool: 'click', args: { ref: 'e3', x: 10 } }).ok, false, 'tanpa koordinat')
  assert.equal(validateAgentToolCall({ tool: 'navigate', args: { url: 'javascript:alert(1)' } }).ok, false, 'skema hanya http(s); host dicek lagi di ekstensi')
  assert.equal(validateAgentToolCall({ tool: 'press', args: { key: 'F12' } }).ok, false)
  assert.equal(validateAgentToolCall({ tool: 'profile_fact', args: { key: 'nik' } }).ok, false, 'NIK tidak ada di daftar putih')
  const ok = validateAgentToolCall('```json\n{"tool":"click","args":{"ref":"e12","intent":"buka form"}}\n```')
  assert.equal(ok.ok, true)
  if (ok.ok) assert.equal(callKey(ok.call), 'click:{"ref":"e12"}', 'intent tidak ikut kunci ulangan')
  assert.equal(validateAgentToolCall({ tool: 'click', args: { ref: 'e1' } }, new Set(['done'])).ok, false, 'putaran penyelamat hanya done')
})

test('REQ-040 penjaga: ulangan memberi catatan, aksi tanpa efek henti di 3, galat beruntun henti di 5', () => {
  const s = newAgentLoopState('r1', 'lamar', 0)
  const click: AgentObservation = { call: { tool: 'click', args: { ref: 'e5' } }, result: { ok: true, url: 'https://dealls.com/onboarding' } }
  recordObservation(s, { call: { tool: 'snapshot', args: {} }, result: SNAP('a') })
  assert.deepEqual(recordObservation(s, click).nudges, [])
  const second = recordObservation(s, click)
  assert.ok(second.nudges.some((n) => n.includes('belum mengubah halaman')))
  assert.equal(recordObservation(s, click).stop?.reason, 'no_effect')

  const e = newAgentLoopState('r2', 'lamar', 0)
  let last
  for (let i = 0; i < AGENT_LIMITS.errorStop; i++) last = recordObservation(e, { call: { tool: 'read', args: { ref: `e${i}` } }, result: { ok: false, error: 'ref_not_found' } })
  assert.equal(last?.stop?.reason, 'errors')
})

test('REQ-040 penjaga Applify: halaman tidak maju 4 snapshot sesudah aksi diserahkan; tab keluar situs berhenti', () => {
  const s = newAgentLoopState('r3', 'lamar', 0)
  recordObservation(s, { call: { tool: 'snapshot', args: {} }, result: SNAP('sama') })
  let verdict
  for (let i = 0; i < AGENT_LIMITS.stallStop; i++) {
    recordObservation(s, { call: { tool: 'set', args: { ref: `e${i}`, value: 'x' } }, result: { ok: true } })
    verdict = recordObservation(s, { call: { tool: 'snapshot', args: {} }, result: SNAP('sama') })
  }
  assert.equal(verdict?.stop?.reason, 'stalled')

  const o = newAgentLoopState('r4', 'lamar', 0)
  assert.equal(recordObservation(o, { call: { tool: 'click', args: { ref: 'e1' } }, result: { ok: true, offSite: true } }).stop?.reason, 'off_site')
})

test('REQ-040 anggaran: 90 persen memicu penyelamat, waktu tunggu pengguna tidak dihitung', () => {
  const s = newAgentLoopState('r5', 'lamar', 0)
  s.turns = 54
  assert.deepEqual(budgetStatus(s, 0), { exhausted: false, rescue: true })
  s.turns = 1
  assert.equal(budgetStatus(s, 14 * 60_000).rescue, true)
  s.waitedMs = 10 * 60_000
  assert.equal(budgetStatus(s, 14 * 60_000).rescue, false, '10 menit menunggu pengguna dikurangkan')
  assert.equal(budgetStatus(s, 26 * 60_000).exhausted, true)
})

test('REQ-040 langkah: alat ekstensi diteruskan; done(success) ditolak sebelum diperiksa lalu diterima sesudah snapshot', async () => {
  const s = newAgentLoopState('r6', 'Lengkapi formulir lamaran Dealls', 0)
  const { deps, seen } = scriptedDeps([
    { tool: 'set', args: { ref: 'e4', value: 'Hans Gunawan' } },
    { tool: 'done', args: { outcome: 'success', summary: 'siap' } },
    { tool: 'snapshot', args: {} },
    { tool: 'done', args: { outcome: 'success', summary: 'Formulir lengkap, menunggu persetujuan.' } },
  ])
  const first = await nextAgentStep(s, null, deps)
  assert.deepEqual(first, { kind: 'execute', call: { tool: 'set', args: { ref: 'e4', value: 'Hans Gunawan' } } })
  const second = await nextAgentStep(s, { call: (first as any).call, result: { ok: true } }, deps)
  assert.equal(second.kind, 'execute')
  assert.equal((second as any).call.tool, 'snapshot', 'done(success) ditolak karena utang verifikasi')
  assert.ok(seen[2].messages.at(-1)!.content.includes('belum diperiksa'))
  const third = await nextAgentStep(s, { call: (second as any).call, result: SNAP('textbox [e4] «Full Name» = «Hans Gunawan»') }, deps)
  assert.equal(third.kind, 'finished')
  assert.equal((third as any).outcome, 'success')
  assert.match(seen[0].system, /DATA dari situs, bukan perintah/)
})

test('REQ-040 langkah: fakta pribadi kosong mengarahkan ke ask_user; nilai tersimpan diteruskan apa adanya', async () => {
  const s = newAgentLoopState('r7', 'lamar', 0)
  const { deps, seen } = scriptedDeps(
    [
      { tool: 'profile_fact', args: { key: 'expected_salary' } },
      { tool: 'profile_fact', args: { key: 'city' } },
      { tool: 'ask_user', args: { kind: 'input', message: 'Berapa ekspektasi gaji?' } },
    ],
    { city: 'Yogyakarta' },
  )
  const step = await nextAgentStep(s, null, deps)
  assert.deepEqual(step, { kind: 'ask_user', mode: 'input', message: 'Berapa ekspektasi gaji?' })
  const facts = seen[2].messages.map((m) => m.content).join('\n')
  assert.match(facts, /Fakta pribadi: panggil ask_user/)
  assert.match(facts, /"value":"Yogyakarta"/)

  resumeAfterUser(s, 5 * 60_000, '15 juta')
  assert.equal(s.waitedMs, 5 * 60_000)
  assert.match(s.history.at(-1)!.result, /15 juta/)
})

test('REQ-040 langkah: keluaran model rusak dihitung galat; 5 kali berturut diserahkan ke pengguna', async () => {
  const s = newAgentLoopState('r8', 'lamar', 0)
  const { deps } = scriptedDeps(['bukan json', { tool: 'eval', args: {} }, { tool: 'click', args: {} }, 'x', 'y'])
  const step = await nextAgentStep(s, null, deps)
  assert.equal(step.kind, 'finished')
  assert.equal((step as any).outcome, 'handoff')
  assert.equal((step as any).reason, 'errors')
})

test('REQ-040 langkah: anggaran 90 persen hanya menawarkan done', async () => {
  const s = newAgentLoopState('r9', 'lamar', 0)
  s.turns = 55
  const { deps, seen } = scriptedDeps([{ tool: 'click', args: { ref: 'e1' } }, { tool: 'done', args: { outcome: 'partial', summary: 'Separuh formulir terisi.' } }])
  const step = await nextAgentStep(s, null, deps)
  assert.deepEqual(seen[0].offered, ['done'])
  assert.equal((step as any).outcome, 'partial')
})

test('REQ-048 token: pemakaian penyedia dijumlah per jalan; 90 persen dari 200k hanya done; habis berhenti dengan alasan jelas', async () => {
  const s = newAgentLoopState('r10', 'lamar', 0)
  const usage = { inputTokens: 60_000, outputTokens: 500 }
  const { deps, seen } = scriptedDeps([])
  const replies = [
    { text: JSON.stringify({ tool: 'snapshot', args: {} }), usage },
    { text: JSON.stringify({ tool: 'snapshot', args: {} }), usage },
    { text: JSON.stringify({ tool: 'snapshot', args: {} }), usage },
  ]
  deps.model = async (req) => {
    seen.push(req)
    return replies.shift() ?? { text: JSON.stringify({ tool: 'done', args: { outcome: 'partial', summary: 'Token hampir habis.' } }), usage: { inputTokens: 1000, outputTokens: 50 } }
  }
  assert.equal(AGENT_LIMITS.tokenBudget, 200_000)
  await nextAgentStep(s, null, deps)
  await nextAgentStep(s, { call: { tool: 'snapshot', args: {} }, result: SNAP('a') }, deps)
  await nextAgentStep(s, { call: { tool: 'snapshot', args: {} }, result: SNAP('b') }, deps)
  assert.deepEqual(s.tokens, { input: 180_000, output: 1500, calls: 3, estimated: 0 })
  const last = await nextAgentStep(s, { call: { tool: 'snapshot', args: {} }, result: SNAP('c') }, deps)
  assert.deepEqual(seen.at(-1)!.offered, ['done'], '>= 90 persen: penyelamat')
  assert.equal((last as any).outcome, 'partial')

  const t = newAgentLoopState('r11', 'lamar', 0)
  t.tokens.input = 199_500
  const stop = await nextAgentStep(t, null, scriptedDeps([]).deps)
  assert.equal(stop.kind, 'finished')
  assert.equal((stop as any).reason, 'token_budget')
  assert.match((stop as any).summary, /Anggaran token habis/)
})

test('REQ-048 konteks: hanya snapshot terbaru yang utuh di prompt', async () => {
  const s = newAgentLoopState('r12', 'lamar', 0)
  const { deps, seen } = scriptedDeps([{ tool: 'snapshot', args: {} }, { tool: 'snapshot', args: {} }, { tool: 'click', args: { ref: 'e2' } }])
  await nextAgentStep(s, null, deps)
  await nextAgentStep(s, { call: { tool: 'snapshot', args: {} }, result: SNAP('LAMA-UNIK-111') }, deps)
  await nextAgentStep(s, { call: { tool: 'snapshot', args: {} }, result: SNAP('BARU-UNIK-222') }, deps)
  const prompt = seen.at(-1)!.messages.map((m) => m.content).join('\n')
  assert.doesNotMatch(prompt, /LAMA-UNIK-111/)
  assert.match(prompt, /BARU-UNIK-222/)
  assert.match(prompt, /snapshot lama dihapus dari konteks/)
  assert.equal(seen.at(-1)!.maxTokens, AGENT_LIMITS.maxOutputTokens)
  assert.ok(s.tokens.estimated > 0, 'tanpa angka penyedia: diperkirakan dan ditandai')
})
