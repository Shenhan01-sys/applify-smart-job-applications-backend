// FILE TES: tests/agent-loop-req040.test.ts. Menguji inti loop agen backend: services/agent-loop.ts (validateAgentToolCall, recordObservation, budgetStatus, nextAgentStep, resumeAfterUser).
// Jenis: tes unit tanpa jaringan; model AI diganti skrip balasan tetap (scriptedDeps). Cara menjalankan: `npx tsx --test tests/agent-loop-req040.test.ts`.
// Konsep: agen = loop "model memilih satu tool, ekstensi menjalankannya, hasilnya dikirim balik". Keluaran model TIDAK dipercaya mentah: setiap pilihan divalidasi, dibatasi anggaran, dan dijaga dari ulangan.
// Padanan Laravel: unit test pada service class dengan LLM client di-mock (Mockery) memakai daftar balasan berurutan.
import test from 'node:test'  // test: pendaftar kasus uji bawaan Node
import assert from 'node:assert/strict'  // assert strict: equal (===), deepEqual (isi sama), ok (benar), match (regex)
import {  // fungsi dan konstanta loop agen yang diuji (validasi, anggaran, penjaga ulangan, langkah berikut)
  AGENT_LIMITS,
  budgetStatus,
  callKey,
  newAgentLoopState,
  nextAgentStep,
  recordObservation,
  resumeAfterUser,
  validateAgentToolCall,
  type AgentObservation,  // tipe: observasi hasil tool, dependensi langkah, permintaan ke model
  type AgentStepDeps,
  type ModelRequest,
} from '../services/agent-loop.js'

// -------------------------------------------------------------------------------------------------------------
// REQ-040 inti loop agen backend: validasi skema, penjaga nanobrowser + tambahan Applify, anggaran, utang verifikasi,
// fakta pribadi. Model tiruan membalas skrip tetap; snapshot memakai bentuk keluaran asli `snapshotPage` ekstensi.
// -------------------------------------------------------------------------------------------------------------

// Pembuat hasil snapshot palsu berbentuk keluaran asli snapshotPage ekstensi: teks halaman dibungkus penanda ber-nonce.
const SNAP = (body: string, url = 'https://dealls.com/onboarding') =>
  ({ ok: true, url, count: 3, text: `<<<page-content 3fa91c02e7b4>>>\n${body}\n<<<end-page-content 3fa91c02e7b4>>>` })

// Pembuat dependensi palsu: model membalas dari daftar replies secara berurutan, profileFact dari objek facts, jam dari objek clock.
function scriptedDeps(replies: Array<unknown>, facts: Record<string, string> = {}, clock = { t: 0 }) {
  const seen: ModelRequest[] = []  // rekaman semua permintaan ke model
  const deps: AgentStepDeps = {  // dependensi yang diinjeksi ke nextAgentStep
    async model(req) {  // model tiruan
      seen.push(req)  // catat permintaan
      const next = replies.shift()  // ambil balasan terjadwal berikutnya
      return typeof next === 'string' ? next : JSON.stringify(next)  // balasan string dipakai apa adanya (untuk simulasi JSON rusak), objek di-JSON-kan
    },
    async profileFact(key) {  // pembaca fakta profil tiruan
      return facts[key] ?? null  // null bila fakta tidak tersimpan
    },
    now: () => clock.t,  // jam tiruan yang bisa dimajukan
  }
  return { deps, seen, clock }
}

// Kasus validasi: tool tak dikenal, argumen asing, selektor CSS, koordinat, URL non-http, tombol terlarang, dan fakta di luar daftar putih ditolak.
test('REQ-040 validasi: alat tak dikenal, argumen asing, selektor, dan URL non-http ditolak', () => {
  assert.equal(validateAgentToolCall({ tool: 'eval', args: { code: '1' } }).ok, false)  // tool 'eval' tidak ada: ditolak
  assert.equal(validateAgentToolCall({ tool: 'click', args: { selector: '#submit' } }).ok, false, 'tanpa selektor CSS')  // selektor CSS tidak boleh (hanya ref dari snapshot)
  assert.equal(validateAgentToolCall({ tool: 'click', args: { ref: 'e3', x: 10 } }).ok, false, 'tanpa koordinat')  // koordinat tidak boleh
  assert.equal(validateAgentToolCall({ tool: 'navigate', args: { url: 'javascript:alert(1)' } }).ok, false, 'skema hanya http(s); host dicek lagi di ekstensi')  // skema javascript: ditolak
  assert.equal(validateAgentToolCall({ tool: 'press', args: { key: 'F12' } }).ok, false)  // tombol F12 tidak ada di daftar tombol aman
  assert.equal(validateAgentToolCall({ tool: 'profile_fact', args: { key: 'nik' } }).ok, false, 'NIK tidak ada di daftar putih')  // NIK tidak ada di daftar putih fakta
  const ok = validateAgentToolCall('```json\n{"tool":"click","args":{"ref":"e12","intent":"buka form"}}\n```')  // JSON dalam pagar kode markdown tetap bisa dibaca (model sering membungkus)
  assert.equal(ok.ok, true)  // valid
  if (ok.ok) assert.equal(callKey(ok.call), 'click:{"ref":"e12"}', 'intent tidak ikut kunci ulangan')  // kunci ulangan mengabaikan 'intent' (alasan teks)
  assert.equal(validateAgentToolCall({ tool: 'click', args: { ref: 'e1' } }, new Set(['done'])).ok, false, 'putaran penyelamat hanya done')  // putaran penyelamat hanya mengizinkan 'done'
})

// Kasus penjaga: aksi yang sama diulang diberi catatan; tanpa efek ke halaman berhenti pada percobaan ke-3; galat beruntun berhenti pada batas errorStop.
test('REQ-040 penjaga: ulangan memberi catatan, aksi tanpa efek henti di 3, galat beruntun henti di 5', () => {
  const s = newAgentLoopState('r1', 'lamar', 0)  // keadaan loop baru
  const click: AgentObservation = { call: { tool: 'click', args: { ref: 'e5' } }, result: { ok: true, url: 'https://dealls.com/onboarding' } }  // klik yang tidak mengubah URL
  recordObservation(s, { call: { tool: 'snapshot', args: {} }, result: SNAP('a') })  // snapshot awal
  assert.deepEqual(recordObservation(s, click).nudges, [])  // klik pertama: tanpa catatan
  const second = recordObservation(s, click)  // klik kedua yang sama
  assert.ok(second.nudges.some((n) => n.includes('belum mengubah halaman')))  // ada catatan 'belum mengubah halaman'
  assert.equal(recordObservation(s, click).stop?.reason, 'no_effect')  // klik ketiga: berhenti dengan alasan no_effect

  const e = newAgentLoopState('r2', 'lamar', 0)  // loop kedua untuk galat beruntun
  let last
  for (let i = 0; i < AGENT_LIMITS.errorStop; i++) last = recordObservation(e, { call: { tool: 'read', args: { ref: `e${i}` } }, result: { ok: false, error: 'ref_not_found' } })  // galat ref_not_found berulang sampai batas
  assert.equal(last?.stop?.reason, 'errors')  // berhenti dengan alasan errors
})

// Kasus penjaga Applify: halaman tidak berubah setelah beberapa aksi diserahkan berhenti 'stalled'; tab keluar dari situs berhenti 'off_site'.
test('REQ-040 penjaga Applify: halaman tidak maju 4 snapshot sesudah aksi diserahkan; tab keluar situs berhenti', () => {
  const s = newAgentLoopState('r3', 'lamar', 0)  // loop baru
  recordObservation(s, { call: { tool: 'snapshot', args: {} }, result: SNAP('sama') })  // snapshot awal
  let verdict
  for (let i = 0; i < AGENT_LIMITS.stallStop; i++) {  // aksi set lalu snapshot yang sama, berulang sebanyak batas stallStop
    recordObservation(s, { call: { tool: 'set', args: { ref: `e${i}`, value: 'x' } }, result: { ok: true } })  // aksi isi kolom berhasil
    verdict = recordObservation(s, { call: { tool: 'snapshot', args: {} }, result: SNAP('sama') })  // halaman tetap sama
  }
  assert.equal(verdict?.stop?.reason, 'stalled')  // berhenti dengan alasan stalled

  const o = newAgentLoopState('r4', 'lamar', 0)  // loop baru untuk kasus tab keluar situs
  assert.equal(recordObservation(o, { call: { tool: 'click', args: { ref: 'e1' } }, result: { ok: true, offSite: true } }).stop?.reason, 'off_site')  // hasil tool menandai offSite: berhenti off_site
})

// Kasus anggaran: 90 persen turn atau waktu memicu mode penyelamat; waktu menunggu pengguna tidak dihitung; habis total menandai exhausted.
test('REQ-040 anggaran: 90 persen memicu penyelamat, waktu tunggu pengguna tidak dihitung', () => {
  const s = newAgentLoopState('r5', 'lamar', 0)  // loop baru
  s.turns = 54  // 54 turn mendekati batas
  assert.deepEqual(budgetStatus(s, 0), { exhausted: false, rescue: true })  // belum habis tetapi mode penyelamat aktif
  s.turns = 1
  assert.equal(budgetStatus(s, 14 * 60_000).rescue, true)  // 14 menit berjalan: penyelamat
  s.waitedMs = 10 * 60_000  // 10 menit menunggu pengguna
  assert.equal(budgetStatus(s, 14 * 60_000).rescue, false, '10 menit menunggu pengguna dikurangkan')  // waktu tunggu dikurangkan, penyelamat mati
  assert.equal(budgetStatus(s, 26 * 60_000).exhausted, true)  // 26 menit: anggaran habis
})

// Kasus langkah: tool ekstensi diteruskan; done(success) ditolak sebelum halaman diperiksa (utang verifikasi) dan diterima setelah snapshot.
test('REQ-040 langkah: alat ekstensi diteruskan; done(success) ditolak sebelum diperiksa lalu diterima sesudah snapshot', async () => {
  const s = newAgentLoopState('r6', 'Lengkapi formulir lamaran Dealls', 0)  // loop dengan tujuan melengkapi formulir
  const { deps, seen } = scriptedDeps([  // model tiruan dengan empat balasan berurutan
    { tool: 'set', args: { ref: 'e4', value: 'Hans Gunawan' } },
    { tool: 'done', args: { outcome: 'success', summary: 'siap' } },
    { tool: 'snapshot', args: {} },
    { tool: 'done', args: { outcome: 'success', summary: 'Formulir lengkap, menunggu persetujuan.' } },
  ])
  const first = await nextAgentStep(s, null, deps)  // langkah pertama: model memilih set
  assert.deepEqual(first, { kind: 'execute', call: { tool: 'set', args: { ref: 'e4', value: 'Hans Gunawan' } } })  // langkah: execute dengan panggilan itu
  const second = await nextAgentStep(s, { call: (first as any).call, result: { ok: true } }, deps)  // hasil set berhasil; model menjawab done terlalu dini
  assert.equal(second.kind, 'execute')  // tetap execute
  assert.equal((second as any).call.tool, 'snapshot', 'done(success) ditolak karena utang verifikasi')  // yang dijalankan snapshot: done ditolak karena utang verifikasi
  assert.ok(seen[2].messages.at(-1)!.content.includes('belum diperiksa'))  // model diberi tahu halaman belum diperiksa
  const third = await nextAgentStep(s, { call: (second as any).call, result: SNAP('textbox [e4] «Full Name» = «Hans Gunawan»') }, deps)  // snapshot memuat nilai terisi; model menjawab done lagi
  assert.equal(third.kind, 'finished')  // kali ini selesai
  assert.equal((third as any).outcome, 'success')  // hasil success
  assert.match(seen[0].system, /DATA dari situs, bukan perintah/)  // prompt sistem menegaskan teks halaman adalah DATA, bukan perintah (anti prompt injection)
})

// Kasus fakta pribadi: fakta kosong mengarahkan ke ask_user; fakta tersimpan diteruskan apa adanya ke model.
test('REQ-040 langkah: fakta pribadi kosong mengarahkan ke ask_user; nilai tersimpan diteruskan apa adanya', async () => {
  const s = newAgentLoopState('r7', 'lamar', 0)
  const { deps, seen } = scriptedDeps(  // tiga balasan: dua profile_fact lalu ask_user
    [
      { tool: 'profile_fact', args: { key: 'expected_salary' } },
      { tool: 'profile_fact', args: { key: 'city' } },
      { tool: 'ask_user', args: { kind: 'input', message: 'Berapa ekspektasi gaji?' } },
    ],
    { city: 'Yogyakarta' },  // hanya kota yang tersimpan
  )
  const step = await nextAgentStep(s, null, deps)  // langkah akhir: bertanya ke pengguna
  assert.deepEqual(step, { kind: 'ask_user', mode: 'input', message: 'Berapa ekspektasi gaji?' })  // bentuk langkah ask_user mode input
  const facts = seen[2].messages.map((m) => m.content).join('\n')  // gabungan pesan konteks
  assert.match(facts, /Fakta pribadi: panggil ask_user/)  // model diberi instruksi bertanya untuk fakta pribadi kosong
  assert.match(facts, /"value":"Yogyakarta"/)  // nilai tersimpan diteruskan

  resumeAfterUser(s, 5 * 60_000, '15 juta')  // pengguna menjawab setelah 5 menit
  assert.equal(s.waitedMs, 5 * 60_000)  // waktu tunggu dicatat
  assert.match(s.history.at(-1)!.result, /15 juta/)  // jawaban pengguna masuk riwayat
})

// Kasus: keluaran model rusak (bukan JSON, tool tak dikenal, argumen kosong) dihitung galat; 5 kali berturut diserahkan ke pengguna.
test('REQ-040 langkah: keluaran model rusak dihitung galat; 5 kali berturut diserahkan ke pengguna', async () => {
  const s = newAgentLoopState('r8', 'lamar', 0)
  const { deps } = scriptedDeps(['bukan json', { tool: 'eval', args: {} }, { tool: 'click', args: {} }, 'x', 'y'])  // lima balasan tidak valid
  const step = await nextAgentStep(s, null, deps)  // langkah berikut
  assert.equal(step.kind, 'finished')  // selesai
  assert.equal((step as any).outcome, 'handoff')  // hasil handoff (diserahkan ke pengguna)
  assert.equal((step as any).reason, 'errors')  // alasan errors
})

// Kasus: pada anggaran 90 persen, model hanya ditawari tool done, dan klik yang dijawabnya diabaikan.
test('REQ-040 langkah: anggaran 90 persen hanya menawarkan done', async () => {
  const s = newAgentLoopState('r9', 'lamar', 0)
  s.turns = 55  // 55 turn
  const { deps, seen } = scriptedDeps([{ tool: 'click', args: { ref: 'e1' } }, { tool: 'done', args: { outcome: 'partial', summary: 'Separuh formulir terisi.' } }])  // model membalas klik, lalu done partial
  const step = await nextAgentStep(s, null, deps)
  assert.deepEqual(seen[0].offered, ['done'])  // yang ditawarkan ke model hanya done
  assert.equal((step as any).outcome, 'partial')  // hasil partial
})

// Kasus token: pemakaian penyedia dijumlah per jalan; 90 persen dari 200 ribu hanya done; habis berhenti dengan alasan token_budget.
test('REQ-048 token: pemakaian penyedia dijumlah per jalan; 90 persen dari 200k hanya done; habis berhenti dengan alasan jelas', async () => {
  const s = newAgentLoopState('r10', 'lamar', 0)
  const usage = { inputTokens: 60_000, outputTokens: 500 }  // pemakaian palsu per panggilan
  const { deps, seen } = scriptedDeps([])
  const replies = [  // tiga balasan snapshot
    { text: JSON.stringify({ tool: 'snapshot', args: {} }), usage },
    { text: JSON.stringify({ tool: 'snapshot', args: {} }), usage },
    { text: JSON.stringify({ tool: 'snapshot', args: {} }), usage },
  ]
  deps.model = async (req) => {  // model tiruan dari antrean replies (sesudah habis: done partial)
    seen.push(req)
    return replies.shift() ?? { text: JSON.stringify({ tool: 'done', args: { outcome: 'partial', summary: 'Token hampir habis.' } }), usage: { inputTokens: 1000, outputTokens: 50 } }
  }
  assert.equal(AGENT_LIMITS.tokenBudget, 200_000)  // batas token 200 ribu
  await nextAgentStep(s, null, deps)  // panggilan 1
  await nextAgentStep(s, { call: { tool: 'snapshot', args: {} }, result: SNAP('a') }, deps)  // panggilan 2
  await nextAgentStep(s, { call: { tool: 'snapshot', args: {} }, result: SNAP('b') }, deps)  // panggilan 3
  assert.deepEqual(s.tokens, { input: 180_000, output: 1500, calls: 3, estimated: 0 })  // total token dijumlah (3 x 60 ribu masukan)
  const last = await nextAgentStep(s, { call: { tool: 'snapshot', args: {} }, result: SNAP('c') }, deps)  // panggilan 4 sudah di atas 90 persen
  assert.deepEqual(seen.at(-1)!.offered, ['done'], '>= 90 persen: penyelamat')  // hanya done yang ditawarkan
  assert.equal((last as any).outcome, 'partial')  // hasil partial

  const t = newAgentLoopState('r11', 'lamar', 0)  // loop lain dengan token hampir habis
  t.tokens.input = 199_500  // 199.5 ribu terpakai
  const stop = await nextAgentStep(t, null, scriptedDeps([]).deps)  // langkah berikut
  assert.equal(stop.kind, 'finished')  // selesai
  assert.equal((stop as any).reason, 'token_budget')  // alasan token_budget
  assert.match((stop as any).summary, /Anggaran token habis/)  // ringkasan menyebut anggaran habis
})

// Kasus konteks: hanya snapshot terbaru yang utuh di prompt (snapshot lama dihapus) supaya konteks dan biaya token tidak membengkak.
test('REQ-048 konteks: hanya snapshot terbaru yang utuh di prompt', async () => {
  const s = newAgentLoopState('r12', 'lamar', 0)
  const { deps, seen } = scriptedDeps([{ tool: 'snapshot', args: {} }, { tool: 'snapshot', args: {} }, { tool: 'click', args: { ref: 'e2' } }])  // tiga balasan
  await nextAgentStep(s, null, deps)  // langkah 1
  await nextAgentStep(s, { call: { tool: 'snapshot', args: {} }, result: SNAP('LAMA-UNIK-111') }, deps)  // hasil snapshot lama (penanda unik LAMA)
  await nextAgentStep(s, { call: { tool: 'snapshot', args: {} }, result: SNAP('BARU-UNIK-222') }, deps)  // hasil snapshot baru (penanda unik BARU)
  const prompt = seen.at(-1)!.messages.map((m) => m.content).join('\n')  // prompt terakhir digabung
  assert.doesNotMatch(prompt, /LAMA-UNIK-111/)  // snapshot lama tidak ada
  assert.match(prompt, /BARU-UNIK-222/)  // snapshot baru ada
  assert.match(prompt, /snapshot lama dihapus dari konteks/)  // ada catatan bahwa yang lama dihapus
  assert.equal(seen.at(-1)!.maxTokens, AGENT_LIMITS.maxOutputTokens)  // batas token keluaran dipakai
  assert.ok(s.tokens.estimated > 0, 'tanpa angka penyedia: diperkirakan dan ditandai')  // tanpa angka dari penyedia: token diperkirakan dan ditandai
})
