import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import Fastify from 'fastify'
import { FakeDb } from './helpers/fakeDb.ts'
import { aiPipelineService } from '../services/ai-pipeline.service.ts'
import { approvalRoutes } from '../api/routes/approval.ts'
import { explainCountryBoundCards } from '../services/approval-card-reasons.ts'
import {
  EXPERIENCE_QUESTION,
  buildApprovalAnswers,
  prepareApprovalAnswers,
  refreshApprovalAnswers,
  standardQuestions,
  type ApprovalAnswer,
} from '../services/approval-answers.service.ts'

// STATUS UAT-049: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/country-bound-cards.test.ts) | E2E BELUM
/**
 * UAT-049 / REQ-057 (Hans, 3 Desember 2026, persetujuan Dealls Artra cac42502): kartu "Butuh sponsor visa?" muncul dengan
 * jawaban bawaan "No" dan tanpa penjelasan untuk pelamar Indonesia pada lowongan Indonesia. Kartu yang terikat negara
 * kini hanya dibuat bila relevan, dan kartu yang tampil membawa alasannya. Data lowongan dan pelamar di bawah dari baris
 * production yang dibaca 4 Desember 2026 (tests/fixtures/jobs-country-bound.json).
 */
const fx = JSON.parse(readFileSync(new URL('./fixtures/jobs-country-bound.json', import.meta.url), 'utf8'))

let aiCalls = 0
beforeEach(() => {
  aiCalls = 0
  ;(aiPipelineService as any).generateAnswer = async () => {
    aiCalls++
    throw new Error('real AI call blocked in tests')
  }
})

const U1 = '11111111-1111-4111-8111-111111111111'
const AP1 = '22222222-2222-4222-8222-222222222222'
const AP2 = '33333333-3333-4333-8333-333333333333'
const JOB_ARTRA = fx.artra.id as string
const JOB_INSIDER = fx.insiderOne.id as string
const EMAIL = 'hans@example.id'
const FUTURE = new Date(Date.now() + 3_600_000).toISOString()
const VISA = 'Butuh sponsor visa?'

// Pengaturan dan profil pemilik persetujuan Artra: negara Indonesia, require_visa "No" (nilai bawaan database).
const SETTINGS_ROW = {
  id: 's1',
  user_id: U1,
  first_name: 'Hans',
  last_name: 'Gunawan',
  phone_number: '+6281234567890',
  country: fx.applicant.country,
  current_city: fx.applicant.current_city,
  years_of_experience: '3',
  desired_salary: 10000000,
  notice_period: 14,
  linkedin_url: 'https://linkedin.example/in/hans',
  require_visa: fx.applicant.require_visa,
  use_ai: false,
}
const PROFILE_ROW = { id: U1, full_name: 'Hans Gunawan', location: fx.applicant.profileLocation, experience_years: 3 }

const questionsOf = (rows: ApprovalAnswer[]) => rows.map((r) => r.question)
const jobRow = (j: any) => ({ id: j.id, title: 'QA Engineer', company: j.company, location: j.location, description: j.description, workplace_type: j.workplace_type })

const build = (job: any) =>
  buildApprovalAnswers({
    settings: { ...SETTINGS_ROW },
    profileRow: { ...PROFILE_ROW },
    workExperiences: [],
    profile: { email: EMAIL, skills: [] },
    job: { title: 'QA Engineer', company: job.company, description: job.description, location: job.location },
  })

test('standardQuestions: tanpa konteks semua 11 kartu (jalur penyegaran); dengan konteks kartu terikat negara ikut hanya bila relevan', () => {
  const all = standardQuestions('PT X')
  assert.equal(all.length, 11)
  assert.ok(all.some((q) => q.display === VISA))

  const local = standardQuestions('PT X', { job: { location: 'Indonesia, Remote', description: 'QA' }, applicantCountry: 'Indonesia' })
  assert.equal(local.length, 10)
  assert.ok(!local.some((q) => q.display === VISA))

  const foreign = standardQuestions('PT X', { job: { location: 'Turkey', description: 'QA' }, applicantCountry: 'Indonesia' })
  assert.equal(foreign.length, 11)
})

test('UAT-049: pelamar Indonesia pada lowongan Dealls Artra: 10 kartu, tanpa "Butuh sponsor visa?", pertanyaan lain utuh', async () => {
  const rows = await build(fx.artra)
  assert.equal(rows.length, 10)
  assert.ok(!questionsOf(rows).includes(VISA))
  assert.equal(rows.find((r) => r.question === 'Negara')?.answer, 'Indonesia')
  assert.ok(rows.some((r) => r.question === EXPERIENCE_QUESTION))
  assert.ok(rows.some((r) => r.question.startsWith('Mengapa tertarik')))
})

test('lowongan Turkey (Insider One) dan lowongan remote yang berbasis di AS (ElevenLabs): kartu visa tetap ada, jawaban dari pengaturan', async () => {
  for (const job of [fx.insiderOne, fx.elevenlabs]) {
    const rows = await build(job)
    assert.equal(rows.length, 11, job.company)
    const visa = rows.find((r) => r.question === VISA)!
    assert.equal(visa.answer, 'No', job.company)
    // "No" persis adalah nilai bawaan database: tetap sedang dan wajib dicek (perilaku UAT 20 November tidak berubah).
    assert.equal(visa.needs_review, true, job.company)
    assert.equal(visa.source, 'default', job.company)
  }
})

test('pelamar tanpa negara terisi: kartu visa ikut pada lowongan luar negeri, dibuang pada lowongan remote tanpa negara', async () => {
  const noCountry = { ...SETTINGS_ROW, country: '' }
  const base = { settings: noCountry, profileRow: null, workExperiences: [], profile: { email: EMAIL, skills: [] } }
  const turkey = await buildApprovalAnswers({ ...base, job: { title: 'T', company: 'C', description: 'x', location: 'Turkey' } })
  assert.ok(questionsOf(turkey).includes(VISA))
  const remote = await buildApprovalAnswers({ ...base, job: { title: 'T', company: 'C', description: 'Bangun API.', location: 'Remote' } })
  assert.ok(!questionsOf(remote).includes(VISA))
})

test('negara pelamar diturunkan dari lokasi Profil bila kolom negara kosong: Indonesia dari "Yogyakarta dan Sekitarnya"', async () => {
  const rows = await buildApprovalAnswers({
    settings: { ...SETTINGS_ROW, country: '' },
    profileRow: { ...PROFILE_ROW },
    workExperiences: [],
    profile: { email: EMAIL, skills: [] },
    job: { title: 'QA', company: fx.artra.company, description: fx.artra.description, location: fx.artra.location },
  })
  assert.ok(!questionsOf(rows).includes(VISA))
})

test('prepareApprovalAnswers membaca lokasi dan deskripsi dari baris jobs: Artra tanpa kartu visa, Insider One dengan kartu visa', async () => {
  const db = new FakeDb({
    user_automation_settings: [{ ...SETTINGS_ROW }],
    profiles: [{ ...PROFILE_ROW }],
    jobs: [jobRow(fx.artra), jobRow(fx.insiderOne)],
  })
  const filler = async (field: any) => ({ field, value: 'x', confidence: 0.9, source: 'rule' as const, needsReview: false })
  const artra = await prepareApprovalAnswers(db as any, { userId: U1, email: EMAIL, jobId: fx.artra.id, jobTitle: 'QA', company: fx.artra.company }, filler)
  assert.equal(artra.length, 10)
  assert.ok(!questionsOf(artra).includes(VISA))
  const insider = await prepareApprovalAnswers(db as any, { userId: U1, email: EMAIL, jobId: fx.insiderOne.id, jobTitle: 'SE', company: fx.insiderOne.company }, filler)
  assert.equal(insider.length, 11)
  assert.ok(questionsOf(insider).includes(VISA))
})

test('penyegaran kartu tersimpan tidak menambah kartu yang sudah dibuang (pembuatan dan penyegaran satu aturan)', async () => {
  const created = await build(fx.artra)
  assert.ok(!questionsOf(created).includes(VISA))
  const refreshed = await refreshApprovalAnswers(
    created,
    { settings: { ...SETTINGS_ROW }, profileRow: { ...PROFILE_ROW }, workExperiences: [] },
    { email: EMAIL, company: fx.artra.company }
  )
  assert.ok(refreshed)
  assert.deepEqual(questionsOf(refreshed!), questionsOf(created))
  assert.equal(aiCalls, 0)
})

// ───────────────────────────────────────────────────── alasan di kartu (explainCountryBoundCards)

const storedCards = async (): Promise<ApprovalAnswer[]> => {
  // Kartu seperti yang tersimpan sebelum perbaikan: semua 11 kartu, termasuk visa, apa pun lowongannya.
  const rows = await build(fx.insiderOne)
  assert.equal(rows.length, 11)
  return rows
}

const approvalRow = (over: Record<string, unknown> = {}) => ({
  id: AP1,
  user_id: U1,
  job_id: JOB_INSIDER,
  job_title: 'Software Engineer',
  company: fx.insiderOne.company,
  status: 'pending',
  expires_at: FUTURE,
  created_at: new Date().toISOString(),
  cover_letter: 'Dear Hiring Team,',
  answers: [] as ApprovalAnswer[],
  ...over,
})

test('explainCountryBoundCards: kartu visa pada lowongan luar negeri diberi alasan; kartu lain tidak berubah; baris asli tidak diubah', async () => {
  const answers = await storedCards()
  const row = approvalRow({ answers })
  const db = new FakeDb({ jobs: [jobRow(fx.insiderOne)] })

  const [out] = await explainCountryBoundCards(db as any, U1, [row])

  const visa = out.answers.find((a: ApprovalAnswer) => a.question === VISA)!
  assert.equal(visa.reason, 'Ditanya karena lowongan ini di Turkey, sedangkan negaramu Indonesia.')
  assert.equal(out.answers.length, 11)
  assert.deepEqual(
    out.answers.filter((a: ApprovalAnswer) => a.question !== VISA),
    answers.filter((a) => a.question !== VISA)
  )
  assert.equal('reason' in row.answers.find((a) => a.question === VISA)!, false, 'baris masukan tidak dimutasi')
})

test('explainCountryBoundCards: kartu visa lama pada lowongan Artra dibuang dari tampilan; kartu lain tetap', async () => {
  const answers = await storedCards()
  const db = new FakeDb({ jobs: [jobRow(fx.artra)] })

  const [out] = await explainCountryBoundCards(db as any, U1, [approvalRow({ job_id: JOB_ARTRA, answers })])

  assert.equal(out.answers.length, 10)
  assert.ok(!questionsOf(out.answers).includes(VISA))
})

test('explainCountryBoundCards: alasan memakai negara di kartu "Negara" baris itu, jadi pengaturan dan profil tidak dibaca lagi', async () => {
  const answers = await storedCards()
  const db = new FakeDb({ jobs: [jobRow(fx.insiderOne), jobRow(fx.agodaSingapore)] })
  const reads: Record<string, number> = {}
  const original = db.from.bind(db)
  ;(db as any).from = (t: string) => {
    reads[t] = (reads[t] ?? 0) + 1
    return original(t)
  }

  const out = await explainCountryBoundCards(db as any, U1, [
    approvalRow({ answers }),
    approvalRow({ id: AP2, job_id: fx.agodaSingapore.id, answers }),
  ])

  assert.equal(out.length, 2)
  assert.match(out[0].answers.find((a: ApprovalAnswer) => a.question === VISA)!.reason!, /Turkey, sedangkan negaramu Indonesia/)
  assert.match(out[1].answers.find((a: ApprovalAnswer) => a.question === VISA)!.reason!, /Singapore, sedangkan negaramu Indonesia/)
  assert.deepEqual(reads, { jobs: 1 })
})

test('explainCountryBoundCards: baris tanpa kartu "Negara" memakai pengaturan dan profil, dibaca sekali', async () => {
  const answers = (await storedCards()).filter((a) => a.question !== 'Negara')
  const db = new FakeDb({ jobs: [jobRow(fx.artra), jobRow(fx.insiderOne)], user_automation_settings: [{ ...SETTINGS_ROW }], profiles: [{ ...PROFILE_ROW }] })
  const reads: Record<string, number> = {}
  const original = db.from.bind(db)
  ;(db as any).from = (t: string) => {
    reads[t] = (reads[t] ?? 0) + 1
    return original(t)
  }

  const out = await explainCountryBoundCards(db as any, U1, [
    approvalRow({ answers }),
    approvalRow({ id: AP2, job_id: JOB_ARTRA, answers }),
  ])

  assert.match(out[0].answers.find((a: ApprovalAnswer) => a.question === VISA)!.reason!, /sedangkan negaramu Indonesia/)
  assert.ok(!questionsOf(out[1].answers).includes(VISA))
  assert.deepEqual(reads, { jobs: 1, user_automation_settings: 1, profiles: 1 })
})

test('explainCountryBoundCards: tanpa kartu terikat negara tidak ada pembacaan; lowongan tidak ditemukan atau galat baca: baris apa adanya', async () => {
  const answers = await storedCards()
  const noVisa = approvalRow({ answers: answers.filter((a) => a.question !== VISA) })

  const spy = new FakeDb({})
  let touched = 0
  ;(spy as any).from = () => {
    touched++
    throw new Error('tidak boleh dibaca')
  }
  assert.deepEqual(await explainCountryBoundCards(spy as any, U1, [noVisa]), [noVisa])
  assert.equal(touched, 0)

  const missing = approvalRow({ answers })
  assert.deepEqual(await explainCountryBoundCards(new FakeDb({ jobs: [] }) as any, U1, [missing]), [missing])

  const broken = new FakeDb({ jobs: [jobRow(fx.insiderOne)] })
  broken.failOn('jobs', 'select')
  const warned: string[] = []
  assert.deepEqual(await explainCountryBoundCards(broken as any, U1, [missing], (m) => warned.push(m)), [missing])
  assert.equal(warned.length, 1)
})

// ───────────────────────────────────────────────────── rute: GET /pending, GET /:id, POST /

async function buildApp(db: FakeDb) {
  const app = Fastify({ logger: false })
  app.addHook('preHandler', async (req: any) => {
    req.user = { id: U1, email: EMAIL }
  })
  await app.register(approvalRoutes, { prefix: '/api/approvals', db, queue: {} as any, guard: { checkActionRateLimit: async () => {} } })
  return app
}

const seedRoutes = async (extra: Record<string, any[]> = {}) =>
  new FakeDb({
    approval_requests: [
      approvalRow({ id: AP1, job_id: JOB_ARTRA, company: fx.artra.company, answers: await storedCards() }),
      approvalRow({ id: AP2, job_id: JOB_INSIDER, answers: await storedCards() }),
    ],
    user_automation_settings: [{ ...SETTINGS_ROW }],
    profiles: [{ ...PROFILE_ROW }],
    work_experiences: [],
    jobs: [jobRow(fx.artra), jobRow(fx.insiderOne)],
    ...extra,
  })

test('GET /pending: persetujuan Artra tanpa kartu visa, Insider One dengan kartu visa dan alasannya; DB tidak menyimpan alasan', async () => {
  const db = await seedRoutes()
  const app = await buildApp(db)

  const res = await app.inject({ method: 'GET', url: '/api/approvals/pending' })

  assert.equal(res.statusCode, 200)
  const byId = new Map<string, any>(res.json().map((r: any) => [r.id, r]))
  const artra = byId.get(AP1)
  const insider = byId.get(AP2)
  assert.equal(artra.answers.length, 10)
  assert.ok(!questionsOf(artra.answers).includes(VISA))
  assert.equal(insider.answers.length, 11)
  assert.equal(insider.answers.find((a: ApprovalAnswer) => a.question === VISA).reason, 'Ditanya karena lowongan ini di Turkey, sedangkan negaramu Indonesia.')
  for (const stored of db.rows('approval_requests')) {
    assert.ok(stored.answers.every((a: any) => !('reason' in a)), 'alasan tidak ditulis ke approval_requests.answers')
  }
  assert.equal(aiCalls, 0)
})

test('GET /:id: persetujuan pending membawa alasan kartu visa; dua pembacaan berurutan sama', async () => {
  const db = await seedRoutes()
  const app = await buildApp(db)

  const first = (await app.inject({ method: 'GET', url: `/api/approvals/${AP2}` })).json()
  const second = (await app.inject({ method: 'GET', url: `/api/approvals/${AP2}` })).json()

  assert.match(first.answers.find((a: ApprovalAnswer) => a.question === VISA).reason, /^Ditanya karena lowongan ini di Turkey/)
  assert.deepEqual(second.answers, first.answers)
  const artra = (await app.inject({ method: 'GET', url: `/api/approvals/${AP1}` })).json()
  assert.ok(!questionsOf(artra.answers).includes(VISA))
})

test('POST /: persetujuan baru untuk Artra tanpa kartu visa; untuk Insider One dengan kartu visa dan alasan, tersimpan tanpa alasan', async () => {
  const db = new FakeDb({
    approval_requests: [],
    user_automation_settings: [{ ...SETTINGS_ROW }],
    profiles: [{ ...PROFILE_ROW }],
    work_experiences: [],
    jobs: [jobRow(fx.artra), jobRow(fx.insiderOne)],
  })
  const app = await buildApp(db)

  const artra = await app.inject({
    method: 'POST',
    url: '/api/approvals',
    payload: { job_id: JOB_ARTRA, job_title: 'QA Engineer', company: fx.artra.company, platform: 'dealls', cover_letter: 'Surat' },
  })
  assert.equal(artra.statusCode, 200, artra.body)
  assert.equal(artra.json().answers.length, 10)
  assert.ok(!questionsOf(artra.json().answers).includes(VISA))

  const insider = await app.inject({
    method: 'POST',
    url: '/api/approvals',
    payload: { job_id: JOB_INSIDER, job_title: 'Software Engineer', company: fx.insiderOne.company, platform: 'lever', cover_letter: 'Surat' },
  })
  assert.equal(insider.statusCode, 200, insider.body)
  const visa = insider.json().answers.find((a: ApprovalAnswer) => a.question === VISA)
  assert.equal(insider.json().answers.length, 11)
  assert.equal(visa.reason, 'Ditanya karena lowongan ini di Turkey, sedangkan negaramu Indonesia.')
  for (const stored of db.rows('approval_requests')) {
    assert.ok(stored.answers.every((a: any) => !('reason' in a)))
  }

  // Permintaan kedua untuk lowongan yang sama (jalur idempoten) tetap membawa alasan.
  const again = await app.inject({
    method: 'POST',
    url: '/api/approvals',
    payload: { job_id: JOB_INSIDER, job_title: 'Software Engineer', company: fx.insiderOne.company, platform: 'lever' },
  })
  assert.equal(again.json().answers.find((a: ApprovalAnswer) => a.question === VISA).reason, visa.reason)
})
