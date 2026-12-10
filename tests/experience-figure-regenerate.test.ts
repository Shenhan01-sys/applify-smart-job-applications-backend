// Tes integrasi untuk membuat ulang surat lamaran (services/approval-regenerate.service.ts) bersama pemeriksa angka pengalaman (services/experience-figure.ts, approval-answers.service.ts) dan route PATCH cover-letter, POST regenerate.
// Bug yang dicegah: model menulis lama pengalaman yang tidak sesuai profil (misalnya 16 bulan padahal profil 3 tahun). Sistem meminta ulang sekali, lalu memberi peringatan dan catatan di kartu bila masih salah.
// AI dipalsukan dua cara: scriptedAI (objek yang membalas naskah tetap) dan axios.post yang diganti sementara untuk jalur pipeline asli. Padanan Laravel: Http::fake dengan urutan jawaban. Jalankan: npx tsx --test tests/experience-figure-regenerate.test.ts
import { test, beforeEach } from 'node:test'  // Impor test, beforeEach dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import axios from 'axios'  // Impor axios dari axios
import Fastify from 'fastify'  // Impor Fastify dari fastify
import { FakeDb } from './helpers/fakeDb.ts'  // Impor FakeDb dari ./helpers/fakeDb.ts

/**
 * BL-017, celah jalur tulis ulang dan sunting tangan (3 Desember 2026). Kalimat surat dan jawaban adalah teks asli
 * persetujuan production cac42502 (Dealls, "QA Engineer [Internship for maternity leave]", PT Artra Intra Teknologi):
 * surat menulis "16 months (1 year 4 months) of technical experience", profil mencatat 3 tahun (angka yang benar
 * menurut Hans). Jalur tulis ulang (POST /:id/regenerate) dulu menulis ulang surat asli tanpa angka profil dan tanpa
 * pemeriksaan, jadi "16 months" bertahan; sunting tangan (PATCH /:id/cover-letter) tidak menghitung ulang catatan kartu.
 * Tanpa jaringan: axios diganti naskah, kunci palsu, model diganti tiruan.
 */
process.env.GEMINI_API_KEY = 'gem-test-not-real'
delete process.env.ANTHROPIC_API_KEY  // Hapus kunci API dari env supaya tidak ada panggilan model asli
for (const k of ['NUMES_API_KEY', 'NUMES_API_KEY_2', 'NUMES_API_KEY_3', 'NUMES_API_KEY_4', 'NUMES_API_KEY_5', 'NUMES_API_KEYS']) delete process.env[k]  // Hapus kunci Numes
delete process.env.OPENROUTER_API_KEY  // Hapus kunci OpenRouter
delete process.env.GROQ_API_KEY  // Hapus kunci Groq
delete process.env.FREE_MODELS  // Hapus daftar model gratis
delete process.env.PRO_MODELS  // Hapus daftar model pro

const { regenerateApprovalCoverLetter } = await import('../services/approval-regenerate.service.ts')  // Impor dinamis setelah env dibersihkan
const { experienceFigureRule, experienceMismatchNote, findExperienceMismatches } = await import('../services/experience-figure.ts')  // Impor aturan angka pengalaman
const { aiPipelineService } = await import('../services/ai-pipeline.service.ts')  // Pipeline AI asli (dipalsukan di bawah)
const { tracingService } = await import('../services/tracing.service.ts')  // Layanan penelusuran dipalsukan
const { EXPERIENCE_QUESTION, flagExperienceMismatch, recomputeExperienceFlag, reflagExperienceMismatch } = await import(  // Impor fungsi penanda kartu pengalaman
  '../services/approval-answers.service.ts'
)
const { approvalRoutes } = await import('../api/routes/approval.ts')  // Panggil import
;(tracingService as any).traceAIGeneration = async () => ({ traceId: 't', generationId: 'g' })  // Impor route persetujuan

// Teks asli dari persetujuan cac42502 (sama dengan tests/experience-figure.test.ts).
const ARTRA_LETTER_SENTENCE = 'I currently work as a Web 3 Developer, with 16 months (1 year 4 months) of technical experience.'
const ARTRA_FIXED_SENTENCE = 'I currently work as a Web 3 Developer, with 3 years of technical experience.'  // Konstanta data uji ARTRA_FIXED_SENTENCE
const ARTRA_AI_ANSWER =  // Jawaban AI contoh pada kartu
  'I have about 3 years of experience building software in Python, TypeScript, JavaScript, PHP, and C#. I want to join PT Artra Intra Teknologi to test real products.'
const ARTRA_QUESTION = 'Mengapa tertarik pada posisi ini di PT Artra Intra Teknologi?'  // Konstanta data uji ARTRA_QUESTION

/** Surat lengkap (cukup panjang untuk lolos pemeriksa surat) dengan satu kalimat pengalaman yang bisa diganti. */
const letter = (experienceSentence: string) =>
  [
    'Dear Hiring Team at PT Artra Intra Teknologi,',
    `I am applying for the QA Engineer internship because I enjoy finding problems before users do. ${experienceSentence} I would like to join your QA team.`,
    'In my work I write test plans, run manual and automated checks on web applications, and report bugs with clear steps so developers can fix them quickly. I use Python, TypeScript and JavaScript every day, and I learn new tools fast when a project needs them.',
    'Your company builds products that many people rely on, and I want to help keep their quality high while I keep learning from an experienced team. Thank you for considering my application. I look forward to discussing how I can contribute.',
    'Sincerely,\nHans Gunawan',
  ].join('\n\n')

const WRONG_LETTER = letter(ARTRA_LETTER_SENTENCE)  // Surat salah (menyebut 16 bulan)
const FIXED_LETTER = letter(ARTRA_FIXED_SENTENCE)  // Surat benar (menyebut 3 tahun)

const U1 = '11111111-1111-4111-8111-111111111111'  // Konstanta data uji U1
const AP1 = '22222222-2222-4222-8222-222222222222'  // Konstanta data uji AP1
// Jam asli: rute memakai new Date() sendiri untuk memeriksa kedaluwarsa.
const NOW = new Date()
const FUTURE = new Date(NOW.getTime() + 3_600_000).toISOString()  // Waktu kedaluwarsa masa depan

const yearsCard = (over: Record<string, unknown> = {}) => ({  // Pembuat kartu tahun pengalaman uji
  question: EXPERIENCE_QUESTION, answer: '3', confidence: 0.85, needs_review: false, source: 'profile' as const, ...over,
})
const aiCard = (over: Record<string, unknown> = {}) => ({  // Pembuat kartu jawaban AI uji
  question: ARTRA_QUESTION, answer: ARTRA_AI_ANSWER, confidence: 0.75, needs_review: true, source: 'ai' as const, ...over,
})

const seed = (opts: { answers?: unknown; letter?: string; profile?: boolean; settingsYears?: string; applicationId?: string | null } = {}) =>  // Pembuat database uji dengan satu persetujuan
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

type RegenParams = Parameters<Parameters<typeof regenerateApprovalCoverLetter>[1]['regenerateCoverLetter']>[0]  // Tipe parameter regenerate

/** Model tiruan: membalas satu per satu dari naskah, mencatat parameter tiap panggilan. */
function scriptedAI(replies: Array<string | Error>) {
  const calls: RegenParams[] = []  // Catatan panggilan ke AI palsu
  const ai = {  // AI palsu yang membalas naskah
    lastModelUsed: 'tiruan:uji',
    async regenerateCoverLetter(p: RegenParams) {
      calls.push(p)  // Catat parameter
      const r = replies[Math.min(calls.length - 1, replies.length - 1)]  // Ambil balasan berikutnya
      if (r instanceof Error) throw r  // Bila balasan berupa galat, lempar
      return r  // Kembalikan teks
    },
  }
  return { ai, calls }  // Kembalikan AI dan catatan
}

const card = (answers: any[], q = EXPERIENCE_QUESTION) => answers.find((a) => a.question === q)  // Pembantu: cari kartu berdasarkan pertanyaan

// ───────────────────────────────────────────── tulis ulang: service

// Tes: angka 3 tahun dari kartu tersimpan diteruskan ke model; tanpa kartu diambil dari profil lalu pengaturan
test('regenerate: angka 3 tahun dari kartu tersimpan diteruskan ke model; tanpa kartu angka diambil dari profil, pengaturan menang', async () => {
  const fromCard = scriptedAI([FIXED_LETTER])  // AI naskah
  await regenerateApprovalCoverLetter(seed(), fromCard.ai, { userId: U1, approvalId: AP1, now: NOW })  // Panggil regenerateApprovalCoverLetter
  assert.equal(fromCard.calls[0].experienceYears, 3)  // Cek: fromCard.calls[0].experienceYears sama dengan 3
  assert.equal(fromCard.calls[0].avoidClaims, undefined, 'percobaan pertama tidak membawa daftar larangan')  // Cek: fromCard.calls[0].avoidClaims sama dengan undefined (percobaan pertama tidak membawa daftar larangan)

  const fromProfile = scriptedAI([FIXED_LETTER])  // AI naskah
  const emptyCard = [yearsCard({ answer: '', source: 'default', confidence: 0, needs_review: true })]  // Kartu kosong
  await regenerateApprovalCoverLetter(seed({ answers: emptyCard }), fromProfile.ai, { userId: U1, approvalId: AP1, now: NOW })  // Panggil regenerateApprovalCoverLetter
  assert.equal(fromProfile.calls[0].experienceYears, 3, 'kartu tanpa angka: profiles.experience_years')  // Cek: fromProfile.calls[0].experienceYears sama dengan 3 (kartu tanpa angka: profiles.experience_years)

  const fromSettings = scriptedAI([FIXED_LETTER])  // AI naskah
  await regenerateApprovalCoverLetter(seed({ answers: [], settingsYears: '5' }), fromSettings.ai, { userId: U1, approvalId: AP1, now: NOW })  // Panggil regenerateApprovalCoverLetter
  assert.equal(fromSettings.calls[0].experienceYears, 5, 'Pengaturan Otomasi positif menang atas profil')  // Cek: fromSettings.calls[0].experienceYears sama dengan 5 (Pengaturan Otomasi positif menang atas profil)
})

// Tes: tanpa angka pengalaman di mana pun tidak ada pemeriksaan, satu panggilan, tanpa peringatan
test('regenerate: tanpa angka pengalaman di mana pun, tidak ada pemeriksaan, satu panggilan, tanpa peringatan baru', async () => {
  const { ai, calls } = scriptedAI([WRONG_LETTER])  // AI naskah
  const out = await regenerateApprovalCoverLetter(seed({ profile: false, answers: [] }), ai, { userId: U1, approvalId: AP1, now: NOW })  // Jalankan
  assert.equal(calls.length, 1)  // Cek: calls.length sama dengan 1
  assert.equal('experienceYears' in calls[0], false)  // Cek: 'experienceYears' in calls[0] sama dengan false
  assert.deepEqual(out.warnings, [])  // Cek: out.warnings berisi sama persis dengan []
})

// Tes: model menulis 16 months lalu 3 years pada percobaan ulang; yang kedua diterima
test('regenerate: model menulis "16 months" lalu "3 years" pada percobaan ulang: yang kedua diterima, catatan basi hilang', async () => {
  // Kartu sudah bercatatan karena surat lama menulis 16 bulan (keadaan persetujuan Artra sebelum tulis ulang).
  const flagged = flagExperienceMismatch([yearsCard(), aiCard()], { coverLetter: WRONG_LETTER })
  assert.match(card(flagged, EXPERIENCE_QUESTION).note, /"16 months"/)  // Cek: card(flagged, EXPERIENCE_QUESTION).note cocok dengan pola /"16 months"/
  const db = seed({ answers: flagged })  // Siapkan database palsu di memori
  const { ai, calls } = scriptedAI([WRONG_LETTER, FIXED_LETTER])  // AI naskah dua balasan

  const out = await regenerateApprovalCoverLetter(db, ai, { userId: U1, approvalId: AP1, now: NOW })  // Jalankan

  assert.equal(calls.length, 2, 'tepat satu percobaan ulang')  // Cek: calls.length sama dengan 2 (tepat satu percobaan ulang)
  assert.deepEqual(calls[1].avoidClaims, ['16 months', '1 year 4 months'], 'percobaan ulang menyebut durasi yang salah')  // Cek: calls[1].avoidClaims berisi sama persis dengan ['16 months', '1 year 4 months'] (percobaan ulang menyebut durasi yang salah)
  assert.equal(calls[1].experienceYears, 3)  // Cek: calls[1].experienceYears sama dengan 3
  assert.equal(out.coverLetter, FIXED_LETTER)  // Cek: out.coverLetter sama dengan FIXED_LETTER
  assert.deepEqual(findExperienceMismatches(out.coverLetter, 3), [])  // Cek: findExperienceMismatches(out.coverLetter, 3) berisi sama persis dengan []
  assert.equal(out.warnings.filter((w) => /profilmu mencatat/.test(w.message)).length, 0, 'tidak ada peringatan angka pengalaman')  // Cek: out.warnings.filter((w) => /profilmu mencatat/.test(w.message)).length sama dengan 0 (tidak ada peringatan angka pengalaman)
  const row = db.rows('approval_requests')[0]  // Baris tersimpan
  assert.equal(row.cover_letter, FIXED_LETTER)  // Cek: row.cover_letter sama dengan FIXED_LETTER
  const stored = card(row.answers)  // Kartu pengalaman tersimpan
  assert.equal(stored.note, undefined, 'catatan basi hilang dari kartu tersimpan')  // Cek: stored.note sama dengan undefined (catatan basi hilang dari kartu tersimpan)
  assert.equal(stored.needs_review, false, 'penanda kembali ke nilai dasar (jawaban profil yang yakin)')  // Cek: stored.needs_review sama dengan false (penanda kembali ke nilai dasar (jawaban profil yang yakin))
  assert.deepEqual(out.answers, row.answers, 'jawaban yang dikembalikan ke layar sama dengan yang tersimpan')  // Cek: out.answers berisi sama persis dengan row.answers (jawaban yang dikembalikan ke layar sama dengan yang tersimpan)
  assert.equal(row.status, 'pending')  // Cek: row.status sama dengan 'pending'
  // Draf pertama dan percobaan ulang berbagi satu batas waktu, jadi tulis ulang tidak memakan dua kali anggaran rantai AI.
  assert.equal(typeof calls[0].deadlineAt, 'number')
  assert.equal(calls[1].deadlineAt, calls[0].deadlineAt, 'batas waktu yang sama untuk kedua panggilan')  // Cek: calls[1].deadlineAt sama dengan calls[0].deadlineAt (batas waktu yang sama untuk kedua panggilan)
})

// Tes: model tetap salah di kedua percobaan; peringatan dan catatan kartu, surat tetap tersimpan
test('regenerate: model tetap menulis "16 months" di kedua percobaan: peringatan dan catatan kartu, surat tetap tersimpan', async () => {
  const db = seed()  // Siapkan database palsu di memori
  const { ai, calls } = scriptedAI([WRONG_LETTER])  // AI naskah satu balasan

  const out = await regenerateApprovalCoverLetter(db, ai, { userId: U1, approvalId: AP1, now: NOW })  // Jalankan

  assert.equal(calls.length, 2, 'satu percobaan ulang saja, bukan berulang tanpa batas')  // Cek: calls.length sama dengan 2 (satu percobaan ulang saja, bukan berulang tanpa batas)
  const w = out.warnings.find((x) => /profilmu mencatat 3 tahun/.test(x.message))  // Peringatan yang menyebut angka profil
  assert.ok(w, `peringatan angka pengalaman: ${JSON.stringify(out.warnings)}`)  // Cek: w bernilai benar
  assert.equal(w!.kind, 'unsupported_number')  // Cek: w!.kind sama dengan 'unsupported_number'
  assert.match(w!.message, /^Surat menyebut lama pengalaman "16 months", "1 year 4 months"/)
  assert.deepEqual(w!.values, ['16 months', '1 year 4 months'])  // Cek: w!.values berisi sama persis dengan ['16 months', '1 year 4 months']
  const row = db.rows('approval_requests')[0]  // Baris tersimpan
  assert.equal(row.cover_letter, WRONG_LETTER, 'pengguna yang memutuskan: surat tetap disimpan')  // Cek: row.cover_letter sama dengan WRONG_LETTER (pengguna yang memutuskan: surat tetap disimpan)
  const stored = card(row.answers)  // Kartu tersimpan
  assert.equal(stored.needs_review, true)  // Cek: stored.needs_review sama dengan true
  assert.match(stored.note, /^Surat lamaran menyebut lama pengalaman "16 months", "1 year 4 months", sedangkan profilmu mencatat 3 tahun\./)
  assert.equal(card(row.answers, ARTRA_QUESTION).note, undefined, 'jawaban AI yang konsisten tidak diberi catatan')  // Cek: card(row.answers, ARTRA_QUESTION).note sama dengan undefined (jawaban AI yang konsisten tidak diberi catatan)
})

// Tes: tulis ulang dua kali dengan angka salah tidak menggandakan catatan kartu
test('regenerate: tulis ulang dua kali dengan angka salah tidak menggandakan catatan kartu', async () => {
  const db = seed()  // Siapkan database palsu di memori
  const { ai } = scriptedAI([WRONG_LETTER])  // AI naskah
  await regenerateApprovalCoverLetter(db, ai, { userId: U1, approvalId: AP1, now: NOW })  // Tulis ulang pertama
  const first = card(db.rows('approval_requests')[0].answers).note  // Catatan sesudah pertama
  await regenerateApprovalCoverLetter(db, ai, { userId: U1, approvalId: AP1, now: NOW })  // Tulis ulang kedua
  assert.equal(card(db.rows('approval_requests')[0].answers).note, first)  // Cek: card(db.rows('approval_requests')[0].answers).note sama dengan first
  assert.equal(first.split('Surat lamaran menyebut').length - 1, 1)  // Cek: first.split('Surat lamaran menyebut').length - 1 sama dengan 1
})

// Tes: percobaan ulang gagal (galat AI) memakai draf pertama dengan peringatan, bukan 502
test('regenerate: percobaan ulang gagal (galat AI): draf pertama dipakai dengan peringatan, bukan 502', async () => {
  const db = seed()  // Siapkan database palsu di memori
  const { ai, calls } = scriptedAI([WRONG_LETTER, new Error('AI generation failed after 8 attempts')])  // AI: balasan salah lalu galat
  const out = await regenerateApprovalCoverLetter(db, ai, { userId: U1, approvalId: AP1, now: NOW })  // Jalankan
  assert.equal(calls.length, 2)  // Cek: calls.length sama dengan 2
  assert.equal(out.coverLetter, WRONG_LETTER)  // Cek: out.coverLetter sama dengan WRONG_LETTER
  assert.ok(out.warnings.some((x) => /profilmu mencatat 3 tahun/.test(x.message)))  // Cek: out.warnings.some((x) => /profilmu mencatat 3 tahun/.test(x.message)) bernilai benar
  assert.match(card(db.rows('approval_requests')[0].answers).note, /"16 months"/)  // Cek: card(db.rows('approval_requests')[0].answers).note cocok dengan pola /"16 months"/
})

// Tes: percobaan ulang yang lebih buruk tidak menggantikan draf pertama
test('regenerate: percobaan ulang yang lebih buruk tidak menggantikan draf pertama', async () => {
  const worse = letter(`${ARTRA_LETTER_SENTENCE} I also have 2 years of experience in QA.`)  // Draf yang lebih buruk
  const { ai } = scriptedAI([WRONG_LETTER, worse])  // AI naskah
  const out = await regenerateApprovalCoverLetter(seed(), ai, { userId: U1, approvalId: AP1, now: NOW })  // Jalankan
  assert.equal(out.coverLetter, WRONG_LETTER)  // Cek: out.coverLetter sama dengan WRONG_LETTER
})

// ───────────────────────────────────────────── tulis ulang: prompt pipeline sungguhan (axios dinaskahkan)

type Call = { model: string; prompt: string }  // Bentuk catatan panggilan ke axios
let calls: Call[]  // Catatan panggilan
let replies: string[]  // Balasan model berurutan
;(axios as any).get = async () => ({ status: 500, data: {} })  // Ganti axios.get agar tidak ada panggilan jaringan
;(axios as any).post = async (_url: string, body: any) => {  // Ganti axios.post dengan penjawab palsu
  calls.push({ model: body.model, prompt: String(body.messages?.[0]?.content ?? '') })  // Catat model dan prompt
  const content = replies[Math.min(calls.length - 1, replies.length - 1)]  // Ambil balasan berikutnya
  return { status: 200, data: { choices: [{ message: { content } }] } }  // Kembalikan bentuk balasan OpenAI
}
beforeEach(() => {  // Sebelum setiap tes
  calls = []  // Reset catatan
  replies = []  // Reset balasan
  ;(aiPipelineService as any).tierClient = undefined  // Hapus klien tier yang tersimpan
})

const pipelineParams = (extra: Record<string, unknown> = {}) => ({  // Pembuat parameter pipeline uji
  original: WRONG_LETTER,
  instructions: 'Make it more concise and highlight relevant experience',
  jobTitle: 'QA Engineer [Internship for maternity leave]',
  company: 'PT Artra Intra Teknologi',
  jobDescription: 'Uji aplikasi web untuk PT Artra Intra Teknologi.',
  ...extra,
})

// Tes: prompt pipeline memuat aturan 3 tahun dan perintah mengganti durasi lain
test('regenerateCoverLetter (pipeline): prompt memuat aturan 3 tahun dan perintah mengganti durasi lain di surat asli', async () => {
  replies = [FIXED_LETTER]  // Balasan model
  const text = await aiPipelineService.regenerateCoverLetter(pipelineParams({ experienceYears: 3 }))  // Panggil pipeline
  assert.equal(text, FIXED_LETTER)  // Cek: text sama dengan FIXED_LETTER
  const prompt = calls[0].prompt  // Prompt yang dikirim ke model
  assert.ok(prompt.includes(`- ${experienceFigureRule(3)}`), 'aturan angka tunggal 3 tahun ada di prompt')  // Cek: prompt.includes(`- ${experienceFigureRule(3)}`) bernilai benar (aturan angka tunggal 3 tahun ada di prompt)
  assert.match(prompt, /exactly 3 years/)  // Cek: prompt cocok dengan pola /exactly 3 years/
  assert.match(prompt, /if the original letter states any other length of work experience[^.]*replace it with "3 years"/)  // Aturan penggantian durasi ada di prompt
  assert.ok(prompt.includes('16 months (1 year 4 months)'), 'surat asli tetap dikirim sebagai bahan')  // Cek: prompt.includes('16 months (1 year 4 months)') bernilai benar (surat asli tetap dikirim sebagai bahan)
  assert.ok(!prompt.includes('A previous rewrite still wrote'), 'percobaan pertama tanpa daftar larangan')  // Cek: prompt.includes('A previous rewrite still wrote') bernilai salah (percobaan pertama tanpa daftar larangan)
})

// Tes: percobaan ulang menyebut durasi yang salah; tanpa angka profil tidak ada aturan itu
test('regenerateCoverLetter (pipeline): percobaan ulang menyebut durasi yang salah; tanpa angka profil prompt tidak berubah', async () => {
  replies = [FIXED_LETTER]  // Balasan model
  await aiPipelineService.regenerateCoverLetter(pipelineParams({ experienceYears: 3, avoidClaims: ['16 months', '1 year 4 months'] }))  // Panggil pipeline dengan klaim yang dihindari
  assert.match(calls[0].prompt, /A previous rewrite still wrote "16 months", "1 year 4 months" as the candidate's experience/)  // Prompt menyebut klaim yang harus dihindari

  calls = []  // Reset catatan
  replies = [FIXED_LETTER]  // Balasan model
  await aiPipelineService.regenerateCoverLetter(pipelineParams())  // Panggil pipeline tanpa angka profil
  assert.ok(!calls[0].prompt.includes('total work experience is exactly'))  // Cek: calls[0].prompt.includes('total work experience is exactly') bernilai salah
  assert.ok(!calls[0].prompt.includes('replace it with'))  // Cek: calls[0].prompt.includes('replace it with') bernilai salah
  assert.ok(!calls[0].prompt.includes('Exception to the'))  // Cek: calls[0].prompt.includes('Exception to the') bernilai salah
})

// Tes: pipeline sungguhan; model pertama menulis 16 months, percobaan ulang menulis 3 years
test('tulis ulang lewat pipeline sungguhan: model pertama menulis 16 months, percobaan ulang menulis 3 years dan diterima', async () => {
  replies = [WRONG_LETTER, FIXED_LETTER]  // Dua balasan berurutan
  const db = seed()  // Siapkan database palsu di memori
  const out = await regenerateApprovalCoverLetter(db, aiPipelineService as any, { userId: U1, approvalId: AP1, now: NOW })  // Tulis ulang lewat pipeline asli
  assert.equal(calls.length, 2)  // Cek: calls.length sama dengan 2
  assert.ok(calls[0].prompt.includes(experienceFigureRule(3)))  // Cek: calls[0].prompt.includes(experienceFigureRule(3)) bernilai benar
  assert.ok(calls[1].prompt.includes('A previous rewrite still wrote "16 months", "1 year 4 months"'))  // Prompt kedua memuat klaim yang dihindari
  assert.equal(out.coverLetter, FIXED_LETTER)  // Cek: out.coverLetter sama dengan FIXED_LETTER
  assert.equal(db.rows('approval_requests')[0].cover_letter, FIXED_LETTER)  // Cek: db.rows('approval_requests')[0].cover_letter sama dengan FIXED_LETTER
  assert.equal(out.warnings.filter((w) => /profilmu mencatat/.test(w.message)).length, 0)  // Cek: out.warnings.filter((w) => /profilmu mencatat/.test(w.message)).length sama dengan 0
})

// ───────────────────────────────────────────── hitung ulang penanda kartu (fungsi murni)

// Tes: reflagExperienceMismatch melepas catatan surat lama bila surat benar; catatan lain tetap
test('reflagExperienceMismatch: surat benar melepas catatan surat lama; catatan lain di kartu tetap ada', () => {
  const note = experienceMismatchNote(findExperienceMismatches(ARTRA_LETTER_SENTENCE, 3), 3, 'Surat lamaran')  // Catatan dari surat salah
  // Bentuk catatan dari experienceMismatchNote harus tetap dikenali pelepas catatan (penjaga dari perubahan templat).
  const onlyLetterNote = [yearsCard({ needs_review: true, note })]
  const cleared = reflagExperienceMismatch(onlyLetterNote, FIXED_LETTER, 3)  // Surat benar melepas catatan
  assert.equal(cleared[0].note, undefined)  // Cek: cleared[0].note sama dengan undefined
  assert.equal(cleared[0].needs_review, false)  // Cek: cleared[0].needs_review sama dengan false

  const withOther = [yearsCard({ needs_review: true, note: `Catatan lain. ${note}` })]  // Kartu dengan catatan lain
  const kept = reflagExperienceMismatch(withOther, FIXED_LETTER, 3)  // Catatan lain tetap
  assert.equal(kept[0].note, 'Catatan lain.')  // Cek: kept[0].note sama dengan 'Catatan lain.'
  assert.equal(kept[0].needs_review, true)  // Cek: kept[0].needs_review sama dengan true
})

// Tes: kartu berkeyakinan rendah tetap needs_review sesudah catatannya hilang
test('reflagExperienceMismatch: kartu dengan keyakinan rendah tetap needs_review sesudah catatannya hilang; tanpa angka sah tidak diubah', () => {
  const note = experienceMismatchNote(findExperienceMismatches(ARTRA_LETTER_SENTENCE, 3), 3, 'Surat lamaran')  // Catatan dari surat salah
  const low = [yearsCard({ confidence: 0.6, needs_review: true, note })]  // Kartu keyakinan rendah
  assert.equal(reflagExperienceMismatch(low, FIXED_LETTER, 3)[0].needs_review, true)  // Cek: reflagExperienceMismatch(low, FIXED_LETTER, 3)[0].needs_review sama dengan true

  const noFigure = [yearsCard({ answer: '', source: 'default', confidence: 0, needs_review: true, note: 'x' })]  // Kartu tanpa angka
  assert.deepEqual(reflagExperienceMismatch(noFigure, WRONG_LETTER, null), noFigure)  // Cek: reflagExperienceMismatch(noFigure, WRONG_LETTER, null) berisi sama persis dengan noFigure
})

// Tes: flagExperienceMismatch dipanggil berulang pada jawaban sama tidak menggandakan catatan
test('flagExperienceMismatch: dipanggil berulang pada jawaban yang sama tidak menggandakan catatan', () => {
  const wrongAi = aiCard({ answer: 'I bring 16 months of experience in QA.', needs_review: false })  // Kartu AI yang menyebut 16 bulan
  const once = flagExperienceMismatch([yearsCard(), wrongAi], { coverLetter: WRONG_LETTER })  // Tandai pertama
  const twice = flagExperienceMismatch(once, { coverLetter: WRONG_LETTER })  // Tandai kedua
  assert.deepEqual(twice, once)  // Cek: twice berisi sama persis dengan once
  assert.equal(card(twice, ARTRA_QUESTION).note.split('menyebut lama pengalaman').length - 1, 1)  // Catatan kartu AI hanya satu kali
  assert.equal(card(twice, EXPERIENCE_QUESTION).note.split('menyebut lama pengalaman').length - 1, 1)  // Catatan kartu pengalaman hanya satu kali
})

// Tes: recomputeExperienceFlag tanpa jawaban tersimpan null; angka diambil dari profil bila kartu kosong
test('recomputeExperienceFlag: tanpa jawaban tersimpan hasilnya null; angka diambil dari profil bila kartu kosong', async () => {
  const db = seed()  // Siapkan database palsu di memori
  assert.equal(await recomputeExperienceFlag(db as any, U1, null, WRONG_LETTER), null)  // Cek: await recomputeExperienceFlag(db, U1, null, WRONG_LETTER) sama dengan null
  assert.equal(await recomputeExperienceFlag(db as any, U1, [], WRONG_LETTER), null)  // Cek: await recomputeExperienceFlag(db, U1, [], WRONG_LETTER) sama dengan null
  const emptyCard = [yearsCard({ answer: '', source: 'default', confidence: 0, needs_review: true })]  // Kartu kosong
  const out = await recomputeExperienceFlag(db as any, U1, emptyCard, WRONG_LETTER)  // Hitung ulang
  assert.match(out![0].note ?? '', /profilmu mencatat 3 tahun/)  // Cek: out![0].note ?? '' cocok dengan pola /profilmu mencatat 3 tahun/
})

// ───────────────────────────────────────────── PATCH /:id/cover-letter (sunting tangan)

// Pembantu: aplikasi Fastify untuk route persetujuan
async function patchApp(db: FakeDb) {
  const app = Fastify({ logger: false })  // Aplikasi Fastify
  app.addHook('preHandler', async (req: any) => {  // Pengganti middleware auth
    req.user = { id: U1, email: 'hans@example.id' }
  })
  await app.register(approvalRoutes, { prefix: '/api/approvals', db, queue: {} as any, guard: { checkActionRateLimit: async () => {} } })  // Daftarkan route
  return app  // Kembalikan app
}

// Tes: PATCH cover-letter dengan surat dikoreksi ke 3 years menghapus catatan 16 bulan pada kartu
test('PATCH cover-letter: surat dikoreksi ke "3 years" menghapus catatan 16 bulan pada kartu dan menyimpannya', async () => {
  const flagged = flagExperienceMismatch([yearsCard(), aiCard()], { coverLetter: WRONG_LETTER })  // Kartu yang sudah ditandai
  assert.equal(card(flagged, EXPERIENCE_QUESTION).needs_review, true)  // Cek: card(flagged, EXPERIENCE_QUESTION).needs_review sama dengan true
  const db = seed({ answers: flagged })  // Siapkan database palsu di memori
  const app = await patchApp(db)  // Bangun aplikasi Fastify uji

  const res = await app.inject({ method: 'PATCH', url: `/api/approvals/${AP1}/cover-letter`, payload: { cover_letter: FIXED_LETTER } })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)

  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  const row = db.rows('approval_requests')[0]  // Baris tersimpan
  assert.equal(row.cover_letter, FIXED_LETTER)  // Cek: row.cover_letter sama dengan FIXED_LETTER
  assert.equal(card(row.answers).note, undefined, 'catatan basi dihapus')  // Cek: card(row.answers).note sama dengan undefined (catatan basi dihapus)
  assert.equal(card(row.answers).needs_review, false)  // Cek: card(row.answers).needs_review sama dengan false
  assert.equal(card(res.json().approval.answers).note, undefined, 'respons memuat jawaban yang sudah dihitung ulang')  // Cek: card(res.json().approval.answers).note sama dengan undefined (respons memuat jawaban yang sudah dihitung ulang)
  await app.close()  // Tutup aplikasi Fastify uji agar proses tes bisa selesai
})

// Tes: PATCH cover-letter dengan surat disunting menjadi 16 months menambah catatan pada kartu
test('PATCH cover-letter: surat disunting menjadi "16 months" untuk profil 3 tahun menambah catatan pada kartu', async () => {
  const db = seed({ letter: FIXED_LETTER })  // Siapkan database palsu di memori
  const app = await patchApp(db)  // Bangun aplikasi Fastify uji

  const res = await app.inject({ method: 'PATCH', url: `/api/approvals/${AP1}/cover-letter`, payload: { cover_letter: WRONG_LETTER } })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)

  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  const stored = card(db.rows('approval_requests')[0].answers)  // Kartu tersimpan
  assert.equal(stored.needs_review, true)  // Cek: stored.needs_review sama dengan true
  assert.match(stored.note, /^Surat lamaran menyebut lama pengalaman "16 months", "1 year 4 months", sedangkan profilmu mencatat 3 tahun\./)  // Catatan memuat angka salah
  await app.close()  // Tutup aplikasi Fastify uji agar proses tes bisa selesai
})

// Tes: sunting berulang dengan angka salah tidak menggandakan catatan; catatan jawaban AI sendiri tidak tersentuh
test('PATCH cover-letter: sunting berulang dengan angka salah tidak menggandakan catatan, catatan jawaban lain tidak terganggu', async () => {
  const wrongAi = aiCard({ answer: 'I bring 16 months of experience in QA.' })  // Kartu AI yang menyebut 16 bulan
  const db = seed({ letter: FIXED_LETTER, answers: flagExperienceMismatch([yearsCard(), wrongAi]) })  // Siapkan database palsu di memori
  const aiNoteBefore = card(db.rows('approval_requests')[0].answers, ARTRA_QUESTION).note  // Catatan kartu AI sebelumnya
  assert.ok(aiNoteBefore)  // Cek: aiNoteBefore bernilai benar
  const app = await patchApp(db)  // Bangun aplikasi Fastify uji
  for (let i = 0; i < 2; i++) {  // Ulangi dua kali
    const res = await app.inject({ method: 'PATCH', url: `/api/approvals/${AP1}/cover-letter`, payload: { cover_letter: WRONG_LETTER } })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
    assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  }
  const answers = db.rows('approval_requests')[0].answers  // Kartu sesudah sunting
  assert.equal(card(answers).note.split('Surat lamaran menyebut').length - 1, 1)  // Cek: card(answers).note.split('Surat lamaran menyebut').length - 1 sama dengan 1
  assert.equal(card(answers, ARTRA_QUESTION).note, aiNoteBefore)  // Cek: card(answers, ARTRA_QUESTION).note sama dengan aiNoteBefore

  // surat dikoreksi: catatan surat hilang, catatan jawaban AI yang memang salah tetap
  const fixed = await app.inject({ method: 'PATCH', url: `/api/approvals/${AP1}/cover-letter`, payload: { cover_letter: FIXED_LETTER } })
  assert.equal(fixed.statusCode, 200)  // Cek: fixed.statusCode sama dengan 200
  const after = db.rows('approval_requests')[0].answers  // Kartu sesudah ulangan
  assert.equal(card(after).note, undefined)  // Cek: card(after).note sama dengan undefined
  assert.equal(card(after, ARTRA_QUESTION).note, aiNoteBefore)  // Cek: card(after, ARTRA_QUESTION).note sama dengan aiNoteBefore
  await app.close()  // Tutup aplikasi Fastify uji agar proses tes bisa selesai
})

// Tes: persetujuan tanpa jawaban tersimpan hanya menulis suratnya; galat hitung tidak menggagalkan
test('PATCH cover-letter: persetujuan tanpa jawaban tersimpan hanya menulis suratnya; galat hitung tidak menggagalkan simpan surat', async () => {
  const noAnswers = seed({ answers: [] })  // Persetujuan tanpa kartu
  const app = await patchApp(noAnswers)  // Bangun aplikasi Fastify uji
  const res = await app.inject({ method: 'PATCH', url: `/api/approvals/${AP1}/cover-letter`, payload: { cover_letter: WRONG_LETTER } })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  const update = noAnswers.writes.find((w) => w.table === 'approval_requests' && w.op === 'update')!  // Tulisan update persetujuan
  assert.deepEqual(Object.keys(update.payload), ['cover_letter'], 'kolom answers tidak ditulis')  // Cek: Object.keys(update.payload) berisi sama persis dengan ['cover_letter'] (kolom answers tidak ditulis)
  await app.close()  // Tutup aplikasi Fastify uji agar proses tes bisa selesai

  // Tabel profil gagal dibaca: loadDeclaredYears menelan galat, jadi tidak ada angka dan jawaban tak berubah; surat tersimpan.
  const noFigure = seed({ answers: [yearsCard({ answer: '', source: 'default', confidence: 0, needs_review: true })] })
  noFigure.failOn('profiles', 'select', 'boom')  // Paksa operasi select pada tabel profiles gagal (fault injection)
  const app2 = await patchApp(noFigure)  // Aplikasi untuk persetujuan tanpa angka
  const res2 = await app2.inject({ method: 'PATCH', url: `/api/approvals/${AP1}/cover-letter`, payload: { cover_letter: WRONG_LETTER } })  // Kirim PATCH
  assert.equal(res2.statusCode, 200)  // Cek: res2.statusCode sama dengan 200
  assert.equal(noFigure.rows('approval_requests')[0].cover_letter, WRONG_LETTER)  // Cek: noFigure.rows('approval_requests')[0].cover_letter sama dengan WRONG_LETTER
  assert.equal(card(noFigure.rows('approval_requests')[0].answers).note, undefined)  // Cek: card(noFigure.rows('approval_requests')[0].answers).note sama dengan undefined
  await app2.close()  // Tutup app
})

// ───────────────────────────────────────────── POST /:id/regenerate (rute)

// Tes: POST regenerate lewat route; surat 16 bulan ditulis ulang jadi 3 tahun dan jawaban disertai kartu
test('POST regenerate (rute): surat 16 bulan ditulis ulang jadi 3 tahun, respons memuat jawaban tanpa catatan basi', async () => {
  const flagged = flagExperienceMismatch([yearsCard(), aiCard()], { coverLetter: WRONG_LETTER })  // Kartu yang sudah ditandai
  const db = seed({ answers: flagged })  // Siapkan database palsu di memori
  replies = [FIXED_LETTER]  // Balasan model
  const app = await patchApp(db)  // Bangun aplikasi Fastify uji

  const res = await app.inject({ method: 'POST', url: `/api/approvals/${AP1}/regenerate`, payload: { instructions: 'lebih singkat' } })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)

  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  const body = res.json()  // Isi respons
  assert.equal(body.success, true)  // Cek: body.success sama dengan true
  assert.equal(body.cover_letter, FIXED_LETTER)  // Cek: body.cover_letter sama dengan FIXED_LETTER
  assert.equal(card(body.answers).note, undefined)  // Cek: card(body.answers).note sama dengan undefined
  assert.equal(card(body.answers).needs_review, false)  // Cek: card(body.answers).needs_review sama dengan false
  assert.equal(db.rows('approval_requests')[0].cover_letter, FIXED_LETTER)  // Cek: db.rows('approval_requests')[0].cover_letter sama dengan FIXED_LETTER
  assert.ok(calls[0].prompt.includes(experienceFigureRule(3)))  // Cek: calls[0].prompt.includes(experienceFigureRule(3)) bernilai benar
  await app.close()  // Tutup aplikasi Fastify uji agar proses tes bisa selesai
})
