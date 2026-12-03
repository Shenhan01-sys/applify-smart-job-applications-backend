import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import { FakeDb } from './helpers/fakeDb.ts'
import { aiPipelineService } from '../services/ai-pipeline.service.ts'
import { formAutofillService } from '../services/form-autofill.service.ts'
import { approvalRoutes } from '../api/routes/approval.ts'
import {
  EXPERIENCE_QUESTION,
  buildApprovalAnswers,
  flagExperienceMismatch,
  refreshApprovalAnswers,
  sameAnswers,
  type ApprovalAnswer,
} from '../services/approval-answers.service.ts'

/**
 * UAT-050 (3 Desember 2026, jalan buntu): pengguna menyimpan desired_salary 10000000 di /profile, membuka lagi persetujuan
 * pending, dan kartu "Ekspektasi gaji" masih kosong, karena GET /api/approvals/pending dan GET /api/approvals/:id
 * mengembalikan salinan yang disimpan saat persetujuan dibuat. Bentuk data di bawah dari baris production: pengaturan
 * {desired_salary: 10000000, notice_period: null, require_visa: 'No'} dan kartu tersimpan dengan jawaban kosong
 * {answer: '', source: 'default', confidence: 0, needs_review: true}.
 */

// Model tidak boleh dipanggil saat persetujuan dibaca: setiap panggilan dihitung dan menggagalkan tes yang memeriksanya.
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
const AP2 = '33333333-3333-4333-8333-333333333333'
const AP3 = '44444444-4444-4444-8444-444444444444'
const EMAIL = 'hans@example.id'
const COMPANY = 'PT Artra Intra Teknologi'
const AI_QUESTION = `Mengapa tertarik pada posisi ini di ${COMPANY}?`
const FUTURE = new Date(Date.now() + 3_600_000).toISOString()
const PAST = new Date(Date.now() - 3_600_000).toISOString()

const SETTINGS_ROW = { id: 's1', user_id: U1, desired_salary: 10000000, notice_period: null, require_visa: 'No' }
const PROFILE_ROW = {
  id: U1,
  full_name: 'Hans Gunawan',
  phone: '+6281234567890',
  location: 'Yogyakarta, Indonesia',
  linkedin_url: 'https://linkedin.example/in/hans',
  experience_years: 3,
}

const emptyCard = (question: string): ApprovalAnswer => ({ question, answer: '', confidence: 0, needs_review: true, source: 'default' })
const AI_CARD: ApprovalAnswer = {
  question: AI_QUESTION,
  answer: 'Saya ingin menguji produk nyata bersama tim yang berpengalaman dan terus belajar.',
  confidence: 0.75,
  needs_review: true,
  source: 'ai',
}

/** Kartu seperti yang tersimpan saat Hans membuat persetujuan dengan Profil dan pengaturan masih kosong. */
const staleCards = (): ApprovalAnswer[] => [
  emptyCard('Nama lengkap'),
  emptyCard('Email'),
  emptyCard('Nomor telepon'),
  emptyCard('Kota domisili'),
  emptyCard('Negara'),
  emptyCard(EXPERIENCE_QUESTION),
  emptyCard('Ekspektasi gaji'),
  emptyCard('Masa pemberitahuan (notice period)'),
  emptyCard('Butuh sponsor visa?'),
  emptyCard('Profil LinkedIn'),
  { ...AI_CARD },
]

const approvalRow = (over: Record<string, unknown> = {}) => ({
  id: AP1,
  user_id: U1,
  job_id: 'j1',
  job_title: 'QA Engineer',
  company: COMPANY,
  status: 'pending',
  expires_at: FUTURE,
  created_at: new Date().toISOString(),
  cover_letter: 'Dear Hiring Team,\n\nI am applying for the QA Engineer role.',
  answers: staleCards(),
  ...over,
})

const seed = (extra: Record<string, any[]> = {}) =>
  new FakeDb({
    approval_requests: [approvalRow()],
    user_automation_settings: [{ ...SETTINGS_ROW }],
    profiles: [{ ...PROFILE_ROW }],
    work_experiences: [],
    ...extra,
  })

/** Hitung pembacaan per tabel dan catat filter .eq pada tulisan ke approval_requests. */
function spyOn(db: FakeDb) {
  const reads: Record<string, number> = {}
  const updateFilters: Array<Array<[string, unknown]>> = []
  const original = db.from.bind(db)
  ;(db as any).from = (table: string) => {
    reads[table] = (reads[table] ?? 0) + 1
    const q: any = original(table)
    if (table === 'approval_requests') {
      const update = q.update.bind(q)
      q.update = (payload: any) => {
        const filters: Array<[string, unknown]> = []
        updateFilters.push(filters)
        const uq: any = update(payload)
        const eq = uq.eq.bind(uq)
        uq.eq = (c: string, v: unknown) => {
          filters.push([c, v])
          return eq(c, v)
        }
        return uq
      }
    }
    return q
  }
  return { reads, updateFilters }
}

async function buildApp(db: FakeDb, userId = U1) {
  const app = Fastify({ logger: false })
  app.addHook('preHandler', async (req: any) => {
    req.user = { id: userId, email: EMAIL }
  })
  await app.register(approvalRoutes, { prefix: '/api/approvals', db, queue: {} as any, guard: { checkActionRateLimit: async () => {} } })
  return app
}

const card = (answers: ApprovalAnswer[], part: string) => {
  const c = answers.find((a) => a.question.includes(part))
  assert.ok(c, `kartu "${part}" tidak ditemukan`)
  return c!
}
const approvalWrites = (db: FakeDb) => db.writes.filter((w) => w.table === 'approval_requests' && w.op === 'update')

test('GET /pending: kartu "Ekspektasi gaji" yang kosong terisi 10000000 dari pengaturan sekarang; kartu AI tidak berubah', async () => {
  const db = seed()
  const app = await buildApp(db)

  const res = await app.inject({ method: 'GET', url: '/api/approvals/pending' })

  assert.equal(res.statusCode, 200)
  const [row] = res.json()
  const salary = card(row.answers, 'Ekspektasi gaji')
  assert.equal(salary.answer, '10000000')
  assert.equal(salary.source, 'rule')
  assert.equal(salary.confidence, 0.9)
  assert.equal(salary.needs_review, false)
  // Jawaban dari Profil dan akun ikut terisi lewat jalur yang sama dengan pembuatan persetujuan.
  assert.equal(card(row.answers, 'Nama lengkap').answer, 'Hans Gunawan')
  assert.equal(card(row.answers, 'Nama lengkap').source, 'profile')
  assert.equal(card(row.answers, 'Email').answer, EMAIL)
  assert.equal(card(row.answers, 'Nomor telepon').answer, '+6281234567890')
  assert.equal(card(row.answers, EXPERIENCE_QUESTION).answer, '3')
  // masa pemberitahuan null tetap kosong; "No" persis adalah nilai bawaan kolom: tampil, tetapi bukan jawaban yakin.
  const notice = card(row.answers, 'notice period')
  assert.deepEqual([notice.answer, notice.confidence, notice.needs_review, notice.source], ['', 0, true, 'default'])
  const visa = card(row.answers, 'Butuh sponsor visa')
  assert.equal(visa.answer, 'No')
  assert.equal(visa.source, 'default')
  assert.equal(visa.needs_review, true)
  // Kartu AI persis seperti tersimpan, urutan kartu sama, dan model tidak dipanggil.
  assert.equal(row.answers.length, 11)
  assert.deepEqual(row.answers[10], AI_CARD)
  assert.deepEqual(row.answers.map((a: ApprovalAnswer) => a.question), staleCards().map((a) => a.question))
  assert.equal(aiCalls, 0)
})

test('GET /pending: kartu segar ditulis ke approval_requests.answers, terkunci user_id dan status pending, tanpa mengubah kolom lain', async () => {
  const db = seed()
  const spy = spyOn(db)
  const app = await buildApp(db)

  const res = await app.inject({ method: 'GET', url: '/api/approvals/pending' })
  const [row] = res.json()

  const writes = approvalWrites(db)
  assert.equal(writes.length, 1)
  assert.deepEqual(Object.keys(writes[0].payload), ['answers'])
  assert.deepEqual(spy.updateFilters[0], [['id', AP1], ['user_id', U1], ['status', 'pending']])
  const stored = db.rows('approval_requests')[0]
  assert.equal(card(stored.answers, 'Ekspektasi gaji').answer, '10000000')
  assert.ok(sameAnswers(stored.answers, row.answers), 'yang tersimpan sama dengan yang dikirim ke layar')
  assert.equal(stored.cover_letter, approvalRow().cover_letter)
  assert.equal(stored.status, 'pending')
})

test('GET /pending: dibaca dua kali, tulisan hanya sekali (kartu yang sudah segar tidak ditulis ulang)', async () => {
  const db = seed()
  const app = await buildApp(db)
  await app.inject({ method: 'GET', url: '/api/approvals/pending' })
  assert.equal(approvalWrites(db).length, 1)

  const second = await app.inject({ method: 'GET', url: '/api/approvals/pending' })

  assert.equal(second.statusCode, 200)
  assert.equal(approvalWrites(db).length, 1, 'tidak ada tulisan kedua')
  assert.equal(card(second.json()[0].answers, 'Ekspektasi gaji').answer, '10000000')
})

test('GET /pending: pengaturan, profil, dan riwayat kerja dibaca sekali per permintaan, bukan sekali per persetujuan', async () => {
  const db = seed({
    approval_requests: [
      approvalRow({ id: AP1, job_id: 'j1' }),
      approvalRow({ id: AP2, job_id: 'j2', company: 'PT Kedua' }),
      approvalRow({ id: AP3, job_id: 'j3', company: 'PT Ketiga' }),
    ],
  })
  const spy = spyOn(db)
  const app = await buildApp(db)

  const res = await app.inject({ method: 'GET', url: '/api/approvals/pending' })

  assert.equal(res.json().length, 3)
  for (const row of res.json()) assert.equal(card(row.answers, 'Ekspektasi gaji').answer, '10000000')
  assert.equal(spy.reads.user_automation_settings, 1)
  assert.equal(spy.reads.profiles, 1)
  assert.equal(spy.reads.work_experiences, 1)
  assert.equal(approvalWrites(db).length, 3)
})

test('GET /:id: persetujuan pending disegarkan dan disimpan; hasilnya sama dengan daftar pending', async () => {
  const db = seed()
  const app = await buildApp(db)

  const res = await app.inject({ method: 'GET', url: `/api/approvals/${AP1}` })

  assert.equal(res.statusCode, 200)
  assert.equal(card(res.json().answers, 'Ekspektasi gaji').answer, '10000000')
  assert.deepEqual(res.json().answers[10], AI_CARD)
  assert.equal(card(db.rows('approval_requests')[0].answers, 'Ekspektasi gaji').answer, '10000000')
  assert.equal(aiCalls, 0)
})

test('GET /:id: persetujuan yang sudah diproses atau kedaluwarsa dikembalikan apa adanya dan tidak ditulis', async () => {
  const db = seed({
    approval_requests: [
      approvalRow({ id: AP1, status: 'approved' }),
      approvalRow({ id: AP2, job_id: 'j2', status: 'pending', expires_at: PAST }),
    ],
  })
  const spy = spyOn(db)
  const app = await buildApp(db)

  for (const id of [AP1, AP2]) {
    const res = await app.inject({ method: 'GET', url: `/api/approvals/${id}` })
    assert.equal(res.statusCode, 200)
    assert.equal(card(res.json().answers, 'Ekspektasi gaji').answer, '', `${id} tetap kosong`)
  }
  assert.equal(approvalWrites(db).length, 0)
  assert.equal(spy.reads.user_automation_settings, undefined, 'pengaturan bahkan tidak dibaca')
})

test('GET: persetujuan pengguna lain tidak terbaca dan tidak disentuh', async () => {
  const db = seed({ approval_requests: [approvalRow({ id: AP1, user_id: U2 })] })
  const app = await buildApp(db)

  const pending = await app.inject({ method: 'GET', url: '/api/approvals/pending' })
  const single = await app.inject({ method: 'GET', url: `/api/approvals/${AP1}` })

  assert.deepEqual(pending.json(), [])
  assert.equal(single.statusCode, 404)
  assert.equal(approvalWrites(db).length, 0)
})

test('GET /pending: gagal menulis kartu segar tidak memecahkan GET; nilai segar tetap dikirim', async () => {
  const db = seed()
  db.failOn('approval_requests', 'update', 'permission denied')
  const app = await buildApp(db)

  const res = await app.inject({ method: 'GET', url: '/api/approvals/pending' })

  assert.equal(res.statusCode, 200)
  assert.equal(card(res.json()[0].answers, 'Ekspektasi gaji').answer, '10000000')
  assert.equal(card(db.rows('approval_requests')[0].answers, 'Ekspektasi gaji').answer, '', 'tulisan gagal, salinan lama tetap')
})

test('GET /pending: pengaturan atau profil gagal dibaca, kartu tersimpan dikirim apa adanya dan tidak ditimpa kosong', async () => {
  for (const table of ['user_automation_settings', 'profiles', 'work_experiences']) {
    const stored = staleCards().map((a) => (a.question === 'Ekspektasi gaji' ? { ...a, answer: '7000000', source: 'rule' as const, confidence: 0.9, needs_review: false } : a))
    const db = seed({ approval_requests: [approvalRow({ answers: stored })] })
    db.failOn(table, 'select', 'connection reset')
    const app = await buildApp(db)

    const res = await app.inject({ method: 'GET', url: '/api/approvals/pending' })

    assert.equal(res.statusCode, 200, table)
    assert.equal(card(res.json()[0].answers, 'Ekspektasi gaji').answer, '7000000', `${table}: kartu lama dipertahankan`)
    assert.equal(approvalWrites(db).length, 0, table)
  }
})

test('GET /pending: persetujuan tanpa kartu tersimpan tidak dibuatkan kartu dan tidak memicu pembacaan data pengguna', async () => {
  const db = seed({ approval_requests: [approvalRow({ id: AP1, answers: [] }), approvalRow({ id: AP2, job_id: 'j2', answers: null })] })
  const spy = spyOn(db)
  const app = await buildApp(db)

  const res = await app.inject({ method: 'GET', url: '/api/approvals/pending' })

  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.json().map((r: any) => r.answers), [[], null])
  assert.equal(spy.reads.user_automation_settings, undefined)
  assert.equal(approvalWrites(db).length, 0)
})

test('data pengguna berubah: nilai baru menggantikan yang lama, dan mengosongkan pengaturan mengosongkan kartunya lagi', async () => {
  const db = seed()
  const app = await buildApp(db)
  await app.inject({ method: 'GET', url: '/api/approvals/pending' })

  // Hans menaikkan gaji, mengisi masa pemberitahuan 0 (bisa langsung), lalu mengosongkan gaji.
  db.rows('user_automation_settings')[0].desired_salary = 12500000
  db.rows('user_automation_settings')[0].notice_period = 0
  const raised = (await app.inject({ method: 'GET', url: '/api/approvals/pending' })).json()[0].answers
  assert.equal(card(raised, 'Ekspektasi gaji').answer, '12500000')
  assert.equal(card(raised, 'notice period').answer, 'Immediately')
  assert.equal(card(raised, 'notice period').needs_review, false)

  db.rows('user_automation_settings')[0].desired_salary = null
  const cleared = (await app.inject({ method: 'GET', url: '/api/approvals/pending' })).json()[0].answers
  assert.equal(card(cleared, 'Ekspektasi gaji').answer, '')
  assert.equal(card(cleared, 'Ekspektasi gaji').needs_review, true)
})

test('refreshApprovalAnswers memakai jalur yang sama dengan buildApprovalAnswers: hasilnya sama untuk data yang sama', async () => {
  const sources = { settings: { ...SETTINGS_ROW }, profileRow: { ...PROFILE_ROW }, workExperiences: [] }
  const created = await buildApprovalAnswers(
    {
      settings: sources.settings,
      profileRow: sources.profileRow,
      workExperiences: [],
      profile: { email: EMAIL, skills: [] },
      job: { title: 'QA Engineer', company: COMPANY, description: '' },
    },
    // Filler sama dengan penyegaran: aturan saja, tanpa AI.
    (f, c) => formAutofillService.fillField(f, { ...c, userSettings: { ...c.userSettings, use_ai: false } })
  )
  const refreshed = await refreshApprovalAnswers(staleCards(), sources, { email: EMAIL, company: COMPANY, jobTitle: 'QA Engineer' })

  assert.ok(refreshed)
  for (const q of created) {
    if (q.question === AI_QUESTION) continue
    assert.deepEqual(refreshed!.find((a) => a.question === q.question), q, q.question)
  }
})

test('refreshApprovalAnswers: bukan larik atau larik kosong = null (tidak ada yang ditulis)', async () => {
  const sources = { settings: {}, profileRow: null, workExperiences: [] }
  for (const stored of [null, undefined, [], 'x', {}]) {
    assert.equal(await refreshApprovalAnswers(stored, sources, { company: COMPANY }), null)
  }
})

// ───────────────────────────────────────────── catatan angka pengalaman (BL-017) tetap konsisten

const LETTER_16_MONTHS = [
  'Dear Hiring Team at PT Artra Intra Teknologi,',
  'I am applying for the QA Engineer internship. I currently work as a Web 3 Developer, with 16 months (1 year 4 months) of technical experience.',
  'Sincerely,\nHans Gunawan',
].join('\n\n')
const LETTER_3_YEARS = LETTER_16_MONTHS.replace('16 months (1 year 4 months)', '3 years')

test('catatan BL-017: surat menyebut 16 bulan, profil 3 tahun: kartu pengalaman yang disegarkan membawa catatan dan wajib dicek', async () => {
  const db = seed({ approval_requests: [approvalRow({ cover_letter: LETTER_16_MONTHS })] })
  const app = await buildApp(db)

  const res = await app.inject({ method: 'GET', url: '/api/approvals/pending' })

  const years = card(res.json()[0].answers, EXPERIENCE_QUESTION)
  assert.equal(years.answer, '3')
  assert.match(years.note ?? '', /Surat lamaran menyebut lama pengalaman "16 months"/)
  assert.match(years.note ?? '', /profilmu mencatat 3 tahun/)
  assert.equal(years.needs_review, true)

  // Dibaca lagi: catatan tidak berlipat dua dan tidak ada tulisan baru.
  const writesBefore = approvalWrites(db).length
  const again = (await app.inject({ method: 'GET', url: '/api/approvals/pending' })).json()[0].answers
  assert.equal(card(again, EXPERIENCE_QUESTION).note, years.note)
  assert.equal(approvalWrites(db).length, writesBefore)
})

test('catatan BL-017: surat sudah menyebut 3 tahun: tidak ada catatan pada kartu pengalaman', async () => {
  const db = seed({ approval_requests: [approvalRow({ cover_letter: LETTER_3_YEARS })] })
  const app = await buildApp(db)

  const years = card((await app.inject({ method: 'GET', url: '/api/approvals/pending' })).json()[0].answers, EXPERIENCE_QUESTION)

  assert.equal(years.note, undefined)
  assert.equal(years.needs_review, false)
})

test('catatan BL-017: catatan surat lama pada kartu tersimpan hilang bila surat sekarang cocok dengan profil', async () => {
  const flagged = flagExperienceMismatch(
    staleCards().map((a) => (a.question === EXPERIENCE_QUESTION ? { ...a, answer: '3', source: 'profile' as const, confidence: 0.85, needs_review: false } : a)),
    { coverLetter: LETTER_16_MONTHS }
  )
  assert.match(card(flagged, EXPERIENCE_QUESTION).note ?? '', /16 months/)
  const db = seed({ approval_requests: [approvalRow({ answers: flagged, cover_letter: LETTER_3_YEARS })] })
  const app = await buildApp(db)

  const years = card((await app.inject({ method: 'GET', url: '/api/approvals/pending' })).json()[0].answers, EXPERIENCE_QUESTION)

  assert.equal(years.note, undefined)
  assert.equal(years.needs_review, false)
})

test('catatan BL-017: angka pengalaman di Profil berubah, catatan lama pada kartu AI dihitung ulang terhadap angka terbaru', async () => {
  // Jawaban AI menyebut 5 tahun sementara profil mencatat 3 tahun: kartu AI bercatatan "profilmu mencatat 3 tahun".
  const aiFiveYears: ApprovalAnswer = { ...AI_CARD, answer: 'I have about 5 years of experience building and testing software.' }
  const withProfile3 = flagExperienceMismatch(
    staleCards().map((a) =>
      a.question === EXPERIENCE_QUESTION ? { ...a, answer: '3', source: 'profile' as const, confidence: 0.85, needs_review: false } : a.question === AI_QUESTION ? aiFiveYears : a
    ),
    { figureYears: 3 }
  )
  assert.match(card(withProfile3, 'Mengapa tertarik').note ?? '', /profilmu mencatat 3 tahun/)

  // Hans memperbarui Profil menjadi 5 tahun: kartu pengalaman menjadi 5 dan catatan basi pada kartu AI hilang.
  const db = seed({ approval_requests: [approvalRow({ answers: withProfile3 })], profiles: [{ ...PROFILE_ROW, experience_years: 5 }] })
  const app = await buildApp(db)
  const five = (await app.inject({ method: 'GET', url: '/api/approvals/pending' })).json()[0].answers
  assert.equal(card(five, EXPERIENCE_QUESTION).answer, '5')
  assert.equal(card(five, 'Mengapa tertarik').note, undefined, 'catatan 3 tahun basi dihapus')
  assert.equal(card(five, 'Mengapa tertarik').needs_review, true, 'kartu AI tetap wajib dicek')
  assert.equal(card(five, 'Mengapa tertarik').answer, aiFiveYears.answer, 'isi jawaban AI tidak disentuh')

  // Profil tetap 3 tahun: catatan pada kartu AI dipertahankan dan tidak berlipat dua.
  const db3 = seed({ approval_requests: [approvalRow({ answers: withProfile3 })] })
  const app3 = await buildApp(db3)
  const three = (await app3.inject({ method: 'GET', url: '/api/approvals/pending' })).json()[0].answers
  assert.equal(card(three, 'Mengapa tertarik').note, card(withProfile3, 'Mengapa tertarik').note)
})

test('sameAnswers: urutan kunci tidak berpengaruh (jsonb Postgres menata ulang kunci), isi berbeda terdeteksi', () => {
  const a = [{ question: 'Q', answer: 'x', confidence: 0.9, needs_review: false, source: 'rule' }]
  const reordered = [{ source: 'rule', needs_review: false, confidence: 0.9, answer: 'x', question: 'Q' }]
  assert.ok(sameAnswers(a, reordered))
  assert.ok(sameAnswers(a, [{ ...a[0], note: undefined }]))
  assert.ok(!sameAnswers(a, [{ ...a[0], answer: 'y' }]))
  assert.ok(!sameAnswers(a, [{ ...a[0], note: 'n' }]))
  assert.ok(!sameAnswers(a, []))
})
