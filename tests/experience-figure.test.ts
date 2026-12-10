// Tes unit dan integrasi untuk services/experience-figure.ts (findExperienceMismatches, experienceFigureRule, resolveDeclaredYears) dan penggunaannya di approval-answers.service.ts, ai-pipeline.service.ts, serta route POST /api/approvals.
// Konsep: lama pengalaman kerja hanya boleh satu angka, yaitu yang tercatat di profil. Bila surat atau jawaban AI menulis angka lain (misalnya 16 bulan padahal profil 3 tahun), kartu ditandai wajib dicek.
// AI dipalsukan dengan mengganti axios.post (mock). Fixture surat dibaca dari berkas di tests/fixtures (tidak diubah). Padanan Laravel: Http::fake dan feature test. Jalankan: npx tsx --test tests/experience-figure.test.ts
import { test, beforeEach } from 'node:test'  // Impor test, beforeEach dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import fs from 'node:fs'  // Impor fs dari node:fs
import path from 'node:path'  // Impor path dari node:path
import { fileURLToPath } from 'node:url'  // Impor fileURLToPath dari node:url
import axios from 'axios'  // Impor axios dari axios
import Fastify from 'fastify'  // Impor Fastify dari fastify
import { FakeDb } from './helpers/fakeDb.ts'  // Impor FakeDb dari ./helpers/fakeDb.ts

/**
 * BL-017 (kambuh 3 Desember 2026): satu angka lama pengalaman untuk surat, jawaban AI, dan jawaban aturan.
 * Data uji adalah baris production persetujuan cac42502 (Dealls, "QA Engineer [Internship for maternity leave]",
 * PT Artra Intra Teknologi): surat menulis "16 months (1 year 4 months)", jawaban AI "about 3 years", kolom aturan "3",
 * profiles.experience_years = 3 (angka yang benar menurut Hans). Tanpa jaringan: axios diganti naskah, kunci palsu.
 */
process.env.GEMINI_API_KEY = 'gem-test-not-real'
delete process.env.ANTHROPIC_API_KEY  // Hapus kunci API dari env agar tidak ada panggilan model asli
for (const k of ['NUMES_API_KEY', 'NUMES_API_KEY_2', 'NUMES_API_KEY_3', 'NUMES_API_KEY_4', 'NUMES_API_KEY_5', 'NUMES_API_KEYS']) delete process.env[k]  // Hapus semua kunci Numes
delete process.env.OPENROUTER_API_KEY  // Hapus kunci OpenRouter
delete process.env.GROQ_API_KEY  // Hapus kunci Groq
delete process.env.FREE_MODELS  // Kosongkan daftar model gratis
delete process.env.PRO_MODELS  // Kosongkan daftar model pro

const HERE = path.dirname(fileURLToPath(import.meta.url))  // Folder tes saat ini, untuk membaca fixture

const {  // Impor dinamis setelah env dibersihkan
  experienceFigureRule,
  experienceMismatchNote,
  extractExperienceClaims,
  findExperienceMismatches,
  parseDeclaredYears,
  resolveDeclaredYears,
} = await import('../services/experience-figure.ts')  // Sumber: services/experience-figure
const { aiPipelineService } = await import('../services/ai-pipeline.service.ts')  // Pipeline AI asli (axios dipalsukan di bawah)
const { tracingService } = await import('../services/tracing.service.ts')  // Layanan penelusuran AI
const {
  EXPERIENCE_QUESTION,
  buildApprovalAnswers,
  experienceYearsFromAnswers,
  flagExperienceMismatch,
  loadDeclaredYears,
  mergeProfileIntoSettings,
} = await import('../services/approval-answers.service.ts')  // Sumber: services/approval-answers.service
const { approvalRoutes } = await import('../api/routes/approval.ts')  // Route persetujuan
;(tracingService as any).traceAIGeneration = async () => ({ traceId: 't', generationId: 'g' })  // Penelusuran AI dipalsukan agar tidak mengirim data

// Teks asli dari persetujuan cac42502.
const ARTRA_LETTER_SENTENCE = 'I currently work as a Web 3 Developer, with 16 months (1 year 4 months) of technical experience.'
const ARTRA_AI_ANSWER =
  'I have about 3 years of experience building software in Python, TypeScript, JavaScript, PHP, and C#. I want to join PT Artra Intra Teknologi to test real products.'
const ARTRA_QUESTION = 'Mengapa tertarik pada posisi ini di PT Artra Intra Teknologi?'  // Konstanta data uji ARTRA_QUESTION
const ARTRA_PROFILE = { id: 'u-hans', current_title: 'Web 3 Developer', experience_years: 3 }  // Profil uji: Web 3 Developer, 3 tahun

// ───────────────────────────────────────────── fungsi murni

// Tes: parseDeclaredYears hanya menerima angka positif sampai 60; kosong, 0, teks, dan boolean bukan jawaban
test('parseDeclaredYears: hanya angka positif sampai 60; kosong, 0, teks, dan boolean bukan jawaban', () => {
  assert.equal(parseDeclaredYears(3), 3)  // Cek: parseDeclaredYears(3) sama dengan 3
  assert.equal(parseDeclaredYears('3'), 3)  // Cek: parseDeclaredYears('3') sama dengan 3
  assert.equal(parseDeclaredYears(' 2,5 '), 2.5)  // Cek: parseDeclaredYears(' 2,5 ') sama dengan 2.5
  for (const bad of [0, '0', '', '  ', null, undefined, -1, 61, 'abc', true, false, NaN]) assert.equal(parseDeclaredYears(bad), null, String(bad))  // Ulangi untuk setiap data: cek: parseDeclaredYears(bad) sama dengan null
})

// Tes: resolveDeclaredYears; Pengaturan Otomasi positif menang, lalu profil; nilai 0 di pengaturan dilewati
test('resolveDeclaredYears: Pengaturan Otomasi positif menang, lalu profil; 0 di pengaturan dilewati', () => {
  assert.deepEqual(resolveDeclaredYears('4', 7), { years: 4, source: 'settings' })  // Cek: resolveDeclaredYears('4', 7) berisi sama persis dengan { years: 4, source: 'settings' }
  assert.deepEqual(resolveDeclaredYears('0', 3), { years: 3, source: 'profile' })  // Cek: resolveDeclaredYears('0', 3) berisi sama persis dengan { years: 3, source: 'profile' }
  assert.deepEqual(resolveDeclaredYears(null, 3), { years: 3, source: 'profile' })  // Cek: resolveDeclaredYears(null, 3) berisi sama persis dengan { years: 3, source: 'profile' }
  assert.deepEqual(resolveDeclaredYears('', '3'), { years: 3, source: 'profile' })  // Cek: resolveDeclaredYears('', '3') berisi sama persis dengan { years: 3, source: 'profile' }
  assert.equal(resolveDeclaredYears('0', 0), null)  // Cek: resolveDeclaredYears('0', 0) sama dengan null
  assert.equal(resolveDeclaredYears(undefined, undefined), null)  // Cek: resolveDeclaredYears(undefined, undefined) sama dengan null
})

// Tes: kalimat surat "16 months (1 year 4 months)" berbeda dari profil 3 tahun dan ditandai
test('findExperienceMismatches: kalimat surat Artra ("16 months (1 year 4 months)") berbeda dari profil 3 tahun', () => {
  const claims = findExperienceMismatches(ARTRA_LETTER_SENTENCE, 3)  // Cari klaim yang menyimpang
  assert.deepEqual(claims.map((c) => [c.text, c.months]), [['16 months', 16], ['1 year 4 months', 16]])
  assert.equal(findExperienceMismatches(ARTRA_LETTER_SENTENCE, 16 / 12).length, 0, 'angka yang sama persis lolos')  // Angka yang sama persis tidak ditandai
})

// Tes: jawaban AI "about 3 years of experience" konsisten dengan profil
test('findExperienceMismatches: jawaban AI Artra ("about 3 years of experience") konsisten dengan profil 3 tahun', () => {
  assert.deepEqual(findExperienceMismatches(ARTRA_AI_ANSWER, 3), [])  // Cek: findExperienceMismatches(ARTRA_AI_ANSWER, 3) berisi sama persis dengan []
  assert.deepEqual(extractExperienceClaims(ARTRA_AI_ANSWER).map((c) => c.months), [36])  // Klaim terbaca 36 bulan
})

// Tes: kata bilangan, bahasa Indonesia, dan bentuk 3+ tahun dikenali; durasi magang atau kuliah tidak dihitung
test('findExperienceMismatches: kata bilangan, Bahasa Indonesia, dan bentuk "3+ tahun" dikenali; durasi non-pengalaman diabaikan', () => {
  assert.deepEqual(findExperienceMismatches('Saya punya pengalaman sekitar tiga tahun di bidang web.', 3), [])  // Kata bilangan Indonesia
  assert.deepEqual(findExperienceMismatches('Berpengalaman 3+ tahun dalam pengembangan web.', 3), [])  // Bentuk 3+ tahun
  assert.equal(findExperienceMismatches('Saya memiliki pengalaman kerja selama 2 tahun.', 3).length, 1)  // Dua tahun berbeda dari tiga
  assert.equal(findExperienceMismatches('With over two years of professional experience in QA.', 3).length, 1)  // Dua tahun versi Inggris
  assert.equal(findExperienceMismatches('Dengan pengalaman 1 tahun 4 bulan di bidang web.', 3)[0].months, 16)  // Satu tahun empat bulan
  // bukan klaim lama pengalaman: tidak ada kata pengalaman, atau konteks kuliah
  assert.deepEqual(findExperienceMismatches('My 6-month internship taught me a lot about testing.', 3), [])
  assert.deepEqual(findExperienceMismatches('Selama 4 tahun kuliah saya belajar dasar pengalaman pengguna.', 3), [])  // Durasi kuliah bukan klaim
  // kata pengalaman di kalimat lain tidak ikut menentukan
  assert.deepEqual(findExperienceMismatches('I volunteered for 2 months. I bring strong experience in QA.', 3), [])
  // Lama satu peran (lowongan magang seperti Artra) bukan total pengalaman: tidak ditandai, kalimatnya tidak dihapus.
  assert.deepEqual(findExperienceMismatches('During my 6-month internship at Pintu, I gained hands-on experience in testing.', 3), [])
  assert.deepEqual(findExperienceMismatches('I am excited about this 3-month internship and the experience it offers.', 3), [])  // Magang 3 bulan bukan klaim
  assert.deepEqual(findExperienceMismatches('Magang 6 bulan di Pintu memberi saya pengalaman pengujian.', 3), [])  // Magang 6 bulan bukan klaim
  assert.deepEqual(findExperienceMismatches('My internship of 6 months gave me experience in QA.', 3), [])  // Magang bukan klaim
  assert.equal(findExperienceMismatches('With 2 years of experience as a QA intern, I am ready.', 3).length, 1)  // Klaim 2 tahun sebagai QA intern tetap dihitung
})

// Tes: aturan angka dan catatan menyebut angka profil dan melarang angka lain
test('experienceFigureRule dan experienceMismatchNote: angka profil muncul, angka lain dilarang', () => {
  assert.match(experienceFigureRule(3), /exactly 3 years/)  // Cek: experienceFigureRule(3) cocok dengan pola /exactly 3 years/
  assert.match(experienceFigureRule(3), /Never write any other number of years or months/)  // Aturan melarang angka lain
  assert.match(experienceFigureRule(1), /exactly 1 year,/)  // Cek: experienceFigureRule(1) cocok dengan pola /exactly 1 year,/
  const note = experienceMismatchNote(findExperienceMismatches(ARTRA_LETTER_SENTENCE, 3), 3, 'Surat lamaran')  // Catatan untuk pengguna
  assert.match(note, /^Surat lamaran menyebut lama pengalaman "16 months", "1 year 4 months", sedangkan profilmu mencatat 3 tahun\./)  // Isi catatan persis
})

// ───────────────────────────────────────────── jawaban persetujuan (satu angka)

const ruleAnswer = (question: string, answer: string, source: 'rule' | 'profile' = 'profile') => ({  // Pembuat kartu jawaban aturan uji
  question, answer, confidence: 0.85, needs_review: false, source,
})

// Tes: surat 16 bulan menandai kartu Total pengalaman kerja = 3 dengan catatan dan needs_review
test('flagExperienceMismatch: surat 16 bulan menandai kartu "Total pengalaman kerja (tahun)" = 3 dengan catatan jelas', () => {
  const answers = [  // Daftar kartu
    ruleAnswer(EXPERIENCE_QUESTION, '3'),
    { question: ARTRA_QUESTION, answer: ARTRA_AI_ANSWER, confidence: 0.75, needs_review: true, source: 'ai' as const },
  ]
  assert.equal(experienceYearsFromAnswers(answers), 3)  // Cek: experienceYearsFromAnswers(answers) sama dengan 3
  const out = flagExperienceMismatch(answers, { coverLetter: ARTRA_LETTER_SENTENCE })  // Tandai
  const years = out.find((a) => a.question === EXPERIENCE_QUESTION)!  // Kartu pengalaman
  assert.equal(years.needs_review, true)  // Cek: years.needs_review sama dengan true
  assert.match(years.note ?? '', /Surat lamaran menyebut lama pengalaman "16 months"/)  // Cek: years.note ?? '' cocok dengan pola /Surat lamaran menyebut lama pengalaman "16 months"/
  assert.match(years.note ?? '', /profilmu mencatat 3 tahun/)  // Cek: years.note ?? '' cocok dengan pola /profilmu mencatat 3 tahun/
  assert.equal(out.find((a) => a.question === ARTRA_QUESTION)!.note, undefined, 'jawaban AI yang konsisten tidak diberi catatan')  // Cek: out.find((a) => a.question === ARTRA_QUESTION)!.note sama dengan undefined (jawaban AI yang konsisten tidak diberi catatan)
})

// Tes: surat dan jawaban yang konsisten tidak diubah sama sekali
test('flagExperienceMismatch: surat dan jawaban yang konsisten tidak diubah sama sekali', () => {
  const answers = [ruleAnswer(EXPERIENCE_QUESTION, '3'), { question: ARTRA_QUESTION, answer: ARTRA_AI_ANSWER, confidence: 0.75, needs_review: true, source: 'ai' as const }]  // Kartu konsisten
  const letter = 'I currently work as a Web 3 Developer, with 3 years of technical experience.'  // Surat 3 tahun
  assert.deepEqual(flagExperienceMismatch(answers, { coverLetter: letter }), answers)  // Cek: flagExperienceMismatch(answers, { coverLetter: letter }) berisi sama persis dengan answers
})

// Tes: jawaban AI yang menulis angka lain ditandai; tanpa angka sah tidak ada pemeriksaan
test('flagExperienceMismatch: jawaban AI yang menulis angka lain ditandai; tanpa angka sah tidak ada yang diubah', () => {
  const wrongAi = { question: ARTRA_QUESTION, answer: 'I bring 16 months of experience in QA.', confidence: 0.75, needs_review: false, source: 'ai' as const }  // Kartu AI yang menyebut 16 bulan
  const out = flagExperienceMismatch([ruleAnswer(EXPERIENCE_QUESTION, '3'), wrongAi])  // Tandai
  assert.equal(out[1].needs_review, true)  // Cek: out[1].needs_review sama dengan true
  assert.match(out[1].note ?? '', /"16 months"/)  // Cek: out[1].note ?? '' cocok dengan pola /"16 months"/
  // jawaban tahun kosong (nilai bawaan): tidak ada angka untuk dibandingkan
  const noFigure = [{ ...ruleAnswer(EXPERIENCE_QUESTION, '', 'rule'), source: 'default' as const, confidence: 0, needs_review: true }, wrongAi]
  assert.deepEqual(flagExperienceMismatch(noFigure, { coverLetter: ARTRA_LETTER_SENTENCE }), noFigure)  // Tanpa angka profil: tidak berubah
})

// Tes: profil 3 tahun menjadi jawaban aturan 3 lewat mergeProfileIntoSettings
test('mergeProfileIntoSettings: baris Artra (profiles.experience_years = 3) menjadi jawaban aturan "3" dari profil, urutan sama dengan resolveDeclaredYears', () => {
  const m = mergeProfileIntoSettings({}, ARTRA_PROFILE, null)  // Gabungkan profil ke pengaturan
  assert.equal(m.settings.years_of_experience, '3')  // Cek: m.settings.years_of_experience sama dengan '3'
  assert.ok(m.fromProfile.has('years_of_experience'))  // Cek: m.fromProfile.has('years_of_experience') bernilai benar
  assert.equal(resolveDeclaredYears(m.settings.years_of_experience, null)?.years, 3)  // Cek: resolveDeclaredYears(m.settings.years_of_experience, null)?.years sama dengan 3
  // pengaturan positif menang atas profil, di kedua fungsi
  const s = mergeProfileIntoSettings({ years_of_experience: '5' }, ARTRA_PROFILE, null)
  assert.equal(s.settings.years_of_experience, '5')  // Cek: s.settings.years_of_experience sama dengan '5'
  assert.deepEqual(resolveDeclaredYears('5', 3), { years: 5, source: 'settings' })  // Cek: resolveDeclaredYears('5', 3) berisi sama persis dengan { years: 5, source: 'settings' }
})

// Tes: jawaban AI "about 3 years" dan kolom aturan 3 konsisten, tidak ada catatan
test('buildApprovalAnswers: profil Artra, jawaban AI "about 3 years" dan kolom aturan "3" konsisten, tanpa catatan', async () => {
  const filler = async (field: any, ctx: any) =>  // Pengisi palsu (stub): textarea dijawab AI, lainnya dari pengaturan
    field.type === 'textarea'
      ? { field, value: ARTRA_AI_ANSWER, confidence: 0.75, source: 'ai' as const, needsReview: true }
      : { field, value: ctx.userSettings.years_of_experience ?? '', confidence: 0.95, source: 'rule' as const, needsReview: false }
  const answers = await buildApprovalAnswers(  // Bangun kartu
    {
      settings: {},
      profileRow: ARTRA_PROFILE,
      profile: { email: 'hans@example.id', skills: ['Python'] },
      job: { title: 'QA Engineer [Internship for maternity leave]', company: 'PT Artra Intra Teknologi', description: 'QA Engineer' },
    },
    filler,
  )
  const years = answers.find((a) => a.question === EXPERIENCE_QUESTION)!  // Kartu pengalaman
  assert.equal(years.answer, '3')  // Cek: years.answer sama dengan '3'
  assert.equal(years.source, 'profile')  // Cek: years.source sama dengan 'profile'
  assert.equal(years.note, undefined)  // Cek: years.note sama dengan undefined
  assert.ok(answers.every((a) => a.note === undefined), 'tidak ada catatan: semua angka konsisten')  // Cek: answers.every((a) => a.note === undefined) bernilai benar (tidak ada catatan: semua angka konsisten)
})

// Tes: bila AI menulis angka lain, jawaban ditandai needs_review dengan catatan
test('buildApprovalAnswers: bila AI menulis angka lain, jawabannya ditandai needs_review dengan catatan', async () => {
  const filler = async (field: any, ctx: any) =>  // Pengisi palsu
    field.type === 'textarea'
      ? { field, value: 'I have 16 months (1 year 4 months) of technical experience.', confidence: 0.75, source: 'ai' as const, needsReview: false }
      : { field, value: ctx.userSettings.years_of_experience ?? '', confidence: 0.95, source: 'rule' as const, needsReview: false }
  const answers = await buildApprovalAnswers(  // Bangun kartu
    {
      settings: {},
      profileRow: ARTRA_PROFILE,
      profile: { email: 'hans@example.id' },
      job: { title: 'QA Engineer', company: 'PT Artra Intra Teknologi', description: '' },
    },
    filler,
  )
  const why = answers.find((a) => a.question.startsWith('Mengapa tertarik'))!  // Kartu esai
  assert.equal(why.needs_review, true)  // Cek: why.needs_review sama dengan true
  assert.match(why.note ?? '', /profilmu mencatat 3 tahun/)  // Cek: why.note ?? '' cocok dengan pola /profilmu mencatat 3 tahun/
})

// ───────────────────────────────────────────── prompt dan penolakan di rantai model

type Call = { model: string; prompt: string }  // Bentuk catatan panggilan ke axios
let calls: Call[]  // Catatan panggilan
let reply: string  // Balasan model
;(axios as any).get = async () => ({ status: 500, data: {} })  // Ganti axios.get agar tidak ada jaringan
;(axios as any).post = async (_url: string, body: any) => {  // Ganti axios.post dengan penjawab palsu
  calls.push({ model: body.model, prompt: String(body.messages?.[0]?.content ?? '') })  // Catat model dan prompt
  return { status: 200, data: { choices: [{ message: { content: reply } }] } }  // Kembalikan balasan OpenAI palsu
}
beforeEach(() => {  // Sebelum setiap tes
  calls = []  // Reset catatan
  reply = ''  // Reset balasan
  ;(aiPipelineService as any).tierClient = undefined  // Hapus klien tier tersimpan
})

const answerParams = (profile: Record<string, unknown> = {}, type: string = 'textarea') => ({  // Pembuat parameter generateAnswer uji
  question: 'Why are you interested in this role?',
  questionType: type as any,
  jobDescription: 'QA Engineer internship at PT Artra Intra Teknologi. Test web applications.',
  userProfile: { name: 'Hans Gunawan', experience: '3', skills: ['Python'], summary: '', ...profile },
})

// Tes: prompt generateAnswer memuat aturan angka tunggal 3 tahun dan jawaban konsisten diterima
test('generateAnswer: prompt memuat aturan angka tunggal 3 tahun dan jawaban konsisten diterima', async () => {
  reply = ARTRA_AI_ANSWER  // Balasan model
  const text = await aiPipelineService.generateAnswer(answerParams())  // Panggil pipeline
  assert.equal(text, ARTRA_AI_ANSWER)  // Cek: text sama dengan ARTRA_AI_ANSWER
  assert.ok(calls[0].prompt.includes(experienceFigureRule(3)), 'aturan angka tunggal ada di prompt')  // Cek: calls[0].prompt.includes(experienceFigureRule(3)) bernilai benar (aturan angka tunggal ada di prompt)
})

// Tes: jawaban yang menulis 16 months ditolak (rantai habis menjadi galat output_rejected)
test('generateAnswer: jawaban yang menulis "16 months" ditolak (rantai habis = galat, bukan jawaban salah)', async () => {
  reply = 'I have 16 months of technical experience in QA.'  // Balasan model yang salah
  // Angka 16 sah di profil (ringkasan), jadi yang menolak jawabannya adalah pemeriksa angka pengalaman, bukan pemeriksa angka karangan.
  await assert.rejects(
    () => aiPipelineService.generateAnswer(answerParams({ summary: 'Web 3 Developer, 16 months at one team.' })),
    (e: any) => e.code === 'output_rejected' && e.reasons.length > 0 && e.reasons.every((r: string) => r === 'experience_mismatch'),
  )
  assert.ok(calls.length >= 1)  // Cek: calls.length >= 1 bernilai benar
})

// Tes: tanpa angka pengalaman, atau untuk pilihan, prompt tidak berubah dan tidak ada pemeriksaan
test('generateAnswer: tanpa angka pengalaman, atau untuk pilihan, prompt tidak berubah dan tidak ada pemeriksaan', async () => {
  reply = 'I want to learn QA practice.'  // Balasan model
  await aiPipelineService.generateAnswer(answerParams({ experience: '' }))  // Panggil tanpa angka pengalaman
  assert.ok(!calls[0].prompt.includes('total work experience is exactly'))  // Cek: calls[0].prompt.includes('total work experience is exactly') bernilai salah
  calls = []  // Reset catatan
  reply = 'Yes'  // Balasan Yes
  const radio = { ...answerParams({}, 'radio'), options: ['Yes', 'No'] }  // Pertanyaan radio dengan dua opsi
  await aiPipelineService.generateAnswer(radio)  // Panggil pipeline
  assert.ok(!calls[0].prompt.includes('total work experience is exactly'))  // Cek: calls[0].prompt.includes('total work experience is exactly') bernilai salah
})

// Tes: generateCoverLetter (jalur backend) memuat aturan angka tunggal dan memberi peringatan bila surat menyimpang
test('generateCoverLetter (jalur backend): aturan angka tunggal di prompt dan peringatan bila surat menyebut angka lain', async () => {
  const letterFixture = fs.readFileSync(path.resolve(HERE, 'fixtures', 'uat', 'letter-indonesian-greeting-user018.txt'), 'utf8')  // Baca fixture surat
  const paragraphs = letterFixture.split('\n\n')  // Pecah per paragraf
  paragraphs[1] = `${paragraphs[1]} Saya memiliki pengalaman teknis selama 16 bulan (1 tahun 4 bulan).`  // Sisipkan kalimat 16 bulan
  reply = paragraphs.join('\n\n')  // Balasan model dari paragraf itu
  const doc = await aiPipelineService.generateCoverLetter({  // Panggil generateCoverLetter
    jobTitle: 'QA Engineer [Internship for maternity leave]',
    company: 'PT Artra Intra Teknologi',
    jobDescription: 'Uji aplikasi web untuk PT Artra Intra Teknologi.',
    userProfile: { firstName: 'Hans', lastName: 'Gunawan', yearsOfExperience: '3', skills: ['Python'], summary: 'Web 3 Developer.' },
    language: 'id',
  } as any)
  assert.ok(calls[0].prompt.includes(`- ${experienceFigureRule(3)}`))  // Cek: calls[0].prompt.includes(`- ${experienceFigureRule(3)}`) bernilai benar
  const w = doc.warnings.find((x) => /profilmu mencatat 3 tahun/.test(x.message))  // Peringatan yang menyebut angka profil
  assert.ok(w, `peringatan angka berbeda: ${JSON.stringify(doc.warnings.map((x) => x.message))}`)  // Cek: w bernilai benar
  assert.ok(w!.values.includes('16 bulan'))  // Cek: w!.values.includes('16 bulan') bernilai benar
})

// ───────────────────────────────────────────── baca angka dari database dan rute pembuatan

// Tes: loadDeclaredYears dari profil dan pengaturan yang menang; galat baca menghasilkan null
test('loadDeclaredYears: profil Artra (experience_years = 3) dan pengaturan yang menang; galat baca = null', async () => {
  const db = new FakeDb({ profiles: [ARTRA_PROFILE], user_automation_settings: [] })  // Siapkan database palsu di memori
  assert.equal(await loadDeclaredYears(db as any, 'u-hans'), 3)  // Cek: await loadDeclaredYears(db, 'u-hans') sama dengan 3
  const withSettings = new FakeDb({ profiles: [ARTRA_PROFILE], user_automation_settings: [{ user_id: 'u-hans', years_of_experience: '5' }] })  // Database dengan pengaturan
  assert.equal(await loadDeclaredYears(withSettings as any, 'u-hans'), 5)  // Cek: await loadDeclaredYears(withSettings, 'u-hans') sama dengan 5
  assert.equal(await loadDeclaredYears({ from() { throw new Error('boom') } } as any, 'u-hans'), null)  // Cek: await loadDeclaredYears({ from() { throw new Error('boom') } }, 'u-hans') sama dengan null
})

const U1 = '11111111-1111-4111-8111-111111111111'  // Konstanta data uji U1
const JOB_ARTRA = '32f715e9-4878-4dcf-89f0-f56b809313b0'  // Konstanta data uji JOB_ARTRA

// Tes: POST /api/approvals dengan surat 16 bulan untuk profil 3 tahun menandai kartu tahun pengalaman
test('POST /api/approvals: surat 16 bulan untuk profil 3 tahun menandai kartu tahun pengalaman dan menyimpan catatannya', async () => {
  const db = new FakeDb({  // Siapkan database palsu di memori
    jobs: [{
      id: JOB_ARTRA,
      title: 'QA Engineer [Internship for maternity leave]',
      company: 'PT Artra Intra Teknologi',
      platform_source: 'dealls',
      external_url: 'https://dealls.com/loker/qa-engineer-internship-for-maternity~pt-artra-intra-teknologi',
      source_type: 'portal',
      visibility: 'public',
      description: 'QA Engineer [Internship for maternity leave] — PT Artra Intra Teknologi',
    }],
    profiles: [{ ...ARTRA_PROFILE, id: U1 }],
    user_automation_settings: [],
    approval_requests: [],
  })
  const app = Fastify({ logger: false })  // Aplikasi Fastify
  app.addHook('preHandler', async (req: any) => {  // Pengganti middleware auth
    req.user = { id: U1, email: 'hans@example.id' }
  })
  await app.register(approvalRoutes, { prefix: '/api/approvals', db, queue: {} as any, guard: { checkActionRateLimit: async () => {} } })  // Daftarkan route persetujuan
  const res = await app.inject({  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
    method: 'POST',
    url: '/api/approvals',
    payload: {
      job_id: JOB_ARTRA,
      job_title: 'QA Engineer [Internship for maternity leave]',
      company: 'PT Artra Intra Teknologi',
      platform: 'dealls',
      cover_letter: `${ARTRA_LETTER_SENTENCE} I would like to join your QA team.`,
      answers: [{ question: EXPERIENCE_QUESTION, answer: '3', confidence: 0.85, needs_review: false, source: 'profile' }],
    },
  })
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  const stored = db.tables.approval_requests[0].answers.find((a: any) => a.question === EXPERIENCE_QUESTION)  // Kartu pengalaman tersimpan
  assert.equal(stored.needs_review, true)  // Cek: stored.needs_review sama dengan true
  assert.match(stored.note, /Surat lamaran menyebut lama pengalaman "16 months"/)  // Cek: stored.note cocok dengan pola /Surat lamaran menyebut lama pengalaman "16 months"/
  assert.match(stored.note, /profilmu mencatat 3 tahun/)  // Cek: stored.note cocok dengan pola /profilmu mencatat 3 tahun/
  await app.close()  // Tutup aplikasi Fastify uji agar proses tes bisa selesai
})

// ───────────────────────────────────────────── salinan Edge Function identik

// Tes: salinan experience-figure.ts di Edge Function identik dengan backend (paritas, tes pembaca file)
test('salinan experience-figure.ts di Edge Function (generate-application) identik dengan backend', (t) => {
  const original = fs.readFileSync(path.resolve(HERE, '..', 'services', 'experience-figure.ts'), 'utf8')  // Baca source backend
  const edge = path.resolve(HERE, '..', '..', 'applify-smart-job-applications', 'supabase', 'functions', '_shared', 'experience-figure.ts')  // Path salinan Edge Function
  if (!fs.existsSync(edge)) return t.skip('repositori frontend tidak ada di samping backend')  // Lewati bila repo frontend tidak ada
  assert.equal(fs.readFileSync(edge, 'utf8'), original, 'salinan Edge Function berbeda')  // Cek: fs.readFileSync(edge, 'utf8') sama dengan original (salinan Edge Function berbeda)
})
