// FILE TES: tests/approval-answer-edit.test.ts. Menguji penyuntingan jawaban pada kartu persetujuan: services/approval-answer-edit.ts (parseAnswerEdit, applyAnswerEdit, isEditableAnswer, markEditableAnswers,
// editedInterestAnswer, isInterestQuestionLabel), services/approval-answers.service.ts (refreshApprovalAnswers) dan rute PATCH /api/approvals/:id/answers di api/routes/approval.ts.
// Jenis: tes unit (fungsi murni) dan integrasi (Fastify app.inject + FakeDb); fixture JSON adalah kolom answers dari baris production nyata; model AI diblokir. Cara menjalankan: `npx tsx --test tests/approval-answer-edit.test.ts`.
// Konsep: human-in-the-loop. Pengguna boleh menyunting jawaban AI sebelum menyetujui, tetapi kartu dari Pengaturan atau Profil tidak. Padanan Laravel: PATCH endpoint dengan FormRequest dan policy kepemilikan.
import { test, beforeEach } from 'node:test'  // test dan beforeEach bawaan node:test
import assert from 'node:assert/strict'  // assert strict
import { readFileSync } from 'node:fs'  // baca fixture JSON
import Fastify from 'fastify'  // Fastify: server uji
import { FakeDb } from './helpers/fakeDb.ts'  // DB palsu in-memory
import { aiPipelineService } from '../services/ai-pipeline.service.ts'  // pipeline AI (generateAnswer diblokir agar tidak memanggil model asli)
import { approvalRoutes } from '../api/routes/approval.ts'  // rute persetujuan asli
import { refreshApprovalAnswers, type ApprovalAnswer } from '../services/approval-answers.service.ts'  // penyegar kartu dan tipe jawaban
import {  // fungsi penyuntingan jawaban yang diuji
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
const fx = JSON.parse(readFileSync(new URL('./fixtures/uat062-team-online-answers.json', import.meta.url), 'utf8'))  // fixture nyata kartu Team Online
const ANSWERS: ApprovalAnswer[] = fx.answers  // daftar kartu jawaban
const INTEREST: string = fx.interestQuestion  // pertanyaan Mengapa tertarik
const FIXED = 'I am interested in this QA role because it matches my background in building reliable, well-tested systems.'  // teks perbaikan yang benar

let aiCalls = 0  // penghitung panggilan AI (harus tetap 0)
beforeEach(() => {  // sebelum tiap tes
  aiCalls = 0  // reset penghitung
  ;(aiPipelineService as any).generateAnswer = async () => {  // AI asli diblokir
    aiCalls++  // hitung
    throw new Error('real AI call blocked in tests')  // galat bila dipanggil
  }
})

const U1 = '11111111-1111-4111-8111-111111111111'  // id pengguna pemilik
const U2 = '99999999-9999-4999-8999-999999999999'  // id pengguna lain
const AP1 = '22222222-2222-4222-8222-222222222222'  // id persetujuan
const EMAIL = 'budi.uji@contoh.test'  // email uji
const FUTURE = new Date(Date.now() + 3_600_000).toISOString()  // waktu depan: persetujuan belum kedaluwarsa
const PAST = new Date(Date.now() - 3_600_000).toISOString()  // waktu lampau: sudah kedaluwarsa

const approvalRow = (over: Record<string, unknown> = {}) => ({  // pembuat baris persetujuan uji, over menimpa bidang
  id: AP1,
  user_id: U1,
  job_id: 'j1',
  job_title: fx.approval.job_title,
  company: fx.approval.company,
  platform: fx.approval.platform,
  status: 'pending',
  expires_at: FUTURE,
  created_at: new Date().toISOString(),
  cover_letter: 'Dear Hiring Team,\n\nI am applying for the IT Tester role.',  // surat lamaran uji
  answers: structuredClone(ANSWERS),  // salinan kartu agar tes tidak saling memengaruhi
  ...over,
})

const seed = (row: Record<string, unknown> = approvalRow()) =>  // DB palsu berisi persetujuan, pengaturan, profil
  new FakeDb({
    approval_requests: [row],
    user_automation_settings: [{ id: 's1', user_id: U1, first_name: 'Budi', last_name: 'Uji', years_of_experience: 3 }],
    profiles: [{ id: U1, full_name: 'Budi Uji', experience_years: 3 }],
    work_experiences: [],
  })

async function buildApp(db: FakeDb, userId: string | null = U1) {  // pembuat app uji dengan pengguna login (atau tanpa login bila null)
  const app = Fastify({ logger: false })
  app.addHook('preHandler', async (req: any) => {  // hook auth palsu
    if (userId) req.user = { id: userId, email: EMAIL }  // pasang pengguna
  })
  await app.register(approvalRoutes, { prefix: '/api/approvals', db, queue: {} as any, guard: { checkActionRateLimit: async () => {} } })  // pasang rute persetujuan dengan DB palsu
  return app
}

const patch = (app: Awaited<ReturnType<typeof buildApp>>, payload: unknown, id = AP1) =>  // pembantu PATCH kartu
  app.inject({ method: 'PATCH', url: `/api/approvals/${id}/answers`, payload: payload as any })
const stored = (db: FakeDb) => db.rows('approval_requests')[0]  // baris persetujuan tersimpan
const find = (list: ApprovalAnswer[], part: string) => list.find((a) => a.question.includes(part))!  // cari kartu menurut potongan pertanyaan

// ─────────────────────────────────────────────────────────── bentuk data asli

// Kasus: fixture asli: kartu AI Team Online memuat klaim berlebih dan ditandai Perlu dicek.
test('fixture asli: kartu AI Team Online memuat klaim berlebih dan ditandai Perlu dicek', () => {
  const ai = find(ANSWERS, 'Mengapa tertarik')  // kartu Mengapa tertarik
  assert.equal(ai.source, 'ai')  // sumber AI
  assert.equal(ai.needs_review, true)  // perlu dicek
  assert.ok(ai.answer.includes(fx.overclaim))  // memuat klaim berlebih
  assert.equal(ANSWERS.length, 10)  // sepuluh kartu
})

// ─────────────────────────────────────────────────────────── fungsi murni

// Kasus: parseAnswerEdit menerima teks, merapikan akhir baris, dan menolak bentuk yang salah (400).
test('parseAnswerEdit: menerima teks, merapikan akhir baris, dan menolak bentuk yang salah', () => {
  assert.deepEqual(parseAnswerEdit({ question: 'Q', answer: '  halo\r\ndunia  ' }), { ok: true, question: 'Q', answer: 'halo\ndunia' })  // CRLF menjadi LF dan spasi tepi dibuang
  for (const body of [null, 'teks', [], {}, { question: 'Q' }, { answer: 'A' }, { question: '', answer: 'A' }, { question: 'Q', answer: 5 }, { question: 'Q', answer: ['A'] }, { question: 7, answer: 'A' }]) {  // berbagai badan tidak sah
    const r: any = parseAnswerEdit(body)  // cek
    assert.equal(r.ok, false, JSON.stringify(body))  // ditolak
    assert.equal(r.status, 400)  // status 400
  }
  assert.equal((parseAnswerEdit({ question: 'Q', answer: '   \n  ' }) as any).code, 'invalid_answer')  // jawaban hanya spasi
  assert.equal((parseAnswerEdit({ question: 'Q'.repeat(301), answer: 'A' }) as any).code, 'invalid_question')  // pertanyaan terlalu panjang
})

// Kasus: karakter kontrol dibuang (jsonb menolak NUL) dan batas panjang ditegakkan.
test('parseAnswerEdit: karakter kontrol dibuang (jsonb menolak \\u0000) dan batas panjang ditegakkan', () => {
  const ok: any = parseAnswerEdit({ question: 'Q', answer: 'a\u0000b\u0007c\td' })  // NUL dan karakter kontrol dibuang, tab dipertahankan
  assert.equal(ok.answer, 'abc\td')  // hasil bersih
  assert.equal((parseAnswerEdit({ question: 'Q', answer: '\u0000\u0000' }) as any).code, 'invalid_answer')  // hanya karakter kontrol: kosong
  assert.equal((parseAnswerEdit({ question: 'Q', answer: 'x'.repeat(MAX_EDITED_ANSWER_LENGTH) }) as any).ok, true)  // tepat di batas diterima
  const tooLong: any = parseAnswerEdit({ question: 'Q', answer: 'x'.repeat(MAX_EDITED_ANSWER_LENGTH + 1) })  // satu di atas batas
  assert.deepEqual([tooLong.ok, tooLong.status, tooLong.code], [false, 400, 'answer_too_long'])  // ditolak dengan kode answer_too_long
})

// Kasus: isEditableAnswer: kartu AI boleh disunting; kartu hasil Pengaturan Otomasi atau Profil tidak.
test('isEditableAnswer: kartu AI boleh; kartu hasil Pengaturan Otomasi atau Profil tidak', () => {
  assert.equal(isEditableAnswer(find(ANSWERS, 'Mengapa tertarik')), true)  // kartu AI
  for (const q of ['Nama lengkap', 'Email', 'Nomor telepon', 'Kota domisili', 'Negara', 'Total pengalaman kerja (tahun)', 'Ekspektasi gaji', 'Masa pemberitahuan (notice period)', 'Butuh sponsor visa?', 'Profil LinkedIn']) {  // kartu pengaturan atau profil
    assert.equal(isEditableAnswer({ question: q }), false, q)  // tidak boleh
  }
})

// Kasus: markEditableAnswers: hanya baris pending diberi daftar kartu editable; isi answers tidak berubah.
test('markEditableAnswers: hanya baris pending diberi daftar kartu editable, isi answers tidak berubah', () => {
  const [pending, approved] = markEditableAnswers([approvalRow(), approvalRow({ id: 'x', status: 'approved' })])  // satu pending, satu approved
  assert.deepEqual(pending.editable_questions, [INTEREST])  // daftar kartu yang boleh disunting
  assert.deepEqual(pending.answers, ANSWERS, 'answers dikirim ke layar persis seperti tersimpan')  // isi answers sama persis
  assert.ok(!('editable_questions' in approved))  // approved tidak diberi penanda
})

// Kasus: applyAnswerEdit: satu kartu berubah (sumber user, tidak perlu dicek, catatan lama hilang); kartu lain sama persis.
test('applyAnswerEdit: satu kartu berubah (source user, tidak perlu dicek, catatan lama hilang), kartu lain sama persis', () => {
  const withNote = structuredClone(ANSWERS)  // siapkan kartu dengan catatan lama
  find(withNote, 'Mengapa tertarik').note = 'Catatan lama tentang teks lama.'  // tambah catatan
  const r: any = applyAnswerEdit(withNote, { question: INTEREST, answer: FIXED })  // terapkan penyuntingan
  assert.equal(r.ok, true)  // berhasil
  const card = find(r.answers, 'Mengapa tertarik')  // kartu hasil
  assert.deepEqual(card, { question: INTEREST, answer: FIXED, source: 'user', needs_review: false, confidence: 1 })  // bentuk kartu baru
  assert.equal(r.answers.length, ANSWERS.length)  // jumlah kartu sama
  assert.deepEqual(r.answers.slice(0, 9), ANSWERS.slice(0, 9))  // sembilan kartu pertama tidak berubah
  assert.ok(!JSON.stringify(r.answers).includes(fx.overclaim))  // klaim berlebih hilang
})

// Kasus: pertanyaan tidak ada = 404, kartu pengaturan = 422, daftar kosong atau bukan array = 404.
test('applyAnswerEdit: pertanyaan tidak ada = 404, kartu pengaturan = 422, daftar kosong atau bukan array = 404', () => {
  assert.deepEqual(pick(applyAnswerEdit(ANSWERS, { question: 'Pertanyaan lain?', answer: 'x' })), [404, 'answer_not_found'])  // pertanyaan tidak ada
  assert.deepEqual(pick(applyAnswerEdit(ANSWERS, { question: 'Ekspektasi gaji', answer: '99' })), [422, 'answer_not_editable'])  // kartu pengaturan tidak boleh
  assert.deepEqual(pick(applyAnswerEdit([], { question: INTEREST, answer: 'x' })), [404, 'answer_not_found'])  // daftar kosong
  assert.deepEqual(pick(applyAnswerEdit(null, { question: INTEREST, answer: 'x' })), [404, 'answer_not_found'])  // bukan array
})
const pick = (r: any) => [r.status, r.code]  // pembantu: ambil status dan kode

// Kasus: editedInterestAnswer: hanya kartu mengapa tertarik yang disunting pengguna; AI, kosong, atau kartu pengaturan diabaikan.
test('editedInterestAnswer: hanya kartu "mengapa tertarik" yang disunting pengguna; AI, kosong, atau kartu pengaturan diabaikan', () => {
  assert.equal(editedInterestAnswer(ANSWERS), null, 'kartu AI belum disunting')  // kartu AI belum disunting
  const edited = (applyAnswerEdit(ANSWERS, { question: INTEREST, answer: FIXED }) as any).answers  // kartu setelah sunting
  assert.equal(editedInterestAnswer(edited), FIXED)  // teks hasil sunting
  assert.equal(editedInterestAnswer([{ question: 'Ekspektasi gaji', answer: '1', source: 'user' }]), null)  // kartu lain: null
  assert.equal(editedInterestAnswer([{ question: INTEREST, answer: '   ', source: 'user' }]), null)  // jawaban kosong: null
  assert.equal(editedInterestAnswer('bukan array'), null)  // bukan array: null
  assert.equal(editedInterestAnswer(null), null)  // null: null
})

// Kasus: isInterestQuestionLabel: pertanyaan alasan tertarik ya; surat lamaran dan pertanyaan lain tidak.
test('isInterestQuestionLabel: pertanyaan alasan tertarik ya; surat lamaran dan pertanyaan lain tidak', () => {
  for (const l of ['Why are you interested in this role?', 'Why do you want to work at Team Online?', 'Mengapa tertarik pada posisi ini di Team Online?', 'Motivation']) {  // label yang termasuk
    assert.equal(isInterestQuestionLabel(l), true, l)  // benar
  }
  for (const l of ['Cover letter', 'Surat lamaran', 'Message to the hiring manager', 'Expected salary', 'LinkedIn profile']) {  // label yang bukan
    assert.equal(isInterestQuestionLabel(l), false, l)  // salah
  }
})

// ─────────────────────────────────────────────────────────── penyegaran kartu

// Kasus: refreshApprovalAnswers: kartu source user tidak dihitung ulang; kartu pengaturan lain tetap disegarkan dari pengaturan.
test('refreshApprovalAnswers: kartu source user tidak dihitung ulang dan kartu pengaturan lain tetap disegarkan', async () => {
  const edited = (applyAnswerEdit(ANSWERS, { question: INTEREST, answer: FIXED }) as any).answers as ApprovalAnswer[]  // kartu setelah sunting
  // Kartu pengaturan yang sudah disunting paksa (data lama): tetap dipertahankan sebagai tulisan pengguna.
  edited[6] = { ...edited[6], answer: '15000000', source: 'user', needs_review: false, confidence: 1 }  // kartu pengaturan yang disunting paksa (data lama) dipertahankan
  const sources = { settings: { first_name: 'Budi', last_name: 'Uji', desired_salary: 10000000, years_of_experience: 3 }, profileRow: { id: U1 }, workExperiences: [] }  // sumber data pengaturan, profil, pengalaman
  const out = (await refreshApprovalAnswers(edited, sources as any, { email: EMAIL, company: fx.approval.company, coverLetter: null }))!  // segarkan
  assert.equal(find(out, 'Mengapa tertarik').answer, FIXED)  // jawaban pengguna tidak berubah
  assert.equal(find(out, 'Mengapa tertarik').source, 'user')  // sumber tetap user
  assert.equal(find(out, 'Mengapa tertarik').needs_review, false)  // tidak perlu dicek
  assert.equal(find(out, 'Ekspektasi gaji').answer, '15000000')  // gaji sunting tetap
  assert.equal(find(out, 'Nama lengkap').answer, 'Budi Uji', 'kartu pengaturan lain tetap dihitung ulang dari pengaturan')  // kartu pengaturan lain dihitung ulang
  assert.equal(aiCalls, 0)  // AI tidak dipanggil
})

// Kasus: catatan lama dilepas dari kartu user tanpa mengembalikan Perlu dicek.
test('refreshApprovalAnswers: catatan lama dilepas dari kartu user tanpa mengembalikan Perlu dicek', async () => {
  const edited = (applyAnswerEdit(ANSWERS, { question: INTEREST, answer: FIXED }) as any).answers as ApprovalAnswer[]  // kartu setelah sunting
  const idx = edited.findIndex((a) => a.question === INTEREST)  // posisi kartu
  edited[idx] = {  // beri catatan lama dan tandai perlu dicek
    ...edited[idx],
    note: 'Jawaban "Mengapa tertarik pada posisi ini di Team Online?" menyebut lama pengalaman 10 tahun, sedangkan profilmu mencatat 3 tahun. Periksa dan samakan angkanya sebelum menyetujui.',
    needs_review: true,
  }
  const sources = { settings: { years_of_experience: 3 }, profileRow: { id: U1, experience_years: 3 }, workExperiences: [] }  // sumber data
  const out = (await refreshApprovalAnswers(edited, sources as any, { email: EMAIL, company: fx.approval.company, coverLetter: null }))!  // segarkan
  const card = find(out, 'Mengapa tertarik')  // kartu
  assert.equal(card.note, undefined, 'teks tidak lagi menyimpang, catatan hilang')  // catatan hilang karena teks tidak lagi menyimpang
  assert.equal(card.needs_review, false, 'jawaban pengguna tidak kembali ditandai')  // jawaban pengguna tidak ditandai kembali
})

// ─────────────────────────────────────────────────────────── rute PATCH /:id/answers

// Kasus rute: pemilik menyimpan satu kartu; hanya kolom answers berubah; kartu lain dan surat utuh; model tidak dipanggil.
test('PATCH answers: pemilik menyimpan satu kartu; hanya kolom answers berubah, kartu lain dan surat utuh, model tidak dipanggil', async () => {
  const db = seed()  // DB berisi persetujuan pending
  const app = await buildApp(db)  // app untuk pemilik

  const res = await patch(app, { question: INTEREST, answer: `  ${FIXED}  ` })  // PATCH dengan spasi di tepi teks

  assert.equal(res.statusCode, 200, res.body)  // 200 OK
  const body = res.json()  // badan
  assert.equal(body.success, true)  // sukses
  const card = find(body.approval.answers, 'Mengapa tertarik')  // kartu hasil
  assert.equal(card.answer, FIXED)  // teks dirapikan
  assert.equal(card.source, 'user')  // sumber user
  assert.equal(card.needs_review, false)  // tidak perlu dicek
  assert.deepEqual(body.approval.editable_questions, [INTEREST], 'layar diberi tahu kartu ini masih boleh disunting')  // layar diberi tahu kartu masih boleh disunting

  const row = stored(db)  // baris di DB
  assert.deepEqual(find(row.answers, 'Mengapa tertarik'), { question: INTEREST, answer: FIXED, source: 'user', needs_review: false, confidence: 1 })  // bentuk kartu tersimpan
  assert.deepEqual(row.answers.slice(0, 9), ANSWERS.slice(0, 9))  // kartu lain utuh
  assert.ok(row.answers.every((a: any) => !('reason' in a)) && !('editable_questions' in row), 'penanda layar tidak disimpan')  // penanda layar tidak disimpan
  assert.equal(row.status, 'pending')  // status tetap pending
  assert.equal(row.cover_letter, approvalRow().cover_letter)  // surat tidak berubah
  const writes = db.writes.filter((w) => w.table === 'approval_requests' && w.op === 'update')  // tulis ke approval_requests
  assert.equal(writes.length, 1)  // hanya satu update
  assert.deepEqual(Object.keys(writes[0].payload), ['answers'])  // hanya kolom answers
  assert.equal(aiCalls, 0)  // model tidak dipanggil
})

// Kasus rute: sesudah sunting, GET /pending tetap menampilkan teks pengguna dan tidak menimpanya dengan AI.
test('PATCH answers: sesudah sunting, GET /pending tetap menampilkan teks pengguna dan tidak menimpanya', async () => {
  const db = seed()  // DB persetujuan
  const app = await buildApp(db)  // app
  assert.equal((await patch(app, { question: INTEREST, answer: FIXED })).statusCode, 200)  // sunting dulu

  const res = await app.inject({ method: 'GET', url: '/api/approvals/pending' })  // ambil daftar pending

  const [row] = res.json()  // baris pertama
  const card = find(row.answers, 'Mengapa tertarik')  // kartu
  assert.equal(card.answer, FIXED)  // teks pengguna
  assert.equal(card.source, 'user')  // sumber user
  assert.equal(card.needs_review, false)  // tidak perlu dicek
  assert.equal(find(stored(db).answers, 'Mengapa tertarik').answer, FIXED)  // DB juga menyimpan teks pengguna
  assert.ok(!JSON.stringify(stored(db).answers).includes(fx.overclaim))  // klaim berlebih tidak kembali
})

// Kasus rute: pengguna lain mendapat 404 dan baris tidak berubah.
test('PATCH answers: pengguna lain mendapat 404 dan baris tidak berubah', async () => {
  const db = seed()  // DB milik U1
  const app = await buildApp(db, U2)  // app untuk U2

  const res = await patch(app, { question: INTEREST, answer: FIXED })  // coba sunting

  assert.equal(res.statusCode, 404)  // 404
  assert.deepEqual(stored(db).answers, ANSWERS)  // kartu tidak berubah
  assert.equal(db.writes.filter((w) => w.table === 'approval_requests').length, 0)  // tidak ada tulis
})

// Kasus rute: tanpa login 401.
test('PATCH answers: tanpa login 401', async () => {
  const db = seed()
  const app = await buildApp(db, null)  // app tanpa pengguna
  assert.equal((await patch(app, { question: INTEREST, answer: FIXED })).statusCode, 401)  // 401
  assert.deepEqual(stored(db).answers, ANSWERS)  // kartu tidak berubah
})

// Kasus rute: persetujuan bukan pending ditolak 409 (approved, rejected, expired); yang lewat batas waktu 410.
test('PATCH answers: persetujuan yang bukan pending ditolak 409 (approved, rejected, expired) dan yang lewat batas waktu 410', async () => {
  for (const status of ['approved', 'rejected', 'expired']) {  // tiga status final
    const db = seed(approvalRow({ status }))  // DB dengan status itu
    const res = await patch(await buildApp(db), { question: INTEREST, answer: FIXED })  // coba sunting
    assert.equal(res.statusCode, 409, status)  // 409
    assert.equal(res.json().code, 'already_processed')  // kode already_processed
    assert.deepEqual(stored(db).answers, ANSWERS, status)  // kartu tidak berubah
  }
  const db = seed(approvalRow({ expires_at: PAST }))  // persetujuan kedaluwarsa
  const res = await patch(await buildApp(db), { question: INTEREST, answer: FIXED })  // coba sunting
  assert.equal(res.statusCode, 410)  // 410
  assert.deepEqual(stored(db).answers, ANSWERS)  // kartu tidak berubah
})

// Kasus rute: jawaban kosong, bukan teks, atau melebihi batas = 400 dan baris tidak berubah; tepat di batas diterima.
test('PATCH answers: jawaban kosong, bukan teks, atau lebih dari batas = 400 dan baris tidak berubah', async () => {
  const db = seed()  // DB
  const app = await buildApp(db)  // app
  const cases: Array<[unknown, string]> = [  // daftar payload buruk beserta kode galat
    [{ question: INTEREST, answer: '   ' }, 'invalid_answer'],
    [{ question: INTEREST, answer: 42 }, 'invalid_answer'],
    [{ question: INTEREST, answer: { a: 1 } }, 'invalid_answer'],
    [{ question: INTEREST, answer: 'x'.repeat(MAX_EDITED_ANSWER_LENGTH + 1) }, 'answer_too_long'],
    [{ answer: FIXED }, 'invalid_question'],
    [{}, 'invalid_question'],
  ]
  for (const [payload, code] of cases) {  // untuk tiap payload
    const res = await patch(app, payload)  // kirim
    assert.equal(res.statusCode, 400, JSON.stringify(payload).slice(0, 80))  // 400
    assert.equal(res.json().code, code)  // kode sesuai
  }
  const exactly = await patch(app, { question: INTEREST, answer: 'x'.repeat(MAX_EDITED_ANSWER_LENGTH) })  // tepat di batas
  assert.equal(exactly.statusCode, 200, 'tepat di batas diterima')  // diterima
})

// Kasus rute: kartu tak dikenal 404, kartu dari Pengaturan atau Profil 422, id bukan UUID 400.
test('PATCH answers: kartu tak dikenal 404, kartu dari Pengaturan/Profil 422, id bukan UUID 400', async () => {
  const db = seed()  // DB
  const app = await buildApp(db)  // app
  const unknown = await patch(app, { question: 'Pertanyaan yang tidak ada?', answer: FIXED })  // pertanyaan tidak ada
  assert.deepEqual([unknown.statusCode, unknown.json().code], [404, 'answer_not_found'])  // 404 answer_not_found
  const fromSettings = await patch(app, { question: 'Ekspektasi gaji', answer: '99999999' })  // kartu pengaturan
  assert.deepEqual([fromSettings.statusCode, fromSettings.json().code], [422, 'answer_not_editable'])  // 422 answer_not_editable
  assert.equal((await patch(app, { question: INTEREST, answer: FIXED }, 'bukan-uuid')).statusCode, 400)  // id bukan UUID
  assert.deepEqual(stored(db).answers, ANSWERS)  // kartu tidak berubah
})

// Kasus rute: teks baru yang menyebut angka pengalaman berbeda dari profil diberi catatan dan tetap dicek; sunting lagi dengan teks benar membersihkan kartu.
test('PATCH answers: teks baru yang masih menyebut angka pengalaman berbeda dari profil diberi catatan dan tetap dicek', async () => {
  const db = seed()  // DB
  const app = await buildApp(db)  // app

  const res = await patch(app, { question: INTEREST, answer: 'I have 10 years of experience in testing.' })  // teks 10 tahun padahal profil 3 tahun

  assert.equal(res.statusCode, 200, res.body)  // 200
  const card = find(stored(db).answers, 'Mengapa tertarik')  // kartu tersimpan
  assert.equal(card.source, 'user')  // sumber user
  assert.equal(card.answer, 'I have 10 years of experience in testing.')  // teks tersimpan
  assert.equal(card.needs_review, true)  // tetap perlu dicek
  assert.match(String(card.note), /10 tahun|3 tahun/)  // catatan menyebut angka
  // Disunting lagi dengan teks yang sesuai: catatan lama hilang dan kartu bersih.
  const again = await patch(app, { question: INTEREST, answer: FIXED })  // sunting lagi dengan teks sesuai
  assert.equal(again.statusCode, 200)  // 200
  const clean = find(stored(db).answers, 'Mengapa tertarik')  // kartu bersih
  assert.equal(clean.needs_review, false)  // tidak perlu dicek
  assert.equal(clean.note, undefined)  // catatan hilang
})

// Kasus rute: persetujuan tanpa kartu tersimpan = 404 answer_not_found.
test('PATCH answers: persetujuan tanpa kartu tersimpan = 404 answer_not_found', async () => {
  const db = seed(approvalRow({ answers: null }))  // DB tanpa kartu
  const res = await patch(await buildApp(db), { question: INTEREST, answer: FIXED })  // sunting
  assert.deepEqual([res.statusCode, res.json().code], [404, 'answer_not_found'])  // 404 answer_not_found
})

// Kasus rute: tulis gagal karena status berubah di tengah jalan = 409, bukan 200 (kunci status pending).
test('PATCH answers: tulis gagal karena status berubah di tengah jalan = 409, bukan 200', async () => {
  const db = seed()  // DB
  const app = await buildApp(db)  // app
  // Persetujuan disetujui di tab lain tepat sesudah dibaca: update terkunci status pending tidak mengenai baris apa pun.
  const original = db.from.bind(db)  // simpan from asli
  ;(db as any).from = (table: string) => {  // timpa from
    const q: any = original(table)  // query builder asli
    if (table === 'approval_requests') {  // hanya untuk tabel persetujuan
      const update = q.update.bind(q)  // update asli
      q.update = (payload: any) => {  // update palsu
        stored(db).status = 'approved'  // ubah status jadi approved sebelum update berjalan
        return update(payload)  // lanjutkan update
      }
    }
    return q
  }
  const res = await patch(app, { question: INTEREST, answer: FIXED })  // coba sunting
  assert.equal(res.statusCode, 409)  // 409
  assert.deepEqual(stored(db).answers, ANSWERS)  // kartu tidak berubah
})
