import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// STATUS UAT-062: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/integration/approval-answers-edit.test.ts) | E2E BELUM
/**
 * Integrasi UAT-062: PATCH /api/approvals/:id/answers pada server backend sungguhan, klien supabase-js sungguhan, dan
 * Supabase tiruan strik. Kartu dari baris production Team Online (tests/fixtures/uat062-team-online-answers.json): kartu AI
 * "Mengapa tertarik ..." memuat klaim berlebih dan kini bisa dibetulkan pengguna sebelum Setujui.
 */
const h = await import('../helpers/backendHarness.ts')
const { api, fake, USER_A, USER_B, seedApproval, past } = h
const fx = JSON.parse(readFileSync(new URL('../fixtures/uat062-team-online-answers.json', import.meta.url), 'utf8'))
const INTEREST: string = fx.interestQuestion
const FIXED = 'I am interested in this QA role because it matches my background in building reliable, well-tested systems.'

beforeEach(() => {
  fake.reset()
  fake.seed('user_automation_settings', { user_id: USER_A.id, first_name: 'Budi', last_name: 'Uji', country: 'Indonesia', current_city: 'Yogyakarta', years_of_experience: 3 })
})
after(async () => {
  await fake.close()
  setTimeout(() => process.exit(process.exitCode ?? 0), 50).unref()
})

const seed = (approval: Record<string, any> = {}) =>
  seedApproval({
    approval: { status: 'pending', company: fx.approval.company, job_title: fx.approval.job_title, platform: 'greenhouse', answers: structuredClone(fx.answers), ...approval },
  })
const patch = (approvalId: string, body: unknown, user?: { token: string } | null) => api('PATCH', `/api/approvals/${approvalId}/answers`, { body, user })
const storedAnswers = (approvalId: string) => fake.rows('approval_requests').find((r) => r.id === approvalId)!.answers as any[]
const find = (list: any[], part: string) => list.find((a) => a.question.includes(part))

test('pemilik menyunting kartu AI: tersimpan sebagai source user, layar (GET pending dan GET :id) menampilkan teks baru, klaim berlebih hilang', async () => {
  const { approvalId } = seed()

  const res = await patch(approvalId, { question: INTEREST, answer: FIXED })

  assert.equal(res.status, 200, res.text)
  assert.equal(res.body.success, true)
  const saved = find(storedAnswers(approvalId), 'Mengapa tertarik')
  assert.deepEqual(saved, { question: INTEREST, answer: FIXED, source: 'user', needs_review: false, confidence: 1 })
  assert.ok(!JSON.stringify(storedAnswers(approvalId)).includes(fx.overclaim))

  const pending = await api('GET', '/api/approvals/pending')
  assert.equal(pending.status, 200, pending.text)
  const card = find(pending.body[0].answers, 'Mengapa tertarik')
  assert.equal(card.answer, FIXED)
  assert.equal(card.source, 'user')
  assert.equal(card.needs_review, false)
  assert.deepEqual(pending.body[0].editable_questions, [INTEREST])

  const one = await api('GET', `/api/approvals/${approvalId}`)
  assert.equal(find(one.body.answers, 'Mengapa tertarik').answer, FIXED)
  // Penanda layar tidak ikut tersimpan di database.
  assert.ok(storedAnswers(approvalId).every((a) => !('reason' in a)))
  assert.ok(!('editable_questions' in fake.rows('approval_requests').find((r) => r.id === approvalId)!))
})

test('sebelum disunting kartu AI ada di editable_questions dan Perlu dicek; kartu dari Pengaturan/Profil tidak', async () => {
  const { approvalId } = seed()
  const one = await api('GET', `/api/approvals/${approvalId}`)
  assert.equal(one.status, 200, one.text)
  const ai = find(one.body.answers, 'Mengapa tertarik')
  assert.equal(ai.needs_review, true)
  assert.deepEqual(one.body.editable_questions, [INTEREST])
  for (const q of ['Nama lengkap', 'Email', 'Nomor telepon', 'Ekspektasi gaji', 'Profil LinkedIn']) {
    assert.ok(!one.body.editable_questions.some((e: string) => e.includes(q)), q)
  }
})

test('pengguna lain: 404 dan kartu pemilik tidak berubah; tanpa token atau token palsu 401', async () => {
  const { approvalId } = seed()
  const before = structuredClone(storedAnswers(approvalId))

  const other = await patch(approvalId, { question: INTEREST, answer: 'Teks orang lain' }, USER_B)
  assert.equal(other.status, 404, other.text)
  assert.deepEqual(storedAnswers(approvalId), before)

  assert.equal((await patch(approvalId, { question: INTEREST, answer: FIXED }, null)).status, 401)
  assert.equal((await patch(approvalId, { question: INTEREST, answer: FIXED }, { token: 'token-palsu' })).status, 401)
  assert.deepEqual(storedAnswers(approvalId), before)
})

test('persetujuan yang sudah approved, rejected, atau expired ditolak 409; yang lewat batas waktu 410', async () => {
  for (const status of ['approved', 'rejected', 'expired']) {
    const { approvalId } = seed({ status })
    const before = structuredClone(storedAnswers(approvalId))
    const res = await patch(approvalId, { question: INTEREST, answer: FIXED })
    assert.equal(res.status, 409, `${status}: ${res.text}`)
    assert.equal(res.body.code, 'already_processed')
    assert.deepEqual(storedAnswers(approvalId), before)
  }
  const { approvalId } = seed({ expires_at: past() })
  assert.equal((await patch(approvalId, { question: INTEREST, answer: FIXED })).status, 410)
})

test('validasi: kosong, bukan teks, dan lebih dari 4.000 karakter = 400; tepat 4.000 diterima; kartu pengaturan 422; kartu tak dikenal 404', async () => {
  const { approvalId } = seed()
  const before = structuredClone(storedAnswers(approvalId))
  for (const [body, code] of [
    [{ question: INTEREST, answer: '' }, 'invalid_answer'],
    [{ question: INTEREST, answer: '  \n ' }, 'invalid_answer'],
    [{ question: INTEREST, answer: 12 }, 'invalid_answer'],
    [{ question: INTEREST, answer: 'x'.repeat(4001) }, 'answer_too_long'],
    [{ answer: FIXED }, 'invalid_question'],
  ] as const) {
    const res = await patch(approvalId, body)
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 60))
    assert.equal(res.body.code, code)
  }
  assert.deepEqual(storedAnswers(approvalId), before)

  const settingsCard = await patch(approvalId, { question: 'Ekspektasi gaji', answer: '1' })
  assert.deepEqual([settingsCard.status, settingsCard.body.code], [422, 'answer_not_editable'])
  const unknown = await patch(approvalId, { question: 'Pertanyaan yang tidak ada?', answer: FIXED })
  assert.deepEqual([unknown.status, unknown.body.code], [404, 'answer_not_found'])
  assert.equal((await api('PATCH', `/api/approvals/bukan-uuid/answers`, { body: { question: INTEREST, answer: FIXED } })).status, 400)
  assert.deepEqual(storedAnswers(approvalId), before)

  assert.equal((await patch(approvalId, { question: INTEREST, answer: 'x'.repeat(4000) })).status, 200)
})

test('teks dengan karakter kontrol (\\u0000) tidak membuat jsonb gagal: karakter dibuang dan jawaban tersimpan', async () => {
  const { approvalId } = seed()
  const res = await patch(approvalId, { question: INTEREST, answer: 'Halo\u0000 dunia' })
  assert.equal(res.status, 200, res.text)
  assert.equal(find(storedAnswers(approvalId), 'Mengapa tertarik').answer, 'Halo dunia')
})

test('Setujui sesudah sunting: persetujuan approved dengan kartu pengguna utuh, antrean worker terbentuk, sunting sesudahnya 409', async () => {
  const { approvalId, jobId } = seed()
  assert.equal((await patch(approvalId, { question: INTEREST, answer: FIXED })).status, 200)

  const approved = await api('POST', `/api/approvals/${approvalId}/approve`, { body: {} })
  assert.equal(approved.status, 200, approved.text)

  const row = fake.rows('approval_requests').find((r) => r.id === approvalId)!
  assert.equal(row.status, 'approved')
  assert.equal(find(row.answers, 'Mengapa tertarik').answer, FIXED)
  assert.equal(find(row.answers, 'Mengapa tertarik').source, 'user')
  assert.equal(fake.rows('automation_queue').length, 1)
  assert.equal(fake.rows('automation_queue')[0].payload.job_id, jobId)

  const late = await patch(approvalId, { question: INTEREST, answer: 'Terlambat' })
  assert.equal(late.status, 409)
  assert.equal(find(storedAnswers(approvalId), 'Mengapa tertarik').answer, FIXED)
})
