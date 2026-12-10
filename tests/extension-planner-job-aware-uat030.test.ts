// Tes integrasi untuk ExtensionPlanner dan jawaban tersimpan sadar-lowongan: jawaban pertanyaan motivasi milik satu perusahaan tidak boleh dipakai di lowongan perusahaan lain, sedangkan jawaban umum milik pengguna tetap dipakai ulang.
// Data jawaban tersimpan dari fixture JSON bentuk nyata produksi (tidak diubah). Model dipalsukan. Padanan Laravel: feature test dengan fixture. Jalankan dengan npx tsx --test pada berkas tes ini.
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { readFileSync } from 'node:fs'  // Impor readFileSync dari node:fs
import { runPlanner } from './helpers/plannerHarness.ts'  // Impor runPlanner dari ./helpers/plannerHarness.ts

// STATUS UAT-030: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/extension-planner-job-aware-uat030.test.ts) | E2E BELUM
//
// UAT-030 gelombang 2 (REQ-071): jawaban tersimpan untuk teks bebas yang khusus perusahaan tidak dipakai di lowongan lain. Jawaban
// tersimpan dan label asli dari `user_form_answers` produksi; lowongan tujuan dibedakan lewat perusahaan di baris `jobs`.

const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/uat029-030-saved-answers-production.json', import.meta.url), 'utf8'))  // Baca fixture jawaban tersimpan
const S = FIXTURE.saved  // Bagian jawaban tersimpan
const FRESH = 'FRESH: Saya menulis jawaban ini khusus untuk lowongan ini dari profil saya.'  // Konstanta data uji FRESH
const COVER_NOTE = 'Dear Grab hiring team, I am applying for Senior Software Engineer, Mobile (Android). I enjoy building reliable consumer apps.'  // Konstanta data uji COVER_NOTE

const ta = (controlId: string, label: string, extra: Record<string, unknown> = {}) => ({  // Pembuat kontrol textarea
  controlId,
  kind: 'textarea',
  label,
  required: true,
  sectionHeading: 'Additional Questions',
  ...extra,
})
const ACME = { title: 'Data Analyst', company: 'Acme Corp', location: 'Jakarta' }  // Lowongan Acme (data analyst)
const GRAB = { title: 'Senior Software Engineer, Mobile (Android) - Consumer Experience', company: 'Grab', location: 'Singapore' }  // Lowongan Grab
const aiAll = (controls: Array<{ controlId: string }>) => ({ actions: controls.map((c) => ({ controlId: c.controlId, value: FRESH })) })  // Pembuat balasan model untuk semua kontrol

// Tes: jawaban perusahaan lain tidak masuk ke pertanyaan motivasi Acme; model menulis baru
test('UAT-030: jawaban Decathlon tidak masuk ke pertanyaan motivasi Acme; model menulis baru untuk lowongan ini', async () => {
  const controls = [ta('a', 'Tell us what motivates you to apply for Acme Corp? // Ceritakan kepada kami apa yang memotivasi Anda untuk melamar di Acme Corp?')]
  const { byId, res } = await runPlanner({ controls, answers: [S.decathlon], job: ACME, ai: aiAll(controls) } as any)  // Jalankan planner
  assert.equal(byId.a?.source, 'ai', JSON.stringify(res.actions))  // Cek: byId.a?.source sama dengan 'ai'
  assert.equal(byId.a?.value, FRESH)  // Cek: byId.a?.value sama dengan FRESH
  assert.ok(!String(byId.a?.value).includes('Decathlon'))  // Cek: String(byId.a?.value).includes('Decathlon') bernilai salah
})

// Tes: pertanyaan serupa di perusahaan berbeda dipisah per perusahaan
test('UAT-030: pertanyaan Palantir dan pertanyaan Decathlon yang sama persis di perusahaan itu juga ditulis baru (teks motivasi)', async () => {
  const controls = [ta('p', S.palantir.question_label), ta('d', S.decathlon.question_label)]  // Daftar kontrol
  const { byId, res } = await runPlanner({ controls, answers: [S.palantir, S.decathlon], job: { title: 'Engineer', company: 'Palantir', location: 'Singapore' }, ai: aiAll(controls) } as any)  // Jalankan planner
  assert.equal(byId.p?.source, 'ai')  // Cek: byId.p?.source sama dengan 'ai'
  assert.equal(byId.d?.source, 'ai')  // Cek: byId.d?.source sama dengan 'ai'
  assert.ok(res.skippedSavedAnswers?.some((s) => s.controlId === 'p' && s.reason === 'job_specific'), JSON.stringify(res.skippedSavedAnswers))
})

// Tes: catatan pengantar yang menyebut perusahaan lain tersimpan di label umum tidak dipakai di lowongan lain
test('UAT-030: catatan pengantar "Dear Grab hiring team" tersimpan di label umum tidak dipakai di Acme', async () => {
  const controls = [ta('c', 'Cover note')]  // Daftar kontrol
  const coverNote = { question_key: 'cover note', question_label: 'Cover note', answer: COVER_NOTE }  // Jawaban tersimpan catatan pengantar
  const { byId, res, requests } = await runPlanner({ controls, answers: [coverNote], job: ACME, ai: aiAll(controls) } as any)  // Jalankan planner
  assert.equal(byId.c?.source, 'ai')  // Cek: byId.c?.source sama dengan 'ai'
  assert.ok(res.skippedSavedAnswers?.some((s) => s.controlId === 'c' && s.reason === 'job_specific'), JSON.stringify(res.skippedSavedAnswers))
  // Entri itu juga tidak ditawarkan ke model sebagai token {{saved_answer_N}}.
  for (const r of requests) assert.ok(!r.user.includes('Dear Grab hiring team'), 'jawaban lowongan lain bocor ke prompt model')
})

// Tes: model yang menyebut token jawaban tersimpan perusahaan lain ditahan
test('UAT-030: model yang menyebut token jawaban tersimpan perusahaan lain ditahan; kolom menjadi pertanyaan atau jawaban baru', async () => {
  const controls = [ta('c', 'Cover note')]  // Daftar kontrol
  const coverNote = { question_key: 'cover note', question_label: 'Cover note', answer: COVER_NOTE }  // Jawaban tersimpan catatan pengantar
  const { byId } = await runPlanner({ controls, answers: [coverNote], job: ACME, ai: { actions: [{ controlId: 'c', value: '{{saved_answer_1}}' }] } } as any)  // Jalankan planner
  assert.equal(byId.c, undefined, JSON.stringify(byId))  // Cek: byId.c sama dengan undefined
})

// Tes: catatan pengantar yang sama dipakai di lowongan Grab yang sama persis
test('UAT-030: catatan pengantar yang sama dipakai di lowongan Grab yang sama persis (perusahaan dan peran cocok)', async () => {
  const controls = [ta('c', 'Cover note')]  // Daftar kontrol
  const coverNote = { question_key: 'cover note', question_label: 'Cover note', answer: COVER_NOTE }  // Jawaban tersimpan
  const { byId } = await runPlanner({ controls, answers: [coverNote], job: GRAB, ai: aiAll(controls) } as any)  // Jalankan planner
  assert.equal(byId.c?.value, COVER_NOTE)  // Cek: byId.c?.value sama dengan COVER_NOTE
  assert.equal(byId.c?.source, 'saved')  // Cek: byId.c?.source sama dengan 'saved'
})

// Tes: pesan minat Grab lama tetap ditulis baru di lowongan Grab lain
test('UAT-030: pesan minat Grab lama (kasus asli) tetap ditulis baru di lowongan Grab lain', async () => {
  const controls = [FIXTURE.controls.interestRequired]  // Daftar kontrol
  const { byId } = await runPlanner({  // Jalankan planner
    controls,
    answers: [S.grabInterest],
    job: { title: 'Intern [GIP] - Tech Engineering', company: 'Grab', location: 'Singapore' },
    ai: aiAll([{ controlId: 'interest' }]),
  } as any)
  assert.equal(byId.interest?.source, 'ai')  // Cek: byId.interest?.source sama dengan 'ai'
  assert.ok(!String(byId.interest?.value).includes('Consumer Experience'))  // Cek: String(byId.interest?.value).includes('Consumer Experience') bernilai salah
})

// Tes: jawaban umum milik pengguna tetap dipakai ulang di perusahaan mana pun
test('UAT-030: jawaban umum milik pengguna (produksi) tetap dipakai ulang di perusahaan mana pun, termasuk yang menyebut proyek dan organisasinya', async () => {
  const controls = [ta('t', S.manualTesting.question_label), ta('k', S.posKebayaOma.question_label), ta('m', S.ampera.question_label)]  // Daftar kontrol
  const { byId } = await runPlanner({  // Jalankan planner
    controls,
    answers: [S.manualTesting, S.posKebayaOma, S.ampera],
    job: ACME,
    work: [{ company_name: 'AMPERA', role_title: 'Founder and CEO', is_current: true, start_date: '2024-01-01' }],
    ai: aiAll(controls),
  } as any)
  assert.equal(byId.t?.source, 'saved')  // Cek: byId.t?.source sama dengan 'saved'
  assert.equal(byId.k?.source, 'saved')  // Cek: byId.k?.source sama dengan 'saved'
  assert.equal(byId.m?.source, 'saved')  // Cek: byId.m?.source sama dengan 'saved'
  assert.equal(byId.m?.value, S.ampera.answer)  // Cek: byId.m?.value sama dengan S.ampera.answer
})

// Tes: nama organisasi pengguna di riwayat kerja tidak membuat jawabannya ditahan
test('UAT-030: organisasi pengguna di tabel work_experiences tidak membuat jawabannya ditolak ("my role at AMPERA")', async () => {
  const controls = [ta('b', 'Tell us about your background')]  // Daftar kontrol
  const answer = 'My strongest preparation was my role at AMPERA, where I owned user acquisition.'  // Jawaban dengan nama organisasi
  const saved = [{ question_key: 'tell us about your background', question_label: 'Tell us about your background', answer }]  // Jawaban tersimpan
  const withHistory = await runPlanner({ controls, answers: saved, job: ACME, work: [{ company_name: 'AMPERA', role_title: 'Founder', is_current: true, start_date: '2024-01-01' }], ai: aiAll(controls) } as any)  // Dengan riwayat kerja
  assert.equal(withHistory.byId.b?.value, answer)  // Cek: withHistory.byId.b?.value sama dengan answer
  assert.equal(withHistory.byId.b?.source, 'saved')  // Cek: withHistory.byId.b?.source sama dengan 'saved'
  const withoutHistory = await runPlanner({ controls, answers: saved, job: ACME, ai: aiAll(controls) } as any)  // Tanpa riwayat kerja
  assert.equal(withoutHistory.byId.b?.source, 'ai', 'tanpa riwayat kerja, nama itu dianggap perusahaan tujuan lain')  // Cek: withoutHistory.byId.b?.source sama dengan 'ai' (tanpa riwayat kerja, nama itu dianggap perusahaan tujuan lain)
})
