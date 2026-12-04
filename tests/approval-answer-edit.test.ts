import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import Fastify from 'fastify'
import { FakeDb } from './helpers/fakeDb.ts'
import { aiPipelineService } from '../services/ai-pipeline.service.ts'
import { approvalRoutes } from '../api/routes/approval.ts'
import { refreshApprovalAnswers, type ApprovalAnswer } from '../services/approval-answers.service.ts'
import {
  MAX_EDITED_ANSWER_LENGTH,
  applyAnswerEdit,
  editedInterestAnswer,
  isEditableAnswer,
  isInterestQuestionLabel,
  markEditableAnswers,
  parseAnswerEdit,
} from '../services/approval-answer-edit.ts'

// STATUS UAT-062: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/approval-answer-edit.test.ts) | E2E BELUM
/**
 * UAT-062 (uji produksi 4 Des 2026, persetujuan Team Online cd5d59ff): kartu "Mengapa tertarik ..." ditulis AI dan ditandai
 * "Perlu dicek", tetapi tidak bisa disunting. Fixture tests/fixtures/uat062-team-online-answers.json adalah kolom answers
 * baris itu (identitas diganti nilai uji); teksnya memuat klaim berlebih "I am fluent in English and Indonesian".
 */
const fx = JSON.parse(readFileSync(new URL('./fixtures/uat062-team-online-answers.json', import.meta.url), 'utf8'))
const ANSWERS: ApprovalAnswer[] = fx.answers
const INTEREST: string = fx.interestQuestion
const FIXED = 'I am interested in this QA role because it matches my background in building reliable, well-tested systems.'

let aiCalls = 0
beforeEach(() => {
  aiCalls = 0
  ;(aiPipelineService as any).generateAnswer = async () => {
    aiCalls++
    throw new Error('real AI call blocked in tests')
  }
})

const U1 = '11111111-1111-4111-8111-111111111111'
const U2 = '99999999-9999-4999-8999-999999999999'
const AP1 = '22222222-2222-4222-8222-222222222222'
const EMAIL = 'budi.uji@contoh.test'
const FUTURE = new Date(Date.now() + 3_600_000).toISOString()
const PAST = new Date(Date.now() - 3_600_000).toISOString()

const approvalRow = (over: Record<string, unknown> = {}) => ({
  id: AP1,
  user_id: U1,
  job_id: 'j1',
  job_title: fx.approval.job_title,
  company: fx.approval.company,
  platform: fx.approval.platform,
  status: 'pending',
  expires_at: FUTURE,
  created_at: new Date().toISOString(),
  cover_letter: 'Dear Hiring Team,\n\nI am applying for the IT Tester role.',
  answers: structuredClone(ANSWERS),
  ...over,
})

const seed = (row: Record<string, unknown> = approvalRow()) =>
  new FakeDb({
    approval_requests: [row],
    user_automation_settings: [{ id: 's1', user_id: U1, first_name: 'Budi', last_name: 'Uji', years_of_experience: 3 }],
    profiles: [{ id: U1, full_name: 'Budi Uji', experience_years: 3 }],
    work_experiences: [],
  })

async function buildApp(db: FakeDb, userId: string | null = U1) {
  const app = Fastify({ logger: false })
  app.addHook('preHandler', async (req: any) => {
    if (userId) req.user = { id: userId, email: EMAIL }
  })
  await app.register(approvalRoutes, { prefix: '/api/approvals', db, queue: {} as any, guard: { checkActionRateLimit: async () => {} } })
  return app
}

const patch = (app: Awaited<ReturnType<typeof buildApp>>, payload: unknown, id = AP1) =>
  app.inject({ method: 'PATCH', url: `/api/approvals/${id}/answers`, payload: payload as any })
const stored = (db: FakeDb) => db.rows('approval_requests')[0]
const find = (list: ApprovalAnswer[], part: string) => list.find((a) => a.question.includes(part))!

// ─────────────────────────────────────────────────────────── bentuk data asli

test('fixture asli: kartu AI Team Online memuat klaim berlebih dan ditandai Perlu dicek', () => {
  const ai = find(ANSWERS, 'Mengapa tertarik')
  assert.equal(ai.source, 'ai')
  assert.equal(ai.needs_review, true)
  assert.ok(ai.answer.includes(fx.overclaim))
  assert.equal(ANSWERS.length, 10)
})

// ─────────────────────────────────────────────────────────── fungsi murni

test('parseAnswerEdit: menerima teks, merapikan akhir baris, dan menolak bentuk yang salah', () => {
  assert.deepEqual(parseAnswerEdit({ question: 'Q', answer: '  halo\r\ndunia  ' }), { ok: true, question: 'Q', answer: 'halo\ndunia' })
  for (const body of [null, 'teks', [], {}, { question: 'Q' }, { answer: 'A' }, { question: '', answer: 'A' }, { question: 'Q', answer: 5 }, { question: 'Q', answer: ['A'] }, { question: 7, answer: 'A' }]) {
    const r: any = parseAnswerEdit(body)
    assert.equal(r.ok, false, JSON.stringify(body))
    assert.equal(r.status, 400)
  }
  assert.equal((parseAnswerEdit({ question: 'Q', answer: '   \n  ' }) as any).code, 'invalid_answer')
  assert.equal((parseAnswerEdit({ question: 'Q'.repeat(301), answer: 'A' }) as any).code, 'invalid_question')
})

test('parseAnswerEdit: karakter kontrol dibuang (jsonb menolak \\u0000) dan batas panjang ditegakkan', () => {
  const ok: any = parseAnswerEdit({ question: 'Q', answer: 'a\u0000b\u0007c\td' })
  assert.equal(ok.answer, 'abc\td')
  assert.equal((parseAnswerEdit({ question: 'Q', answer: '\u0000\u0000' }) as any).code, 'invalid_answer')
  assert.equal((parseAnswerEdit({ question: 'Q', answer: 'x'.repeat(MAX_EDITED_ANSWER_LENGTH) }) as any).ok, true)
  const tooLong: any = parseAnswerEdit({ question: 'Q', answer: 'x'.repeat(MAX_EDITED_ANSWER_LENGTH + 1) })
  assert.deepEqual([tooLong.ok, tooLong.status, tooLong.code], [false, 400, 'answer_too_long'])
})

test('isEditableAnswer: kartu AI boleh; kartu hasil Pengaturan Otomasi atau Profil tidak', () => {
  assert.equal(isEditableAnswer(find(ANSWERS, 'Mengapa tertarik')), true)
  for (const q of ['Nama lengkap', 'Email', 'Nomor telepon', 'Kota domisili', 'Negara', 'Total pengalaman kerja (tahun)', 'Ekspektasi gaji', 'Masa pemberitahuan (notice period)', 'Butuh sponsor visa?', 'Profil LinkedIn']) {
    assert.equal(isEditableAnswer({ question: q }), false, q)
  }
})

test('markEditableAnswers: hanya baris pending diberi daftar kartu editable, isi answers tidak berubah', () => {
  const [pending, approved] = markEditableAnswers([approvalRow(), approvalRow({ id: 'x', status: 'approved' })])
  assert.deepEqual(pending.editable_questions, [INTEREST])
  assert.deepEqual(pending.answers, ANSWERS, 'answers dikirim ke layar persis seperti tersimpan')
  assert.ok(!('editable_questions' in approved))
})

test('applyAnswerEdit: satu kartu berubah (source user, tidak perlu dicek, catatan lama hilang), kartu lain sama persis', () => {
  const withNote = structuredClone(ANSWERS)
  find(withNote, 'Mengapa tertarik').note = 'Catatan lama tentang teks lama.'
  const r: any = applyAnswerEdit(withNote, { question: INTEREST, answer: FIXED })
  assert.equal(r.ok, true)
  const card = find(r.answers, 'Mengapa tertarik')
  assert.deepEqual(card, { question: INTEREST, answer: FIXED, source: 'user', needs_review: false, confidence: 1 })
  assert.equal(r.answers.length, ANSWERS.length)
  assert.deepEqual(r.answers.slice(0, 9), ANSWERS.slice(0, 9))
  assert.ok(!JSON.stringify(r.answers).includes(fx.overclaim))
})

test('applyAnswerEdit: pertanyaan tidak ada = 404, kartu pengaturan = 422, daftar kosong atau bukan array = 404', () => {
  assert.deepEqual(pick(applyAnswerEdit(ANSWERS, { question: 'Pertanyaan lain?', answer: 'x' })), [404, 'answer_not_found'])
  assert.deepEqual(pick(applyAnswerEdit(ANSWERS, { question: 'Ekspektasi gaji', answer: '99' })), [422, 'answer_not_editable'])
  assert.deepEqual(pick(applyAnswerEdit([], { question: INTEREST, answer: 'x' })), [404, 'answer_not_found'])
  assert.deepEqual(pick(applyAnswerEdit(null, { question: INTEREST, answer: 'x' })), [404, 'answer_not_found'])
})
const pick = (r: any) => [r.status, r.code]

test('editedInterestAnswer: hanya kartu "mengapa tertarik" yang disunting pengguna; AI, kosong, atau kartu pengaturan diabaikan', () => {
  assert.equal(editedInterestAnswer(ANSWERS), null, 'kartu AI belum disunting')
  const edited = (applyAnswerEdit(ANSWERS, { question: INTEREST, answer: FIXED }) as any).answers
  assert.equal(editedInterestAnswer(edited), FIXED)
  assert.equal(editedInterestAnswer([{ question: 'Ekspektasi gaji', answer: '1', source: 'user' }]), null)
  assert.equal(editedInterestAnswer([{ question: INTEREST, answer: '   ', source: 'user' }]), null)
  assert.equal(editedInterestAnswer('bukan array'), null)
  assert.equal(editedInterestAnswer(null), null)
})

test('isInterestQuestionLabel: pertanyaan alasan tertarik ya; surat lamaran dan pertanyaan lain tidak', () => {
  for (const l of ['Why are you interested in this role?', 'Why do you want to work at Team Online?', 'Mengapa tertarik pada posisi ini di Team Online?', 'Motivation']) {
    assert.equal(isInterestQuestionLabel(l), true, l)
  }
  for (const l of ['Cover letter', 'Surat lamaran', 'Message to the hiring manager', 'Expected salary', 'LinkedIn profile']) {
    assert.equal(isInterestQuestionLabel(l), false, l)
  }
})

// ─────────────────────────────────────────────────────────── penyegaran kartu

test('refreshApprovalAnswers: kartu source user tidak dihitung ulang dan kartu pengaturan lain tetap disegarkan', async () => {
  const edited = (applyAnswerEdit(ANSWERS, { question: INTEREST, answer: FIXED }) as any).answers as ApprovalAnswer[]
  // Kartu pengaturan yang sudah disunting paksa (data lama): tetap dipertahankan sebagai tulisan pengguna.
  edited[6] = { ...edited[6], answer: '15000000', source: 'user', needs_review: false, confidence: 1 }
  const sources = { settings: { first_name: 'Budi', last_name: 'Uji', desired_salary: 10000000, years_of_experience: 3 }, profileRow: { id: U1 }, workExperiences: [] }
  const out = (await refreshApprovalAnswers(edited, sources as any, { email: EMAIL, company: fx.approval.company, coverLetter: null }))!
  assert.equal(find(out, 'Mengapa tertarik').answer, FIXED)
  assert.equal(find(out, 'Mengapa tertarik').source, 'user')
  assert.equal(find(out, 'Mengapa tertarik').needs_review, false)
  assert.equal(find(out, 'Ekspektasi gaji').answer, '15000000')
  assert.equal(find(out, 'Nama lengkap').answer, 'Budi Uji', 'kartu pengaturan lain tetap dihitung ulang dari pengaturan')
  assert.equal(aiCalls, 0)
})

test('refreshApprovalAnswers: catatan lama dilepas dari kartu user tanpa mengembalikan Perlu dicek', async () => {
  const edited = (applyAnswerEdit(ANSWERS, { question: INTEREST, answer: FIXED }) as any).answers as ApprovalAnswer[]
  const idx = edited.findIndex((a) => a.question === INTEREST)
  edited[idx] = {
    ...edited[idx],
    note: 'Jawaban "Mengapa tertarik pada posisi ini di Team Online?" menyebut lama pengalaman 10 tahun, sedangkan profilmu mencatat 3 tahun. Periksa dan samakan angkanya sebelum menyetujui.',
    needs_review: true,
  }
  const sources = { settings: { years_of_experience: 3 }, profileRow: { id: U1, experience_years: 3 }, workExperiences: [] }
  const out = (await refreshApprovalAnswers(edited, sources as any, { email: EMAIL, company: fx.approval.company, coverLetter: null }))!
  const card = find(out, 'Mengapa tertarik')
  assert.equal(card.note, undefined, 'teks tidak lagi menyimpang, catatan hilang')
  assert.equal(card.needs_review, false, 'jawaban pengguna tidak kembali ditandai')
})

// ─────────────────────────────────────────────────────────── rute PATCH /:id/answers

test('PATCH answers: pemilik menyimpan satu kartu; hanya kolom answers berubah, kartu lain dan surat utuh, model tidak dipanggil', async () => {
  const db = seed()
  const app = await buildApp(db)

  const res = await patch(app, { question: INTEREST, answer: `  ${FIXED}  ` })

  assert.equal(res.statusCode, 200, res.body)
  const body = res.json()
  assert.equal(body.success, true)
  const card = find(body.approval.answers, 'Mengapa tertarik')
  assert.equal(card.answer, FIXED)
  assert.equal(card.source, 'user')
  assert.equal(card.needs_review, false)
  assert.deepEqual(body.approval.editable_questions, [INTEREST], 'layar diberi tahu kartu ini masih boleh disunting')

  const row = stored(db)
  assert.deepEqual(find(row.answers, 'Mengapa tertarik'), { question: INTEREST, answer: FIXED, source: 'user', needs_review: false, confidence: 1 })
  assert.deepEqual(row.answers.slice(0, 9), ANSWERS.slice(0, 9))
  assert.ok(row.answers.every((a: any) => !('reason' in a)) && !('editable_questions' in row), 'penanda layar tidak disimpan')
  assert.equal(row.status, 'pending')
  assert.equal(row.cover_letter, approvalRow().cover_letter)
  const writes = db.writes.filter((w) => w.table === 'approval_requests' && w.op === 'update')
  assert.equal(writes.length, 1)
  assert.deepEqual(Object.keys(writes[0].payload), ['answers'])
  assert.equal(aiCalls, 0)
})

test('PATCH answers: sesudah sunting, GET /pending tetap menampilkan teks pengguna dan tidak menimpanya', async () => {
  const db = seed()
  const app = await buildApp(db)
  assert.equal((await patch(app, { question: INTEREST, answer: FIXED })).statusCode, 200)

  const res = await app.inject({ method: 'GET', url: '/api/approvals/pending' })

  const [row] = res.json()
  const card = find(row.answers, 'Mengapa tertarik')
  assert.equal(card.answer, FIXED)
  assert.equal(card.source, 'user')
  assert.equal(card.needs_review, false)
  assert.equal(find(stored(db).answers, 'Mengapa tertarik').answer, FIXED)
  assert.ok(!JSON.stringify(stored(db).answers).includes(fx.overclaim))
})

test('PATCH answers: pengguna lain mendapat 404 dan baris tidak berubah', async () => {
  const db = seed()
  const app = await buildApp(db, U2)

  const res = await patch(app, { question: INTEREST, answer: FIXED })

  assert.equal(res.statusCode, 404)
  assert.deepEqual(stored(db).answers, ANSWERS)
  assert.equal(db.writes.filter((w) => w.table === 'approval_requests').length, 0)
})

test('PATCH answers: tanpa login 401', async () => {
  const db = seed()
  const app = await buildApp(db, null)
  assert.equal((await patch(app, { question: INTEREST, answer: FIXED })).statusCode, 401)
  assert.deepEqual(stored(db).answers, ANSWERS)
})

test('PATCH answers: persetujuan yang bukan pending ditolak 409 (approved, rejected, expired) dan yang lewat batas waktu 410', async () => {
  for (const status of ['approved', 'rejected', 'expired']) {
    const db = seed(approvalRow({ status }))
    const res = await patch(await buildApp(db), { question: INTEREST, answer: FIXED })
    assert.equal(res.statusCode, 409, status)
    assert.equal(res.json().code, 'already_processed')
    assert.deepEqual(stored(db).answers, ANSWERS, status)
  }
  const db = seed(approvalRow({ expires_at: PAST }))
  const res = await patch(await buildApp(db), { question: INTEREST, answer: FIXED })
  assert.equal(res.statusCode, 410)
  assert.deepEqual(stored(db).answers, ANSWERS)
})

test('PATCH answers: jawaban kosong, bukan teks, atau lebih dari batas = 400 dan baris tidak berubah', async () => {
  const db = seed()
  const app = await buildApp(db)
  const cases: Array<[unknown, string]> = [
    [{ question: INTEREST, answer: '   ' }, 'invalid_answer'],
    [{ question: INTEREST, answer: 42 }, 'invalid_answer'],
    [{ question: INTEREST, answer: { a: 1 } }, 'invalid_answer'],
    [{ question: INTEREST, answer: 'x'.repeat(MAX_EDITED_ANSWER_LENGTH + 1) }, 'answer_too_long'],
    [{ answer: FIXED }, 'invalid_question'],
    [{}, 'invalid_question'],
  ]
  for (const [payload, code] of cases) {
    const res = await patch(app, payload)
    assert.equal(res.statusCode, 400, JSON.stringify(payload).slice(0, 80))
    assert.equal(res.json().code, code)
  }
  const exactly = await patch(app, { question: INTEREST, answer: 'x'.repeat(MAX_EDITED_ANSWER_LENGTH) })
  assert.equal(exactly.statusCode, 200, 'tepat di batas diterima')
})

test('PATCH answers: kartu tak dikenal 404, kartu dari Pengaturan/Profil 422, id bukan UUID 400', async () => {
  const db = seed()
  const app = await buildApp(db)
  const unknown = await patch(app, { question: 'Pertanyaan yang tidak ada?', answer: FIXED })
  assert.deepEqual([unknown.statusCode, unknown.json().code], [404, 'answer_not_found'])
  const fromSettings = await patch(app, { question: 'Ekspektasi gaji', answer: '99999999' })
  assert.deepEqual([fromSettings.statusCode, fromSettings.json().code], [422, 'answer_not_editable'])
  assert.equal((await patch(app, { question: INTEREST, answer: FIXED }, 'bukan-uuid')).statusCode, 400)
  assert.deepEqual(stored(db).answers, ANSWERS)
})

test('PATCH answers: teks baru yang masih menyebut angka pengalaman berbeda dari profil diberi catatan dan tetap dicek', async () => {
  const db = seed()
  const app = await buildApp(db)

  const res = await patch(app, { question: INTEREST, answer: 'I have 10 years of experience in testing.' })

  assert.equal(res.statusCode, 200, res.body)
  const card = find(stored(db).answers, 'Mengapa tertarik')
  assert.equal(card.source, 'user')
  assert.equal(card.answer, 'I have 10 years of experience in testing.')
  assert.equal(card.needs_review, true)
  assert.match(String(card.note), /10 tahun|3 tahun/)
  // Disunting lagi dengan teks yang sesuai: catatan lama hilang dan kartu bersih.
  const again = await patch(app, { question: INTEREST, answer: FIXED })
  assert.equal(again.statusCode, 200)
  const clean = find(stored(db).answers, 'Mengapa tertarik')
  assert.equal(clean.needs_review, false)
  assert.equal(clean.note, undefined)
})

test('PATCH answers: persetujuan tanpa kartu tersimpan = 404 answer_not_found', async () => {
  const db = seed(approvalRow({ answers: null }))
  const res = await patch(await buildApp(db), { question: INTEREST, answer: FIXED })
  assert.deepEqual([res.statusCode, res.json().code], [404, 'answer_not_found'])
})

test('PATCH answers: tulis gagal karena status berubah di tengah jalan = 409, bukan 200', async () => {
  const db = seed()
  const app = await buildApp(db)
  // Persetujuan disetujui di tab lain tepat sesudah dibaca: update terkunci status pending tidak mengenai baris apa pun.
  const original = db.from.bind(db)
  ;(db as any).from = (table: string) => {
    const q: any = original(table)
    if (table === 'approval_requests') {
      const update = q.update.bind(q)
      q.update = (payload: any) => {
        stored(db).status = 'approved'
        return update(payload)
      }
    }
    return q
  }
  const res = await patch(app, { question: INTEREST, answer: FIXED })
  assert.equal(res.statusCode, 409)
  assert.deepEqual(stored(db).answers, ANSWERS)
})
