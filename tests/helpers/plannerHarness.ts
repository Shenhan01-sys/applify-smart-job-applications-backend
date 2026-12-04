import { ExtensionPlanner, invalidatePlannerContextCache, type CompleteJsonRequest, type PlanExtensionResult } from '../../services/extension-planner.js'
import { makeExtensionTestDb, USER_ID } from '../extension-test-db.js'

/**
 * Pembantu uji perencana ekstensi (bukan berkas `*.test.ts`): satu panggilan `planForm` terhadap DB tiruan dengan data
 * profil yang bisa diatur per uji. Model tiruan menjawab `ai` (objek JSON, atau fungsi) dan mencatat semua permintaan.
 */
export interface PlannerRunOptions {
  controls: unknown[]
  skills?: string[]
  /** Baris user_skills lengkap (name, category, proficiency_level), ditambahkan setelah `skills`. */
  skillRows?: Array<Record<string, unknown>>
  work?: any[]
  education?: any[]
  achievements?: any[]
  profile?: Record<string, unknown>
  settings?: Record<string, unknown>
  answers?: Array<{ question_key: string; question_label?: string; answer: string }>
  job?: Record<string, unknown>
  pageUrl?: string
  /** Jawaban model tiruan: objek `{ actions: [...] }` atau fungsi yang membuat teks mentah. */
  ai?: unknown | ((req: CompleteJsonRequest) => Promise<{ text: string; model: string }>)
  planner?: ExtensionPlanner
  extra?: Record<string, unknown>
}

let jobSeq = 0

export async function runPlanner(opts: PlannerRunOptions): Promise<{
  res: PlanExtensionResult
  byId: Record<string, any>
  asked: string[]
  requests: CompleteJsonRequest[]
}> {
  invalidatePlannerContextCache()
  const jobId = `job-harness-${++jobSeq}`
  const requests: CompleteJsonRequest[] = []
  const planner =
    opts.planner ??
    new ExtensionPlanner(async (req) => {
      requests.push(req)
      if (typeof opts.ai === 'function') return (opts.ai as (r: CompleteJsonRequest) => Promise<{ text: string; model: string }>)(req)
      return { model: 'mock:test', text: JSON.stringify(opts.ai ?? { actions: [] }) }
    })
  const store = makeExtensionTestDb({
    jobs: [{ id: jobId, title: 'Software Engineer', company: 'Acme', description: '', location: 'Remote', ...(opts.job ?? {}) }],
    profiles: [{ id: USER_ID, full_name: 'Hans Gunawan', location: 'Yogyakarta, Indonesia', ...(opts.profile ?? {}) }],
    user_automation_settings: opts.settings ? [{ user_id: USER_ID, ...opts.settings }] : [],
    user_skills: [...(opts.skills ?? []).map((name) => ({ user_id: USER_ID, name })), ...(opts.skillRows ?? []).map((r) => ({ user_id: USER_ID, ...r }))],
    work_experiences: (opts.work ?? []).map((w) => ({ user_id: USER_ID, ...w })),
    education: (opts.education ?? []).map((e) => ({ user_id: USER_ID, ...e })),
    achievements: (opts.achievements ?? []).map((a) => ({ user_id: USER_ID, ...a })),
    user_form_answers: (opts.answers ?? []).map((a) => ({ user_id: USER_ID, question_label: a.question_label ?? a.question_key, ...a })),
  })
  const res = await planner.planForm({
    db: store.db,
    userId: USER_ID,
    jobId,
    pageUrl: opts.pageUrl ?? 'https://job-boards.greenhouse.io/acme/jobs/1',
    rawControls: opts.controls,
    ...(opts.extra ?? {}),
  })
  return {
    res,
    byId: Object.fromEntries(res.actions.map((a) => [a.controlId, a])),
    asked: res.pendingQuestions.map((q) => q.label),
    requests,
  }
}
