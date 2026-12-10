// Tes integrasi untuk kartu jawaban yang terikat negara (kartu "Butuh sponsor visa?") di services/approval-answers.service.ts, services/country-bound-questions, dan route /api/approvals.
// Aturan: kartu visa hanya muncul bila lowongan di luar negara pelamar atau deskripsi menyebut visa atau izin kerja, dan diberi alasan. Pelamar Indonesia pada lowongan Indonesia tidak ditanya.
// Data lowongan dari fixture nyata di tests/fixtures (tidak diubah). AI diblokir lewat guard di beforeEach, database dipalsukan dengan FakeDb. Padanan Laravel: feature test dengan Http::fake dan RefreshDatabase. Jalankan: npx tsx --test tests/country-bound-cards.test.ts
import { test, beforeEach } from 'node:test'  // Impor test, beforeEach dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { readFileSync } from 'node:fs'  // Impor readFileSync dari node:fs
import Fastify from 'fastify'  // Impor Fastify dari fastify
import { FakeDb } from './helpers/fakeDb.ts'  // Impor FakeDb dari ./helpers/fakeDb.ts
import { aiPipelineService } from '../services/ai-pipeline.service.ts'  // Impor aiPipelineService dari ../services/ai-pipeline.service.ts
import { approvalRoutes } from '../api/routes/approval.ts'  // Impor approvalRoutes dari ../api/routes/approval.ts
import { explainCountryBoundCards } from '../services/approval-card-reasons.ts'  // Impor explainCountryBoundCards dari ../services/approval-card-reasons.ts
import {  // Impor fungsi pembangun kartu, penyegar, dan penjelas dari approval-answers.service
  EXPERIENCE_QUESTION,  // Impor EXPERIENCE_QUESTION
  buildApprovalAnswers,  // Impor buildApprovalAnswers
  prepareApprovalAnswers,  // Impor prepareApprovalAnswers
  refreshApprovalAnswers,  // Impor refreshApprovalAnswers
  standardQuestions,  // Impor standardQuestions
  type ApprovalAnswer,  // Impor type ApprovalAnswer
} from '../services/approval-answers.service.ts'  // Sumber impor: ../services/approval-answers.service.ts

// STATUS UAT-049: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/country-bound-cards.test.ts) | E2E BELUM
/**
 * UAT-049 / REQ-057 (Hans, 3 Desember 2026, persetujuan Dealls Artra cac42502): kartu "Butuh sponsor visa?" muncul dengan
 * jawaban bawaan "No" dan tanpa penjelasan untuk pelamar Indonesia pada lowongan Indonesia. Kartu yang terikat negara
 * kini hanya dibuat bila relevan, dan kartu yang tampil membawa alasannya. Data lowongan dan pelamar di bawah dari baris
 * production yang dibaca 4 Desember 2026 (tests/fixtures/jobs-country-bound.json).
 */
const fx = JSON.parse(readFileSync(new URL('./fixtures/jobs-country-bound.json', import.meta.url), 'utf8'))

let aiCalls = 0  // Penghitung panggilan AI; harus tetap 0
beforeEach(() => {  // Sebelum setiap tes
  aiCalls = 0
  ;(aiPipelineService as any).generateAnswer = async () => {  // Ganti generateAnswer dengan penjaga yang melempar galat
    aiCalls++
    throw new Error('real AI call blocked in tests')
  }
})

const U1 = '11111111-1111-4111-8111-111111111111'  // Konstanta data uji U1
const AP1 = '22222222-2222-4222-8222-222222222222'  // Konstanta data uji AP1
const AP2 = '33333333-3333-4333-8333-333333333333'  // Konstanta data uji AP2
const JOB_ARTRA = fx.artra.id as string  // ID lowongan Artra dari fixture
const JOB_INSIDER = fx.insiderOne.id as string  // ID lowongan Insider One dari fixture
const EMAIL = 'hans@example.id'  // Konstanta data uji EMAIL
const FUTURE = new Date(Date.now() + 3_600_000).toISOString()  // Waktu kedaluwarsa di masa depan
const VISA = 'Butuh sponsor visa?'  // Konstanta data uji VISA

// Pengaturan dan profil pemilik persetujuan Artra: negara Indonesia, require_visa "No" (nilai bawaan database).
const SETTINGS_ROW = {
  id: 's1',  // Pengaturan otomasi uji: pelamar Indonesia tanpa visa
  user_id: U1,
  first_name: 'Hans',
  last_name: 'Gunawan',
  phone_number: '+6281234567890',
  country: fx.applicant.country,
  current_city: fx.applicant.current_city,
  years_of_experience: '3',
  desired_salary: 10000000,
  notice_period: 14,
  linkedin_url: 'https://linkedin.example/in/hans',
  require_visa: fx.applicant.require_visa,
  use_ai: false,
}
const PROFILE_ROW = { id: U1, full_name: 'Hans Gunawan', location: fx.applicant.profileLocation, experience_years: 3 }  // Baris profil uji

const questionsOf = (rows: ApprovalAnswer[]) => rows.map((r) => r.question)  // Pembantu: daftar pertanyaan dari kartu
const jobRow = (j: any) => ({ id: j.id, title: 'QA Engineer', company: j.company, location: j.location, description: j.description, workplace_type: j.workplace_type })  // Pembantu: baris lowongan dari fixture

const build = (job: any) =>  // Pembantu: bangun kartu untuk lowongan tertentu
  buildApprovalAnswers({
    settings: { ...SETTINGS_ROW },
    profileRow: { ...PROFILE_ROW },
    workExperiences: [],
    profile: { email: EMAIL, skills: [] },
    job: { title: 'QA Engineer', company: job.company, description: job.description, location: job.location },
  })

// Tes: standardQuestions tanpa konteks memberi 11 kartu (jalur penyegaran); dengan konteks kartu terikat negara bergantung lowongan
test('standardQuestions: tanpa konteks semua 11 kartu (jalur penyegaran); dengan konteks kartu terikat negara ikut hanya bila relevan', () => {
  const all = standardQuestions('PT X')  // Tanpa konteks: semua kartu
  assert.equal(all.length, 11)  // Cek: all.length sama dengan 11
  assert.ok(all.some((q) => q.display === VISA))  // Cek: all.some((q) => q.display === VISA) bernilai benar

  const local = standardQuestions('PT X', { job: { location: 'Indonesia, Remote', description: 'QA' }, applicantCountry: 'Indonesia' })  // Lowongan Indonesia: tanpa kartu visa
  assert.equal(local.length, 10)  // Cek: local.length sama dengan 10
  assert.ok(!local.some((q) => q.display === VISA))  // Cek: local.some((q) => q.display === VISA) bernilai salah

  const foreign = standardQuestions('PT X', { job: { location: 'Turkey', description: 'QA' }, applicantCountry: 'Indonesia' })  // Lowongan Turkey: dengan kartu visa
  assert.equal(foreign.length, 11)  // Cek: foreign.length sama dengan 11
})

// Tes: pelamar Indonesia pada lowongan Dealls Artra mendapat 10 kartu tanpa kartu visa
test('UAT-049: pelamar Indonesia pada lowongan Dealls Artra: 10 kartu, tanpa "Butuh sponsor visa?", pertanyaan lain utuh', async () => {
  const rows = await build(fx.artra)  // Bangun kartu
  assert.equal(rows.length, 10)  // Cek: rows.length sama dengan 10
  assert.ok(!questionsOf(rows).includes(VISA))  // Cek: questionsOf(rows).includes(VISA) bernilai salah
  assert.equal(rows.find((r) => r.question === 'Negara')?.answer, 'Indonesia')  // Cek: rows.find((r) => r.question === 'Negara')?.answer sama dengan 'Indonesia'
  assert.ok(rows.some((r) => r.question === EXPERIENCE_QUESTION))  // Cek: rows.some((r) => r.question === EXPERIENCE_QUESTION) bernilai benar
  assert.ok(rows.some((r) => r.question.startsWith('Mengapa tertarik')))  // Cek: rows.some((r) => r.question.startsWith('Mengapa tertarik')) bernilai benar
})

// Tes: lowongan Turkey (Insider One) dan remote berbasis AS (ElevenLabs) tetap memunculkan kartu visa
test('lowongan Turkey (Insider One) dan lowongan remote yang berbasis di AS (ElevenLabs): kartu visa tetap ada, jawaban dari pengaturan', async () => {
  for (const job of [fx.insiderOne, fx.elevenlabs]) {  // Untuk dua lowongan
    const rows = await build(job)  // Bangun kartu
    assert.equal(rows.length, 11, job.company)  // Cek: rows.length sama dengan 11
    const visa = rows.find((r) => r.question === VISA)!  // Kartu visa
    assert.equal(visa.answer, 'No', job.company)  // Cek: visa.answer sama dengan 'No'
    // "No" persis adalah nilai bawaan database: tetap sedang dan wajib dicek (perilaku UAT 20 November tidak berubah).
    assert.equal(visa.needs_review, true, job.company)
    assert.equal(visa.source, 'default', job.company)  // Cek: visa.source sama dengan 'default'
  }
})

// Tes: pelamar tanpa negara terisi; kartu visa ikut pada lowongan luar negeri, dibuang pada lowongan remote
test('pelamar tanpa negara terisi: kartu visa ikut pada lowongan luar negeri, dibuang pada lowongan remote tanpa negara', async () => {
  const noCountry = { ...SETTINGS_ROW, country: '' }  // Pengaturan tanpa negara
  const base = { settings: noCountry, profileRow: null, workExperiences: [], profile: { email: EMAIL, skills: [] } }
  const turkey = await buildApprovalAnswers({ ...base, job: { title: 'T', company: 'C', description: 'x', location: 'Turkey' } })  // Lowongan Turkey
  assert.ok(questionsOf(turkey).includes(VISA))  // Cek: questionsOf(turkey).includes(VISA) bernilai benar
  const remote = await buildApprovalAnswers({ ...base, job: { title: 'T', company: 'C', description: 'Bangun API.', location: 'Remote' } })  // Lowongan remote tanpa lokasi
  assert.ok(!questionsOf(remote).includes(VISA))  // Cek: questionsOf(remote).includes(VISA) bernilai salah
})

// Tes: negara pelamar diturunkan dari lokasi Profil bila kolom negara kosong
test('negara pelamar diturunkan dari lokasi Profil bila kolom negara kosong: Indonesia dari "Yogyakarta dan Sekitarnya"', async () => {
  const rows = await buildApprovalAnswers({  // Bangun kartu dengan negara kosong
    settings: { ...SETTINGS_ROW, country: '' },
    profileRow: { ...PROFILE_ROW },
    workExperiences: [],
    profile: { email: EMAIL, skills: [] },
    job: { title: 'QA', company: fx.artra.company, description: fx.artra.description, location: fx.artra.location },
  })
  assert.ok(!questionsOf(rows).includes(VISA))  // Cek: questionsOf(rows).includes(VISA) bernilai salah
})

// Tes: prepareApprovalAnswers membaca lokasi dan deskripsi dari baris jobs
test('prepareApprovalAnswers membaca lokasi dan deskripsi dari baris jobs: Artra tanpa kartu visa, Insider One dengan kartu visa', async () => {
  const db = new FakeDb({  // Siapkan database palsu di memori
    user_automation_settings: [{ ...SETTINGS_ROW }],  // Pengaturan pengguna
    profiles: [{ ...PROFILE_ROW }],  // Profil
    jobs: [jobRow(fx.artra), jobRow(fx.insiderOne)],  // Dua lowongan
  })
  const filler = async (field: any) => ({ field, value: 'x', confidence: 0.9, source: 'rule' as const, needsReview: false })  // Pengisi palsu (stub) yang selalu membalas x
  const artra = await prepareApprovalAnswers(db as any, { userId: U1, email: EMAIL, jobId: fx.artra.id, jobTitle: 'QA', company: fx.artra.company }, filler)  // Kartu untuk Artra
  assert.equal(artra.length, 10)  // Cek: artra.length sama dengan 10
  assert.ok(!questionsOf(artra).includes(VISA))  // Cek: questionsOf(artra).includes(VISA) bernilai salah
  const insider = await prepareApprovalAnswers(db as any, { userId: U1, email: EMAIL, jobId: fx.insiderOne.id, jobTitle: 'SE', company: fx.insiderOne.company }, filler)  // Kartu untuk Insider One
  assert.equal(insider.length, 11)  // Cek: insider.length sama dengan 11
  assert.ok(questionsOf(insider).includes(VISA))  // Cek: questionsOf(insider).includes(VISA) bernilai benar
})

// Tes: penyegaran kartu tersimpan tidak menambah kartu yang sudah dibuang
test('penyegaran kartu tersimpan tidak menambah kartu yang sudah dibuang (pembuatan dan penyegaran satu aturan)', async () => {
  const created = await build(fx.artra)  // Kartu hasil pembuatan
  assert.ok(!questionsOf(created).includes(VISA))  // Cek: questionsOf(created).includes(VISA) bernilai salah
  const refreshed = await refreshApprovalAnswers(  // Penyegaran kartu
    created,
    { settings: { ...SETTINGS_ROW }, profileRow: { ...PROFILE_ROW }, workExperiences: [] },
    { email: EMAIL, company: fx.artra.company }
  )
  assert.ok(refreshed)  // Cek: refreshed bernilai benar
  assert.deepEqual(questionsOf(refreshed!), questionsOf(created))  // Cek: questionsOf(refreshed!) berisi sama persis dengan questionsOf(created)
  assert.equal(aiCalls, 0)  // Cek: aiCalls sama dengan 0
})

// ───────────────────────────────────────────────────── alasan di kartu (explainCountryBoundCards)

const storedCards = async (): Promise<ApprovalAnswer[]> => {  // Pembantu: ambil kartu tersimpan untuk Insider One
  // Kartu seperti yang tersimpan sebelum perbaikan: semua 11 kartu, termasuk visa, apa pun lowongannya.
  const rows = await build(fx.insiderOne)
  assert.equal(rows.length, 11)  // Cek: rows.length sama dengan 11
  return rows
}

const approvalRow = (over: Record<string, unknown> = {}) => ({  // Pembuat baris persetujuan uji
  id: AP1,
  user_id: U1,
  job_id: JOB_INSIDER,
  job_title: 'Software Engineer',
  company: fx.insiderOne.company,
  status: 'pending',
  expires_at: FUTURE,
  created_at: new Date().toISOString(),
  cover_letter: 'Dear Hiring Team,',
  answers: [] as ApprovalAnswer[],
  ...over,
})

// Tes: explainCountryBoundCards memberi alasan pada kartu visa lowongan luar negeri; kartu lain tidak berubah
test('explainCountryBoundCards: kartu visa pada lowongan luar negeri diberi alasan; kartu lain tidak berubah; baris asli tidak diubah', async () => {
  const answers = await storedCards()  // Kartu tersimpan
  const row = approvalRow({ answers })  // Baris persetujuan
  const db = new FakeDb({ jobs: [jobRow(fx.insiderOne)] })  // Siapkan database palsu di memori

  const [out] = await explainCountryBoundCards(db as any, U1, [row])  // Beri alasan

  const visa = out.answers.find((a: ApprovalAnswer) => a.question === VISA)!  // Kartu visa
  assert.equal(visa.reason, 'Ditanya karena lowongan ini di Turkey, sedangkan negaramu Indonesia.')  // Alasan persis
  assert.equal(out.answers.length, 11)  // Cek: out.answers.length sama dengan 11
  assert.deepEqual(  // Kartu lain identik
    out.answers.filter((a: ApprovalAnswer) => a.question !== VISA),
    answers.filter((a) => a.question !== VISA)
  )
  assert.equal('reason' in row.answers.find((a) => a.question === VISA)!, false, 'baris masukan tidak dimutasi')  // Cek: 'reason' in row.answers.find((a) => a.question === VISA)! sama dengan false (baris masukan tidak dimutasi)
})

// Tes: kartu visa lama pada lowongan Artra dibuang dari tampilan; kartu lain tetap
test('explainCountryBoundCards: kartu visa lama pada lowongan Artra dibuang dari tampilan; kartu lain tetap', async () => {
  const answers = await storedCards()  // Kartu tersimpan
  const db = new FakeDb({ jobs: [jobRow(fx.artra)] })  // Siapkan database palsu di memori

  const [out] = await explainCountryBoundCards(db as any, U1, [approvalRow({ job_id: JOB_ARTRA, answers })])  // Proses

  assert.equal(out.answers.length, 10)  // Cek: out.answers.length sama dengan 10
  assert.ok(!questionsOf(out.answers).includes(VISA))  // Cek: questionsOf(out.answers).includes(VISA) bernilai salah
})

// Tes: alasan memakai negara di kartu Negara baris itu, jadi pengaturan dan profil tidak dibaca ulang
test('explainCountryBoundCards: alasan memakai negara di kartu "Negara" baris itu, jadi pengaturan dan profil tidak dibaca lagi', async () => {
  const answers = await storedCards()  // Kartu tersimpan
  const db = new FakeDb({ jobs: [jobRow(fx.insiderOne), jobRow(fx.agodaSingapore)] })  // Siapkan database palsu di memori
  const reads: Record<string, number> = {}  // Penghitung pembacaan per tabel
  const original = db.from.bind(db)  // Simpan from asli
  ;(db as any).from = (t: string) => {  // Bungkus from untuk menghitung
    reads[t] = (reads[t] ?? 0) + 1
    return original(t)
  }

  const out = await explainCountryBoundCards(db as any, U1, [  // Beri alasan untuk dua baris
    approvalRow({ answers }),
    approvalRow({ id: AP2, job_id: fx.agodaSingapore.id, answers }),
  ])

  assert.equal(out.length, 2)  // Cek: out.length sama dengan 2
  assert.match(out[0].answers.find((a: ApprovalAnswer) => a.question === VISA)!.reason!, /Turkey, sedangkan negaramu Indonesia/)  // Alasan Turkey
  assert.match(out[1].answers.find((a: ApprovalAnswer) => a.question === VISA)!.reason!, /Singapore, sedangkan negaramu Indonesia/)  // Alasan Singapore
  assert.deepEqual(reads, { jobs: 1 })  // Cek: reads berisi sama persis dengan { jobs: 1 }
})

// Tes: baris tanpa kartu Negara memakai pengaturan dan profil, dibaca sekali
test('explainCountryBoundCards: baris tanpa kartu "Negara" memakai pengaturan dan profil, dibaca sekali', async () => {
  const answers = (await storedCards()).filter((a) => a.question !== 'Negara')  // Kartu tanpa kartu Negara
  const db = new FakeDb({ jobs: [jobRow(fx.artra), jobRow(fx.insiderOne)], user_automation_settings: [{ ...SETTINGS_ROW }], profiles: [{ ...PROFILE_ROW }] })  // Siapkan database palsu di memori
  const reads: Record<string, number> = {}  // Penghitung pembacaan
  const original = db.from.bind(db)  // Simpan from asli
  ;(db as any).from = (t: string) => {  // Bungkus from
    reads[t] = (reads[t] ?? 0) + 1
    return original(t)
  }

  const out = await explainCountryBoundCards(db as any, U1, [  // Beri alasan untuk dua baris
    approvalRow({ answers }),
    approvalRow({ id: AP2, job_id: JOB_ARTRA, answers }),
  ])

  assert.match(out[0].answers.find((a: ApprovalAnswer) => a.question === VISA)!.reason!, /sedangkan negaramu Indonesia/)  // Alasan memakai negara pengaturan
  assert.ok(!questionsOf(out[1].answers).includes(VISA))  // Cek: questionsOf(out[1].answers).includes(VISA) bernilai salah
  assert.deepEqual(reads, { jobs: 1, user_automation_settings: 1, profiles: 1 })  // Cek: reads berisi sama persis dengan { jobs: 1, user_automation_settings: 1, profiles: 1 }
})

// Tes: tanpa kartu terikat negara tidak ada pembacaan; lowongan tidak ditemukan atau galat dibiarkan
test('explainCountryBoundCards: tanpa kartu terikat negara tidak ada pembacaan; lowongan tidak ditemukan atau galat baca: baris apa adanya', async () => {
  const answers = await storedCards()  // Kartu tersimpan
  const noVisa = approvalRow({ answers: answers.filter((a) => a.question !== VISA) })  // Baris tanpa kartu visa

  const spy = new FakeDb({})  // Database penjaga: setiap akses tabel dilarang
  let touched = 0  // Penghitung akses
  ;(spy as any).from = () => {  // from palsu
    touched++  // Hitung akses
    throw new Error('tidak boleh dibaca')  // Lempar galat
  }
  assert.deepEqual(await explainCountryBoundCards(spy as any, U1, [noVisa]), [noVisa])  // Cek: await explainCountryBoundCards(spy, U1, [noVisa]) berisi sama persis dengan [noVisa]
  assert.equal(touched, 0)  // Cek: touched sama dengan 0

  const missing = approvalRow({ answers })  // Baris tanpa lowongan
  assert.deepEqual(await explainCountryBoundCards(new FakeDb({ jobs: [] }) as any, U1, [missing]), [missing])  // Tanpa lowongan: baris dikembalikan apa adanya

  const broken = new FakeDb({ jobs: [jobRow(fx.insiderOne)] })  // Database yang gagal
  broken.failOn('jobs', 'select')  // Paksa operasi select pada tabel jobs gagal (fault injection)
  const warned: string[] = []  // Daftar peringatan
  assert.deepEqual(await explainCountryBoundCards(broken as any, U1, [missing], (m) => warned.push(m)), [missing])  // Galat dilaporkan lewat peringatan, baris tetap
  assert.equal(warned.length, 1)  // Cek: warned.length sama dengan 1
})

// ───────────────────────────────────────────────────── rute: GET /pending, GET /:id, POST /

async function buildApp(db: FakeDb) {  // Membangun app Fastify uji
  const app = Fastify({ logger: false })  // Aplikasi Fastify
  app.addHook('preHandler', async (req: any) => {  // Pengganti middleware auth
    req.user = { id: U1, email: EMAIL }
  })
  await app.register(approvalRoutes, { prefix: '/api/approvals', db, queue: {} as any, guard: { checkActionRateLimit: async () => {} } })  // Daftarkan route persetujuan
  return app  // Kembalikan app
}

const seedRoutes = async (extra: Record<string, any[]> = {}) =>  // Menyiapkan database untuk uji route
  new FakeDb({  // FakeDb dengan dua persetujuan
    approval_requests: [
      approvalRow({ id: AP1, job_id: JOB_ARTRA, company: fx.artra.company, answers: await storedCards() }),  // Persetujuan Artra
      approvalRow({ id: AP2, job_id: JOB_INSIDER, answers: await storedCards() }),  // Persetujuan Insider
    ],
    user_automation_settings: [{ ...SETTINGS_ROW }],  // Pengaturan
    profiles: [{ ...PROFILE_ROW }],  // Profil
    work_experiences: [],
    jobs: [jobRow(fx.artra), jobRow(fx.insiderOne)],  // Dua lowongan
    ...extra,
  })

// Tes: GET /pending memberi Artra tanpa kartu visa, Insider One dengan kartu visa dan alasannya; DB tidak ditulis ulang
test('GET /pending: persetujuan Artra tanpa kartu visa, Insider One dengan kartu visa dan alasannya; DB tidak menyimpan alasan', async () => {
  const db = await seedRoutes()  // Data awal
  const app = await buildApp(db)  // Bangun aplikasi Fastify uji

  const res = await app.inject({ method: 'GET', url: '/api/approvals/pending' })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)

  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  const byId = new Map<string, any>(res.json().map((r: any) => [r.id, r]))  // Peta id ke baris
  const artra = byId.get(AP1)  // Baris Artra
  const insider = byId.get(AP2)  // Baris Insider
  assert.equal(artra.answers.length, 10)  // Cek: artra.answers.length sama dengan 10
  assert.ok(!questionsOf(artra.answers).includes(VISA))  // Cek: questionsOf(artra.answers).includes(VISA) bernilai salah
  assert.equal(insider.answers.length, 11)  // Cek: insider.answers.length sama dengan 11
  assert.equal(insider.answers.find((a: ApprovalAnswer) => a.question === VISA).reason, 'Ditanya karena lowongan ini di Turkey, sedangkan negaramu Indonesia.')  // Alasan Turkey
  for (const stored of db.rows('approval_requests')) {  // Tiap baris tersimpan tidak mengandung alasan
    assert.ok(stored.answers.every((a: any) => !('reason' in a)), 'alasan tidak ditulis ke approval_requests.answers')  // Cek: stored.answers.every((a: any) => !('reason' in a)) bernilai benar (alasan tidak ditulis ke approval_requests.answers)
  }
  assert.equal(aiCalls, 0)  // Cek: aiCalls sama dengan 0
})

// Tes: GET /:id membawa alasan kartu visa; dua pembacaan berurutan sama
test('GET /:id: persetujuan pending membawa alasan kartu visa; dua pembacaan berurutan sama', async () => {
  const db = await seedRoutes()  // Data awal
  const app = await buildApp(db)  // Bangun aplikasi Fastify uji

  const first = (await app.inject({ method: 'GET', url: `/api/approvals/${AP2}` })).json()  // Pembacaan pertama
  const second = (await app.inject({ method: 'GET', url: `/api/approvals/${AP2}` })).json()  // Pembacaan kedua

  assert.match(first.answers.find((a: ApprovalAnswer) => a.question === VISA).reason, /^Ditanya karena lowongan ini di Turkey/)  // Alasan diawali Ditanya karena
  assert.deepEqual(second.answers, first.answers)  // Cek: second.answers berisi sama persis dengan first.answers
  const artra = (await app.inject({ method: 'GET', url: `/api/approvals/${AP1}` })).json()  // Artra tanpa kartu visa
  assert.ok(!questionsOf(artra.answers).includes(VISA))  // Cek: questionsOf(artra.answers).includes(VISA) bernilai salah
})

// Tes: POST / membuat persetujuan Artra tanpa kartu visa; Insider One dengan kartu visa dan alasan
test('POST /: persetujuan baru untuk Artra tanpa kartu visa; untuk Insider One dengan kartu visa dan alasan, tersimpan tanpa alasan', async () => {
  const db = new FakeDb({  // Siapkan database palsu di memori
    approval_requests: [],
    user_automation_settings: [{ ...SETTINGS_ROW }],
    profiles: [{ ...PROFILE_ROW }],
    work_experiences: [],
    jobs: [jobRow(fx.artra), jobRow(fx.insiderOne)],
  })
  const app = await buildApp(db)  // Bangun aplikasi Fastify uji

  const artra = await app.inject({  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
    method: 'POST',  // Metode POST
    url: '/api/approvals',  // URL pembuatan
    payload: { job_id: JOB_ARTRA, job_title: 'QA Engineer', company: fx.artra.company, platform: 'dealls', cover_letter: 'Surat' },  // Payload Artra
  })
  assert.equal(artra.statusCode, 200, artra.body)  // Cek: artra.statusCode sama dengan 200
  assert.equal(artra.json().answers.length, 10)  // Cek: artra.json().answers.length sama dengan 10
  assert.ok(!questionsOf(artra.json().answers).includes(VISA))  // Cek: questionsOf(artra.json().answers).includes(VISA) bernilai salah

  const insider = await app.inject({  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
    method: 'POST',  // Metode POST
    url: '/api/approvals',  // URL pembuatan
    payload: { job_id: JOB_INSIDER, job_title: 'Software Engineer', company: fx.insiderOne.company, platform: 'lever', cover_letter: 'Surat' },  // Payload Insider
  })
  assert.equal(insider.statusCode, 200, insider.body)  // Cek: insider.statusCode sama dengan 200
  const visa = insider.json().answers.find((a: ApprovalAnswer) => a.question === VISA)  // Kartu visa hasil pembuatan
  assert.equal(insider.json().answers.length, 11)  // Cek: insider.json().answers.length sama dengan 11
  assert.equal(visa.reason, 'Ditanya karena lowongan ini di Turkey, sedangkan negaramu Indonesia.')  // Alasan persis
  for (const stored of db.rows('approval_requests')) {  // Yang tersimpan tidak memuat alasan
    assert.ok(stored.answers.every((a: any) => !('reason' in a)))  // Cek: stored.answers.every((a: any) => !('reason' in a)) bernilai benar
  }

  // Permintaan kedua untuk lowongan yang sama (jalur idempoten) tetap membawa alasan.
  const again = await app.inject({
    method: 'POST',  // Metode POST
    url: '/api/approvals',  // URL pembuatan
    payload: { job_id: JOB_INSIDER, job_title: 'Software Engineer', company: fx.insiderOne.company, platform: 'lever' },  // Payload Insider (ulangan)
  })
  assert.equal(again.json().answers.find((a: ApprovalAnswer) => a.question === VISA).reason, visa.reason)  // Alasan sama pada pembuatan ulang
})
