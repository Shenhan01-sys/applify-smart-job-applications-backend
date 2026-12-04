import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import axios from 'axios'
import { FakeDb } from './helpers/fakeDb.ts'

// STATUS UAT-060: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/ai-pipeline-claim-guards.test.ts) | E2E BELUM
// STATUS UAT-043: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/ai-pipeline-claim-guards.test.ts) | E2E BELUM
// STATUS BL-025: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/ai-pipeline-claim-guards.test.ts) | E2E BELUM
/**
 * REQ-071 G1 di jalur backend: jawaban "Mengapa tertarik" kartu persetujuan (generateAnswer lewat FormAutofillService) dan surat
 * lamaran (generateCoverLetter). Tanpa jaringan: axios.post diganti naskah. Data: baris production pengguna uji.
 */
process.env.GEMINI_API_KEY = 'gem-test-not-real'
delete process.env.ANTHROPIC_API_KEY
for (const k of ['NUMES_API_KEY', 'NUMES_API_KEY_2', 'NUMES_API_KEY_3', 'NUMES_API_KEY_4', 'NUMES_API_KEY_5', 'NUMES_API_KEYS']) delete process.env[k]
delete process.env.OPENROUTER_API_KEY
delete process.env.GROQ_API_KEY
delete process.env.FREE_MODELS
delete process.env.PRO_MODELS

const HERE = path.dirname(fileURLToPath(import.meta.url))
const fx = JSON.parse(readFileSync(path.join(HERE, 'fixtures', 'g1-honesty-rows.json'), 'utf8'))
const teamOnline = JSON.parse(readFileSync(path.join(HERE, 'fixtures', 'uat062-team-online-answers.json'), 'utf8'))

const { aiPipelineService } = await import('../services/ai-pipeline.service.ts')
const { tracingService } = await import('../services/tracing.service.ts')
const { FormAutofillService } = await import('../services/form-autofill.service.ts')
const { prepareApprovalAnswers } = await import('../services/approval-answers.service.ts')
const { buildClaimFacts, educationPromptLines } = await import('../services/claim-guards.ts')
;(tracingService as any).traceAIGeneration = async () => ({ traceId: 't', generationId: 'g' })

type Call = { model: string; prompt: string }
let calls: Call[]
let script: Record<string, string>
const MODEL = 'gemini-3.5-flash-lite'
;(axios as any).get = async () => ({ status: 500, data: {} })
;(axios as any).post = async (_url: string, body: any) => {
  calls.push({ model: body.model, prompt: String(body.messages?.[0]?.content ?? '') })
  return { status: 200, data: { choices: [{ message: { content: script[body.model] ?? '' } }] } }
}
beforeEach(() => {
  calls = []
  script = {}
  ;(aiPipelineService as any).tierClient = undefined
})

const claimFacts = buildClaimFacts({ skills: fx.skills, education: fx.education, achievements: fx.achievements })
const educationLines = educationPromptLines(fx.education)
const WHY = 'Why are you interested in this role?'
const answer = (questionType: string, userProfile: Record<string, unknown>) =>
  aiPipelineService.generateAnswer({ question: WHY, questionType: questionType as any, jobDescription: 'QA role at Team Online.', userProfile })
const profile = (extra: Record<string, unknown> = {}) => ({ name: 'Budi Uji', experience: '3', skills: ['TypeScript'], summary: '', claimFacts, educationLines, ...extra })

test('UAT-060: jawaban "Mengapa tertarik" dengan klaim fluent English ditulis ulang sesuai tingkat profil', async () => {
  script[MODEL] = 'I like testing. I am fluent in English and Indonesian, which helps in communicating with colleagues.'
  const out = await answer('textarea', profile())
  assert.equal(out, 'I like testing. I am fluent in Indonesian and comfortable working in English, which helps in communicating with colleagues.')
})

test('UAT-060: prompt memuat tingkat bahasa, pendidikan dengan IPK, dan aturan klaim; fakta penjaga tidak masuk JSON Candidate Info', async () => {
  script[MODEL] = 'Saya tertarik pada peran ini.'
  await answer('textarea', profile())
  const prompt = calls[0].prompt
  assert.match(prompt, /- English: 3 \(working proficiency \(intermediate\)\)/)
  assert.match(prompt, /- Indonesian: 5 \(native or fluent\)/)
  assert.match(prompt, /Education:\n- B\.Sc\. in Information Systems, Universitas Kristen Duta Wacana \(UKDW\), 2023 to present, currently studying, GPA 3\.79\/4\.00/)
  assert.match(prompt, /Claim rules \(strict\):/)
  assert.match(prompt, /only for level 4-5/)
  assert.match(prompt, /design tokens, UX review/, 'UAT-043: aturan kegiatan pemakaian AI')
  const info = prompt.split('Candidate Info: ')[1].split('\n\n')[0]
  assert.doesNotMatch(info, /claimFacts|educationLines|"level"/)
})

test('UAT-060: pilihan, radio, dan kotak centang tidak mendapat daftar bahasa maupun aturan klaim', async () => {
  script[MODEL] = 'Yes'
  for (const type of ['radio', 'select', 'checkbox']) {
    calls = []
    await aiPipelineService.generateAnswer({ question: 'Do you speak English?', questionType: type as any, options: ['Yes', 'No'], jobDescription: 'd', userProfile: profile() })
    assert.doesNotMatch(calls[0].prompt, /Languages and proficiency|Claim rules|Education:/, type)
  }
})

test('UAT-025 dan BL-025: jawaban dengan IPK atau tahun penghargaan yang salah ditolak (rantai model gagal), yang benar lolos', async () => {
  script[MODEL] = 'I am a final-year student with a GPA of 3.25.'
  await assert.rejects(() => answer('textarea', profile()))
  script[MODEL] = 'My paper at ICIC-APTIKOM, 2025, describes an autonomous AI agent.'
  await assert.rejects(() => answer('textarea', profile()))
  script[MODEL] = 'I am a final-year student with a GPA of 3.79 and a paper at ICIC-APTIKOM, 2026.'
  assert.match(await answer('textarea', profile()), /GPA of 3\.79/)
})

test('tanpa fakta penjaga (pemanggil lama): perilaku lama, klaim tidak diperiksa dan prompt tidak berubah', async () => {
  script[MODEL] = 'I am fluent in English and Indonesian.'
  const legacy = { name: 'Budi Uji', experience: '3', skills: ['TypeScript'], summary: '' }
  assert.equal(await answer('textarea', legacy), 'I am fluent in English and Indonesian.')
  assert.doesNotMatch(calls[0].prompt, /Languages and proficiency|Claim rules|Education:/)
})

test('FormAutofillService meneruskan fakta penjaga dan baris pendidikan ke generateAnswer hanya bila ada', async () => {
  const seen: any[] = []
  const original = (aiPipelineService as any).generateAnswer
  ;(aiPipelineService as any).generateAnswer = async (p: any) => {
    seen.push(p)
    return 'Jawaban'
  }
  try {
    const svc = new FormAutofillService()
    const settings = { first_name: 'Budi', last_name: 'Uji', years_of_experience: '3', use_ai: true }
    const field = { type: 'textarea' as const, label: WHY }
    const ctx = (userProfile: any) => ({ jobTitle: 'QA', company: 'C', jobDescription: 'd', userSettings: settings, userProfile })
    await svc.fillField(field, ctx({ skills: ['SQL'], claimFacts, educationLines }))
    await svc.fillField(field, ctx({ skills: ['SQL'] }))
    assert.deepEqual(seen[0].userProfile.claimFacts, claimFacts)
    assert.deepEqual(seen[0].userProfile.educationLines, educationLines)
    assert.deepEqual(Object.keys(seen[1].userProfile), ['name', 'experience', 'skills', 'summary'], 'bentuk lama tidak berubah')
  } finally {
    ;(aiPipelineService as any).generateAnswer = original
  }
})

test('kartu persetujuan: prepareApprovalAnswers membaca tingkat bahasa, IPK, dan tahun penghargaan, dan kartu "Mengapa tertarik" memakainya', async () => {
  // Jawaban model asli Team Online, dengan klaim berlebih "I am fluent in English and Indonesian".
  const original = teamOnline.answers.at(-1).answer as string
  script[MODEL] = original
  const db = new FakeDb({
    user_automation_settings: [{ user_id: 'u1', first_name: 'Budi', last_name: 'Uji', years_of_experience: '3', use_ai: true }],
    user_skills: fx.skills.map((s: any) => ({ user_id: 'u1', ...s })),
    education: fx.education.map((e: any) => ({ user_id: 'u1', ...e })),
    achievements: fx.achievements.map((a: any) => ({ user_id: 'u1', is_featured: false, created_at: '2026-01-01T00:00:00Z', ...a })),
  })
  const rows = await prepareApprovalAnswers(db as any, { userId: 'u1', email: 'budi.uji@contoh.test', jobTitle: 'IT Tester', company: 'Team Online' })
  const card = rows.find((r) => r.question.startsWith('Mengapa tertarik'))
  assert.ok(card, 'kartu Mengapa tertarik ada')
  assert.equal(card?.source, 'ai')
  assert.ok(card?.answer.includes('I am fluent in Indonesian and comfortable working in English, which helps'), card?.answer)
  assert.ok(!/fluent in English/i.test(card?.answer ?? ''))
  const prompt = calls[0].prompt
  assert.match(prompt, /- English: 3 /)
  assert.match(prompt, /GPA 3\.79\/4\.00/)
  assert.match(prompt, /ICIC-APTIKOM, 2026\)/, 'BL-025: tahun dari deskripsi, bukan tanggal isian 2025')
  assert.doesNotMatch(prompt, /ICIC-APTIKOM, 2025/)
})

// ───────────────────────────────────────────────────────────── surat lamaran (backend)

const letterBody = (extra: string) =>
  `Dear Hiring Team,\n\nI am writing to apply for the IT Tester position at Team Online. I have worked on full-stack projects and I enjoy testing software carefully before release. ${extra}\n\nMy work with TypeScript and SQL taught me to build reliable systems. I would welcome the chance to discuss how I can contribute to your team and to learn from your engineers.\n\nSincerely,\nBudi Uji`
const letterParams = (userProfile: Record<string, unknown> = {}) => ({
  jobTitle: 'IT Tester',
  company: 'Team Online',
  jobDescription: 'Test web applications and report defects clearly. English is the working language of the team.',
  userProfile: { firstName: 'Budi', lastName: 'Uji', yearsOfExperience: '3', skills: ['TypeScript', 'SQL'], summary: 'Full-stack developer.', ...userProfile },
  language: 'en',
})

test('surat lamaran: bahasa dan pendidikan masuk prompt, klaim fluent ditulis ulang, tahun penghargaan dikoreksi dari deskripsi', async () => {
  script[MODEL] = letterBody('I am fluent in English and Indonesian.')
  const doc = await aiPipelineService.generateCoverLetter(letterParams({ claimFacts, educationLines, achievements: fx.achievements }))
  assert.ok(doc.text.includes('I am fluent in Indonesian and comfortable working in English.'), doc.text)
  const prompt = calls[0].prompt
  assert.match(prompt, /- Languages and proficiency/)
  assert.match(prompt, /- Education:\n  - B\.Sc\. in Information Systems/)
  assert.match(prompt, /Language ability: describe each language exactly at the level listed above/)
  assert.match(prompt, /Applicant-Centered Autonomous AI Agent for Job Vacancy Application \(Publikasi, ICIC-APTIKOM, 2026\)/)
})

test('surat lamaran: surat dengan "ICIC-APTIKOM 2025" atau IPK salah ditolak', async () => {
  script[MODEL] = letterBody('I have co-authored publications with IEEE and ICIC-APTIKOM in 2025.')
  await assert.rejects(() => aiPipelineService.generateCoverLetter(letterParams({ claimFacts, educationLines, achievements: fx.achievements })))
  script[MODEL] = letterBody('My GPA is 3.25.')
  await assert.rejects(() => aiPipelineService.generateCoverLetter(letterParams({ claimFacts, educationLines })))
  script[MODEL] = letterBody('I have papers at IEEE (2025) and ICIC-APTIKOM (2026), and my GPA is 3.79.')
  assert.match((await aiPipelineService.generateCoverLetter(letterParams({ claimFacts, educationLines, achievements: fx.achievements }))).text, /ICIC-APTIKOM \(2026\)/)
})

test('surat lamaran tanpa fakta penjaga: prompt tidak berubah dan klaim tidak diperiksa (pemanggil lama POST /api/ai/cover-letter)', async () => {
  script[MODEL] = letterBody('I am fluent in English and Indonesian.')
  const doc = await aiPipelineService.generateCoverLetter(letterParams())
  assert.ok(doc.text.includes('I am fluent in English and Indonesian.'))
  assert.doesNotMatch(calls[0].prompt, /Languages and proficiency|Language ability|Education:/)
})
