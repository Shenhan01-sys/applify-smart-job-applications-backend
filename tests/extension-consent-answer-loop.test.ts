// Tes integrasi untuk loop jawaban persetujuan di planner ekstensi (services/extension-planner.ts) dan route jawaban: kotak persetujuan Q1 (pemrosesan data) dicentang otomatis, Q2 (YES atau NO) dijawab pengguna lewat panel, lalu dipakai lagi pada isi ulang.
// Aturan penting: jawaban menolak (NO, Tidak setuju) tidak pernah mencentang persetujuan; model AI tidak pernah menjawab pertanyaan persetujuan YES atau NO; jawaban terbaru menang; jawaban untuk satu persetujuan tidak dipakai di persetujuan lain.
// Database dipalsukan dengan makeExtensionTestDb dan model AI dengan fungsi yang membalas teks tetap. Padanan Laravel: feature test dengan session atau cache jawaban. Jalankan: npx tsx --test tests/extension-consent-answer-loop.test.ts
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import {  // Impor fungsi persetujuan dari planner
  CONSENT_ANSWER_PREFIX,  // Impor CONSENT_ANSWER_PREFIX
  ExtensionPlanner,  // Impor ExtensionPlanner
  affirmativeConsentOption,  // Impor affirmativeConsentOption
  consentAnswerKey,  // Impor consentAnswerKey
  fnv1a32Hex,  // Impor fnv1a32Hex
  isConsentChoice,  // Impor isConsentChoice
  legacyConsentAnswerKey,  // Impor legacyConsentAnswerKey
  questionKey,  // Impor questionKey
  sanitizeExtensionControls,  // Impor sanitizeExtensionControls
} from '../services/extension-planner.js'  // Sumber impor: ../services/extension-planner.js
import { buildApp, issueToken, makeExtensionTestDb, USER_ID } from './extension-test-db.js'  // Impor buildApp, issueToken, makeExtensionTestDb, USER_ID dari ./extension-test-db.js

// ---------------------------------------------------------------------------------------------------------------
// Uji UAT P01 (30 November 2026): Workable Amartha, persetujuan 652a1e41-f0c3-46af-816b-34237a89c3af.
// Agen menanyakan "2 pertanyaan" persetujuan yang sama berulang kali walau pengguna sudah menjawab, di panel ekstensi
// maupun di kartu "Agen butuh jawabanmu" halaman Persetujuan.
//
// Akar masalah yang dibuktikan di sini:
//  H1  kartu menulis jawaban persetujuan ke bank umum (kunci biasa), perencana hanya membaca kunci terikat `consent:`.
//  H2  jalur panel menyimpan label persetujuan (juga pertanyaan YES/NO) di kunci terikat, perencana membaca radio dua
//      pilihan hanya dari bank umum, jadi YES/NO tidak pernah ditemukan.
//  H3  kunci terikat dipotong ke 200 karakter bersama awalannya (155 karakter pertanyaan): dua paragraf persetujuan
//      yang awalnya sama saling menimpa satu baris.
//  H5  putaran kedua (retryHints) tidak pernah menjawab persetujuan; hanya `actions` putaran itu yang dipakai ekstensi.
// ---------------------------------------------------------------------------------------------------------------

const NOW = new Date('2026-11-30T10:20:00Z')  // Waktu acuan tetap
const FUTURE = '2026-12-01T10:20:00Z'  // Konstanta data uji FUTURE
const APPROVAL = '652a1e41-f0c3-46af-816b-34237a89c3af'  // Konstanta data uji APPROVAL
const OTHER_APPROVAL = '0a0a0a0a-0b0b-4c0c-8d0d-0e0e0e0e0e0e'  // Konstanta data uji OTHER_APPROVAL
const APPROVAL_CREATED = '2026-11-30T10:00:00Z'  // Konstanta data uji APPROVAL_CREATED
/** Persetujuan lain milik pengguna yang sama, dibuat SESUDAH jawaban kartu P01 (10:28:54). */
const OTHER_CREATED = '2026-11-30T10:40:00Z'
const PAGE = 'https://apply.workable.com/amartha/j/EF9825C989/apply/'  // Konstanta data uji PAGE
const OTHER_PAGE = 'https://apply.workable.com/other/j/AAAA/apply/'  // Konstanta data uji OTHER_PAGE

/** Label kelompok Q1 persis seperti dikirim ekstensi (150 karakter), dan teks pilihan satu-satunya (dipotong 120 oleh backend). */
const Q1_LABEL =
  'By submitting this application, I acknowledge and consent to Amartha’s HR Team processing and using my personal data for recruitment purposes, includi'
const Q1_OPTION = 'By submitting this application, I acknowledge and consent to Amartha’s HR Team processing and using my personal data for'  // Konstanta data uji Q1_OPTION
/** Label Q2 (radio YA/TIDAK) persis seperti dikirim ekstensi (300 karakter). */
const Q2_LABEL =
  '*By submitting this application, I acknowledge and consent to Amartha’s HR Team processing and using my personal data for recruitment purposes, including conducting background checks as part of the Know Your Customer (KYC) process. These checks may include financial checks and digital footprint scre'

const base = (over: Record<string, unknown> = {}) => ({  // Pembuat kontrol formulir dasar
  controlId: 'c1',
  kind: 'text',
  label: 'Kolom',
  groupLabel: '',
  name: '',
  placeholder: '',
  inputType: 'text',
  required: true,
  options: [],
  currentValue: '',
  ...over,
})
const q1Control = (over: Record<string, unknown> = {}) =>  // Kontrol Q1: persetujuan pemrosesan data (radio satu pilihan)
  base({ controlId: 'rg_7', kind: 'radio', inputType: 'radio', label: Q1_LABEL, groupLabel: Q1_LABEL, options: [Q1_OPTION], ...over })
const q2Control = (over: Record<string, unknown> = {}) =>  // Kontrol Q2: pertanyaan YES atau NO
  base({ controlId: 'rg_8', kind: 'radio', inputType: 'radio', label: Q2_LABEL, groupLabel: Q2_LABEL, options: ['YES', 'NO'], ...over })

type PlanReply = {  // Bentuk balasan rencana
  actions: Array<{ controlId: string; kind: string; value: unknown; source: string; autoConsent?: string }>
  pendingQuestions: Array<{ key: string; label: string; kind: string; reason?: string; options?: string[] }>
}

// Menyiapkan database, planner, aplikasi, token, dan pembantu jawaban
async function setup(opts: { aiText?: string } = {}) {
  const store = makeExtensionTestDb({  // Siapkan database palsu di memori
    approval_requests: [
      { id: APPROVAL, user_id: USER_ID, job_id: 'job-amartha', application_id: 'app-1', status: 'approved', expires_at: FUTURE, created_at: APPROVAL_CREATED },
      { id: OTHER_APPROVAL, user_id: USER_ID, job_id: 'job-other', application_id: 'app-2', status: 'approved', expires_at: FUTURE, created_at: OTHER_CREATED },
    ],
    jobs: [
      { id: 'job-amartha', title: 'Data Analyst', company: 'Amartha', platform_source: 'workable', external_url: PAGE, description: '', location: 'Jakarta' },
      { id: 'job-other', title: 'Backend', company: 'Other', platform_source: 'workable', external_url: OTHER_PAGE, description: '', location: 'Jakarta' },
    ],
    profiles: [{ id: USER_ID, full_name: 'Peserta Uji' }],
  })
  // Model yang berusaha menjawab persetujuan sendiri tidak boleh berpengaruh.
  const aiText = opts.aiText ?? '{"actions":[{"controlId":"rg_7","value":"x"},{"controlId":"rg_8","value":"YES"}]}'
  const planner = new ExtensionPlanner(async () => ({ model: 'm', text: aiText }), () => NOW.getTime())  // Planner dengan model palsu
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, planner, now: () => NOW.getTime() })  // Aplikasi ekstensi uji
  const token = await issueToken(app)  // Token ekstensi
  const headers = { authorization: `Bearer ${token}` }  // Header otorisasi
  /** Jalur panel ekstensi: POST /api/extension/answers dengan label seperti yang ditampilkan panel (maks 300 karakter). */
  const panelAnswer = (approvalId: string, label: string, value: string) =>
    app.inject({
      method: 'POST',
      url: '/api/extension/answers',
      headers,
      payload: { approvalId, answers: [{ key: questionKey(label), label: label.slice(0, 300), value }] } as any,
    })
  const planFor = async (approvalId: string, controls: unknown[], extra: Record<string, unknown> = {}) => {  // Pembantu: minta rencana untuk persetujuan dan kontrol tertentu
    const res = await app.inject({  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
      method: 'POST',
      url: '/api/extension/plan-form',
      headers,
      payload: { approvalId, pageUrl: approvalId === OTHER_APPROVAL ? OTHER_PAGE : PAGE, controls, ...extra } as any,
    })
    assert.equal(res.statusCode, 200, res.body)  // Cek: res.statusCode sama dengan 200
    return res.json() as PlanReply
  }
  /**
   * Jalur kartu LAMA ("Agen butuh jawabanmu", frontend `saveAnswers` sebelum perbaikan): upsert ke `user_form_answers`
   * dengan kunci = `question.key` dari log, tanpa awalan persetujuan, sehingga masuk bank umum.
   */
  const legacyCardAnswer = (q: { key: string; label: string }, answer: string, updatedAt = '2026-11-30T10:28:54Z') => {
    store.tables.user_form_answers.push({ user_id: USER_ID, question_key: q.key.slice(0, 200), question_label: q.label.slice(0, 400), answer, updated_at: updatedAt })
  }
  return { store, panelAnswer, planFor, legacyCardAnswer }
}

const keyOf = (reply: PlanReply, label: string) => reply.pendingQuestions.find((q) => q.label === label)?.key ?? ''  // Pembantu: kunci pertanyaan dari labelnya
const summary = (reply: PlanReply) => reply.actions.map((a) => [a.controlId, a.value, a.source])  // Pembantu: ringkasan aksi
// REQ-065 (4 Des 2026): Q1 ("... processing and using my personal data for recruitment purposes") adalah persetujuan pemrosesan data wajib
// yang dicentang otomatis bila pengguna belum menjawabnya; aksi itu bertanda `autoConsent`. Tes jalur jawaban pengguna memeriksa aksi
// pengguna saja, jadi aksi otomatis disaring.
const userApplied = (reply: Pick<PlanReply, 'actions'>) => summary({ ...reply, actions: reply.actions.filter((a) => !a.autoConsent) } as PlanReply)
const BOTH_APPLIED = [  // Aksi yang diharapkan: kedua persetujuan terisi
  ['rg_7', Q1_OPTION, 'saved'],
  ['rg_8', 'YES', 'saved'],
]

// Tes: pertama kali Q1 dicentang otomatis dan Q2 menjadi pertanyaan untuk pengguna
test('P01: pertama kali Q1 (persetujuan pemrosesan data, radio satu pilihan) dicentang otomatis (REQ-065); Q2 (YA/TIDAK, termasuk pemeriksaan latar belakang) tetap pertanyaan persetujuan; model tidak menjawabnya', async () => {
  const { planFor } = await setup()  // Siapkan
  const first = await planFor(APPROVAL, [q1Control(), q2Control()])  // Rencana pertama
  assert.deepEqual(first.actions, [{ controlId: 'rg_7', kind: 'radio', value: Q1_OPTION, source: 'fact', autoConsent: 'data_processing' }])
  assert.deepEqual(first.pendingQuestions.map((q) => [q.label, q.kind, q.reason]), [[Q2_LABEL, 'radio', 'consent']])
})

// Tes: kunci yang dilaporkan sama dengan kunci panel dan perencana; kunci Q1 dan Q2 berbeda
test('H3: kunci yang dilaporkan sama dengan kunci panel dan perencana; kunci terikat Q1 dan Q2 berbeda, muat 200 karakter, tanpa saling menimpa', async () => {
  const { planFor } = await setup()  // Siapkan
  const first = await planFor(APPROVAL, [q1Control(), q2Control()])  // Rencana pertama
  assert.equal(keyOf(first, Q1_LABEL), '', 'Q1 dicentang otomatis (REQ-065), jadi tidak dilaporkan sebagai pertanyaan')
  assert.equal(keyOf(first, Q2_LABEL), questionKey(Q2_LABEL))  // Cek: keyOf(first, Q2_LABEL) sama dengan questionKey(Q2_LABEL)
  const k1 = consentAnswerKey(APPROVAL, questionKey(Q1_LABEL))  // Kunci jawaban Q1
  const k2 = consentAnswerKey(APPROVAL, questionKey(Q2_LABEL))  // Kunci jawaban Q2
  assert.notEqual(k1, k2)  // Cek: k1 tidak sama dengan k2
  assert.ok(k1.length <= 200 && k2.length === 200, `${k1.length} ${k2.length}`)  // Cek: k1.length <= 200 && k2.length === 200 bernilai benar
  // Q1 muat apa adanya (bentuk sama dengan baris produksi 1); Q2 yang terpotong memakai sidik, bukan potongan buta.
  assert.equal(k1, `${CONSENT_ANSWER_PREFIX}${APPROVAL}:${questionKey(Q1_LABEL)}`)
  assert.equal(k2.slice(-9), `~${fnv1a32Hex(questionKey(Q2_LABEL))}`)  // Cek: k2.slice(-9) sama dengan `~${fnv1a32Hex(questionKey(Q2_LABEL))}`
  assert.notEqual(k2, legacyConsentAnswerKey(APPROVAL, questionKey(Q2_LABEL)))  // Cek: k2 tidak sama dengan legacyConsentAnswerKey(APPROVAL, questionKey(Q2_LABEL))
})

// Tes: dua paragraf persetujuan panjang dengan awal sama menyimpan baris terikat berbeda
test('H3: dua paragraf persetujuan panjang yang awalnya sama menyimpan baris terikat berbeda dan tidak saling menimpa', async () => {
  const { store, panelAnswer, planFor } = await setup()  // Siapkan
  const shared = 'I acknowledge and consent to the processing of my personal data by Amartha HR for recruitment purposes and for the background checks described below in this notice'  // Awal teks yang sama
  const labelA = `${shared} Part A employment history`  // Label A
  const labelB = `${shared} Part B criminal records`  // Label B
  const boxA = base({ controlId: 'k_a', kind: 'checkbox', inputType: 'checkbox', label: labelA })  // Kotak A
  const boxB = base({ controlId: 'k_b', kind: 'checkbox', inputType: 'checkbox', label: labelB })  // Kotak B
  assert.equal((await panelAnswer(APPROVAL, labelA, 'Yes')).statusCode, 200)  // Cek: (await panelAnswer(APPROVAL, labelA, 'Yes')).statusCode sama dengan 200
  assert.equal((await panelAnswer(APPROVAL, labelB, 'Yes')).statusCode, 200)  // Cek: (await panelAnswer(APPROVAL, labelB, 'Yes')).statusCode sama dengan 200
  assert.equal(store.tables.user_form_answers.length, 2, 'dua baris, bukan satu baris yang ditimpa')  // Cek: store.tables.user_form_answers.length sama dengan 2 (dua baris, bukan satu baris yang ditimpa)
  const after = await planFor(APPROVAL, [boxA, boxB])  // Rencana sesudah jawaban
  assert.deepEqual(summary(after), [
    ['k_a', true, 'saved'],
    ['k_b', true, 'saved'],
  ])
})

// Tes: jawaban panel untuk Q1 dan Q2 memenuhi isi ulang berikutnya
test('H2: jawaban panel untuk Q1 (pilihan) dan Q2 (YES) memenuhi isi ulang berikutnya; tidak masuk bank umum', async () => {
  const { planFor, panelAnswer, store } = await setup()  // Siapkan
  assert.equal((await panelAnswer(APPROVAL, Q1_LABEL, Q1_OPTION)).statusCode, 200)  // Cek: (await panelAnswer(APPROVAL, Q1_LABEL, Q1_OPTION)).statusCode sama dengan 200
  assert.equal((await panelAnswer(APPROVAL, Q2_LABEL, 'YES')).statusCode, 200)  // Cek: (await panelAnswer(APPROVAL, Q2_LABEL, 'YES')).statusCode sama dengan 200
  const after = await planFor(APPROVAL, [q1Control(), q2Control()])  // Rencana sesudah jawaban
  assert.deepEqual(summary(after), BOTH_APPLIED)  // Cek: summary(after) berisi sama persis dengan BOTH_APPLIED
  assert.deepEqual(after.pendingQuestions, [])  // Cek: after.pendingQuestions berisi sama persis dengan []
  assert.ok(store.tables.user_form_answers.every((r) => String(r.question_key).startsWith(CONSENT_ANSWER_PREFIX) && String(r.question_key).length <= 200))
})

// Tes: jawaban kartu lama (bank umum, kunci tanpa awalan) tetap memenuhi isi ulang
test('H1: jawaban kartu lama (bank umum, kunci tanpa awalan, ditulis sesudah persetujuan dibuat) memenuhi isi ulang persetujuan ini', async () => {
  const { planFor, legacyCardAnswer } = await setup()  // Siapkan
  const first = await planFor(APPROVAL, [q1Control(), q2Control()])  // Rencana pertama
  legacyCardAnswer({ key: questionKey(Q1_LABEL), label: Q1_LABEL }, Q1_OPTION)
  legacyCardAnswer({ key: keyOf(first, Q2_LABEL), label: Q2_LABEL }, 'YES')
  const after = await planFor(APPROVAL, [q1Control(), q2Control()])  // Rencana sesudah jawaban
  assert.deepEqual(summary(after), BOTH_APPLIED)  // Cek: summary(after) berisi sama persis dengan BOTH_APPLIED
  assert.deepEqual(after.pendingQuestions, [])  // Cek: after.pendingQuestions berisi sama persis dengan []
})

// Tes: baris produksi bentuk lama (dipotong 200) dan bank umum lama tetap terbaca
test('baris produksi P01 (1-4): baris terikat bentuk lama (dipotong 200) dan bank umum lama memenuhi isi ulang persetujuan ini', async () => {
  const { planFor, store } = await setup()  // Siapkan
  const k1 = questionKey(Q1_LABEL)  // Kunci Q1
  const k2 = questionKey(Q2_LABEL)  // Kunci Q2
  // Baris 1 dan 2 seperti di database produksi: bentuk lama `consent:<approval>:<kunci>` dipotong 200 karakter.
  store.tables.user_form_answers.push(
    { user_id: USER_ID, question_key: legacyConsentAnswerKey(APPROVAL, k1), question_label: Q1_LABEL, answer: Q1_OPTION, updated_at: '2026-11-30T10:26:02Z' },
    { user_id: USER_ID, question_key: legacyConsentAnswerKey(APPROVAL, k2), question_label: Q2_LABEL, answer: 'YES', updated_at: '2026-11-30T10:26:02Z' }
  )
  assert.equal(store.tables.user_form_answers[1].question_key.length, 200)  // Cek: store.tables.user_form_answers[1].question_key.length sama dengan 200
  assert.deepEqual(summary(await planFor(APPROVAL, [q1Control(), q2Control()])), BOTH_APPLIED)
  // Baris 3 dan 4 (bank umum, ditulis kartu) saja, tanpa baris terikat, juga cukup.
  store.tables.user_form_answers.length = 0
  store.tables.user_form_answers.push(
    { user_id: USER_ID, question_key: k2, question_label: Q2_LABEL, answer: 'YES', updated_at: '2026-11-30T10:26:17Z' },
    { user_id: USER_ID, question_key: k1, question_label: Q1_LABEL, answer: Q1_OPTION, updated_at: '2026-11-30T10:28:54Z' }
  )
  assert.deepEqual(summary(await planFor(APPROVAL, [q1Control(), q2Control()])), BOTH_APPLIED)
})

// Tes: jawaban menolak (NO, Tidak setuju) tidak pernah memilih atau mencentang persetujuan
test('jawaban menolak (NO, Tidak setuju) tidak pernah memilih atau mencentang persetujuan, di jalur panel, kartu lama, dan baris produksi', async () => {
  const { planFor, panelAnswer, legacyCardAnswer } = await setup()  // Siapkan
  await panelAnswer(APPROVAL, Q2_LABEL, 'NO')  // Jawaban NO dari panel
  legacyCardAnswer({ key: questionKey(Q2_LABEL), label: Q2_LABEL }, 'NO')
  legacyCardAnswer({ key: questionKey(Q1_LABEL), label: Q1_LABEL }, 'Tidak setuju')
  const after = await planFor(APPROVAL, [q1Control(), q2Control()])  // Rencana sesudah jawaban
  assert.deepEqual(after.actions, [])  // Cek: after.actions berisi sama persis dengan []
  assert.deepEqual(after.pendingQuestions.map((q) => q.label), [Q1_LABEL, Q2_LABEL])  // Cek: after.pendingQuestions.map((q) => q.label) berisi sama persis dengan [Q1_LABEL, Q2_LABEL]
})

// Tes: jawaban terbaru menang; NO lalu YES memilih YES; YES lalu NO tidak memilih apa pun
test('jawaban terbaru menang: NO lalu YES memilih YES; YES lalu NO tidak memilih apa pun', async () => {
  const { planFor, panelAnswer, store } = await setup()  // Siapkan
  await panelAnswer(APPROVAL, Q2_LABEL, 'NO')  // NO
  assert.deepEqual((await planFor(APPROVAL, [q2Control()])).actions, [])  // Cek: (await planFor(APPROVAL, [q2Control()])).actions berisi sama persis dengan []
  await panelAnswer(APPROVAL, Q2_LABEL, 'YES')  // YES
  assert.deepEqual(summary(await planFor(APPROVAL, [q2Control()])), [['rg_8', 'YES', 'saved']])
  await panelAnswer(APPROVAL, Q2_LABEL, 'NO')  // NO lagi
  assert.deepEqual((await planFor(APPROVAL, [q2Control()])).actions, [])  // Cek: (await planFor(APPROVAL, [q2Control()])).actions berisi sama persis dengan []
  assert.equal(store.tables.user_form_answers.length, 1, 'satu baris terikat per pertanyaan')  // Cek: store.tables.user_form_answers.length sama dengan 1 (satu baris terikat per pertanyaan)
})

// Tes: pilihan setuju dipilih apa adanya dari daftar pilihan
test('pilihan setuju dipilih apa adanya dari daftar pilihan; "Ya, saya setuju" untuk YES/NO dan teks pilihan itu sendiri diterima', async () => {
  for (const answer of ['Ya, saya setuju', 'I agree', 'Yes', 'ya', 'YES']) {  // Untuk berbagai jawaban setuju
    const { planFor, panelAnswer } = await setup()  // Siapkan
    await panelAnswer(APPROVAL, Q2_LABEL, answer)  // Simpan jawaban
    assert.deepEqual(summary(await planFor(APPROVAL, [q2Control()])), [['rg_8', 'YES', 'saved']], answer)
  }
  const { planFor, panelAnswer } = await setup()  // Siapkan
  const agree = base({  // Kontrol dengan pilihan Saya setuju
    controlId: 'rg_9',
    kind: 'radio',
    inputType: 'radio',
    label: 'Saya menyetujui kebijakan privasi',
    groupLabel: 'Saya menyetujui kebijakan privasi',
    options: ['Saya setuju', 'Saya tidak setuju'],
  })
  await panelAnswer(APPROVAL, 'Saya menyetujui kebijakan privasi', 'Saya setuju')  // Simpan jawaban
  assert.deepEqual(summary(await planFor(APPROVAL, [agree])), [['rg_9', 'Saya setuju', 'saved']])
  // Jawaban yang persis sama dengan pilihan menolak tidak pernah memilih apa pun.
  await panelAnswer(APPROVAL, 'Saya menyetujui kebijakan privasi', 'Saya tidak setuju')
  assert.deepEqual((await planFor(APPROVAL, [agree])).actions, [])  // Cek: (await planFor(APPROVAL, [agree])).actions berisi sama persis dengan []
})

// Tes: jawaban persetujuan tidak dipakai untuk persetujuan lain
test('jawaban persetujuan tidak dipakai untuk persetujuan lain: baris terikat berbeda, dan baris bank umum yang lebih tua dari persetujuan itu diabaikan', async () => {
  const { planFor, panelAnswer, legacyCardAnswer } = await setup()  // Siapkan
  await panelAnswer(APPROVAL, Q1_LABEL, Q1_OPTION)  // Jawaban Q1
  await panelAnswer(APPROVAL, Q2_LABEL, 'YES')  // Jawaban Q2
  legacyCardAnswer({ key: questionKey(Q1_LABEL), label: Q1_LABEL }, Q1_OPTION) // 10:28:54, sebelum OTHER_APPROVAL dibuat (10:40)
  legacyCardAnswer({ key: questionKey(Q2_LABEL), label: Q2_LABEL }, 'YES')
  assert.deepEqual(summary(await planFor(APPROVAL, [q1Control(), q2Control()])), BOTH_APPLIED)
  const other = await planFor(OTHER_APPROVAL, [q1Control(), q2Control()])  // Rencana untuk persetujuan lain
  assert.deepEqual(userApplied(other), [], 'jawaban pengguna untuk persetujuan lain tidak dipakai')  // Cek: userApplied(other) berisi sama persis dengan [] (jawaban pengguna untuk persetujuan lain tidak dipakai)
  assert.deepEqual(other.actions.filter((a) => a.autoConsent).map((a) => a.controlId), ['rg_7'], 'Q1 dicentang otomatis (REQ-065), bukan dari jawaban lama')
  assert.deepEqual(other.pendingQuestions.map((q) => q.label), [Q2_LABEL])  // Cek: other.pendingQuestions.map((q) => q.label) berisi sama persis dengan [Q2_LABEL]
})

// Tes: baris bank umum tanpa waktu, atau planner tanpa waktu pembuatan persetujuan, tidak pernah dipakai
test('baris bank umum tanpa waktu, atau planner tanpa waktu pembuatan persetujuan, tidak pernah memilih persetujuan', async () => {
  const { planFor, store } = await setup()  // Siapkan
  store.tables.user_form_answers.push(
    { user_id: USER_ID, question_key: questionKey(Q2_LABEL), question_label: Q2_LABEL, answer: 'YES' },
    { user_id: USER_ID, question_key: questionKey(Q1_LABEL), question_label: Q1_LABEL, answer: Q1_OPTION }
  )
  // Baris tanpa `updated_at` tidak bisa dibuktikan milik persetujuan ini: tidak dihitung jawaban pengguna (Q1 hanya dicentang otomatis, REQ-065).
  assert.deepEqual(userApplied(await planFor(APPROVAL, [q1Control()])), [])
  // Q2 (bukan kotak persetujuan satu pilihan): jawaban umum tanpa waktu juga tidak memilih pilihan setuju.
  assert.deepEqual(summary(await planFor(APPROVAL, [q2Control()])), [])
  // Perencana dipanggil langsung tanpa persetujuan: tidak pernah memilih dari jawaban tersimpan.
  const planner = new ExtensionPlanner(async () => ({ model: 'm', text: '{"actions":[]}' }), () => NOW.getTime())
  const direct = await planner.planForm({ db: store.db, userId: USER_ID, jobId: 'job-amartha', pageUrl: PAGE, rawControls: [q1Control(), q2Control()] })  // Rencana langsung dari planner
  assert.deepEqual(userApplied(direct as any), [])  // Cek: userApplied(direct) berisi sama persis dengan []
})

// Tes: model tidak pernah menjawab pertanyaan YES atau NO persetujuan
test('model tidak pernah menjawab pertanyaan YES/NO persetujuan, dan jawaban pengguna yang bukan persetujuan tetap lewat jalur biasa', async () => {
  const { planFor, store } = await setup({ aiText: '{"actions":[{"controlId":"rg_8","value":"YES"},{"controlId":"rg_10","value":"Yes"}]}' })  // Siapkan dengan model yang berusaha menjawab YES
  const relocate = base({ controlId: 'rg_10', kind: 'radio', inputType: 'radio', label: 'Bersedia relokasi?', groupLabel: 'Bersedia relokasi?', options: ['Yes', 'No'] })  // Kontrol tambahan di luar persetujuan
  store.tables.user_form_answers.push({ user_id: USER_ID, question_key: 'bersedia relokasi', question_label: 'Bersedia relokasi?', answer: 'No', updated_at: '2026-11-30T09:00:00Z' })
  const res = await planFor(APPROVAL, [q2Control(), relocate])  // Rencana
  assert.deepEqual(summary(res), [['rg_10', 'No', 'saved']])  // Cek: summary(res) berisi sama persis dengan [['rg_10', 'No', 'saved']]
  assert.deepEqual(res.pendingQuestions.map((q) => [q.label, q.reason]), [[Q2_LABEL, 'consent']])
})

// Tes: putaran kedua (retryHints) tidak pernah memilih persetujuan, juga bila jawabannya sudah ada
test('H5: putaran kedua (retryHints) tidak pernah memilih persetujuan, juga bila jawabannya sudah tersimpan', async () => {
  const { planFor, panelAnswer } = await setup()  // Siapkan
  await panelAnswer(APPROVAL, Q1_LABEL, Q1_OPTION)  // Jawaban Q1
  await panelAnswer(APPROVAL, Q2_LABEL, 'YES')  // Jawaban Q2
  const retry = await planFor(APPROVAL, [q1Control(), q2Control()], {  // Rencana putaran kedua
    retryHints: [
      { controlId: 'rg_7', reasons: ['value_mismatch'] },
      { controlId: 'rg_8', reasons: ['option_not_found'] },
    ],
  })
  assert.deepEqual(retry.actions, [])  // Cek: retry.actions berisi sama persis dengan []
})

// Tes: isConsentChoice dan affirmativeConsentOption hanya untuk dua pilihan dengan tepat satu pilihan setuju
test('isConsentChoice dan affirmativeConsentOption: hanya dua pilihan dengan tepat satu pilihan setuju dan label bernada persetujuan', () => {
  const mk = (label: string, options: string[], kind = 'radio') => sanitizeExtensionControls([base({ kind, label, groupLabel: label, options })])[0]  // Pembuat kontrol uji
  assert.equal(isConsentChoice(mk('I agree to the privacy policy', ['Yes', 'No'])), true)  // Cek: isConsentChoice(mk('I agree to the privacy policy', ['Yes', 'No'])) sama dengan true
  assert.equal(affirmativeConsentOption(mk('I agree to the privacy policy', ['No', 'Yes'])), 'Yes')
  assert.equal(isConsentChoice(mk('Saya menyetujui syarat', ['Saya setuju', 'Saya tidak setuju'], 'select')), true)
  assert.equal(isConsentChoice(mk('I consent to background checks', ['Yes, I consent', 'No, I do not consent'])), true)
  assert.equal(isConsentChoice(mk('I agree to the privacy policy', ['Accept', 'Reject'])), true)
  assert.equal(isConsentChoice(mk('I agree to the privacy policy', ['Yes', 'No', 'Maybe'])), false, 'tiga pilihan')  // Cek: tiga pilihan
  assert.equal(isConsentChoice(mk('I agree to the privacy policy', ['Maybe', 'Later'])), false, 'tanpa pilihan setuju')  // Cek: isConsentChoice(mk('I agree to the privacy policy', ['Maybe', 'Later'])) sama dengan false (tanpa pilihan setuju)
  assert.equal(isConsentChoice(mk('Willing to relocate?', ['Yes', 'No'])), false, 'bukan persetujuan')  // Cek: isConsentChoice(mk('Willing to relocate?', ['Yes', 'No'])) sama dengan false (bukan persetujuan)
  assert.equal(isConsentChoice(mk('Subscribe to newsletter: I agree', ['Yes', 'No'])), false, 'pemasaran')  // Cek: isConsentChoice(mk('Subscribe to newsletter: I agree', ['Yes', 'No'])) sama dengan false (pemasaran)
})
