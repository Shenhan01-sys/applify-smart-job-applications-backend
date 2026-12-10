// FILE TES: tests/agent-run-req048.test.ts. Menguji rute HTTP jalan agen tersimpan: api/routes/extension-agent.ts (/api/extension/agent/start|step|stop dan /api/agent-runs/:id/reply),
// services/agent-model.ts (adaptor model), services/agent-run.service.ts (sanitizeObservationResult), dan migrasi tabel extension_agent_runs (dibaca sebagai teks SQL).
// Jenis: tes integrasi memakai Fastify app.inject (panggil rute tanpa port) dan DB palsu in-memory; model AI diganti skrip. Cara menjalankan: `npx tsx --test tests/agent-run-req048.test.ts`.
// Padanan Laravel: feature test ($this->postJson(...)->assertStatus(...)) dengan database sqlite memori dan Http::fake untuk LLM.
import test from 'node:test'  // test: pendaftar kasus uji
import assert from 'node:assert/strict'  // assert strict
import { readFileSync } from 'node:fs'  // readFileSync: membaca file migrasi SQL sebagai teks
import path from 'node:path'  // path: menyusun path
import Fastify from 'fastify'  // Fastify: server uji
import { ENV, buildApp, issueToken, makeExtensionTestDb } from './extension-test-db.js'  // pembantu uji: env palsu, pembuat app, penerbit token ekstensi, DB palsu
import { agentRunUserRoutes, extensionAgentRoutes } from '../api/routes/extension-agent.js'  // rute agen ekstensi dan rute balasan pengguna
import { AGENT_MODEL, createAgentModel, usageFrom } from '../services/agent-model.js'  // adaptor model: konstanta model, pembuat model, pembaca pemakaian token
import { sanitizeObservationResult } from '../services/agent-run.service.js'  // pembersih hasil tool sebelum disimpan
import type { ModelRequest } from '../services/agent-loop.js'  // tipe permintaan ke model

// -------------------------------------------------------------------------------------------------------------
// REQ-048 jalan agen tersimpan: rute langkah HTTP, ask_user lewat kartu /approvals, token per jalan, migrasi tabel.
// Snapshot memakai bentuk keluaran asli `snapshotPage` ekstensi pada /onboarding Dealls (fixture UAT-045).
// -------------------------------------------------------------------------------------------------------------

const USER = '11111111-1111-4111-8111-111111111111'  // pengguna uji
const OTHER = '22222222-2222-4222-8222-222222222222'  // pengguna lain (untuk uji akses lintas pengguna)
const APPROVAL = '45035c51-0000-4000-8000-000000000001'  // id persetujuan yang berstatus approved
const JOB_URL = 'https://dealls.com/loker/staff-it-support~acme'  // URL lowongan uji
const SNAP = (body: string) => ({  // pembuat hasil snapshot palsu berbentuk asli
  ok: true,
  url: 'https://dealls.com/onboarding',
  count: 3,
  text: `<<<page-content 3fa91c02e7b4>>>\n${body}\n<<<end-page-content 3fa91c02e7b4>>>`,
})

// Pembuat lingkungan uji: DB palsu berisi persetujuan (approved dan pending), profil, dan tabel run kosong; model membalas dari antrean replies.
function setup(replies: unknown[]) {
  const db = makeExtensionTestDb({  // DB palsu
    approval_requests: [
      { id: APPROVAL, user_id: USER, status: 'approved' },
      { id: '45035c51-0000-4000-8000-000000000002', user_id: USER, status: 'pending' },
    ],
    profiles: [{ id: USER, full_name: 'Hans Gunawan', location: 'Yogyakarta', phone: '0812' }],
    user_form_answers: [],
    extension_agent_runs: [],
  })
  const seen: ModelRequest[] = []  // rekaman permintaan ke model
  const clock = { t: Date.now() } // waktu nyata: token dari tokenApp juga memakai Date.now()
  const model = async (req: ModelRequest) => {  // model tiruan
    seen.push(req)  // catat permintaan
    const next = replies.shift() ?? { tool: 'done', args: { outcome: 'failed', summary: 'habis' } }  // balasan berikut, atau done failed bila antrean habis
    return { text: JSON.stringify(next), usage: { inputTokens: 1000, outputTokens: 40 } }  // bentuk jawaban: teks JSON dan pemakaian token tetap (1000 masuk, 40 keluar)
  }
  const tokenApp = buildApp({ db: (db as any).db ?? db, primaryUserId: USER })  // app kecil untuk menerbitkan token ekstensi
  const app = Fastify()  // server uji
  const dbArg = (db as any).db ?? db
  app.register(extensionAgentRoutes, { prefix: '/api/extension/agent', db: dbArg, env: ENV, now: () => clock.t, model })  // daftarkan rute agen ekstensi
  app.register(async (scope) => {  // bungkus rute pengguna dengan hook auth palsu
    scope.addHook('preHandler', async (req: any) => {  // hook: pengguna dari header x-test-user
      const u = req.headers['x-test-user']
      if (u) req.user = { id: u }  // bila header ada, jadikan pengguna login
    })
    await scope.register(agentRunUserRoutes, { prefix: '/api/agent-runs', db: dbArg, now: () => clock.t })  // rute balasan pengguna (tombol Lanjutkan di kartu)
  })
  return { db: dbArg, tables: (db as any).tables, app, tokenApp, seen, clock }  // kembalikan semua pegangan untuk tes
}

// Kasus: start hanya untuk persetujuan milik sendiri yang berstatus approved; tanpa token 401; URL jahat ditolak; satu run aktif per persetujuan.
test('REQ-048 rute: start hanya untuk persetujuan milik sendiri yang disetujui; tanpa token 401', async () => {
  const { app, tokenApp } = setup([])  // siapkan lingkungan tanpa balasan model
  const token = await issueToken(tokenApp)  // terbitkan token ekstensi
  const auth = { authorization: `Bearer ${token}` }  // header Authorization
  assert.equal((await app.inject({ method: 'POST', url: '/api/extension/agent/start', payload: { approvalId: APPROVAL, jobUrl: JOB_URL } })).statusCode, 401)  // tanpa token: 401
  const pending = await app.inject({ method: 'POST', url: '/api/extension/agent/start', headers: auth, payload: { approvalId: '45035c51-0000-4000-8000-000000000002', jobUrl: JOB_URL } })  // persetujuan pending
  assert.equal(pending.json().code, 'not_approved')  // ditolak: not_approved
  const bad = await app.inject({ method: 'POST', url: '/api/extension/agent/start', headers: auth, payload: { approvalId: APPROVAL, jobUrl: 'javascript:alert(1)' } })  // URL javascript:
  assert.equal(bad.json().code, 'invalid_job_url')  // ditolak: invalid_job_url
  const ok = await app.inject({ method: 'POST', url: '/api/extension/agent/start', headers: auth, payload: { approvalId: APPROVAL, jobUrl: JOB_URL } })  // persetujuan sah
  assert.equal(ok.statusCode, 200, ok.body)  // sukses 200
  const again = await app.inject({ method: 'POST', url: '/api/extension/agent/start', headers: auth, payload: { approvalId: APPROVAL, jobUrl: JOB_URL } })  // start kedua untuk persetujuan yang sama
  assert.equal(again.json().runId, ok.json().runId, 'satu jalan aktif per persetujuan')  // mengembalikan run yang sama (tidak membuat ganda)
})

// Kasus alur penuh: execute, lalu hasil, lalu ask_user takeover, menunggu, balasan kartu, lanjut, selesai; token dan waktu tunggu tersimpan.
test('REQ-048 rute: execute -> hasil -> ask_user takeover -> menunggu -> balasan kartu -> lanjut -> finished, token tersimpan', async () => {
  const { app, tokenApp, tables, seen, clock } = setup([  // model skrip: snapshot, ask_user takeover, snapshot, done success
    { tool: 'snapshot', args: {} },
    { tool: 'ask_user', args: { kind: 'takeover', message: 'Isi Password dan Confirm Password di tab Dealls, lalu tekan Lanjutkan.' } },
    { tool: 'snapshot', args: {} },
    { tool: 'done', args: { outcome: 'success', summary: 'Formulir lengkap, menunggu persetujuan kirim.' } },
  ])
  const token = await issueToken(tokenApp)  // token ekstensi
  const auth = { authorization: `Bearer ${token}` }  // header auth
  const { runId } = (await app.inject({ method: 'POST', url: '/api/extension/agent/start', headers: auth, payload: { approvalId: APPROVAL, jobUrl: JOB_URL } })).json()  // mulai run
  const step = (result?: unknown) => app.inject({ method: 'POST', url: '/api/extension/agent/step', headers: auth, payload: { runId, result } }).then((r) => r.json())  // pembantu: panggil rute step dengan hasil opsional

  const s1 = await step()  // langkah 1: model memilih snapshot
  assert.equal(s1.kind, 'execute')  // kind execute
  assert.equal(s1.call.tool, 'snapshot')  // tool snapshot
  const s2 = await step(SNAP('textbox [e3] «Password» (required) = «••••••» (masked)\nbutton [e5] «Sign up» (submits-form)'))  // langkah 2: hasil snapshot berisi kolom password; model meminta pengguna isi sendiri
  assert.equal(s2.kind, 'ask_user')  // kind ask_user
  assert.equal(s2.mode, 'takeover')  // mode takeover (pengguna ambil alih)
  const row = tables.extension_agent_runs[0]  // baris run di DB palsu
  assert.equal(row.status, 'awaiting_user')  // status menunggu pengguna
  assert.match(row.ask_message, /Password/)  // pesan menyebut Password

  const callsBefore = seen.length  // jumlah panggilan model sebelum menunggu
  const waiting = await step()  // langkah tanpa balasan kartu
  assert.equal(waiting.waiting, true, 'tanpa balasan kartu: menunggu tanpa panggilan model')  // hanya menunggu: tidak memanggil model
  assert.equal(seen.length, callsBefore)  // jumlah panggilan model tidak bertambah

  const other = await app.inject({ method: 'POST', url: `/api/agent-runs/${runId}/reply`, headers: { 'x-test-user': OTHER }, payload: {} })  // pengguna lain mencoba membalas
  assert.equal(other.statusCode, 404, 'pengguna lain tidak bisa membalas')  // 404: tidak bisa membalas run orang lain
  clock.t += 5 * 60_000  // lima menit berlalu
  const reply = await app.inject({ method: 'POST', url: `/api/agent-runs/${runId}/reply`, headers: { 'x-test-user': USER }, payload: {} })  // pemilik run membalas lewat kartu Lanjutkan
  assert.equal(reply.statusCode, 200, reply.body)  // sukses 200

  const s3 = await step()  // langkah 3: lanjut, model memilih snapshot
  assert.equal(s3.kind, 'execute')  // execute
  const s4 = await step(SNAP('textbox [e4] «Full Name» = «Hans Gunawan»'))  // langkah 4: snapshot memuat nilai terisi; model menjawab done
  assert.equal(s4.kind, 'finished')  // selesai
  assert.equal(s4.outcome, 'success')  // hasil success
  assert.equal(s4.tokens.used, 4 * 1040)  // token terpakai: 4 panggilan x 1040
  assert.equal(s4.tokens.budget, 200_000)  // anggaran token 200 ribu
  const done = tables.extension_agent_runs[0]  // baris run akhir
  assert.equal(done.status, 'finished')  // status finished
  assert.equal(done.input_tokens, 4000)  // total token masukan
  assert.equal(done.output_tokens, 160)  // total token keluaran
  assert.equal(done.model_calls, 4)  // jumlah panggilan model
  assert.equal(done.state.loop.waitedMs, 5 * 60_000, 'waktu menunggu pengguna tidak dihitung ke anggaran')  // waktu menunggu pengguna tidak dihitung ke anggaran
})

// Kasus keamanan: hasil palsu dari klien tidak bisa mengganti panggilan yang dikeluarkan backend; balasan kosong ditolak; run selesai tidak memanggil model lagi.
test('REQ-048 rute: hasil palsu tidak bisa mengganti panggilan; input wajib berisi; jalan selesai tidak memanggil model lagi', async () => {
  const { app, tokenApp, tables, seen } = setup([  // model skrip: klik, lalu ask_user input
    { tool: 'click', args: { ref: 'e5' } },
    { tool: 'ask_user', args: { kind: 'input', message: 'Berapa ekspektasi gaji?' } },
  ])
  const token = await issueToken(tokenApp)  // token ekstensi
  const auth = { authorization: `Bearer ${token}` }  // header auth
  const { runId } = (await app.inject({ method: 'POST', url: '/api/extension/agent/start', headers: auth, payload: { approvalId: APPROVAL, jobUrl: JOB_URL } })).json()  // mulai run
  await app.inject({ method: 'POST', url: '/api/extension/agent/step', headers: auth, payload: { runId } })  // langkah 1: model memilih klik
  await app.inject({ method: 'POST', url: '/api/extension/agent/step', headers: auth, payload: { runId, result: { ok: true, call: { tool: 'navigate' } } } })  // klien melaporkan hasil dengan 'call' palsu (navigate)
  const hist = tables.extension_agent_runs[0].state.loop.history  // riwayat run di DB
  assert.equal(hist[0].tool, 'click', 'riwayat memakai panggilan yang dikeluarkan backend')  // riwayat memakai panggilan yang dikeluarkan backend (click), bukan navigate dari klien

  const empty = await app.inject({ method: 'POST', url: `/api/agent-runs/${runId}/reply`, headers: { 'x-test-user': USER }, payload: { reply: '  ' } })  // balasan hanya spasi
  assert.equal(empty.json().code, 'reply_required')  // ditolak: reply_required

  tables.extension_agent_runs[0].status = 'finished'  // tandai run selesai secara manual
  tables.extension_agent_runs[0].outcome = 'handoff'  // hasil handoff
  tables.extension_agent_runs[0].summary = 'Anggaran token habis.'  // ringkasan
  const n = seen.length  // jumlah panggilan model sekarang
  const fin = (await app.inject({ method: 'POST', url: '/api/extension/agent/step', headers: auth, payload: { runId } })).json()  // langkah pada run selesai
  assert.equal(fin.kind, 'finished')  // jawaban finished
  assert.equal(seen.length, n)  // model tidak dipanggil lagi
})

// Kasus: hasil tool dibatasi ukurannya (teks 30 ribu karakter) dan gambar tidak disimpan, supaya DB dan prompt tidak bengkak.
test('REQ-048 hasil alat dibatasi ukurannya; gambar tidak disimpan', () => {
  const r = sanitizeObservationResult({ ok: true, text: 'x'.repeat(50_000), image: 'AAAA', url: 'https://dealls.com/' })  // teks 50 ribu, ada gambar base64
  assert.equal((r.text as string).length, 30_000)  // teks dipotong jadi 30 ribu
  assert.equal((r as any).image, undefined)  // gambar dibuang
  const big = sanitizeObservationResult({ ok: false, error: 'tool_exception', blob: 'y'.repeat(10_000) })  // hasil galat dengan blob besar
  assert.equal((big as any).truncated, true)  // ditandai terpotong
  assert.equal((big as any).blob, undefined)  // blob dibuang
})

// Kasus adaptor model: model claude-sonnet-5-5, usage format OpenAI dipetakan, galat HTTP dilempar, tanpa kunci ditolak.
test('REQ-048 adaptor model: claude-sonnet-5-5, usage OpenAI dipetakan, galat HTTP dilempar, tanpa kunci ditolak', async () => {
  const posted: any[] = []  // rekaman badan permintaan yang dikirim ke penyedia
  const model = createAgentModel({  // model dibuat dengan kunci uji dan fungsi post palsu (tanpa jaringan)
    apiKey: 'test-key',
    post: async (_url, body) => {  // fungsi post palsu
      posted.push(body)  // simpan badan permintaan
      return { status: 200, data: { choices: [{ message: { content: '{"tool":"snapshot","args":{}}' } }], usage: { prompt_tokens: 812, completion_tokens: 23 } } }  // jawaban format OpenAI: teks JSON dan prompt_tokens/completion_tokens
    },
  })
  const out = await model({ system: 'S', messages: [{ role: 'user', content: 'U' }], offered: ['snapshot'], maxTokens: 1600 })  // panggil adaptor
  assert.equal(posted[0].model, AGENT_MODEL)  // nama model yang dikirim sama dengan konstanta
  assert.equal(AGENT_MODEL, 'claude-sonnet-5-5')  // konstanta model terkunci pada claude-sonnet-5-5
  assert.equal(posted[0].messages[0].role, 'system')  // pesan pertama berperan system
  assert.deepEqual((out as any).usage, { inputTokens: 812, outputTokens: 23 })  // usage dipetakan ke inputTokens/outputTokens
  assert.equal(usageFrom({}), undefined)  // tanpa usage: undefined
  const failing = createAgentModel({ apiKey: 'k', post: async () => ({ status: 529, data: {} }) })  // penyedia membalas status 529 (kelebihan beban)
  await assert.rejects(failing({ system: 'S', messages: [], offered: [], maxTokens: 1 }), /status 529/)  // galat HTTP dilempar dengan statusnya
  await assert.rejects(createAgentModel({ env: {} })({ system: 'S', messages: [], offered: [], maxTokens: 1 }), /belum dipasang/)  // tanpa kunci API: ditolak dengan pesan belum dipasang
})

// Kasus migrasi: file SQL extension_agent_runs hanya menambah, RLS baca-sendiri, tanpa izin tulis dari klien (penulisan hanya service role).
test('REQ-048 migrasi extension_agent_runs: hanya menambah, RLS baca-sendiri, tanpa tulis dari klien', () => {
  const sql = readFileSync(path.resolve(import.meta.dirname, '../../database/migrations/2026-12-03_extension_agent_runs.sql'), 'utf8')  // baca file migrasi sebagai teks
  assert.match(sql.split('\n')[0], /DITERAPKAN KE PRODUCTION 2026-12-03/)  // baris pertama menandai sudah diterapkan ke production
  const run = sql  // ambil hanya baris non-komentar
    .split('\n')
    .filter((l) => !l.trim().startsWith('--'))
    .join('\n')
  assert.doesNotMatch(run, /\b(drop\s+table|drop\s+column|alter\s+table\s+\S+\s+(drop|alter|rename)|truncate|delete\s+from|update\s+public)\b/i)  // tidak ada perintah merusak: drop, truncate, delete, update
  assert.match(run, /create table if not exists public\.extension_agent_runs/i)  // membuat tabel bila belum ada
  assert.match(run, /alter table public\.extension_agent_runs enable row level security/i)  // RLS diaktifkan
  assert.match(run, /"extension_agent_runs select own"[\s\S]*?for select to authenticated using \(\(select auth\.uid\(\)\) = user_id\)/i)  // kebijakan select hanya baris milik sendiri (auth.uid() = user_id)
  assert.doesNotMatch(run, /for (insert|update|delete|all) to authenticated/i, 'penulisan hanya service role')  // tidak ada kebijakan tulis untuk pengguna login
  assert.match(run, /token_budget integer not null default 200000/)  // bawaan anggaran token 200 ribu
  assert.match(run, /model text not null default 'claude-sonnet-5-5'/)  // bawaan model claude-sonnet-5-5
})
