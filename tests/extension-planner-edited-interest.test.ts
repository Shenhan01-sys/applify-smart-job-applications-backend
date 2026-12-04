import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { ExtensionPlanner } from '../services/extension-planner.js'
import { applyAnswerEdit } from '../services/approval-answer-edit.js'
import { runPlanner } from './helpers/plannerHarness.ts'
import { buildApp, makeExtensionTestDb, USER_ID } from './extension-test-db.js'

// STATUS UAT-062: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/extension-planner-edited-interest.test.ts) | E2E BELUM
/**
 * UAT-062, jalur kirim lewat ekstensi: jawaban "mengapa tertarik" yang pengguna sunting di kartu persetujuan harus yang masuk
 * ke formulir. Dulu perencana tidak membaca approval_requests.answers sama sekali; kolom itu hanya pratinjau, dan formulir diisi
 * dari jawaban model sendiri (yang bisa mengulang klaim berlebih "fluent in English and Indonesian"). Kartu dan klaim berlebih
 * dari baris production Team Online (tests/fixtures/uat062-team-online-answers.json).
 */
const fx = JSON.parse(readFileSync(new URL('./fixtures/uat062-team-online-answers.json', import.meta.url), 'utf8'))
const FIXED = 'I am interested in this QA role because it matches my background in building reliable, well-tested systems.'
const AI_TEXT = `I like testing. ${fx.overclaim}.`
// REQ-071 G1 (UAT-060): klaim berlebih "fluent in English and Indonesian" tidak lagi lolos ke formulir (ditulis ulang sesuai tingkat
// bahasa di profil, atau ditolak bila profil tidak punya data bahasa), jadi tes perilaku lama "kolom diisi tulisan model" memakai
// teks tanpa klaim bahasa. Perilaku klaim berlebih diuji di tests/extension-planner-claim-guards.test.ts.
const AI_PLAIN = 'I like testing and I care about reliable software.'
const INTEREST_LABEL = 'Why do you want to work at Team Online?'

const interestControl = (extra: Record<string, unknown> = {}) => ({ controlId: 'c-why', kind: 'textarea', label: INTEREST_LABEL, required: true, ...extra })
const aiFills = (...ids: string[]) => ({ actions: ids.map((controlId) => ({ controlId, value: AI_TEXT })) })
const aiPlainFills = (...ids: string[]) => ({ actions: ids.map((controlId) => ({ controlId, value: AI_PLAIN })) })

test('jawaban disunting: kolom "Why do you want to work at ..." diisi teks pengguna apa adanya, bukan tulisan model', async () => {
  const { byId, res } = await runPlanner({
    controls: [interestControl()],
    ai: aiFills('c-why'),
    extra: { editedInterestAnswer: FIXED },
  })
  assert.equal(byId['c-why']?.value, FIXED)
  assert.equal(byId['c-why']?.source, 'saved')
  assert.ok(!res.actions.some((a: any) => String(a.value).includes(fx.overclaim)), 'klaim berlebih tidak ikut terkirim')
  assert.equal(res.pendingQuestions.length, 0)
})

test('tanpa jawaban sunting: perilaku lama, kolom diisi tulisan model (sumber ai)', async () => {
  const { byId } = await runPlanner({ controls: [interestControl()], ai: aiPlainFills('c-why') })
  assert.equal(byId['c-why']?.source, 'ai')
  assert.notEqual(byId['c-why']?.value, FIXED)
})

test('label berbahasa Indonesia dan variasi umum juga dikenali; kolom input teks pendek ikut, selama muat', async () => {
  const labels = ['Mengapa Anda tertarik dengan posisi ini?', 'Why are you interested in this role?', 'Why do you want to join us?', 'Motivation']
  for (const label of labels) {
    const { byId } = await runPlanner({
      controls: [interestControl({ label, kind: 'textarea' })],
      ai: aiFills('c-why'),
      extra: { editedInterestAnswer: FIXED },
    })
    assert.equal(byId['c-why']?.value, FIXED, label)
  }
  const { byId } = await runPlanner({ controls: [interestControl({ kind: 'text' })], extra: { editedInterestAnswer: FIXED } })
  assert.equal(byId['c-why']?.value, FIXED)
})

test('kolom lain tidak ikut: surat lamaran, gaji, dan pertanyaan teknis tidak diisi jawaban "mengapa tertarik"', async () => {
  const { byId } = await runPlanner({
    controls: [
      interestControl(),
      { controlId: 'c-cover', kind: 'textarea', label: 'Cover letter', required: false },
      { controlId: 'c-surat', kind: 'textarea', label: 'Surat lamaran', required: false },
      { controlId: 'c-tech', kind: 'textarea', label: 'Describe a distributed system project', required: true },
      { controlId: 'c-salary', kind: 'text', label: 'Expected salary', required: true },
    ],
    settings: { desired_salary: 10000000 },
    ai: { actions: [] },
    extra: { editedInterestAnswer: FIXED },
  })
  assert.equal(byId['c-why']?.value, FIXED)
  for (const id of ['c-cover', 'c-surat', 'c-tech', 'c-salary']) {
    assert.notEqual(byId[id]?.value, FIXED, id)
  }
})

test('batas panjang kolom: textarea dipotong di batas kalimat, kolom teks pendek yang terlalu pendek tidak diisi potongan', async () => {
  const long = `${'Kalimat pertama yang cukup panjang. '.repeat(10)}Penutup.`
  const shortBox = await runPlanner({ controls: [interestControl({ maxLength: 60 })], extra: { editedInterestAnswer: long } })
  const filled = String(shortBox.byId['c-why']?.value ?? '')
  assert.ok(filled.length > 0 && filled.length <= 60, `textarea dipotong: ${filled.length}`)
  const textBox = await runPlanner({ controls: [interestControl({ kind: 'text', maxLength: 60 })], ai: { actions: [] }, extra: { editedInterestAnswer: long } })
  assert.notEqual(textBox.byId['c-why']?.value, long, 'teks pendek tidak diisi nilai yang melebihi batas')
})

test('putaran kedua (retryHints): jawaban sunting tidak diisi ulang', async () => {
  const { byId } = await runPlanner({
    controls: [interestControl()],
    ai: { actions: [] },
    extra: { editedInterestAnswer: FIXED, retryHints: [{ controlId: 'c-why', reasons: ['value_mismatch'] }] },
  })
  assert.notEqual(byId['c-why']?.source, 'saved')
})

test('POST /api/extension/plan-form: jawaban sunting dari approval_requests.answers sampai ke rencana; kartu AI yang belum disunting tidak', async () => {
  const now = new Date('2026-12-04T03:00:00Z')
  const future = new Date('2026-12-05T03:00:00Z').toISOString()
  const edited = (applyAnswerEdit(fx.answers, { question: fx.interestQuestion, answer: FIXED }) as any).answers
  const approvals = [
    { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1', answers: edited },
    { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2', answers: fx.answers },
  ]
  const store = makeExtensionTestDb({
    approval_requests: approvals.map((a) => ({ ...a, user_id: USER_ID, job_id: 'job-1', application_id: 'app-1', status: 'approved', expires_at: future, cover_letter: 'Surat' })),
    jobs: [{ id: 'job-1', title: 'IT Tester', company: 'Team Online', description: 'QA role', platform_source: 'kalibrr', external_url: 'https://www.kalibrr.com/c/team-online/jobs/1' }],
    profiles: [{ id: USER_ID, full_name: 'Budi Uji', location: 'Yogyakarta, Indonesia' }],
    user_automation_settings: [{ user_id: USER_ID, email: 'budi.uji@contoh.test', use_ai: true }],
    user_form_answers: [],
  })
  const planner = new ExtensionPlanner(async () => ({ model: 'mock', text: JSON.stringify(aiPlainFills('c-why')) }), () => now.getTime())
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, planner, now: () => now.getTime() })
  const { token } = (await app.inject({ method: 'POST', url: '/api/extension/token' })).json()
  const planFor = async (approvalId: string) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/extension/plan-form',
      headers: { authorization: `Bearer ${token}` },
      payload: { approvalId, pageUrl: 'https://www.kalibrr.com/c/team-online/jobs/1/apply', controls: [interestControl()] },
    })
    assert.equal(res.statusCode, 200, res.body)
    return res.json().actions.find((a: any) => a.controlId === 'c-why')
  }

  const withEdit = await planFor(approvals[0].id)
  assert.equal(withEdit.value, FIXED)
  assert.equal(withEdit.source, 'saved')

  const withoutEdit = await planFor(approvals[1].id)
  assert.equal(withoutEdit.source, 'ai')
})
