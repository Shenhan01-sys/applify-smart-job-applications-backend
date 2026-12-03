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
import { randomUUID } from 'node:crypto'
import { AGENT_MODEL } from './agent-model.js'
import { positiveSettingNumber } from './form-autofill.service.js'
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

export const AGENT_RUNS_TABLE = 'extension_agent_runs'
const MAX_RESULT_TEXT = 30_000
const MAX_RESULT_JSON = 4_000

export class AgentRunError extends Error {
  readonly statusCode: number
  readonly code: string
  constructor(statusCode: number, code: string, message: string) {
    super(message)
    this.statusCode = statusCode
    this.code = code
  }
}

export interface StoredRunState {
  loop: AgentLoopState
  pending: AgentToolCall | null
  askedAt: number | null
}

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

export type AgentRunStepResponse = AgentStep & {
  runId: string
  waiting?: boolean
  tokens: { used: number; budget: number; input: number; output: number; calls: number }
}

type Db = { from(table: string): any; auth?: any }

const isUuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)

/** Potong hasil alat kiriman klien: teks halaman paling banyak 30.000 karakter, sisanya JSON ringkas. */
export function sanitizeObservationResult(raw: unknown): AgentObservation['result'] {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>
  const { text, image: _image, ...rest } = r
  const out: AgentObservation['result'] = { ok: r.ok === true }
  const json = JSON.stringify(rest)
  if (json.length <= MAX_RESULT_JSON) Object.assign(out, rest, { ok: r.ok === true })
  else Object.assign(out, { ok: r.ok === true, error: typeof r.error === 'string' ? r.error.slice(0, 64) : undefined, truncated: true })
  if (typeof text === 'string') out.text = text.slice(0, MAX_RESULT_TEXT)
  return out
}

function tokensOf(loop: AgentLoopState): AgentRunStepResponse['tokens'] {
  return { used: tokensUsed(loop), budget: AGENT_LIMITS.tokenBudget, input: loop.tokens.input, output: loop.tokens.output, calls: loop.tokens.calls }
}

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

export async function startAgentRun(db: Db, userId: string, input: { approvalId: unknown; jobUrl: unknown; goal?: unknown }, now: Date): Promise<{ runId: string }> {
  if (!isUuid(input.approvalId)) throw new AgentRunError(400, 'invalid_approval', 'approvalId tidak sah.')
  const jobUrl = typeof input.jobUrl === 'string' ? input.jobUrl.slice(0, 2000) : ''
  if (!/^https?:\/\//i.test(jobUrl)) throw new AgentRunError(400, 'invalid_job_url', 'jobUrl harus http(s).')
  const { data: approval, error } = await db.from('approval_requests').select('id, user_id, status').eq('id', input.approvalId).eq('user_id', userId).maybeSingle()
  if (error) throw new AgentRunError(500, 'db_error', 'Gagal membaca persetujuan.')
  if (!approval) throw new AgentRunError(404, 'approval_not_found', 'Persetujuan tidak ditemukan.')
  if (approval.status !== 'approved') throw new AgentRunError(409, 'not_approved', 'Persetujuan belum disetujui.')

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

async function loadRun(db: Db, userId: string, runId: unknown): Promise<AgentRunRow> {
  if (!isUuid(runId)) throw new AgentRunError(400, 'invalid_run', 'runId tidak sah.')
  const { data, error } = await db.from(AGENT_RUNS_TABLE).select('*').eq('id', runId).eq('user_id', userId).maybeSingle()
  if (error) throw new AgentRunError(500, 'db_error', 'Gagal membaca jalan agen.')
  if (!data) throw new AgentRunError(404, 'run_not_found', 'Jalan agen tidak ditemukan.')
  return data as AgentRunRow
}

export async function agentRunStep(
  db: Db,
  userId: string,
  input: { runId: unknown; result?: unknown },
  deps: Omit<AgentStepDeps, 'now'> & { now: () => number },
): Promise<AgentRunStepResponse> {
  const row = await loadRun(db, userId, input.runId)
  const state = row.state
  state.loop.runId = row.id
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

/** Alasan penutupan dari ekstensi. Daftar tetap: teks bebas klien tidak masuk ke kartu. */
export const EXTENSION_STOP_REASONS = new Set(['queue_time_limit', 'user_timeout', 'driver_limit', 'cancelled'])
const STOP_SUMMARY: Record<string, string> = {
  queue_time_limit: 'Batas waktu tugas antrean hampir habis.',
  user_timeout: 'Pengguna tidak kembali dalam 15 menit.',
  driver_limit: 'Batas langkah ekstensi tercapai.',
  cancelled: 'Jalan dihentikan dari ekstensi.',
}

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
