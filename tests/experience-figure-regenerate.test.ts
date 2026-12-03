import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import axios from 'axios'
import Fastify from 'fastify'
import { FakeDb } from './helpers/fakeDb.ts'

/**
 * BL-017, celah jalur tulis ulang dan sunting tangan (3 Desember 2026). Kalimat surat dan jawaban adalah teks asli
 * persetujuan production cac42502 (Dealls, "QA Engineer [Internship for maternity leave]", PT Artra Intra Teknologi):
 * surat menulis "16 months (1 year 4 months) of technical experience", profil mencatat 3 tahun (angka yang benar
 * menurut Hans). Jalur tulis ulang (POST /:id/regenerate) dulu menulis ulang surat asli tanpa angka profil dan tanpa
 * pemeriksaan, jadi "16 months" bertahan; sunting tangan (PATCH /:id/cover-letter) tidak menghitung ulang catatan kartu.
 * Tanpa jaringan: axios diganti naskah, kunci palsu, model diganti tiruan.
 */
process.env.GEMINI_API_KEY = 'gem-test-not-real'
delete process.env.ANTHROPIC_API_KEY
for (const k of ['NUMES_API_KEY', 'NUMES_API_KEY_2', 'NUMES_API_KEY_3', 'NUMES_API_KEY_4', 'NUMES_API_KEY_5', 'NUMES_API_KEYS']) delete process.env[k]
delete process.env.OPENROUTER_API_KEY
delete process.env.GROQ_API_KEY
delete process.env.FREE_MODELS
delete process.env.PRO_MODELS

const { regenerateApprovalCoverLetter } = await import('../services/approval-regenerate.service.ts')
const { experienceFigureRule, experienceMismatchNote, findExperienceMismatches } = await import('../services/experience-figure.ts')
const { aiPipelineService } = await import('../services/ai-pipeline.service.ts')
const { tracingService } = await import('../services/tracing.service.ts')
const { EXPERIENCE_QUESTION, flagExperienceMismatch, recomputeExperienceFlag, reflagExperienceMismatch } = await import(
  '../services/approval-answers.service.ts'
)
const { approvalRoutes } = await import('../api/routes/approval.ts')
;(tracingService as any).traceAIGeneration = async () => ({ traceId: 't', generationId: 'g' })

// Teks asli dari persetujuan cac42502 (sama dengan tests/experience-figure.test.ts).
const ARTRA_LETTER_SENTENCE = 'I currently work as a Web 3 Developer, with 16 months (1 year 4 months) of technical experience.'
const ARTRA_FIXED_SENTENCE = 'I currently work as a Web 3 Developer, with 3 years of technical experience.'
const ARTRA_AI_ANSWER =
  'I have about 3 years of experience building software in Python, TypeScript, JavaScript, PHP, and C#. I want to join PT Artra Intra Teknologi to test real products.'
const ARTRA_QUESTION = 'Mengapa tertarik pada posisi ini di PT Artra Intra Teknologi?'

/** Surat lengkap (cukup panjang untuk lolos pemeriksa surat) dengan satu kalimat pengalaman yang bisa diganti. */
const letter = (experienceSentence: string) =>
  [
    'Dear Hiring Team at PT Artra Intra Teknologi,',
    `I am applying for the QA Engineer internship because I enjoy finding problems before users do. ${experienceSentence} I would like to join your QA team.`,
    'In my work I write test plans, run manual and automated checks on web applications, and report bugs with clear steps so developers can fix them quickly. I use Python, TypeScript and JavaScript every day, and I learn new tools fast when a project needs them.',
    'Your company builds products that many people rely on, and I want to help keep their quality high while I keep learning from an experienced team. Thank you for considering my application. I look forward to discussing how I can contribute.',
    'Sincerely,\nHans Gunawan',
  ].join('\n\n')

const WRONG_LETTER = letter(ARTRA_LETTER_SENTENCE)
const FIXED_LETTER = letter(ARTRA_FIXED_SENTENCE)

const U1 = '11111111-1111-4111-8111-111111111111'
const AP1 = '22222222-2222-4222-8222-222222222222'
// Jam asli: rute memakai new Date() sendiri untuk memeriksa kedaluwarsa.
const NOW = new Date()
const FUTURE = new Date(NOW.getTime() + 3_600_000).toISOString()

const yearsCard = (over: Record<string, unknown> = {}) => ({
  question: EXPERIENCE_QUESTION, answer: '3', confidence: 0.85, needs_review: false, source: 'profile' as const, ...over,
})
const aiCard = (over: Record<string, unknown> = {}) => ({
  question: ARTRA_QUESTION, answer: ARTRA_AI_ANSWER, confidence: 0.75, needs_review: true, source: 'ai' as const, ...over,
})

const seed = (opts: { answers?: unknown; letter?: string; profile?: boolean; settingsYears?: string; applicationId?: string | null } = {}) =>
  new FakeDb({
    approval_requests: [
      {
        id: AP1, user_id: U1, job_id: 'j1', job_title: 'QA Engineer [Internship for maternity leave]',
        company: 'PT Artra Intra Teknologi', status: 'pending', expires_at: FUTURE,
        cover_letter: opts.letter ?? WRONG_LETTER, answers: opts.answers ?? [yearsCard(), aiCard()],
        application_id: opts.applicationId ?? null,
      },
    ],
    jobs: [{ id: 'j1', description: 'QA Engineer [Internship for maternity leave] di PT Artra Intra Teknologi.' }],
    profiles: opts.profile === false ? [] : [{ id: U1, current_title: 'Web 3 Developer', experience_years: 3 }],
    user_automation_settings: opts.settingsYears ? [{ user_id: U1, years_of_experience: opts.settingsYears }] : [],
    ai_applications: [],
  })

type RegenParams = Parameters<Parameters<typeof regenerateApprovalCoverLetter>[1]['regenerateCoverLetter']>[0]

/** Model tiruan: membalas satu per satu dari naskah, mencatat parameter tiap panggilan. */
function scriptedAI(replies: Array<string | Error>) {
  const calls: RegenParams[] = []
  const ai = {
    lastModelUsed: 'tiruan:uji',
    async regenerateCoverLetter(p: RegenParams) {
      calls.push(p)
      const r = replies[Math.min(calls.length - 1, replies.length - 1)]
      if (r instanceof Error) throw r
      return r
    },
  }
  return { ai, calls }
}

const card = (answers: any[], q = EXPERIENCE_QUESTION) => answers.find((a) => a.question === q)

// ───────────────────────────────────────────── tulis ulang: service

test('regenerate: angka 3 tahun dari kartu tersimpan diteruskan ke model; tanpa kartu angka diambil dari profil, pengaturan menang', async () => {
  const fromCard = scriptedAI([FIXED_LETTER])
  await regenerateApprovalCoverLetter(seed(), fromCard.ai, { userId: U1, approvalId: AP1, now: NOW })
  assert.equal(fromCard.calls[0].experienceYears, 3)
  assert.equal(fromCard.calls[0].avoidClaims, undefined, 'percobaan pertama tidak membawa daftar larangan')

  const fromProfile = scriptedAI([FIXED_LETTER])
  const emptyCard = [yearsCard({ answer: '', source: 'default', confidence: 0, needs_review: true })]
  await regenerateApprovalCoverLetter(seed({ answers: emptyCard }), fromProfile.ai, { userId: U1, approvalId: AP1, now: NOW })
  assert.equal(fromProfile.calls[0].experienceYears, 3, 'kartu tanpa angka: profiles.experience_years')

  const fromSettings = scriptedAI([FIXED_LETTER])
  await regenerateApprovalCoverLetter(seed({ answers: [], settingsYears: '5' }), fromSettings.ai, { userId: U1, approvalId: AP1, now: NOW })
  assert.equal(fromSettings.calls[0].experienceYears, 5, 'Pengaturan Otomasi positif menang atas profil')
})

test('regenerate: tanpa angka pengalaman di mana pun, tidak ada pemeriksaan, satu panggilan, tanpa peringatan baru', async () => {
  const { ai, calls } = scriptedAI([WRONG_LETTER])
  const out = await regenerateApprovalCoverLetter(seed({ profile: false, answers: [] }), ai, { userId: U1, approvalId: AP1, now: NOW })
  assert.equal(calls.length, 1)
  assert.equal('experienceYears' in calls[0], false)
  assert.deepEqual(out.warnings, [])
})

test('regenerate: model menulis "16 months" lalu "3 years" pada percobaan ulang: yang kedua diterima, catatan basi hilang', async () => {
  // Kartu sudah bercatatan karena surat lama menulis 16 bulan (keadaan persetujuan Artra sebelum tulis ulang).
  const flagged = flagExperienceMismatch([yearsCard(), aiCard()], { coverLetter: WRONG_LETTER })
  assert.match(card(flagged, EXPERIENCE_QUESTION).note, /"16 months"/)
  const db = seed({ answers: flagged })
  const { ai, calls } = scriptedAI([WRONG_LETTER, FIXED_LETTER])

  const out = await regenerateApprovalCoverLetter(db, ai, { userId: U1, approvalId: AP1, now: NOW })

  assert.equal(calls.length, 2, 'tepat satu percobaan ulang')
  assert.deepEqual(calls[1].avoidClaims, ['16 months', '1 year 4 months'], 'percobaan ulang menyebut durasi yang salah')
  assert.equal(calls[1].experienceYears, 3)
  assert.equal(out.coverLetter, FIXED_LETTER)
  assert.deepEqual(findExperienceMismatches(out.coverLetter, 3), [])
  assert.equal(out.warnings.filter((w) => /profilmu mencatat/.test(w.message)).length, 0, 'tidak ada peringatan angka pengalaman')
  const row = db.rows('approval_requests')[0]
  assert.equal(row.cover_letter, FIXED_LETTER)
  const stored = card(row.answers)
  assert.equal(stored.note, undefined, 'catatan basi hilang dari kartu tersimpan')
  assert.equal(stored.needs_review, false, 'penanda kembali ke nilai dasar (jawaban profil yang yakin)')
  assert.deepEqual(out.answers, row.answers, 'jawaban yang dikembalikan ke layar sama dengan yang tersimpan')
  assert.equal(row.status, 'pending')
  // Draf pertama dan percobaan ulang berbagi satu batas waktu, jadi tulis ulang tidak memakan dua kali anggaran rantai AI.
  assert.equal(typeof calls[0].deadlineAt, 'number')
  assert.equal(calls[1].deadlineAt, calls[0].deadlineAt, 'batas waktu yang sama untuk kedua panggilan')
})

test('regenerate: model tetap menulis "16 months" di kedua percobaan: peringatan dan catatan kartu, surat tetap tersimpan', async () => {
  const db = seed()
  const { ai, calls } = scriptedAI([WRONG_LETTER])

  const out = await regenerateApprovalCoverLetter(db, ai, { userId: U1, approvalId: AP1, now: NOW })

  assert.equal(calls.length, 2, 'satu percobaan ulang saja, bukan berulang tanpa batas')
  const w = out.warnings.find((x) => /profilmu mencatat 3 tahun/.test(x.message))
  assert.ok(w, `peringatan angka pengalaman: ${JSON.stringify(out.warnings)}`)
  assert.equal(w!.kind, 'unsupported_number')
  assert.match(w!.message, /^Surat menyebut lama pengalaman "16 months", "1 year 4 months"/)
  assert.deepEqual(w!.values, ['16 months', '1 year 4 months'])
  const row = db.rows('approval_requests')[0]
  assert.equal(row.cover_letter, WRONG_LETTER, 'pengguna yang memutuskan: surat tetap disimpan')
  const stored = card(row.answers)
  assert.equal(stored.needs_review, true)
  assert.match(stored.note, /^Surat lamaran menyebut lama pengalaman "16 months", "1 year 4 months", sedangkan profilmu mencatat 3 tahun\./)
  assert.equal(card(row.answers, ARTRA_QUESTION).note, undefined, 'jawaban AI yang konsisten tidak diberi catatan')
})

test('regenerate: tulis ulang dua kali dengan angka salah tidak menggandakan catatan kartu', async () => {
  const db = seed()
  const { ai } = scriptedAI([WRONG_LETTER])
  await regenerateApprovalCoverLetter(db, ai, { userId: U1, approvalId: AP1, now: NOW })
  const first = card(db.rows('approval_requests')[0].answers).note
  await regenerateApprovalCoverLetter(db, ai, { userId: U1, approvalId: AP1, now: NOW })
  assert.equal(card(db.rows('approval_requests')[0].answers).note, first)
  assert.equal(first.split('Surat lamaran menyebut').length - 1, 1)
})

test('regenerate: percobaan ulang gagal (galat AI): draf pertama dipakai dengan peringatan, bukan 502', async () => {
  const db = seed()
  const { ai, calls } = scriptedAI([WRONG_LETTER, new Error('AI generation failed after 8 attempts')])
  const out = await regenerateApprovalCoverLetter(db, ai, { userId: U1, approvalId: AP1, now: NOW })
  assert.equal(calls.length, 2)
  assert.equal(out.coverLetter, WRONG_LETTER)
  assert.ok(out.warnings.some((x) => /profilmu mencatat 3 tahun/.test(x.message)))
  assert.match(card(db.rows('approval_requests')[0].answers).note, /"16 months"/)
})

test('regenerate: percobaan ulang yang lebih buruk tidak menggantikan draf pertama', async () => {
  const worse = letter(`${ARTRA_LETTER_SENTENCE} I also have 2 years of experience in QA.`)
  const { ai } = scriptedAI([WRONG_LETTER, worse])
  const out = await regenerateApprovalCoverLetter(seed(), ai, { userId: U1, approvalId: AP1, now: NOW })
  assert.equal(out.coverLetter, WRONG_LETTER)
})

// ───────────────────────────────────────────── tulis ulang: prompt pipeline sungguhan (axios dinaskahkan)

type Call = { model: string; prompt: string }
let calls: Call[]
let replies: string[]
;(axios as any).get = async () => ({ status: 500, data: {} })
;(axios as any).post = async (_url: string, body: any) => {
  calls.push({ model: body.model, prompt: String(body.messages?.[0]?.content ?? '') })
  const content = replies[Math.min(calls.length - 1, replies.length - 1)]
  return { status: 200, data: { choices: [{ message: { content } }] } }
}
beforeEach(() => {
  calls = []
  replies = []
  ;(aiPipelineService as any).tierClient = undefined
})

const pipelineParams = (extra: Record<string, unknown> = {}) => ({
  original: WRONG_LETTER,
  instructions: 'Make it more concise and highlight relevant experience',
  jobTitle: 'QA Engineer [Internship for maternity leave]',
  company: 'PT Artra Intra Teknologi',
  jobDescription: 'Uji aplikasi web untuk PT Artra Intra Teknologi.',
  ...extra,
})

test('regenerateCoverLetter (pipeline): prompt memuat aturan 3 tahun dan perintah mengganti durasi lain di surat asli', async () => {
  replies = [FIXED_LETTER]
  const text = await aiPipelineService.regenerateCoverLetter(pipelineParams({ experienceYears: 3 }))
  assert.equal(text, FIXED_LETTER)
  const prompt = calls[0].prompt
  assert.ok(prompt.includes(`- ${experienceFigureRule(3)}`), 'aturan angka tunggal 3 tahun ada di prompt')
  assert.match(prompt, /exactly 3 years/)
  assert.match(prompt, /if the original letter states any other length of work experience[^.]*replace it with "3 years"/)
  assert.ok(prompt.includes('16 months (1 year 4 months)'), 'surat asli tetap dikirim sebagai bahan')
  assert.ok(!prompt.includes('A previous rewrite still wrote'), 'percobaan pertama tanpa daftar larangan')
})

test('regenerateCoverLetter (pipeline): percobaan ulang menyebut durasi yang salah; tanpa angka profil prompt tidak berubah', async () => {
  replies = [FIXED_LETTER]
  await aiPipelineService.regenerateCoverLetter(pipelineParams({ experienceYears: 3, avoidClaims: ['16 months', '1 year 4 months'] }))
  assert.match(calls[0].prompt, /A previous rewrite still wrote "16 months", "1 year 4 months" as the candidate's experience/)

  calls = []
  replies = [FIXED_LETTER]
  await aiPipelineService.regenerateCoverLetter(pipelineParams())
  assert.ok(!calls[0].prompt.includes('total work experience is exactly'))
  assert.ok(!calls[0].prompt.includes('replace it with'))
  assert.ok(!calls[0].prompt.includes('Exception to the'))
})

test('tulis ulang lewat pipeline sungguhan: model pertama menulis 16 months, percobaan ulang menulis 3 years dan diterima', async () => {
  replies = [WRONG_LETTER, FIXED_LETTER]
  const db = seed()
  const out = await regenerateApprovalCoverLetter(db, aiPipelineService as any, { userId: U1, approvalId: AP1, now: NOW })
  assert.equal(calls.length, 2)
  assert.ok(calls[0].prompt.includes(experienceFigureRule(3)))
  assert.ok(calls[1].prompt.includes('A previous rewrite still wrote "16 months", "1 year 4 months"'))
  assert.equal(out.coverLetter, FIXED_LETTER)
  assert.equal(db.rows('approval_requests')[0].cover_letter, FIXED_LETTER)
  assert.equal(out.warnings.filter((w) => /profilmu mencatat/.test(w.message)).length, 0)
})

// ───────────────────────────────────────────── hitung ulang penanda kartu (fungsi murni)

test('reflagExperienceMismatch: surat benar melepas catatan surat lama; catatan lain di kartu tetap ada', () => {
  const note = experienceMismatchNote(findExperienceMismatches(ARTRA_LETTER_SENTENCE, 3), 3, 'Surat lamaran')
  // Bentuk catatan dari experienceMismatchNote harus tetap dikenali pelepas catatan (penjaga dari perubahan templat).
  const onlyLetterNote = [yearsCard({ needs_review: true, note })]
  const cleared = reflagExperienceMismatch(onlyLetterNote, FIXED_LETTER, 3)
  assert.equal(cleared[0].note, undefined)
  assert.equal(cleared[0].needs_review, false)

  const withOther = [yearsCard({ needs_review: true, note: `Catatan lain. ${note}` })]
  const kept = reflagExperienceMismatch(withOther, FIXED_LETTER, 3)
  assert.equal(kept[0].note, 'Catatan lain.')
  assert.equal(kept[0].needs_review, true)
})

test('reflagExperienceMismatch: kartu dengan keyakinan rendah tetap needs_review sesudah catatannya hilang; tanpa angka sah tidak diubah', () => {
  const note = experienceMismatchNote(findExperienceMismatches(ARTRA_LETTER_SENTENCE, 3), 3, 'Surat lamaran')
  const low = [yearsCard({ confidence: 0.6, needs_review: true, note })]
  assert.equal(reflagExperienceMismatch(low, FIXED_LETTER, 3)[0].needs_review, true)

  const noFigure = [yearsCard({ answer: '', source: 'default', confidence: 0, needs_review: true, note: 'x' })]
  assert.deepEqual(reflagExperienceMismatch(noFigure, WRONG_LETTER, null), noFigure)
})

test('flagExperienceMismatch: dipanggil berulang pada jawaban yang sama tidak menggandakan catatan', () => {
  const wrongAi = aiCard({ answer: 'I bring 16 months of experience in QA.', needs_review: false })
  const once = flagExperienceMismatch([yearsCard(), wrongAi], { coverLetter: WRONG_LETTER })
  const twice = flagExperienceMismatch(once, { coverLetter: WRONG_LETTER })
  assert.deepEqual(twice, once)
  assert.equal(card(twice, ARTRA_QUESTION).note.split('menyebut lama pengalaman').length - 1, 1)
  assert.equal(card(twice, EXPERIENCE_QUESTION).note.split('menyebut lama pengalaman').length - 1, 1)
})

test('recomputeExperienceFlag: tanpa jawaban tersimpan hasilnya null; angka diambil dari profil bila kartu kosong', async () => {
  const db = seed()
  assert.equal(await recomputeExperienceFlag(db as any, U1, null, WRONG_LETTER), null)
  assert.equal(await recomputeExperienceFlag(db as any, U1, [], WRONG_LETTER), null)
  const emptyCard = [yearsCard({ answer: '', source: 'default', confidence: 0, needs_review: true })]
  const out = await recomputeExperienceFlag(db as any, U1, emptyCard, WRONG_LETTER)
  assert.match(out![0].note ?? '', /profilmu mencatat 3 tahun/)
})

// ───────────────────────────────────────────── PATCH /:id/cover-letter (sunting tangan)

async function patchApp(db: FakeDb) {
  const app = Fastify({ logger: false })
  app.addHook('preHandler', async (req: any) => {
    req.user = { id: U1, email: 'hans@example.id' }
  })
  await app.register(approvalRoutes, { prefix: '/api/approvals', db, queue: {} as any, guard: { checkActionRateLimit: async () => {} } })
  return app
}

test('PATCH cover-letter: surat dikoreksi ke "3 years" menghapus catatan 16 bulan pada kartu dan menyimpannya', async () => {
  const flagged = flagExperienceMismatch([yearsCard(), aiCard()], { coverLetter: WRONG_LETTER })
  assert.equal(card(flagged, EXPERIENCE_QUESTION).needs_review, true)
  const db = seed({ answers: flagged })
  const app = await patchApp(db)

  const res = await app.inject({ method: 'PATCH', url: `/api/approvals/${AP1}/cover-letter`, payload: { cover_letter: FIXED_LETTER } })

  assert.equal(res.statusCode, 200)
  const row = db.rows('approval_requests')[0]
  assert.equal(row.cover_letter, FIXED_LETTER)
  assert.equal(card(row.answers).note, undefined, 'catatan basi dihapus')
  assert.equal(card(row.answers).needs_review, false)
  assert.equal(card(res.json().approval.answers).note, undefined, 'respons memuat jawaban yang sudah dihitung ulang')
  await app.close()
})

test('PATCH cover-letter: surat disunting menjadi "16 months" untuk profil 3 tahun menambah catatan pada kartu', async () => {
  const db = seed({ letter: FIXED_LETTER })
  const app = await patchApp(db)

  const res = await app.inject({ method: 'PATCH', url: `/api/approvals/${AP1}/cover-letter`, payload: { cover_letter: WRONG_LETTER } })

  assert.equal(res.statusCode, 200)
  const stored = card(db.rows('approval_requests')[0].answers)
  assert.equal(stored.needs_review, true)
  assert.match(stored.note, /^Surat lamaran menyebut lama pengalaman "16 months", "1 year 4 months", sedangkan profilmu mencatat 3 tahun\./)
  await app.close()
})

test('PATCH cover-letter: sunting berulang dengan angka salah tidak menggandakan catatan, catatan jawaban lain tidak terganggu', async () => {
  const wrongAi = aiCard({ answer: 'I bring 16 months of experience in QA.' })
  const db = seed({ letter: FIXED_LETTER, answers: flagExperienceMismatch([yearsCard(), wrongAi]) })
  const aiNoteBefore = card(db.rows('approval_requests')[0].answers, ARTRA_QUESTION).note
  assert.ok(aiNoteBefore)
  const app = await patchApp(db)
  for (let i = 0; i < 2; i++) {
    const res = await app.inject({ method: 'PATCH', url: `/api/approvals/${AP1}/cover-letter`, payload: { cover_letter: WRONG_LETTER } })
    assert.equal(res.statusCode, 200)
  }
  const answers = db.rows('approval_requests')[0].answers
  assert.equal(card(answers).note.split('Surat lamaran menyebut').length - 1, 1)
  assert.equal(card(answers, ARTRA_QUESTION).note, aiNoteBefore)

  // surat dikoreksi: catatan surat hilang, catatan jawaban AI yang memang salah tetap
  const fixed = await app.inject({ method: 'PATCH', url: `/api/approvals/${AP1}/cover-letter`, payload: { cover_letter: FIXED_LETTER } })
  assert.equal(fixed.statusCode, 200)
  const after = db.rows('approval_requests')[0].answers
  assert.equal(card(after).note, undefined)
  assert.equal(card(after, ARTRA_QUESTION).note, aiNoteBefore)
  await app.close()
})

test('PATCH cover-letter: persetujuan tanpa jawaban tersimpan hanya menulis suratnya; galat hitung tidak menggagalkan simpan surat', async () => {
  const noAnswers = seed({ answers: [] })
  const app = await patchApp(noAnswers)
  const res = await app.inject({ method: 'PATCH', url: `/api/approvals/${AP1}/cover-letter`, payload: { cover_letter: WRONG_LETTER } })
  assert.equal(res.statusCode, 200)
  const update = noAnswers.writes.find((w) => w.table === 'approval_requests' && w.op === 'update')!
  assert.deepEqual(Object.keys(update.payload), ['cover_letter'], 'kolom answers tidak ditulis')
  await app.close()

  // Tabel profil gagal dibaca: loadDeclaredYears menelan galat, jadi tidak ada angka dan jawaban tak berubah; surat tersimpan.
  const noFigure = seed({ answers: [yearsCard({ answer: '', source: 'default', confidence: 0, needs_review: true })] })
  noFigure.failOn('profiles', 'select', 'boom')
  const app2 = await patchApp(noFigure)
  const res2 = await app2.inject({ method: 'PATCH', url: `/api/approvals/${AP1}/cover-letter`, payload: { cover_letter: WRONG_LETTER } })
  assert.equal(res2.statusCode, 200)
  assert.equal(noFigure.rows('approval_requests')[0].cover_letter, WRONG_LETTER)
  assert.equal(card(noFigure.rows('approval_requests')[0].answers).note, undefined)
  await app2.close()
})

// ───────────────────────────────────────────── POST /:id/regenerate (rute)

test('POST regenerate (rute): surat 16 bulan ditulis ulang jadi 3 tahun, respons memuat jawaban tanpa catatan basi', async () => {
  const flagged = flagExperienceMismatch([yearsCard(), aiCard()], { coverLetter: WRONG_LETTER })
  const db = seed({ answers: flagged })
  replies = [FIXED_LETTER]
  const app = await patchApp(db)

  const res = await app.inject({ method: 'POST', url: `/api/approvals/${AP1}/regenerate`, payload: { instructions: 'lebih singkat' } })

  assert.equal(res.statusCode, 200)
  const body = res.json()
  assert.equal(body.success, true)
  assert.equal(body.cover_letter, FIXED_LETTER)
  assert.equal(card(body.answers).note, undefined)
  assert.equal(card(body.answers).needs_review, false)
  assert.equal(db.rows('approval_requests')[0].cover_letter, FIXED_LETTER)
  assert.ok(calls[0].prompt.includes(experienceFigureRule(3)))
  await app.close()
})
