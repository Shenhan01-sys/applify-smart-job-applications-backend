import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runPlanner } from './helpers/plannerHarness.ts'

// STATUS UAT-030: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/extension-planner-job-aware-uat030.test.ts) | E2E BELUM
//
// UAT-030 gelombang 2 (REQ-071): jawaban tersimpan untuk teks bebas yang khusus perusahaan tidak dipakai di lowongan lain. Jawaban
// tersimpan dan label asli dari `user_form_answers` produksi; lowongan tujuan dibedakan lewat perusahaan di baris `jobs`.

const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/uat029-030-saved-answers-production.json', import.meta.url), 'utf8'))
const S = FIXTURE.saved
const FRESH = 'FRESH: Saya menulis jawaban ini khusus untuk lowongan ini dari profil saya.'
const COVER_NOTE = 'Dear Grab hiring team, I am applying for Senior Software Engineer, Mobile (Android). I enjoy building reliable consumer apps.'

const ta = (controlId: string, label: string, extra: Record<string, unknown> = {}) => ({
  controlId,
  kind: 'textarea',
  label,
  required: true,
  sectionHeading: 'Additional Questions',
  ...extra,
})
const ACME = { title: 'Data Analyst', company: 'Acme Corp', location: 'Jakarta' }
const GRAB = { title: 'Senior Software Engineer, Mobile (Android) - Consumer Experience', company: 'Grab', location: 'Singapore' }
const aiAll = (controls: Array<{ controlId: string }>) => ({ actions: controls.map((c) => ({ controlId: c.controlId, value: FRESH })) })

test('UAT-030: jawaban Decathlon tidak masuk ke pertanyaan motivasi Acme; model menulis baru untuk lowongan ini', async () => {
  const controls = [ta('a', 'Tell us what motivates you to apply for Acme Corp? // Ceritakan kepada kami apa yang memotivasi Anda untuk melamar di Acme Corp?')]
  const { byId, res } = await runPlanner({ controls, answers: [S.decathlon], job: ACME, ai: aiAll(controls) } as any)
  assert.equal(byId.a?.source, 'ai', JSON.stringify(res.actions))
  assert.equal(byId.a?.value, FRESH)
  assert.ok(!String(byId.a?.value).includes('Decathlon'))
})

test('UAT-030: pertanyaan Palantir dan pertanyaan Decathlon yang sama persis di perusahaan itu juga ditulis baru (teks motivasi)', async () => {
  const controls = [ta('p', S.palantir.question_label), ta('d', S.decathlon.question_label)]
  const { byId, res } = await runPlanner({ controls, answers: [S.palantir, S.decathlon], job: { title: 'Engineer', company: 'Palantir', location: 'Singapore' }, ai: aiAll(controls) } as any)
  assert.equal(byId.p?.source, 'ai')
  assert.equal(byId.d?.source, 'ai')
  assert.ok(res.skippedSavedAnswers?.some((s) => s.controlId === 'p' && s.reason === 'job_specific'), JSON.stringify(res.skippedSavedAnswers))
})

test('UAT-030: catatan pengantar "Dear Grab hiring team" tersimpan di label umum tidak dipakai di Acme', async () => {
  const controls = [ta('c', 'Cover note')]
  const coverNote = { question_key: 'cover note', question_label: 'Cover note', answer: COVER_NOTE }
  const { byId, res, requests } = await runPlanner({ controls, answers: [coverNote], job: ACME, ai: aiAll(controls) } as any)
  assert.equal(byId.c?.source, 'ai')
  assert.ok(res.skippedSavedAnswers?.some((s) => s.controlId === 'c' && s.reason === 'job_specific'), JSON.stringify(res.skippedSavedAnswers))
  // Entri itu juga tidak ditawarkan ke model sebagai token {{saved_answer_N}}.
  for (const r of requests) assert.ok(!r.user.includes('Dear Grab hiring team'), 'jawaban lowongan lain bocor ke prompt model')
})

test('UAT-030: model yang menyebut token jawaban tersimpan perusahaan lain ditahan; kolom menjadi pertanyaan atau jawaban baru', async () => {
  const controls = [ta('c', 'Cover note')]
  const coverNote = { question_key: 'cover note', question_label: 'Cover note', answer: COVER_NOTE }
  const { byId } = await runPlanner({ controls, answers: [coverNote], job: ACME, ai: { actions: [{ controlId: 'c', value: '{{saved_answer_1}}' }] } } as any)
  assert.equal(byId.c, undefined, JSON.stringify(byId))
})

test('UAT-030: catatan pengantar yang sama dipakai di lowongan Grab yang sama persis (perusahaan dan peran cocok)', async () => {
  const controls = [ta('c', 'Cover note')]
  const coverNote = { question_key: 'cover note', question_label: 'Cover note', answer: COVER_NOTE }
  const { byId } = await runPlanner({ controls, answers: [coverNote], job: GRAB, ai: aiAll(controls) } as any)
  assert.equal(byId.c?.value, COVER_NOTE)
  assert.equal(byId.c?.source, 'saved')
})

test('UAT-030: pesan minat Grab lama (kasus asli) tetap ditulis baru di lowongan Grab lain', async () => {
  const controls = [FIXTURE.controls.interestRequired]
  const { byId } = await runPlanner({
    controls,
    answers: [S.grabInterest],
    job: { title: 'Intern [GIP] - Tech Engineering', company: 'Grab', location: 'Singapore' },
    ai: aiAll([{ controlId: 'interest' }]),
  } as any)
  assert.equal(byId.interest?.source, 'ai')
  assert.ok(!String(byId.interest?.value).includes('Consumer Experience'))
})

test('UAT-030: jawaban umum milik pengguna (produksi) tetap dipakai ulang di perusahaan mana pun, termasuk yang menyebut proyek dan organisasinya', async () => {
  const controls = [ta('t', S.manualTesting.question_label), ta('k', S.posKebayaOma.question_label), ta('m', S.ampera.question_label)]
  const { byId } = await runPlanner({
    controls,
    answers: [S.manualTesting, S.posKebayaOma, S.ampera],
    job: ACME,
    work: [{ company_name: 'AMPERA', role_title: 'Founder and CEO', is_current: true, start_date: '2024-01-01' }],
    ai: aiAll(controls),
  } as any)
  assert.equal(byId.t?.source, 'saved')
  assert.equal(byId.k?.source, 'saved')
  assert.equal(byId.m?.source, 'saved')
  assert.equal(byId.m?.value, S.ampera.answer)
})

test('UAT-030: organisasi pengguna di tabel work_experiences tidak membuat jawabannya ditolak ("my role at AMPERA")', async () => {
  const controls = [ta('b', 'Tell us about your background')]
  const answer = 'My strongest preparation was my role at AMPERA, where I owned user acquisition.'
  const saved = [{ question_key: 'tell us about your background', question_label: 'Tell us about your background', answer }]
  const withHistory = await runPlanner({ controls, answers: saved, job: ACME, work: [{ company_name: 'AMPERA', role_title: 'Founder', is_current: true, start_date: '2024-01-01' }], ai: aiAll(controls) } as any)
  assert.equal(withHistory.byId.b?.value, answer)
  assert.equal(withHistory.byId.b?.source, 'saved')
  const withoutHistory = await runPlanner({ controls, answers: saved, job: ACME, ai: aiAll(controls) } as any)
  assert.equal(withoutHistory.byId.b?.source, 'ai', 'tanpa riwayat kerja, nama itu dianggap perusahaan tujuan lain')
})
