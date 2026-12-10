/**
 * services/agent-run.service.ts: lapisan penyimpanan dan orkestrasi "jalan agen" (agent run) di database.
 *
 * PERAN FILE
 * Loop agen (services/agent-loop.ts) hanyalah logika murni. File ini menyambungkannya ke dunia nyata: membuat baris jalan baru di tabel `extension_agent_runs`,
 * memuat keadaan tiap langkah, mengeksekusi `nextAgentStep`, menyimpan keadaan baru, menerima balasan pengguna, menutup jalan, dan menyediakan pencari fakta profil
 * (`createProfileFact`) yang dipakai agen untuk mengisi formulir tanpa mengarang.
 *
 * POSISI DI ALUR APPLIFY
 * - Dipanggil oleh api/routes/extension-agent.ts: POST /api/extension/agent/start -> `startAgentRun`; POST /step -> `agentRunStep` (+ `createProfileFact`);
 *   POST /stop -> `stopAgentRun`; dan POST /api/agent-runs/:id/reply (JWT pengguna dari kartu /approvals) -> `replyToAgentRun`.
 * - File ini memanggil: services/agent-loop.ts (mesin keadaan), services/agent-model.ts (hanya konstanta `AGENT_MODEL`), services/form-autofill.service.ts (`positiveSettingNumber`),
 *   services/notice-period.ts (`noticePeriodDays`). Database diakses lewat klien Supabase yang diteruskan pemanggil (`db`).
 * - Tabel: `extension_agent_runs` (migrasi 2026-12-03, kata komentar lama), `approval_requests`, `user_automation_settings`, `user_form_answers`, `education`, `profiles`.
 *
 * ANALOGI LARAVEL
 * Mirip class Service/Repository yang membungkus model Eloquent `AgentRun`: `startAgentRun` = `AgentRun::create()`, `loadRun` = `AgentRun::where(...)->firstOrFail()`, `rowPatch` = array untuk `->update()`.
 * Kondisi `.eq('user_id', userId)` di setiap query = global scope "hanya milik pengguna ini" (cegah pengguna lain membuka jalan orang).
 *
 * DAFTAR ISI
 * - AGENT_RUNS_TABLE, MAX_RESULT_TEXT, MAX_RESULT_JSON: konstanta.
 * - AgentRunError: galat dengan statusCode dan code.
 * - StoredRunState, AgentRunRow, AgentRunStepResponse, Db: tipe data.
 * - sanitizeObservationResult, tokensOf, rowPatch: pembantu.
 * - startAgentRun, loadRun, agentRunStep, replyToAgentRun, stopAgentRun: alur utama.
 * - EXTENSION_STOP_REASONS, STOP_SUMMARY: alasan penutupan dari ekstensi.
 * - PROFILE_COLUMNS, PERSONAL_ANSWER_PATTERNS, settingsPersonalFact, createProfileFact: pencarian fakta profil.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa backend memakai panggilan `pending` miliknya sendiri, bukan panggilan kiriman klien? Agar klien tidak bisa menyamarkan hasil sebuah aksi sebagai aksi lain.
 * 2. Bagaimana mencegah pengguna membuka jalan agen milik orang lain? Semua query menyertakan `user_id = pengguna login`; hasil kosong dijawab 404.
 * 3. Apa yang terjadi bila ekstensi mengirim hasil alat yang sangat besar? `sanitizeObservationResult` memotong teks halaman (30.000 karakter) dan JSON ringkas (4.000 karakter).
 * 4. Bisakah satu persetujuan punya dua jalan agen aktif? Tidak; `startAgentRun` mengembalikan jalan aktif yang sudah ada.
 */
// Impor dari services/agent-loop.ts: konstanta batas (`AGENT_LIMITS`), himpunan alat ekstensi (`EXTENSION_TOOLS`), kunci fakta (`PERSONAL_FACT_KEYS`, `PROFILE_FACT_KEYS`),
// fungsi mesin keadaan (`newAgentLoopState`, `nextAgentStep`, `resumeAfterUser`, `tokensUsed`), dan tipe (`type ...` = hanya tipe, hilang saat kompilasi).
import {
  AGENT_LIMITS,
  EXTENSION_TOOLS,
  PERSONAL_FACT_KEYS,
  PROFILE_FACT_KEYS,
  newAgentLoopState,
  nextAgentStep,
  resumeAfterUser,
  tokensUsed,
  type AgentLoopState,
  type AgentObservation,
  type AgentStep,
  type AgentStepDeps,
  type AgentToolCall,
} from './agent-loop.js'
// `randomUUID` dari modul bawaan Node `crypto`: membuat UUID acak untuk id baris jalan baru (mirip `Str::uuid()`).
import { randomUUID } from 'node:crypto'
// Nama model yang dicatat di kolom `model` baris jalan.
import { AGENT_MODEL } from './agent-model.js'
// Dari form-autofill.service.ts: mengubah nilai pengaturan menjadi angka positif atau null (dipakai untuk gaji yang diharapkan).
import { positiveSettingNumber } from './form-autofill.service.js'
// Dari notice-period.ts: mengubah isian masa pemberitahuan (teks bebas) menjadi jumlah hari atau null.
import { noticePeriodDays } from './notice-period.js'

// STATUS REQ-048: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/agent-run-req048.test.ts) | E2E BELUM
/**
 * Jalan agen ekstensi REQ-040/REQ-048 yang disimpan di tabel `extension_agent_runs` (migrasi
 * `2026-12-03_extension_agent_runs.sql`, diterapkan ke production 2026-12-03).
 *
 * 1. `startAgentRun`: hanya untuk persetujuan milik pengguna yang sudah disetujui; satu jalan aktif per persetujuan.
 * 2. `agentRunStep`: ekstensi mengirim hasil alat; backend memakai panggilan yang TERAKHIR ia keluarkan (`pending`),
 *    bukan panggilan kiriman klien, supaya hasil palsu tidak bisa menyamar sebagai aksi lain. Hasil dipotong ukurannya.
 * 3. `replyToAgentRun`: balasan pengguna dari kartu /approvals (rute JWT pengguna). Penulisan selalu lewat service role.
 * 4. Token: masukan + keluaran semua panggilan model dijumlah dan disimpan per jalan; batas 200.000 (REQ-048).
 */

// Nama tabel Postgres tempat jalan agen disimpan. Kolom penting: id, user_id, approval_id, job_url, status ('running' | 'awaiting_user' | 'finished'), outcome, reason, summary,
// ask_kind/ask_message (pertanyaan ke pengguna), user_reply/user_replied_at, hitungan token, `state` (JSON keadaan loop).
export const AGENT_RUNS_TABLE = 'extension_agent_runs'
// Batas teks halaman (hasil snapshot) yang diterima dari ekstensi: 30.000 karakter.
const MAX_RESULT_TEXT = 30_000
// Batas bagian JSON (selain teks) dari hasil alat: 4.000 karakter; lebih dari itu dibuang dan hanya ditandai `truncated`.
const MAX_RESULT_JSON = 4_000

/**
 * AgentRunError: galat layanan ini. Membawa `statusCode` HTTP dan `code` mesin (contoh 404 `run_not_found`) yang dipetakan rute (`sendError` di api/routes/extension-agent.ts) menjadi jawaban JSON.
 */
export class AgentRunError extends Error {
  readonly statusCode: number
  readonly code: string
  constructor(statusCode: number, code: string, message: string) {
    super(message)
    this.statusCode = statusCode
    this.code = code
  }
}

/**
 * StoredRunState: isi kolom `state` (JSON): `loop` (keadaan loop agen), `pending` (panggilan alat yang terakhir dikeluarkan backend dan menunggu hasil dari ekstensi, atau null),
 * `askedAt` (kapan ask_user dimulai, untuk menghitung waktu tunggu pengguna).
 */
export interface StoredRunState {
  loop: AgentLoopState
  pending: AgentToolCall | null
  askedAt: number | null
}

// AgentRunRow: bentuk satu baris tabel `extension_agent_runs` sebagaimana dibaca dari database.
export interface AgentRunRow {
  id: string
  user_id: string
  approval_id: string | null
  job_url: string
  status: 'running' | 'awaiting_user' | 'finished'
  outcome: string | null
  reason: string | null
  summary: string | null
  ask_kind: 'takeover' | 'input' | null
  ask_message: string | null
  user_reply: string | null
  user_replied_at: string | null
  input_tokens: number
  output_tokens: number
  model_calls: number
  estimated_calls: number
  turns: number
  state: StoredRunState
}

// AgentRunStepResponse: jawaban langkah ke ekstensi = `AgentStep` (execute/ask_user/finished) ditambah `runId`, penanda `waiting` (menunggu pengguna menekan Lanjutkan), dan ringkasan token.
// `&` pada tipe = gabungan (intersection): punya semua properti kedua tipe.
export type AgentRunStepResponse = AgentStep & {
  runId: string
  waiting?: boolean
  tokens: { used: number; budget: number; input: number; output: number; calls: number }
}

// Tipe longgar klien database: cukup punya `.from(tabel)` (dan opsional `.auth`). Dibuat longgar agar tes bisa memakai klien tiruan.
type Db = { from(table: string): any; auth?: any }

// Type guard UUID: `v is string` memberi tahu TypeScript bahwa bila true maka `v` string. Regex: 8-4-4-4-12 karakter heksadesimal dipisah tanda hubung, `i` = tidak peduli huruf besar/kecil.
const isUuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)

/**
 * sanitizeObservationResult: membersihkan hasil alat yang dikirim ekstensi (tidak dipercaya) sebelum masuk ke loop.
 *
 * Parameter: `raw` (apa saja). Nilai kembali: objek `{ ok, ... }` yang aman.
 * Langkah: (1) paksa `raw` jadi objek biasa (bukan array/null); (2) pisahkan `text` dan `image` (gambar dibuang, tidak pernah disimpan) dari sisanya; (3) `ok` hanya benar bila persis `true`;
 * (4) bagian JSON sisanya disalin bila <= 4.000 karakter, jika tidak diganti `{ error (64 karakter), truncated: true }`; (5) `text` dipotong 30.000 karakter.
 * Efek samping: tidak ada. Kalau diubah: bila pemotongan dibuang, klien bisa mengirim hasil raksasa yang memenuhi database dan konteks model.
 */
/** Potong hasil alat kiriman klien: teks halaman paling banyak 30.000 karakter, sisanya JSON ringkas. */
export function sanitizeObservationResult(raw: unknown): AgentObservation['result'] {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>
  // Destructuring dengan rest: ambil `text`, ambil `image` dengan nama `_image` (sengaja tidak dipakai, hanya untuk membuangnya), dan kumpulkan properti sisanya ke `rest`.
  const { text, image: _image, ...rest } = r
  const out: AgentObservation['result'] = { ok: r.ok === true }
  const json = JSON.stringify(rest)
  if (json.length <= MAX_RESULT_JSON) Object.assign(out, rest, { ok: r.ok === true })
  else Object.assign(out, { ok: r.ok === true, error: typeof r.error === 'string' ? r.error.slice(0, 64) : undefined, truncated: true })
  if (typeof text === 'string') out.text = text.slice(0, MAX_RESULT_TEXT)
  return out
}

// tokensOf: ringkasan pemakaian token untuk jawaban ke ekstensi: total terpakai, anggaran (`AGENT_LIMITS.tokenBudget`), masukan, keluaran, jumlah panggilan.
function tokensOf(loop: AgentLoopState): AgentRunStepResponse['tokens'] {
  return { used: tokensUsed(loop), budget: AGENT_LIMITS.tokenBudget, input: loop.tokens.input, output: loop.tokens.output, calls: loop.tokens.calls }
}

/**
 * rowPatch: menyusun objek kolom yang akan di-UPDATE pada baris jalan sesuai langkah yang baru diputuskan.
 *
 * Selalu diperbarui: `state` lengkap, hitungan token (input, output, model_calls, estimated_calls), `turns`, `updated_at`.
 * Tambahan menurut jenis langkah: `ask_user` -> status 'awaiting_user' + pertanyaan (maks 2000 karakter) dan kosongkan balasan lama; `finished` -> status 'finished' + outcome, reason, summary, `finished_at`;
 * selain itu ('execute') -> status 'running' dan kosongkan pertanyaan.
 */
function rowPatch(state: StoredRunState, step: AgentStep, nowIso: string): Record<string, unknown> {
  const loop = state.loop
  const base = {
    state,
    input_tokens: loop.tokens.input,
    output_tokens: loop.tokens.output,
    model_calls: loop.tokens.calls,
    estimated_calls: loop.tokens.estimated,
    turns: loop.turns,
    updated_at: nowIso,
  }
  if (step.kind === 'ask_user') return { ...base, status: 'awaiting_user', ask_kind: step.mode, ask_message: step.message.slice(0, 2000), user_reply: null, user_replied_at: null }
  if (step.kind === 'finished')
    return { ...base, status: 'finished', outcome: step.outcome, reason: step.reason ?? null, summary: step.summary.slice(0, 2000), ask_kind: null, ask_message: null, finished_at: nowIso }
  return { ...base, status: 'running', ask_kind: null, ask_message: null }
}

/**
 * startAgentRun: membuat jalan agen baru untuk satu persetujuan yang sudah disetujui.
 *
 * Parameter: `db`, `userId`, `input` ({ approvalId, jobUrl, goal? }), `now`. Nilai kembali: `{ runId }`.
 *
 * Langkah kerja:
 * 1. Validasi `approvalId` (UUID) dan `jobUrl` (harus diawali http/https, dipotong 2000 karakter): salah = 400.
 * 2. Baca persetujuan milik pengguna. Padanan SQL: `SELECT id, user_id, status FROM approval_requests WHERE id = ? AND user_id = ?`. Tidak ada = 404; status bukan 'approved' = 409.
 * 3. Cari jalan yang belum 'finished' untuk persetujuan ini; bila ada, kembalikan id-nya (satu jalan aktif per persetujuan; panggilan ulang tidak membuat jalan kedua).
 * 4. Tentukan tujuan (`goal`): dari masukan (dipotong 1000 karakter) atau tujuan bawaan "lengkapi formulir ... jangan menekan tombol kirim akhir".
 * 5. Buat keadaan loop baru, id UUID baru, lalu INSERT baris dengan status 'running'.
 * Galat: kegagalan database = 500 `db_error`. Efek samping: membaca dan MENULIS tabel `extension_agent_runs`.
 * Kalau diubah: bila cek `status !== 'approved'` dibuang, agen bisa dijalankan untuk lamaran yang belum disetujui pengguna (melanggar human-in-the-loop).
 */
export async function startAgentRun(db: Db, userId: string, input: { approvalId: unknown; jobUrl: unknown; goal?: unknown }, now: Date): Promise<{ runId: string }> {
  if (!isUuid(input.approvalId)) throw new AgentRunError(400, 'invalid_approval', 'approvalId tidak sah.')
  const jobUrl = typeof input.jobUrl === 'string' ? input.jobUrl.slice(0, 2000) : ''
  if (!/^https?:\/\//i.test(jobUrl)) throw new AgentRunError(400, 'invalid_job_url', 'jobUrl harus http(s).')
  const { data: approval, error } = await db.from('approval_requests').select('id, user_id, status').eq('id', input.approvalId).eq('user_id', userId).maybeSingle()
  if (error) throw new AgentRunError(500, 'db_error', 'Gagal membaca persetujuan.')
  if (!approval) throw new AgentRunError(404, 'approval_not_found', 'Persetujuan tidak ditemukan.')
  if (approval.status !== 'approved') throw new AgentRunError(409, 'not_approved', 'Persetujuan belum disetujui.')

  // Padanan SQL: `SELECT id, status FROM extension_agent_runs WHERE user_id = ? AND approval_id = ?`.
  const { data: runs } = await db.from(AGENT_RUNS_TABLE).select('id, status').eq('user_id', userId).eq('approval_id', input.approvalId)
  const active = (Array.isArray(runs) ? runs : []).find((r: any) => r.status !== 'finished')
  if (active) return { runId: active.id }

  const goal =
    typeof input.goal === 'string' && input.goal.trim()
      ? input.goal.trim().slice(0, 1000)
      : 'Lengkapi formulir lamaran kerja di tab ini memakai profil pengguna sampai siap dikirim. Jangan menekan tombol kirim akhir.'
  const loop = newAgentLoopState('pending', goal, now.getTime())
  const state: StoredRunState = { loop, pending: null, askedAt: null }
  const id = randomUUID()
  const { error: insErr } = await db
    .from(AGENT_RUNS_TABLE)
    .insert({ id, user_id: userId, approval_id: input.approvalId, job_url: jobUrl, status: 'running', model: AGENT_MODEL, token_budget: AGENT_LIMITS.tokenBudget, state })
  if (insErr) throw new AgentRunError(500, 'db_error', 'Gagal membuat jalan agen.')
  return { runId: id }
}

// loadRun: memuat satu baris jalan milik pengguna. Padanan SQL: `SELECT * FROM extension_agent_runs WHERE id = ? AND user_id = ? LIMIT 1`. `maybeSingle()` = satu baris atau null.
// Galat: id tidak sah 400, database 500, tidak ketemu 404.
async function loadRun(db: Db, userId: string, runId: unknown): Promise<AgentRunRow> {
  if (!isUuid(runId)) throw new AgentRunError(400, 'invalid_run', 'runId tidak sah.')
  const { data, error } = await db.from(AGENT_RUNS_TABLE).select('*').eq('id', runId).eq('user_id', userId).maybeSingle()
  if (error) throw new AgentRunError(500, 'db_error', 'Gagal membaca jalan agen.')
  if (!data) throw new AgentRunError(404, 'run_not_found', 'Jalan agen tidak ditemukan.')
  return data as AgentRunRow
}

/**
 * agentRunStep: satu langkah loop untuk ekstensi (POST /step).
 *
 * Parameter: `db`, `userId`, `input` ({ runId, result? }), `deps` (model, profileFact, now; `Omit<AgentStepDeps, 'now'> & { now: () => number }` berarti sama dengan AgentStepDeps tetapi `now` diwajibkan fungsi).
 * Nilai kembali: `AgentRunStepResponse`.
 *
 * Langkah kerja:
 * 1. Muat baris jalan; pasang `runId` ke keadaan loop.
 * 2. Bila jalan sudah 'finished', jawab hasil akhir yang tersimpan (idempoten).
 * 3. Bila 'awaiting_user': kalau pengguna belum menjawab, jawab "menunggu" tanpa memanggil model; kalau sudah menjawab, hitung lama menunggu lalu `resumeAfterUser`.
 * 4. Bila ada `pending` (panggilan alat sebelumnya): bentuk `observation` dari `pending` + hasil kiriman klien yang sudah dibersihkan. Panggilan kiriman klien sendiri diabaikan.
 * 5. Jalankan `nextAgentStep`. Simpan `pending` baru (hanya bila langkahnya 'execute'), catat `askedAt` bila 'ask_user'.
 * 6. UPDATE baris (`rowPatch`). Bila langkah 'execute' memakai alat yang bukan alat ekstensi, lempar 500 `bad_tool` (pagar pengaman).
 *
 * Efek samping: panggil model AI (berbayar) lewat `nextAgentStep` dan MENULIS baris jalan. Kalau diubah: bila `pending` diganti panggilan dari klien, klien bisa memalsukan aksi apa yang "sudah dilakukan".
 */
export async function agentRunStep(
  db: Db,
  userId: string,
  input: { runId: unknown; result?: unknown },
  deps: Omit<AgentStepDeps, 'now'> & { now: () => number },
): Promise<AgentRunStepResponse> {
  const row = await loadRun(db, userId, input.runId)
  const state = row.state
  state.loop.runId = row.id
  // Pembantu `respond`: membungkus langkah menjadi jawaban lengkap (runId + token + opsi tambahan). `as AgentRunStepResponse` = pernyataan tipe (cast) karena spread menghasilkan tipe yang lebih longgar.
  const respond = (step: AgentStep, extra: { waiting?: boolean } = {}): AgentRunStepResponse =>
    ({ ...step, runId: row.id, tokens: tokensOf(state.loop), ...extra }) as AgentRunStepResponse

  if (row.status === 'finished') {
    return respond({ kind: 'finished', outcome: (row.outcome as any) ?? 'failed', summary: row.summary ?? '', ...(row.reason ? { reason: row.reason } : {}) })
  }
  let observation: AgentObservation | null = null
  if (row.status === 'awaiting_user') {
    if (!row.user_replied_at) {
      // Pengguna belum menekan Lanjutkan di kartu: ekstensi menunggu, tidak ada panggilan model.
      return respond({ kind: 'ask_user', mode: row.ask_kind ?? 'takeover', message: row.ask_message ?? '' }, { waiting: true })
    }
    const waited = state.askedAt ? Math.max(0, Date.parse(row.user_replied_at) - state.askedAt) : 0
    resumeAfterUser(state.loop, waited, row.user_reply ?? undefined)
    state.askedAt = null
  } else if (state.pending) {
    observation = { call: state.pending, result: sanitizeObservationResult(input.result) }
  }

  const step = await nextAgentStep(state.loop, observation, deps)
  state.pending = step.kind === 'execute' ? step.call : null
  if (step.kind === 'ask_user') state.askedAt = deps.now()
  const nowIso = new Date(deps.now()).toISOString()
  const { error } = await db.from(AGENT_RUNS_TABLE).update(rowPatch(state, step, nowIso)).eq('id', row.id).eq('user_id', userId)
  if (error) throw new AgentRunError(500, 'db_error', 'Gagal menyimpan jalan agen.')
  if (step.kind === 'execute' && !EXTENSION_TOOLS.has(step.call.tool)) {
    throw new AgentRunError(500, 'bad_tool', 'Alat tidak dijalankan ekstensi.')
  }
  return respond(step)
}

// replyToAgentRun: menyimpan balasan pengguna dari kartu /approvals (rute berJWT pengguna).
//
// Parameter: `db`, `userId`, `runId`, `input.reply`, `now`. Nilai kembali: `{ ok: true }`.
// Langkah: muat jalan (milik pengguna); harus 'awaiting_user' (409 `not_waiting`); balasan dipangkas dan dipotong 2000 karakter; bila jenis pertanyaan 'input' balasan WAJIB (400 `reply_required`);
// UPDATE `user_reply`, `user_replied_at`, `updated_at` dengan syarat `status = 'awaiting_user'` (mencegah balapan bila status sudah berubah).
// Efek samping: menulis tabel `extension_agent_runs`. Ekstensi baru melanjutkan saat memanggil /step lagi dan melihat `user_replied_at` terisi.
/** Balasan pengguna dari kartu /approvals: hanya untuk jalan miliknya yang sedang menunggu. */
export async function replyToAgentRun(db: Db, userId: string, runId: unknown, input: { reply?: unknown }, now: Date): Promise<{ ok: true }> {
  const row = await loadRun(db, userId, runId)
  if (row.status !== 'awaiting_user') throw new AgentRunError(409, 'not_waiting', 'Jalan agen tidak sedang menunggu jawaban.')
  const reply = typeof input.reply === 'string' ? input.reply.trim().slice(0, 2000) : ''
  if (row.ask_kind === 'input' && !reply) throw new AgentRunError(400, 'reply_required', 'Jawaban wajib diisi.')
  const { error } = await db
    .from(AGENT_RUNS_TABLE)
    .update({ user_reply: reply || null, user_replied_at: now.toISOString(), updated_at: now.toISOString() })
    .eq('id', row.id)
    .eq('user_id', userId)
    .eq('status', 'awaiting_user')
  if (error) throw new AgentRunError(500, 'db_error', 'Gagal menyimpan jawaban.')
  return { ok: true }
}

// Daftar tetap alasan penutupan yang boleh dikirim ekstensi. Teks bebas dari klien tidak diterima agar tidak muncul di kartu pengguna. `STOP_SUMMARY` memetakan tiap alasan ke ringkasan bahasa Indonesia.
/** Alasan penutupan dari ekstensi. Daftar tetap: teks bebas klien tidak masuk ke kartu. */
export const EXTENSION_STOP_REASONS = new Set(['queue_time_limit', 'user_timeout', 'driver_limit', 'cancelled'])
const STOP_SUMMARY: Record<string, string> = {
  queue_time_limit: 'Batas waktu tugas antrean hampir habis.',
  user_timeout: 'Pengguna tidak kembali dalam 15 menit.',
  driver_limit: 'Batas langkah ekstensi tercapai.',
  cancelled: 'Jalan dihentikan dari ekstensi.',
}

// stopAgentRun: menutup jalan yang belum selesai atas permintaan ekstensi (tenggat antrean, pengguna tidak kembali, batas langkah, dibatalkan) supaya kartu di /approvals tidak menggantung.
//
// Langkah: muat jalan; validasi `reason` terhadap `EXTENSION_STOP_REASONS` (400 `invalid_reason`); bila sudah 'finished' selesai tanpa perubahan; selain itu UPDATE ke status 'finished', outcome 'handoff', summary dari `STOP_SUMMARY`.
// Efek samping: menulis tabel `extension_agent_runs`.
/** Ekstensi menutup jalan yang belum selesai (tenggat antrean, batas tunggu) supaya kartu tidak menggantung. */
export async function stopAgentRun(db: Db, userId: string, runId: unknown, reason: unknown, now: Date): Promise<{ ok: true }> {
  const row = await loadRun(db, userId, runId)
  if (typeof reason !== 'string' || !EXTENSION_STOP_REASONS.has(reason)) throw new AgentRunError(400, 'invalid_reason', 'Alasan penutupan tidak dikenal.')
  if (row.status === 'finished') return { ok: true }
  const iso = now.toISOString()
  const { error } = await db
    .from(AGENT_RUNS_TABLE)
    .update({ status: 'finished', outcome: 'handoff', reason, summary: STOP_SUMMARY[reason], ask_kind: null, ask_message: null, finished_at: iso, updated_at: iso })
    .eq('id', row.id)
    .eq('user_id', userId)
  if (error) throw new AgentRunError(500, 'db_error', 'Gagal menutup jalan agen.')
  return { ok: true }
}

// PROFILE_COLUMNS: peta kunci fakta -> nama kolom di tabel `profiles` (contoh `city` dibaca dari kolom `location`). `Partial<Record<K, string>>` = peta yang tidak wajib memuat semua kunci.
/** Kolom profil untuk fakta biasa. */
const PROFILE_COLUMNS: Partial<Record<(typeof PROFILE_FACT_KEYS)[number], string>> = {
  full_name: 'full_name',
  phone: 'phone',
  city: 'location',
  linkedin_url: 'linkedin_url',
  portfolio_url: 'portfolio_url',
  current_title: 'current_title',
  years_experience: 'experience_years',
}

// PERSONAL_ANSWER_PATTERNS: untuk tiap fakta pribadi, regex yang dipakai mencari jawaban tersimpan pengguna (tabel `user_form_answers`, kolom `question_key`). Contoh `work_authorization`:
// `(work.?authori[sz]ation|izin.?kerja|visa|sponsor)`: `.?` = satu karakter apa saja yang boleh tidak ada (spasi, garis bawah, tanda hubung); `[sz]` = ejaan Inggris/Amerika; tanda `|` = atau; flag `i` = abaikan huruf besar/kecil.
// Pola lain mengikuti gaya yang sama (kewarganegaraan, gaji, tanggal lahir, status lulus, masa pemberitahuan).
/** Fakta pribadi hanya dari jawaban yang pernah disimpan pengguna (`user_form_answers`), dicocokkan dengan kunci pertanyaan. */
const PERSONAL_ANSWER_PATTERNS: Record<(typeof PERSONAL_FACT_KEYS)[number], RegExp> = {
  work_authorization: /(work.?authori[sz]ation|izin.?kerja|visa|sponsor)/i,
  citizenship: /(citizenship|kewarganegaraan|nationality)/i,
  expected_salary: /(expected.?salary|salary.?expectation|ekspektasi.?gaji|gaji.?yang.?diharapkan)/i,
  date_of_birth: /(date.?of.?birth|tanggal.?lahir|birth.?date)/i,
  graduation_status: /(graduat|status.?lulus|kelulusan)/i,
  notice_period: /(notice.?period|masa.?pemberitahuan|bisa.?mulai|availability)/i,
}

// STATUS UAT-054: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/settings-fact-precedence-uat054.test.ts) | E2E BELUM
/**
 * Ekspektasi gaji dan masa pemberitahuan dari Pengaturan Otomasi SAAT INI. Nilai pengaturan menang atas jawaban tersimpan
 * (kartu persetujuan dibangun dari pengaturan); jawaban tersimpan hanya dipakai bila pengaturannya kosong. Gaji hanya angka
 * ("10000000"). Masa pemberitahuan ditulis dengan satuan karena alat ini tidak melihat kolomnya: agen menyesuaikan bentuknya
 * (angka, "Immediately", atau pilihan) dengan kolom di halaman. Gagal baca: null, jawaban tersimpan tetap jalan.
 */
// Padanan SQL: `SELECT desired_salary, notice_period FROM user_automation_settings WHERE user_id = ?`. Hanya untuk kunci `expected_salary` dan `notice_period`; selain itu null.
// Gaji: `positiveSettingNumber` -> teks angka. Masa pemberitahuan: `noticePeriodDays` -> "0 days (can start immediately)" atau "N days". Gagal baca = null (jawaban tersimpan masih dicoba).
async function settingsPersonalFact(db: Db, userId: string, key: string): Promise<string | null> {
  if (key !== 'expected_salary' && key !== 'notice_period') return null
  try {
    const { data } = await db.from('user_automation_settings').select('desired_salary, notice_period').eq('user_id', userId).maybeSingle()
    if (!data) return null
    if (key === 'expected_salary') {
      const amount = positiveSettingNumber(data.desired_salary)
      return amount === null ? null : String(amount)
    }
    const days = noticePeriodDays(data.notice_period)
    return days === null ? null : days === 0 ? '0 days (can start immediately)' : `${days} days`
  } catch {
    return null
  }
}

/**
 * createProfileFact: membuat fungsi pencari fakta profil `(key) => Promise<string | null>` untuk satu pengguna; dipakai agen lewat alat `profile_fact`. Tidak pernah mengarang nilai: tidak ada = `null`.
 *
 * Urutan sumber per jenis kunci:
 * 1. Fakta pribadi (`PERSONAL_FACT_KEYS`): lebih dulu dari Pengaturan Otomasi (`settingsPersonalFact`); bila kosong, cari di `user_form_answers` (maks 500 baris) dengan regex per fakta; jawaban dipotong 500 karakter.
 * 2. `email`: dari akun Supabase Auth (`auth.admin.getUserById`), bukan tabel profil. `?.` berantai agar aman bila klien tidak punya `auth`.
 * 3. `education_level`, `university`, `major`: dari tabel `education` (maks 20 baris), diurutkan: yang sedang berjalan (`is_current`) dulu, lalu tahun lulus terbesar. Diambil baris teratas: degree, institution, atau field_of_study.
 * 4. Kunci lain: kolom di tabel `profiles` menurut `PROFILE_COLUMNS` (`SELECT <kolom> FROM profiles WHERE id = ?`).
 * Efek samping: hanya membaca. Kalau diubah: urutan "pengaturan menang atas jawaban tersimpan" memastikan nilai terbaru dipakai; membaliknya membuat agen memakai jawaban lama.
 */
export function createProfileFact(db: Db, userId: string): (key: string) => Promise<string | null> {
  return async (key) => {
    if ((PERSONAL_FACT_KEYS as readonly string[]).includes(key)) {
      const fromSettings = await settingsPersonalFact(db, userId, key)
      if (fromSettings) return fromSettings
      const { data } = await db.from('user_form_answers').select('question_key, answer').eq('user_id', userId).limit(500)
      const re = PERSONAL_ANSWER_PATTERNS[key as (typeof PERSONAL_FACT_KEYS)[number]]
      const hit = (Array.isArray(data) ? data : []).find((r: any) => typeof r.question_key === 'string' && re.test(r.question_key))
      return hit?.answer ? String(hit.answer).slice(0, 500) : null
    }
    if (key === 'email') {
      // Email akun Supabase (auth.users), bukan kolom profil.
      const res = await db.auth?.admin?.getUserById?.(userId).catch(() => null)
      const email = res?.data?.user?.email
      return typeof email === 'string' && email ? email : null
    }
    if (key === 'education_level' || key === 'university' || key === 'major') {
      // Pendidikan terbaru (sedang berjalan dulu, lalu tahun lulus terbesar) dari tabel `education`.
      const { data } = await db.from('education').select('institution, degree, field_of_study, end_year, is_current').eq('user_id', userId).limit(20)
      // Pengurutan dengan dua kunci: `Number(Boolean(b.is_current)) - Number(Boolean(a.is_current))` menaruh yang `is_current` di depan; bila sama (`||`), urutkan menurun menurut `end_year`.
      const rows = (Array.isArray(data) ? data : []).sort(
        (a: any, b: any) => Number(Boolean(b.is_current)) - Number(Boolean(a.is_current)) || Number(b.end_year ?? 0) - Number(a.end_year ?? 0),
      )
      const top = rows[0]
      const v = !top ? null : key === 'university' ? top.institution : key === 'major' ? top.field_of_study : top.degree
      return typeof v === 'string' && v.trim() ? v.trim().slice(0, 300) : null
    }
    const col = PROFILE_COLUMNS[key as keyof typeof PROFILE_COLUMNS]
    if (!col) return null
    const { data } = await db.from('profiles').select(col).eq('id', userId).maybeSingle()
    const v = data?.[col]
    return v === null || v === undefined || v === '' ? null : String(v).slice(0, 500)
  }
}
