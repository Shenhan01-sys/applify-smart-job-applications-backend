// FILE TES: tests/agent-chain-local-req048.test.ts. Uji rantai lokal agen ekstensi: pengemudi ekstensi sungguhan (extension/src/background/agentDriver.ts, agentExecutor, content/agentTools.ts)
// memanggil rute backend sungguhan (api/routes/extension-agent.ts: /api/extension/agent/start|step|stop dan /api/agent-runs/:id/reply) di atas DOM asli halaman onboarding Dealls (fixture di repo ekstensi).
// Yang dipalsukan hanya model AI dan database (makeExtensionTestDb). Dilewati bila repo ekstensi tidak ada. Cara menjalankan: `npx tsx --test tests/agent-chain-local-req048.test.ts`.
// Padanan Laravel: feature test end-to-end dengan Http::fake untuk LLM dan database in-memory. Konsep: loop agen = model memilih tool (snapshot, set, ask_user, done) satu per langkah.
import test from 'node:test'  // test: pendaftar kasus uji (impor default dari node:test)
import assert from 'node:assert/strict'  // assert strict
import { existsSync } from 'node:fs'  // existsSync: cek apakah repo ekstensi ada
import path from 'node:path'  // path: menyusun path
import Fastify from 'fastify'  // Fastify: server HTTP uji (app.inject = panggil rute tanpa port)
import { ENV, buildApp, issueToken, makeExtensionTestDb } from './extension-test-db.js'  // pembantu uji: env palsu, pembuat app, penerbit token ekstensi, DB palsu
import { agentRunUserRoutes, extensionAgentRoutes } from '../api/routes/extension-agent.js'  // rute agen ekstensi dan rute balasan pengguna (kartu Lanjutkan)
import { createProfileFact } from '../services/agent-run.service.js'  // pembaca fakta profil untuk tool profile_fact
import type { ModelRequest } from '../services/agent-loop.js'  // tipe permintaan ke model

// -------------------------------------------------------------------------------------------------------------
// REQ-048 uji rantai lokal: pengemudi ekstensi SUNGGUHAN (agentDriver + agentExecutor + agentTools) -> rute backend
// SUNGGUHAN (/api/extension/agent/*, /api/agent-runs/:id/reply) -> DOM asli /onboarding Dealls (fixture UAT-045).
// Hanya model yang tiruan: ia membaca snapshot halaman di prompt untuk memilih ref, seperti model sungguhan.
// Dilewati bila repo ekstensi tidak ada di sebelah backend.
// -------------------------------------------------------------------------------------------------------------

const EXT = path.resolve(import.meta.dirname, '../../extension')  // folder repo ekstensi di sebelah backend
const hasExtension = existsSync(path.join(EXT, 'src/background/agentDriver.ts'))  // penanda: dilewati bila berkas pengemudi tidak ada
const USER = '11111111-1111-4111-8111-111111111111'  // id pengguna uji
const APPROVAL = '45035c51-0000-4000-8000-000000000001'  // id persetujuan uji
const JOB_URL = 'https://dealls.com/loker/staff-it-support~acme'  // URL lowongan uji

// Kasus: rantai lengkap. Isi Full Name dari profil, password diserahkan ke pengguna lewat kartu (ask_user), lanjut, selesai. Password tidak pernah diisi agen.
test('REQ-048 rantai lokal: isi Full Name dari profil, password diserahkan ke pengguna lewat kartu, lanjut, selesai', { skip: !hasExtension && 'repo ekstensi tidak ada' }, async () => {
  const { runAgentFallback } = await import(path.join(EXT, 'src/background/agentDriver.ts'))  // muat pengemudi ekstensi (impor dinamis agar tes bisa dilewati)
  const { runAgentTool } = await import(path.join(EXT, 'src/content/agentTools.ts'))  // muat eksekutor tool halaman (membaca dan mengisi DOM)
  const { loadFlatShadowFixture } = await import(path.join(EXT, 'tests/helpers/flatShadow.ts'))  // muat pemuat fixture DOM
  const doc = loadFlatShadowFixture(new URL(`file://${path.join(EXT, 'tests/fixtures/dealls-uat045/dealls-onboarding-signup.flat.html')}`)).doc  // DOM nyata halaman daftar Dealls (HTML datar hasil rekaman)

  const t = makeExtensionTestDb({  // DB palsu: persetujuan disetujui, profil Hans, belum ada run agen
    approval_requests: [{ id: APPROVAL, user_id: USER, status: 'approved' }],  // persetujuan milik pengguna uji
    profiles: [{ id: USER, full_name: 'Hans Gunawan', location: 'Yogyakarta' }],  // profil: nama dan lokasi
    extension_agent_runs: [],  // tabel run agen kosong
  })
  const clock = { t: Date.now() } // waktu nyata: token dari tokenApp juga memakai Date.now()
  const prompts: ModelRequest[] = []  // rekaman semua prompt yang dikirim ke model
  const lastUser = (req: ModelRequest) => req.messages.map((m) => m.content).join('\n')  // gabungan teks pesan, untuk dibaca model tiruan
  // Model tiruan: urutan keputusan tetap, tetapi ref diambil dari snapshot halaman yang ada di prompt.
  const plan: Array<(req: ModelRequest) => unknown> = [  // rencana tujuh langkah model
    () => ({ tool: 'profile_fact', args: { key: 'full_name' } }),  // 1: ambil fakta nama dari profil
    () => ({ tool: 'snapshot', args: {} }),  // 2: ambil snapshot halaman
    (req) => {
      const ref = /textbox \[(e\d+)\] «Full Name»/.exec(lastUser(req))?.[1]  // 3: cari ref kolom Full Name di snapshot
      return { tool: 'set', args: { ref, value: 'Hans Gunawan' } }  // isi nilai dari profil
    },
    () => ({ tool: 'snapshot', args: {} }),  // 4: snapshot lagi (verifikasi)
    () => ({ tool: 'ask_user', args: { kind: 'takeover', message: 'Isi Password dan Confirm Password di tab Dealls, lalu tekan Lanjutkan.' } }),  // 5: minta pengguna isi password sendiri (takeover)
    () => ({ tool: 'snapshot', args: {} }),  // 6: snapshot setelah pengguna lanjut
    () => ({ tool: 'done', args: { outcome: 'success', summary: 'Full Name terisi; password diisi pengguna.' } }),  // 7: selesai dengan hasil sukses
  ]
  const model = async (req: ModelRequest) => {  // fungsi model: kembalikan keputusan berikutnya sebagai JSON
    prompts.push(req)  // simpan prompt
    const next = plan.shift()!(req)  // ambil langkah berikutnya dari rencana
    return { text: JSON.stringify(next), usage: { inputTokens: Math.ceil(lastUser(req).length / 4), outputTokens: 30 } }  // bentuk jawaban LLM: teks JSON plus pemakaian token
  }

  const app = Fastify()  // server Fastify uji
  app.register(extensionAgentRoutes, { prefix: '/api/extension/agent', db: t.db, env: ENV, now: () => clock.t, model })  // daftarkan rute agen ekstensi dengan DB palsu, env, jam, dan model tiruan
  app.register(async (scope) => {  // bungkus rute pengguna dengan hook auth palsu
    scope.addHook('preHandler', async (req: any) => {  // hook: setel pengguna login
      req.user = { id: USER }
    })
    await scope.register(agentRunUserRoutes, { prefix: '/api/agent-runs', db: t.db, now: () => clock.t })  // rute balasan pengguna (tombol Lanjutkan)
  })
  const token = await issueToken(buildApp({ db: t.db, primaryUserId: USER }))  // token ekstensi sah untuk pengguna uji
  const auth = { authorization: `Bearer ${token}` }  // header Authorization
  const post = async (url: string, payload: unknown) => {  // pembantu POST ke rute backend; galat HTTP diubah jadi Error dengan kode
    const res = await app.inject({ method: 'POST', url, headers: auth, payload: payload as any })  // panggil rute tanpa jaringan
    if (res.statusCode >= 400) throw Object.assign(new Error(res.body), { code: res.json().code })  // status 400 atau lebih: lempar
    return res.json()
  }

  let runId = ''  // id run yang dibuat saat start
  const out = await runAgentFallback(  // jalankan pengemudi ekstensi sungguhan
    {
      client: {  // klien: tiga panggilan ke rute backend
        agentStart: async (p: unknown) => {  // start: simpan runId
          const r = await post('/api/extension/agent/start', p)
          runId = r.runId
          return r
        },
        agentStep: (p: unknown) => post('/api/extension/agent/step', p),  // step dan stop
        agentStop: (p: unknown) => post('/api/extension/agent/stop', p),
      },
      executor: {  // eksekutor: panggilan ke tab dipetakan ke tool di DOM nyata
        sendToTab: async (_tabId: number, m: any) => runAgentTool(doc, { tool: m.tool, args: m.args, nonce: m.nonce, policy: m.policy }),  // kirim perintah tool ke DOM fixture
        ensureContentScript: async () => undefined,  // tidak perlu memasang content script
        getTab: async (id: number) => ({ id, url: 'https://dealls.com/onboarding' }),  // tab palsu di halaman onboarding
        updateTab: async () => undefined,  // operasi tab lain tidak berbuat apa-apa
        createTab: async (url: string) => ({ id: 2, url }),
        removeTab: async () => undefined,
        goBack: async () => undefined,
        waitTabComplete: async () => true,
      },
      // Pengguna menekan Lanjutkan di kartu /approvals saat ekstensi menunggu.
      sleep: async (ms: number) => {  // sleep palsu: majukan jam dan panggil rute balasan
        clock.t += ms  // majukan waktu
        await app.inject({ method: 'POST', url: `/api/agent-runs/${runId}/reply`, payload: {} })  // simulasi klik Lanjutkan
      },
      now: () => clock.t,  // jam yang sama
      highlightSecrets: async () => undefined,  // penyorotan kolom rahasia: tidak berbuat apa-apa
    },
    { approvalId: APPROVAL, jobUrl: JOB_URL, tabId: 1, pollMs: 5_000 },  // parameter: persetujuan, URL lowongan, tab 1, polling 5 detik
  )

  assert.equal(out.outcome, 'success', JSON.stringify(out))  // hasil agen: sukses
  const row = t.tables.extension_agent_runs[0]  // baris run di DB palsu
  assert.equal(row.status, 'finished')  // status selesai
  assert.equal(row.model_calls, 7)  // tujuh panggilan model sesuai rencana
  assert.ok(row.input_tokens > 0 && row.input_tokens + row.output_tokens < 200_000)  // token tercatat dan di bawah anggaran
  assert.equal(row.state.loop.waitedMs, 5_000, 'waktu menunggu kartu tidak dihitung ke anggaran')  // waktu menunggu kartu tidak dihitung ke anggaran

  const setEntry = row.state.loop.history.find((h: any) => h.tool === 'set')  // langkah set di riwayat
  assert.match(String(setEntry?.args?.ref), /^e\d+$/, 'ref diambil dari snapshot')  // ref diambil dari snapshot (bentuk e123)
  assert.match(setEntry.result, /"ok":true/, 'Full Name benar-benar terisi di DOM asli')  // pengisian berhasil di DOM asli
  const read = await runAgentTool(doc, { tool: 'read', args: { ref: setEntry.args.ref } })  // baca kembali nilai kolom
  assert.match(JSON.stringify(read), /Hans Gunawan/)  // nilainya nama dari profil
  for (const el of Array.from(doc.querySelectorAll('input[type="password"]') as ArrayLike<any>)) assert.equal(el.value ?? '', '', 'password tidak pernah diisi')  // semua kolom password tetap kosong: agen tidak pernah mengisinya

  const seenPrompt = prompts.map(lastUser).join('\n')  // semua prompt digabung
  assert.match(seenPrompt, /<<<page-content [0-9a-f]{12}>>>/, 'teks halaman dibungkus penanda ber-nonce')  // teks halaman dibungkus penanda ber-nonce (anti prompt injection)
  assert.match(seenPrompt, /"value":"Hans Gunawan"/, 'fakta profil dari DB, bukan karangan model')  // fakta profil berasal dari DB, bukan karangan model
  assert.doesNotMatch(JSON.stringify(row.state), /rahasia|secret123/)  // state tersimpan tidak memuat rahasia
  const last = prompts.at(-1)!.messages.map((m) => m.content).join('\n')  // prompt terakhir
  assert.equal((last.match(/<<<page-content/g) ?? []).length, 1, 'hanya snapshot terbaru utuh di konteks')  // hanya snapshot terbaru utuh di konteks (hemat token)
})

// Kasus: stop dengan alasan dari daftar tetap menutup run (handoff); alasan lain (misal tag script) ditolak.
test('REQ-048 stop: alasan dari daftar tetap menutup jalan; alasan lain ditolak', async () => {
  const t = makeExtensionTestDb({ approval_requests: [{ id: APPROVAL, user_id: USER, status: 'approved' }], extension_agent_runs: [] })  // DB palsu dengan persetujuan dan tanpa run
  const app = Fastify()  // server uji
  app.register(extensionAgentRoutes, { prefix: '/api/extension/agent', db: t.db, env: ENV, model: async () => '{}' })  // model tidak dipakai di tes ini
  const token = await issueToken(buildApp({ db: t.db, primaryUserId: USER }))  // token ekstensi
  const headers = { authorization: `Bearer ${token}` }  // header auth
  const { runId } = (await app.inject({ method: 'POST', url: '/api/extension/agent/start', headers, payload: { approvalId: APPROVAL, jobUrl: JOB_URL } })).json()  // mulai run lewat rute start
  const bad = await app.inject({ method: 'POST', url: '/api/extension/agent/stop', headers, payload: { runId, reason: '<script>' } })  // stop dengan alasan jahat
  assert.equal(bad.json().code, 'invalid_reason')  // ditolak: invalid_reason
  const ok = await app.inject({ method: 'POST', url: '/api/extension/agent/stop', headers, payload: { runId, reason: 'queue_time_limit' } })  // stop dengan alasan sah
  assert.equal(ok.statusCode, 200)  // 200 OK
  const row = t.tables.extension_agent_runs[0]  // baris run
  assert.deepEqual([row.status, row.outcome, row.reason], ['finished', 'handoff', 'queue_time_limit'])  // status selesai, hasil handoff, alasan tercatat
})

// Kasus: profile_fact: email dari akun auth, pendidikan terbaru dari tabel education, fakta pribadi hanya dari jawaban tersimpan (tidak dikarang).
test('REQ-048 profile_fact: email dari akun, pendidikan terbaru dari tabel education, fakta pribadi hanya dari jawaban tersimpan', async () => {
  const t = makeExtensionTestDb(  // DB palsu dengan profil, dua pendidikan, satu jawaban tersimpan
    {
      profiles: [{ id: USER, full_name: 'Hans Gunawan' }],
      education: [
        { user_id: USER, institution: 'SMA 1', degree: 'SMA', field_of_study: null, end_year: 2020, is_current: false },  // pendidikan lama
        { user_id: USER, institution: 'Universitas Kristen Duta Wacana', degree: 'S1', field_of_study: 'Sistem Informasi', end_year: 2026, is_current: true },  // pendidikan sekarang (terbaru)
      ],
      user_form_answers: [{ user_id: USER, question_key: 'expected salary', answer: '8 juta' }],  // jawaban tersimpan untuk gaji
    },
    { authUsers: { [USER]: { email: 'hans@example.test' } } } as any,  // email akun auth
  )
  const fact = createProfileFact(t.db, USER)  // pembaca fakta untuk pengguna ini
  assert.equal(await fact('email'), 'hans@example.test')  // email dari akun
  assert.equal(await fact('university'), 'Universitas Kristen Duta Wacana')  // universitas dari pendidikan terbaru
  assert.equal(await fact('major'), 'Sistem Informasi')  // jurusan
  assert.equal(await fact('education_level'), 'S1')  // jenjang
  assert.equal(await fact('expected_salary'), '8 juta')  // gaji dari jawaban tersimpan
  assert.equal(await fact('citizenship'), null, 'tidak tersimpan: tidak dikarang')  // kewarganegaraan tidak tersimpan: null, tidak dikarang
})
