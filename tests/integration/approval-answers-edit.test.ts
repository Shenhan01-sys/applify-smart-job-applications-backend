// Tes integrasi: PATCH /api/approvals/:id/answers (pengguna menyunting jawaban kartu AI sebelum menyetujui lamaran).
// Jenis: integrasi penuh via backendHarness (server sungguhan + Supabase tiruan strik) memakai fixture JSON dari baris production (tidak diubah). Jalan: `npx tsx --test tests/integration/approval-answers-edit.test.ts`.
// Konsep: beforeEach = setUp tiap tes; after = tearDown akhir; structuredClone = salin dalam untuk membandingkan "sebelum" dan "sesudah".
import { test, beforeEach, after } from 'node:test'  // test, beforeEach, after
import assert from 'node:assert/strict'  // assert strict
import { readFileSync } from 'node:fs'  // readFileSync: baca fixture

// STATUS UAT-062: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/integration/approval-answers-edit.test.ts) | E2E BELUM
/**
 * Integrasi UAT-062: PATCH /api/approvals/:id/answers pada server backend sungguhan, klien supabase-js sungguhan, dan
 * Supabase tiruan strik. Kartu dari baris production Team Online (tests/fixtures/uat062-team-online-answers.json): kartu AI
 * "Mengapa tertarik ..." memuat klaim berlebih dan kini bisa dibetulkan pengguna sebelum Setujui.
 */
const h = await import('../helpers/backendHarness.ts')
const { api, fake, USER_A, USER_B, seedApproval, past } = h  // helper harness: api, db tiruan, user A/B, seedApproval (tanam persetujuan), waktu lampau
const fx = JSON.parse(readFileSync(new URL('../fixtures/uat062-team-online-answers.json', import.meta.url), 'utf8'))  // fixture kartu jawaban nyata
const INTEREST: string = fx.interestQuestion  // pertanyaan kartu AI yang boleh disunting
const FIXED = 'I am interested in this QA role because it matches my background in building reliable, well-tested systems.'  // jawaban pengganti yang wajar

// Sebelum tiap tes: reset data dan tanam pengaturan user A.
beforeEach(() => {
  fake.reset()  // reset
  fake.seed('user_automation_settings', { user_id: USER_A.id, first_name: 'Budi', last_name: 'Uji', country: 'Indonesia', current_city: 'Yogyakarta', years_of_experience: 3 })  // tanam pengaturan otomasi user A
})
after(async () => {  // tutup server setelah semua tes
  await fake.close()  // tutup Supabase tiruan
  setTimeout(() => process.exit(process.exitCode ?? 0), 50).unref()  // paksa proses selesai
})

const seed = (approval: Record<string, any> = {}) =>  // seed(): tanam persetujuan pending dari fixture
  seedApproval({
    approval: { status: 'pending', company: fx.approval.company, job_title: fx.approval.job_title, platform: 'greenhouse', answers: structuredClone(fx.answers), ...approval },
  })
const patch = (approvalId: string, body: unknown, user?: { token: string } | null) => api('PATCH', `/api/approvals/${approvalId}/answers`, { body, user })  // patch(): kirim PATCH jawaban untuk persetujuan dan user tertentu
const storedAnswers = (approvalId: string) => fake.rows('approval_requests').find((r) => r.id === approvalId)!.answers as any[]  // storedAnswers: jawaban yang tersimpan di database tiruan
const find = (list: any[], part: string) => list.find((a) => a.question.includes(part))  // find: cari kartu yang pertanyaannya memuat potongan teks

// Perilaku: pemilik menyunting kartu AI; tersimpan sebagai source user, tampil di GET pending dan GET :id, dan klaim berlebihan hilang.
// Dicegah: pengguna tidak bisa memperbaiki kalimat AI yang melebih-lebihkan sebelum lamaran dikirim.
test('pemilik menyunting kartu AI: tersimpan sebagai source user, layar (GET pending dan GET :id) menampilkan teks baru, klaim berlebih hilang', async () => {
  const { approvalId } = seed()  // tanam persetujuan

  const res = await patch(approvalId, { question: INTEREST, answer: FIXED })  // kirim sunting jawaban

  assert.equal(res.status, 200, res.text)  // harapan: 200
  assert.equal(res.body.success, true)  // harapan: success true
  const saved = find(storedAnswers(approvalId), 'Mengapa tertarik')  // kartu tersimpan
  assert.deepEqual(saved, { question: INTEREST, answer: FIXED, source: 'user', needs_review: false, confidence: 1 })  // harapan: isi kartu sama dengan jawaban baru, source user, tidak perlu review, confidence 1
  assert.ok(!JSON.stringify(storedAnswers(approvalId)).includes(fx.overclaim))  // harapan: klaim berlebihan tidak ada lagi

  const pending = await api('GET', '/api/approvals/pending')  // GET pending
  assert.equal(pending.status, 200, pending.text)  // harapan: 200
  const card = find(pending.body[0].answers, 'Mengapa tertarik')  // kartu di daftar pending
  assert.equal(card.answer, FIXED)  // harapan: teks baru tampil
  assert.equal(card.source, 'user')  // harapan: source user
  assert.equal(card.needs_review, false)  // harapan: tidak perlu review
  assert.deepEqual(pending.body[0].editable_questions, [INTEREST])  // harapan: editable_questions berisi kartu itu

  const one = await api('GET', `/api/approvals/${approvalId}`)  // GET satu persetujuan
  assert.equal(find(one.body.answers, 'Mengapa tertarik').answer, FIXED)  // harapan: teks baru juga tampil
  // Penanda layar tidak ikut tersimpan di database.
  assert.ok(storedAnswers(approvalId).every((a) => !('reason' in a)))  // harapan: penanda tampilan (reason) tidak tersimpan di answers
  assert.ok(!('editable_questions' in fake.rows('approval_requests').find((r) => r.id === approvalId)!))  // harapan: editable_questions tidak jadi kolom database
})

// Perilaku: sebelum disunting, kartu AI ada di editable_questions dan perlu dicek; kartu dari Pengaturan/Profil tidak bisa disunting.
test('sebelum disunting kartu AI ada di editable_questions dan Perlu dicek; kartu dari Pengaturan/Profil tidak', async () => {
  const { approvalId } = seed()  // tanam persetujuan
  const one = await api('GET', `/api/approvals/${approvalId}`)  // GET satu persetujuan
  assert.equal(one.status, 200, one.text)  // harapan: 200
  const ai = find(one.body.answers, 'Mengapa tertarik')  // kartu AI
  assert.equal(ai.needs_review, true)  // harapan: perlu dicek
  assert.deepEqual(one.body.editable_questions, [INTEREST])  // harapan: hanya kartu AI yang bisa disunting
  for (const q of ['Nama lengkap', 'Email', 'Nomor telepon', 'Ekspektasi gaji', 'Profil LinkedIn']) {  // kartu yang berasal dari data pengguna
    assert.ok(!one.body.editable_questions.some((e: string) => e.includes(q)), q)  // harapan: tidak ada di editable_questions
  }
})

// Perilaku: user lain -> 404 dan data pemilik tidak berubah; tanpa token atau token palsu -> 401.
test('pengguna lain: 404 dan kartu pemilik tidak berubah; tanpa token atau token palsu 401', async () => {
  const { approvalId } = seed()  // tanam persetujuan
  const before = structuredClone(storedAnswers(approvalId))  // simpan jawaban sebelum

  const other = await patch(approvalId, { question: INTEREST, answer: 'Teks orang lain' }, USER_B)  // user B mencoba menyunting
  assert.equal(other.status, 404, other.text)  // harapan: 404
  assert.deepEqual(storedAnswers(approvalId), before)  // harapan: data tidak berubah

  assert.equal((await patch(approvalId, { question: INTEREST, answer: FIXED }, null)).status, 401)  // tanpa token: 401
  assert.equal((await patch(approvalId, { question: INTEREST, answer: FIXED }, { token: 'token-palsu' })).status, 401)  // token palsu: 401
  assert.deepEqual(storedAnswers(approvalId), before)  // harapan: data tidak berubah
})

// Perilaku: persetujuan approved/rejected/expired ditolak 409; yang lewat batas waktu 410.
// Dicegah: jawaban diubah sesudah keputusan diambil.
test('persetujuan yang sudah approved, rejected, atau expired ditolak 409; yang lewat batas waktu 410', async () => {
  for (const status of ['approved', 'rejected', 'expired']) {  // tiga status yang sudah selesai
    const { approvalId } = seed({ status })  // tanam dengan status itu
    const before = structuredClone(storedAnswers(approvalId))  // jawaban sebelum
    const res = await patch(approvalId, { question: INTEREST, answer: FIXED })  // coba sunting
    assert.equal(res.status, 409, `${status}: ${res.text}`)  // harapan: 409
    assert.equal(res.body.code, 'already_processed')  // harapan: kode already_processed
    assert.deepEqual(storedAnswers(approvalId), before)  // harapan: tidak berubah
  }
  const { approvalId } = seed({ expires_at: past() })  // persetujuan pending tetapi kedaluwarsa
  assert.equal((await patch(approvalId, { question: INTEREST, answer: FIXED })).status, 410)  // harapan: 410
})

// Perilaku: validasi jawaban: kosong, bukan teks, di atas 4.000 karakter = 400; tepat 4.000 diterima; kartu pengaturan 422; kartu tak dikenal 404.
test('validasi: kosong, bukan teks, dan lebih dari 4.000 karakter = 400; tepat 4.000 diterima; kartu pengaturan 422; kartu tak dikenal 404', async () => {
  const { approvalId } = seed()  // tanam persetujuan
  const before = structuredClone(storedAnswers(approvalId))  // jawaban sebelum
  for (const [body, code] of [  // daftar kasus buruk dan kode error yang diharapkan
    [{ question: INTEREST, answer: '' }, 'invalid_answer'],
    [{ question: INTEREST, answer: '  \n ' }, 'invalid_answer'],
    [{ question: INTEREST, answer: 12 }, 'invalid_answer'],
    [{ question: INTEREST, answer: 'x'.repeat(4001) }, 'answer_too_long'],
    [{ answer: FIXED }, 'invalid_question'],
  ] as const) {
    const res = await patch(approvalId, body)  // kirim kasus
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 60))  // harapan: 400
    assert.equal(res.body.code, code)  // harapan: kode error sesuai
  }
  assert.deepEqual(storedAnswers(approvalId), before)  // harapan: data tidak berubah

  const settingsCard = await patch(approvalId, { question: 'Ekspektasi gaji', answer: '1' })  // sunting kartu dari Pengaturan
  assert.deepEqual([settingsCard.status, settingsCard.body.code], [422, 'answer_not_editable'])  // harapan: 422 answer_not_editable
  const unknown = await patch(approvalId, { question: 'Pertanyaan yang tidak ada?', answer: FIXED })  // kartu yang tidak ada
  assert.deepEqual([unknown.status, unknown.body.code], [404, 'answer_not_found'])  // harapan: 404 answer_not_found
  assert.equal((await api('PATCH', `/api/approvals/bukan-uuid/answers`, { body: { question: INTEREST, answer: FIXED } })).status, 400)  // id persetujuan bukan UUID: 400
  assert.deepEqual(storedAnswers(approvalId), before)  // harapan: data tidak berubah

  assert.equal((await patch(approvalId, { question: INTEREST, answer: 'x'.repeat(4000) })).status, 200)  // tepat 4.000 karakter diterima
})

// Perilaku: karakter kontrol (NUL) dibuang sehingga kolom jsonb Postgres tidak gagal menyimpan.
// Dicegah: pengguna menempel teks berkarakter aneh lalu simpan gagal dengan error database.
test('teks dengan karakter kontrol (\\u0000) tidak membuat jsonb gagal: karakter dibuang dan jawaban tersimpan', async () => {
  const { approvalId } = seed()  // tanam persetujuan
  const res = await patch(approvalId, { question: INTEREST, answer: 'Halo\u0000 dunia' })  // kirim teks berisi NUL
  assert.equal(res.status, 200, res.text)  // harapan: 200
  assert.equal(find(storedAnswers(approvalId), 'Mengapa tertarik').answer, 'Halo dunia')  // harapan: NUL dibuang
})

// Perilaku: Setujui sesudah sunting membuat persetujuan approved dengan jawaban pengguna utuh dan job di antrean worker; sunting sesudahnya ditolak 409.
test('Setujui sesudah sunting: persetujuan approved dengan kartu pengguna utuh, antrean worker terbentuk, sunting sesudahnya 409', async () => {
  const { approvalId, jobId } = seed()  // tanam persetujuan
  assert.equal((await patch(approvalId, { question: INTEREST, answer: FIXED })).status, 200)  // sunting jawaban

  const approved = await api('POST', `/api/approvals/${approvalId}/approve`, { body: {} })  // setujui
  assert.equal(approved.status, 200, approved.text)  // harapan: 200

  const row = fake.rows('approval_requests').find((r) => r.id === approvalId)!  // baris persetujuan
  assert.equal(row.status, 'approved')  // harapan: status approved
  assert.equal(find(row.answers, 'Mengapa tertarik').answer, FIXED)  // harapan: jawaban hasil sunting terbawa
  assert.equal(find(row.answers, 'Mengapa tertarik').source, 'user')  // harapan: source tetap user
  assert.equal(fake.rows('automation_queue').length, 1)  // harapan: satu job di antrean
  assert.equal(fake.rows('automation_queue')[0].payload.job_id, jobId)  // harapan: payload job menunjuk lowongan yang benar

  const late = await patch(approvalId, { question: INTEREST, answer: 'Terlambat' })  // sunting lagi sesudah approved
  assert.equal(late.status, 409)  // harapan: 409
  assert.equal(find(storedAnswers(approvalId), 'Mengapa tertarik').answer, FIXED)  // harapan: jawaban tidak berubah
})
