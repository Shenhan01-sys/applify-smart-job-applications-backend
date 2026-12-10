// Tes integrasi untuk ExtensionPlanner dan route plan-form: jawaban esai Why do you want to work at ... yang sudah disunting pengguna di kartu persetujuan dipakai apa adanya pada formulir, bukan ditimpa tulisan model.
// Aturan: hanya kolom minat pada posisi yang memakai jawaban sunting (surat lamaran, gaji, dan pertanyaan teknis tidak), panjang dipotong sesuai batas kolom, dan putaran kedua tidak mengisi ulang. Model AI dipalsukan dengan balasan tetap. Jalankan dengan npx tsx --test pada berkas tes ini.
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { readFileSync } from 'node:fs'  // Impor readFileSync dari node:fs
import { ExtensionPlanner } from '../services/extension-planner.js'  // Impor ExtensionPlanner dari ../services/extension-planner.js
import { applyAnswerEdit } from '../services/approval-answer-edit.js'  // Impor applyAnswerEdit dari ../services/approval-answer-edit.js
import { runPlanner } from './helpers/plannerHarness.ts'  // Impor runPlanner dari ./helpers/plannerHarness.ts
import { buildApp, makeExtensionTestDb, USER_ID } from './extension-test-db.js'  // Impor buildApp, makeExtensionTestDb, USER_ID dari ./extension-test-db.js

// STATUS UAT-062: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/extension-planner-edited-interest.test.ts) | E2E BELUM
/**
 * UAT-062, jalur kirim lewat ekstensi: jawaban "mengapa tertarik" yang pengguna sunting di kartu persetujuan harus yang masuk
 * ke formulir. Dulu perencana tidak membaca approval_requests.answers sama sekali; kolom itu hanya pratinjau, dan formulir diisi
 * dari jawaban model sendiri (yang bisa mengulang klaim berlebih "fluent in English and Indonesian"). Kartu dan klaim berlebih
 * dari baris production Team Online (tests/fixtures/uat062-team-online-answers.json).
 */
const fx = JSON.parse(readFileSync(new URL('./fixtures/uat062-team-online-answers.json', import.meta.url), 'utf8'))
const FIXED = 'I am interested in this QA role because it matches my background in building reliable, well-tested systems.'  // Konstanta data uji FIXED
const AI_TEXT = `I like testing. ${fx.overclaim}.`  // Konstanta data uji AI_TEXT
// REQ-071 G1 (UAT-060): klaim berlebih "fluent in English and Indonesian" tidak lagi lolos ke formulir (ditulis ulang sesuai tingkat
// bahasa di profil, atau ditolak bila profil tidak punya data bahasa), jadi tes perilaku lama "kolom diisi tulisan model" memakai
// teks tanpa klaim bahasa. Perilaku klaim berlebih diuji di tests/extension-planner-claim-guards.test.ts.
const AI_PLAIN = 'I like testing and I care about reliable software.'
const INTEREST_LABEL = 'Why do you want to work at Team Online?'  // Konstanta data uji INTEREST_LABEL

const interestControl = (extra: Record<string, unknown> = {}) => ({ controlId: 'c-why', kind: 'textarea', label: INTEREST_LABEL, required: true, ...extra })  // Pembuat kontrol minat pada posisi
const aiFills = (...ids: string[]) => ({ actions: ids.map((controlId) => ({ controlId, value: AI_TEXT })) })  // Pembuat balasan AI untuk beberapa kolom (dengan nilai)
const aiPlainFills = (...ids: string[]) => ({ actions: ids.map((controlId) => ({ controlId, value: AI_PLAIN })) })  // Pembuat balasan AI polos

// Tes: jawaban disunting; kolom Why do you want to work at diisi teks pengguna apa adanya
test('jawaban disunting: kolom "Why do you want to work at ..." diisi teks pengguna apa adanya, bukan tulisan model', async () => {
  const { byId, res } = await runPlanner({  // Jalankan planner
    controls: [interestControl()],
    ai: aiFills('c-why'),
    extra: { editedInterestAnswer: FIXED },
  })
  assert.equal(byId['c-why']?.value, FIXED)  // Cek: byId['c-why']?.value sama dengan FIXED
  assert.equal(byId['c-why']?.source, 'saved')  // Cek: byId['c-why']?.source sama dengan 'saved'
  assert.ok(!res.actions.some((a: any) => String(a.value).includes(fx.overclaim)), 'klaim berlebih tidak ikut terkirim')  // Cek: res.actions.some((a: any) => String(a.value).includes(fx.overclaim)) bernilai salah (klaim berlebih tidak ikut terkirim)
  assert.equal(res.pendingQuestions.length, 0)  // Cek: res.pendingQuestions.length sama dengan 0
})

// Tes: tanpa jawaban sunting perilaku lama; kolom diisi tulisan model (sumber ai)
test('tanpa jawaban sunting: perilaku lama, kolom diisi tulisan model (sumber ai)', async () => {
  const { byId } = await runPlanner({ controls: [interestControl()], ai: aiPlainFills('c-why') })  // Jalankan planner
  assert.equal(byId['c-why']?.source, 'ai')  // Cek: byId['c-why']?.source sama dengan 'ai'
  assert.notEqual(byId['c-why']?.value, FIXED)  // Cek: byId['c-why']?.value tidak sama dengan FIXED
})

// Tes: label berbahasa Indonesia dan variasi umum juga dikenali; kolom input teks pendek ikut
test('label berbahasa Indonesia dan variasi umum juga dikenali; kolom input teks pendek ikut, selama muat', async () => {
  const labels = ['Mengapa Anda tertarik dengan posisi ini?', 'Why are you interested in this role?', 'Why do you want to join us?', 'Motivation']  // Daftar label
  for (const label of labels) {  // Untuk tiap label
    const { byId } = await runPlanner({  // Jalankan planner
      controls: [interestControl({ label, kind: 'textarea' })],
      ai: aiFills('c-why'),
      extra: { editedInterestAnswer: FIXED },
    })
    assert.equal(byId['c-why']?.value, FIXED, label)  // Cek: byId['c-why']?.value sama dengan FIXED
  }
  const { byId } = await runPlanner({ controls: [interestControl({ kind: 'text' })], extra: { editedInterestAnswer: FIXED } })  // Jalankan planner untuk kolom teks pendek
  assert.equal(byId['c-why']?.value, FIXED)  // Cek: byId['c-why']?.value sama dengan FIXED
})

// Tes: kolom lain tidak ikut; surat lamaran, gaji, dan pertanyaan teknis tidak diisi jawaban sunting
test('kolom lain tidak ikut: surat lamaran, gaji, dan pertanyaan teknis tidak diisi jawaban "mengapa tertarik"', async () => {
  const { byId } = await runPlanner({  // Jalankan planner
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
  assert.equal(byId['c-why']?.value, FIXED)  // Cek: byId['c-why']?.value sama dengan FIXED
  for (const id of ['c-cover', 'c-surat', 'c-tech', 'c-salary']) {  // Untuk tiap kolom lain
    assert.notEqual(byId[id]?.value, FIXED, id)  // Cek: byId[id]?.value tidak sama dengan FIXED
  }
})

// Tes: batas panjang kolom; textarea dipotong di batas kalimat, kolom teks pendek yang terpotong
test('batas panjang kolom: textarea dipotong di batas kalimat, kolom teks pendek yang terlalu pendek tidak diisi potongan', async () => {
  const long = `${'Kalimat pertama yang cukup panjang. '.repeat(10)}Penutup.`  // Jawaban panjang
  const shortBox = await runPlanner({ controls: [interestControl({ maxLength: 60 })], extra: { editedInterestAnswer: long } })  // Kolom dengan batas 60
  const filled = String(shortBox.byId['c-why']?.value ?? '')  // Isi kolom
  assert.ok(filled.length > 0 && filled.length <= 60, `textarea dipotong: ${filled.length}`)  // Cek: filled.length > 0 && filled.length <= 60 bernilai benar
  const textBox = await runPlanner({ controls: [interestControl({ kind: 'text', maxLength: 60 })], ai: { actions: [] }, extra: { editedInterestAnswer: long } })  // Kolom teks dengan batas panjang
  assert.notEqual(textBox.byId['c-why']?.value, long, 'teks pendek tidak diisi nilai yang melebihi batas')  // Cek: textBox.byId['c-why']?.value tidak sama dengan long (teks pendek tidak diisi nilai yang melebihi batas)
})

// Tes: putaran kedua (retryHints) jawaban sunting tidak diisi ulang
test('putaran kedua (retryHints): jawaban sunting tidak diisi ulang', async () => {
  const { byId } = await runPlanner({  // Jalankan planner
    controls: [interestControl()],
    ai: { actions: [] },
    extra: { editedInterestAnswer: FIXED, retryHints: [{ controlId: 'c-why', reasons: ['value_mismatch'] }] },
  })
  assert.notEqual(byId['c-why']?.source, 'saved')  // Cek: byId['c-why']?.source tidak sama dengan 'saved'
})

// Tes: POST /api/extension/plan-form menerima jawaban sunting dari approval_requests.answers
test('POST /api/extension/plan-form: jawaban sunting dari approval_requests.answers sampai ke rencana; kartu AI yang belum disunting tidak', async () => {
  const now = new Date('2026-12-04T03:00:00Z')  // Waktu acuan
  const future = new Date('2026-12-05T03:00:00Z').toISOString()  // Kedaluwarsa besok
  const edited = (applyAnswerEdit(fx.answers, { question: fx.interestQuestion, answer: FIXED }) as any).answers  // Kartu jawaban dengan sunting pengguna
  const approvals = [  // Dua persetujuan, satu disunting
    { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1', answers: edited },
    { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2', answers: fx.answers },
  ]
  const store = makeExtensionTestDb({  // Siapkan database palsu di memori
    approval_requests: approvals.map((a) => ({ ...a, user_id: USER_ID, job_id: 'job-1', application_id: 'app-1', status: 'approved', expires_at: future, cover_letter: 'Surat' })),
    jobs: [{ id: 'job-1', title: 'IT Tester', company: 'Team Online', description: 'QA role', platform_source: 'kalibrr', external_url: 'https://www.kalibrr.com/c/team-online/jobs/1' }],
    profiles: [{ id: USER_ID, full_name: 'Budi Uji', location: 'Yogyakarta, Indonesia' }],
    user_automation_settings: [{ user_id: USER_ID, email: 'budi.uji@contoh.test', use_ai: true }],
    user_form_answers: [],
  })
  const planner = new ExtensionPlanner(async () => ({ model: 'mock', text: JSON.stringify(aiPlainFills('c-why')) }), () => now.getTime())  // Planner dengan model palsu
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, planner, now: () => now.getTime() })  // Aplikasi ekstensi uji
  const { token } = (await app.inject({ method: 'POST', url: '/api/extension/token' })).json()  // Token ekstensi
  const planFor = async (approvalId: string) => {  // Pembantu: minta rencana untuk satu persetujuan
    const res = await app.inject({  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
      method: 'POST',
      url: '/api/extension/plan-form',
      headers: { authorization: `Bearer ${token}` },
      payload: { approvalId, pageUrl: 'https://www.kalibrr.com/c/team-online/jobs/1/apply', controls: [interestControl()] },
    })
    assert.equal(res.statusCode, 200, res.body)  // Cek: res.statusCode sama dengan 200
    return res.json().actions.find((a: any) => a.controlId === 'c-why')
  }

  const withEdit = await planFor(approvals[0].id)  // Persetujuan dengan sunting
  assert.equal(withEdit.value, FIXED)  // Cek: withEdit.value sama dengan FIXED
  assert.equal(withEdit.source, 'saved')  // Cek: withEdit.source sama dengan 'saved'

  const withoutEdit = await planFor(approvals[1].id)  // Persetujuan tanpa sunting
  assert.equal(withoutEdit.source, 'ai')  // Cek: withoutEdit.source sama dengan 'ai'
})
