import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CONSENT_ANSWER_PREFIX,
  ExtensionPlanner,
  affirmativeConsentOption,
  consentAnswerKey,
  fnv1a32Hex,
  isConsentChoice,
  legacyConsentAnswerKey,
  questionKey,
  sanitizeExtensionControls,
} from '../services/extension-planner.js'
import { buildApp, issueToken, makeExtensionTestDb, USER_ID } from './extension-test-db.js'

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

const NOW = new Date('2026-11-30T10:20:00Z')
const FUTURE = '2026-12-01T10:20:00Z'
const APPROVAL = '652a1e41-f0c3-46af-816b-34237a89c3af'
const OTHER_APPROVAL = '0a0a0a0a-0b0b-4c0c-8d0d-0e0e0e0e0e0e'
const APPROVAL_CREATED = '2026-11-30T10:00:00Z'
/** Persetujuan lain milik pengguna yang sama, dibuat SESUDAH jawaban kartu P01 (10:28:54). */
const OTHER_CREATED = '2026-11-30T10:40:00Z'
const PAGE = 'https://apply.workable.com/amartha/j/EF9825C989/apply/'
const OTHER_PAGE = 'https://apply.workable.com/other/j/AAAA/apply/'

/** Label kelompok Q1 persis seperti dikirim ekstensi (150 karakter), dan teks pilihan satu-satunya (dipotong 120 oleh backend). */
const Q1_LABEL =
  'By submitting this application, I acknowledge and consent to Amartha’s HR Team processing and using my personal data for recruitment purposes, includi'
const Q1_OPTION = 'By submitting this application, I acknowledge and consent to Amartha’s HR Team processing and using my personal data for'
/** Label Q2 (radio YA/TIDAK) persis seperti dikirim ekstensi (300 karakter). */
const Q2_LABEL =
  '*By submitting this application, I acknowledge and consent to Amartha’s HR Team processing and using my personal data for recruitment purposes, including conducting background checks as part of the Know Your Customer (KYC) process. These checks may include financial checks and digital footprint scre'

const base = (over: Record<string, unknown> = {}) => ({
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
const q1Control = (over: Record<string, unknown> = {}) =>
  base({ controlId: 'rg_7', kind: 'radio', inputType: 'radio', label: Q1_LABEL, groupLabel: Q1_LABEL, options: [Q1_OPTION], ...over })
const q2Control = (over: Record<string, unknown> = {}) =>
  base({ controlId: 'rg_8', kind: 'radio', inputType: 'radio', label: Q2_LABEL, groupLabel: Q2_LABEL, options: ['YES', 'NO'], ...over })

type PlanReply = {
  actions: Array<{ controlId: string; kind: string; value: unknown; source: string; autoConsent?: string }>
  pendingQuestions: Array<{ key: string; label: string; kind: string; reason?: string; options?: string[] }>
}

async function setup(opts: { aiText?: string } = {}) {
  const store = makeExtensionTestDb({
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
  const planner = new ExtensionPlanner(async () => ({ model: 'm', text: aiText }), () => NOW.getTime())
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, planner, now: () => NOW.getTime() })
  const token = await issueToken(app)
  const headers = { authorization: `Bearer ${token}` }
  /** Jalur panel ekstensi: POST /api/extension/answers dengan label seperti yang ditampilkan panel (maks 300 karakter). */
  const panelAnswer = (approvalId: string, label: string, value: string) =>
    app.inject({
      method: 'POST',
      url: '/api/extension/answers',
      headers,
      payload: { approvalId, answers: [{ key: questionKey(label), label: label.slice(0, 300), value }] } as any,
    })
  const planFor = async (approvalId: string, controls: unknown[], extra: Record<string, unknown> = {}) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/extension/plan-form',
      headers,
      payload: { approvalId, pageUrl: approvalId === OTHER_APPROVAL ? OTHER_PAGE : PAGE, controls, ...extra } as any,
    })
    assert.equal(res.statusCode, 200, res.body)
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

const keyOf = (reply: PlanReply, label: string) => reply.pendingQuestions.find((q) => q.label === label)?.key ?? ''
const summary = (reply: PlanReply) => reply.actions.map((a) => [a.controlId, a.value, a.source])
// REQ-065 (4 Des 2026): Q1 ("... processing and using my personal data for recruitment purposes") adalah persetujuan pemrosesan data wajib
// yang dicentang otomatis bila pengguna belum menjawabnya; aksi itu bertanda `autoConsent`. Tes jalur jawaban pengguna memeriksa aksi
// pengguna saja, jadi aksi otomatis disaring.
const userApplied = (reply: Pick<PlanReply, 'actions'>) => summary({ ...reply, actions: reply.actions.filter((a) => !a.autoConsent) } as PlanReply)
const BOTH_APPLIED = [
  ['rg_7', Q1_OPTION, 'saved'],
  ['rg_8', 'YES', 'saved'],
]

test('P01: pertama kali Q1 (persetujuan pemrosesan data, radio satu pilihan) dicentang otomatis (REQ-065); Q2 (YA/TIDAK, termasuk pemeriksaan latar belakang) tetap pertanyaan persetujuan; model tidak menjawabnya', async () => {
  const { planFor } = await setup()
  const first = await planFor(APPROVAL, [q1Control(), q2Control()])
  assert.deepEqual(first.actions, [{ controlId: 'rg_7', kind: 'radio', value: Q1_OPTION, source: 'fact', autoConsent: 'data_processing' }])
  assert.deepEqual(first.pendingQuestions.map((q) => [q.label, q.kind, q.reason]), [[Q2_LABEL, 'radio', 'consent']])
})

test('H3: kunci yang dilaporkan sama dengan kunci panel dan perencana; kunci terikat Q1 dan Q2 berbeda, muat 200 karakter, tanpa saling menimpa', async () => {
  const { planFor } = await setup()
  const first = await planFor(APPROVAL, [q1Control(), q2Control()])
  assert.equal(keyOf(first, Q1_LABEL), '', 'Q1 dicentang otomatis (REQ-065), jadi tidak dilaporkan sebagai pertanyaan')
  assert.equal(keyOf(first, Q2_LABEL), questionKey(Q2_LABEL))
  const k1 = consentAnswerKey(APPROVAL, questionKey(Q1_LABEL))
  const k2 = consentAnswerKey(APPROVAL, questionKey(Q2_LABEL))
  assert.notEqual(k1, k2)
  assert.ok(k1.length <= 200 && k2.length === 200, `${k1.length} ${k2.length}`)
  // Q1 muat apa adanya (bentuk sama dengan baris produksi 1); Q2 yang terpotong memakai sidik, bukan potongan buta.
  assert.equal(k1, `${CONSENT_ANSWER_PREFIX}${APPROVAL}:${questionKey(Q1_LABEL)}`)
  assert.equal(k2.slice(-9), `~${fnv1a32Hex(questionKey(Q2_LABEL))}`)
  assert.notEqual(k2, legacyConsentAnswerKey(APPROVAL, questionKey(Q2_LABEL)))
})

test('H3: dua paragraf persetujuan panjang yang awalnya sama menyimpan baris terikat berbeda dan tidak saling menimpa', async () => {
  const { store, panelAnswer, planFor } = await setup()
  const shared = 'I acknowledge and consent to the processing of my personal data by Amartha HR for recruitment purposes and for the background checks described below in this notice'
  const labelA = `${shared} Part A employment history`
  const labelB = `${shared} Part B criminal records`
  const boxA = base({ controlId: 'k_a', kind: 'checkbox', inputType: 'checkbox', label: labelA })
  const boxB = base({ controlId: 'k_b', kind: 'checkbox', inputType: 'checkbox', label: labelB })
  assert.equal((await panelAnswer(APPROVAL, labelA, 'Yes')).statusCode, 200)
  assert.equal((await panelAnswer(APPROVAL, labelB, 'Yes')).statusCode, 200)
  assert.equal(store.tables.user_form_answers.length, 2, 'dua baris, bukan satu baris yang ditimpa')
  const after = await planFor(APPROVAL, [boxA, boxB])
  assert.deepEqual(summary(after), [
    ['k_a', true, 'saved'],
    ['k_b', true, 'saved'],
  ])
})

test('H2: jawaban panel untuk Q1 (pilihan) dan Q2 (YES) memenuhi isi ulang berikutnya; tidak masuk bank umum', async () => {
  const { planFor, panelAnswer, store } = await setup()
  assert.equal((await panelAnswer(APPROVAL, Q1_LABEL, Q1_OPTION)).statusCode, 200)
  assert.equal((await panelAnswer(APPROVAL, Q2_LABEL, 'YES')).statusCode, 200)
  const after = await planFor(APPROVAL, [q1Control(), q2Control()])
  assert.deepEqual(summary(after), BOTH_APPLIED)
  assert.deepEqual(after.pendingQuestions, [])
  assert.ok(store.tables.user_form_answers.every((r) => String(r.question_key).startsWith(CONSENT_ANSWER_PREFIX) && String(r.question_key).length <= 200))
})

test('H1: jawaban kartu lama (bank umum, kunci tanpa awalan, ditulis sesudah persetujuan dibuat) memenuhi isi ulang persetujuan ini', async () => {
  const { planFor, legacyCardAnswer } = await setup()
  const first = await planFor(APPROVAL, [q1Control(), q2Control()])
  legacyCardAnswer({ key: questionKey(Q1_LABEL), label: Q1_LABEL }, Q1_OPTION)
  legacyCardAnswer({ key: keyOf(first, Q2_LABEL), label: Q2_LABEL }, 'YES')
  const after = await planFor(APPROVAL, [q1Control(), q2Control()])
  assert.deepEqual(summary(after), BOTH_APPLIED)
  assert.deepEqual(after.pendingQuestions, [])
})

test('baris produksi P01 (1-4): baris terikat bentuk lama (dipotong 200) dan bank umum lama memenuhi isi ulang persetujuan ini', async () => {
  const { planFor, store } = await setup()
  const k1 = questionKey(Q1_LABEL)
  const k2 = questionKey(Q2_LABEL)
  // Baris 1 dan 2 seperti di database produksi: bentuk lama `consent:<approval>:<kunci>` dipotong 200 karakter.
  store.tables.user_form_answers.push(
    { user_id: USER_ID, question_key: legacyConsentAnswerKey(APPROVAL, k1), question_label: Q1_LABEL, answer: Q1_OPTION, updated_at: '2026-11-30T10:26:02Z' },
    { user_id: USER_ID, question_key: legacyConsentAnswerKey(APPROVAL, k2), question_label: Q2_LABEL, answer: 'YES', updated_at: '2026-11-30T10:26:02Z' }
  )
  assert.equal(store.tables.user_form_answers[1].question_key.length, 200)
  assert.deepEqual(summary(await planFor(APPROVAL, [q1Control(), q2Control()])), BOTH_APPLIED)
  // Baris 3 dan 4 (bank umum, ditulis kartu) saja, tanpa baris terikat, juga cukup.
  store.tables.user_form_answers.length = 0
  store.tables.user_form_answers.push(
    { user_id: USER_ID, question_key: k2, question_label: Q2_LABEL, answer: 'YES', updated_at: '2026-11-30T10:26:17Z' },
    { user_id: USER_ID, question_key: k1, question_label: Q1_LABEL, answer: Q1_OPTION, updated_at: '2026-11-30T10:28:54Z' }
  )
  assert.deepEqual(summary(await planFor(APPROVAL, [q1Control(), q2Control()])), BOTH_APPLIED)
})

test('jawaban menolak (NO, Tidak setuju) tidak pernah memilih atau mencentang persetujuan, di jalur panel, kartu lama, dan baris produksi', async () => {
  const { planFor, panelAnswer, legacyCardAnswer } = await setup()
  await panelAnswer(APPROVAL, Q2_LABEL, 'NO')
  legacyCardAnswer({ key: questionKey(Q2_LABEL), label: Q2_LABEL }, 'NO')
  legacyCardAnswer({ key: questionKey(Q1_LABEL), label: Q1_LABEL }, 'Tidak setuju')
  const after = await planFor(APPROVAL, [q1Control(), q2Control()])
  assert.deepEqual(after.actions, [])
  assert.deepEqual(after.pendingQuestions.map((q) => q.label), [Q1_LABEL, Q2_LABEL])
})

test('jawaban terbaru menang: NO lalu YES memilih YES; YES lalu NO tidak memilih apa pun', async () => {
  const { planFor, panelAnswer, store } = await setup()
  await panelAnswer(APPROVAL, Q2_LABEL, 'NO')
  assert.deepEqual((await planFor(APPROVAL, [q2Control()])).actions, [])
  await panelAnswer(APPROVAL, Q2_LABEL, 'YES')
  assert.deepEqual(summary(await planFor(APPROVAL, [q2Control()])), [['rg_8', 'YES', 'saved']])
  await panelAnswer(APPROVAL, Q2_LABEL, 'NO')
  assert.deepEqual((await planFor(APPROVAL, [q2Control()])).actions, [])
  assert.equal(store.tables.user_form_answers.length, 1, 'satu baris terikat per pertanyaan')
})

test('pilihan setuju dipilih apa adanya dari daftar pilihan; "Ya, saya setuju" untuk YES/NO dan teks pilihan itu sendiri diterima', async () => {
  for (const answer of ['Ya, saya setuju', 'I agree', 'Yes', 'ya', 'YES']) {
    const { planFor, panelAnswer } = await setup()
    await panelAnswer(APPROVAL, Q2_LABEL, answer)
    assert.deepEqual(summary(await planFor(APPROVAL, [q2Control()])), [['rg_8', 'YES', 'saved']], answer)
  }
  const { planFor, panelAnswer } = await setup()
  const agree = base({
    controlId: 'rg_9',
    kind: 'radio',
    inputType: 'radio',
    label: 'Saya menyetujui kebijakan privasi',
    groupLabel: 'Saya menyetujui kebijakan privasi',
    options: ['Saya setuju', 'Saya tidak setuju'],
  })
  await panelAnswer(APPROVAL, 'Saya menyetujui kebijakan privasi', 'Saya setuju')
  assert.deepEqual(summary(await planFor(APPROVAL, [agree])), [['rg_9', 'Saya setuju', 'saved']])
  // Jawaban yang persis sama dengan pilihan menolak tidak pernah memilih apa pun.
  await panelAnswer(APPROVAL, 'Saya menyetujui kebijakan privasi', 'Saya tidak setuju')
  assert.deepEqual((await planFor(APPROVAL, [agree])).actions, [])
})

test('jawaban persetujuan tidak dipakai untuk persetujuan lain: baris terikat berbeda, dan baris bank umum yang lebih tua dari persetujuan itu diabaikan', async () => {
  const { planFor, panelAnswer, legacyCardAnswer } = await setup()
  await panelAnswer(APPROVAL, Q1_LABEL, Q1_OPTION)
  await panelAnswer(APPROVAL, Q2_LABEL, 'YES')
  legacyCardAnswer({ key: questionKey(Q1_LABEL), label: Q1_LABEL }, Q1_OPTION) // 10:28:54, sebelum OTHER_APPROVAL dibuat (10:40)
  legacyCardAnswer({ key: questionKey(Q2_LABEL), label: Q2_LABEL }, 'YES')
  assert.deepEqual(summary(await planFor(APPROVAL, [q1Control(), q2Control()])), BOTH_APPLIED)
  const other = await planFor(OTHER_APPROVAL, [q1Control(), q2Control()])
  assert.deepEqual(userApplied(other), [], 'jawaban pengguna untuk persetujuan lain tidak dipakai')
  assert.deepEqual(other.actions.filter((a) => a.autoConsent).map((a) => a.controlId), ['rg_7'], 'Q1 dicentang otomatis (REQ-065), bukan dari jawaban lama')
  assert.deepEqual(other.pendingQuestions.map((q) => q.label), [Q2_LABEL])
})

test('baris bank umum tanpa waktu, atau planner tanpa waktu pembuatan persetujuan, tidak pernah memilih persetujuan', async () => {
  const { planFor, store } = await setup()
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
  const direct = await planner.planForm({ db: store.db, userId: USER_ID, jobId: 'job-amartha', pageUrl: PAGE, rawControls: [q1Control(), q2Control()] })
  assert.deepEqual(userApplied(direct as any), [])
})

test('model tidak pernah menjawab pertanyaan YES/NO persetujuan, dan jawaban pengguna yang bukan persetujuan tetap lewat jalur biasa', async () => {
  const { planFor, store } = await setup({ aiText: '{"actions":[{"controlId":"rg_8","value":"YES"},{"controlId":"rg_10","value":"Yes"}]}' })
  const relocate = base({ controlId: 'rg_10', kind: 'radio', inputType: 'radio', label: 'Bersedia relokasi?', groupLabel: 'Bersedia relokasi?', options: ['Yes', 'No'] })
  store.tables.user_form_answers.push({ user_id: USER_ID, question_key: 'bersedia relokasi', question_label: 'Bersedia relokasi?', answer: 'No', updated_at: '2026-11-30T09:00:00Z' })
  const res = await planFor(APPROVAL, [q2Control(), relocate])
  assert.deepEqual(summary(res), [['rg_10', 'No', 'saved']])
  assert.deepEqual(res.pendingQuestions.map((q) => [q.label, q.reason]), [[Q2_LABEL, 'consent']])
})

test('H5: putaran kedua (retryHints) tidak pernah memilih persetujuan, juga bila jawabannya sudah tersimpan', async () => {
  const { planFor, panelAnswer } = await setup()
  await panelAnswer(APPROVAL, Q1_LABEL, Q1_OPTION)
  await panelAnswer(APPROVAL, Q2_LABEL, 'YES')
  const retry = await planFor(APPROVAL, [q1Control(), q2Control()], {
    retryHints: [
      { controlId: 'rg_7', reasons: ['value_mismatch'] },
      { controlId: 'rg_8', reasons: ['option_not_found'] },
    ],
  })
  assert.deepEqual(retry.actions, [])
})

test('isConsentChoice dan affirmativeConsentOption: hanya dua pilihan dengan tepat satu pilihan setuju dan label bernada persetujuan', () => {
  const mk = (label: string, options: string[], kind = 'radio') => sanitizeExtensionControls([base({ kind, label, groupLabel: label, options })])[0]
  assert.equal(isConsentChoice(mk('I agree to the privacy policy', ['Yes', 'No'])), true)
  assert.equal(affirmativeConsentOption(mk('I agree to the privacy policy', ['No', 'Yes'])), 'Yes')
  assert.equal(isConsentChoice(mk('Saya menyetujui syarat', ['Saya setuju', 'Saya tidak setuju'], 'select')), true)
  assert.equal(isConsentChoice(mk('I consent to background checks', ['Yes, I consent', 'No, I do not consent'])), true)
  assert.equal(isConsentChoice(mk('I agree to the privacy policy', ['Accept', 'Reject'])), true)
  assert.equal(isConsentChoice(mk('I agree to the privacy policy', ['Yes', 'No', 'Maybe'])), false, 'tiga pilihan')
  assert.equal(isConsentChoice(mk('I agree to the privacy policy', ['Maybe', 'Later'])), false, 'tanpa pilihan setuju')
  assert.equal(isConsentChoice(mk('Willing to relocate?', ['Yes', 'No'])), false, 'bukan persetujuan')
  assert.equal(isConsentChoice(mk('Subscribe to newsletter: I agree', ['Yes', 'No'])), false, 'pemasaran')
})
