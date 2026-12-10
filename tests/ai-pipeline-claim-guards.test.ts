// FILE TES: tests/ai-pipeline-claim-guards.test.ts. Menguji penjaga klaim pada jalur backend: services/ai-pipeline.service.ts (generateAnswer, generateCoverLetter), form-autofill.service.ts,
// approval-answers.service.ts (prepareApprovalAnswers), claim-guards.ts (buildClaimFacts, educationPromptLines). Penjaga memastikan teks AI tidak melebih-lebihkan bahasa, IPK, atau tahun penghargaan.
// Jenis: tes integrasi tanpa jaringan; axios.post diganti naskah balasan model per nama model. Cara menjalankan: `npx tsx --test tests/ai-pipeline-claim-guards.test.ts`.
// Konsep: keluaran AI tidak dipercaya mentah. Klaim dicocokkan dengan fakta profil; klaim berlebih ditulis ulang, klaim salah ditolak sehingga rantai model lanjut atau gagal. Padanan Laravel: Http::fake pada HTTP client LLM.
import { test, beforeEach } from 'node:test'  // test dan beforeEach bawaan node:test
import assert from 'node:assert/strict'  // assert strict
import { readFileSync } from 'node:fs'  // baca fixture JSON
import path from 'node:path'  // path
import { fileURLToPath } from 'node:url'  // fileURLToPath: path file ini
import axios from 'axios'  // axios: HTTP client ke penyedia AI; post diganti naskah
import { FakeDb } from './helpers/fakeDb.ts'  // DB palsu in-memory

// STATUS UAT-060: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/ai-pipeline-claim-guards.test.ts) | E2E BELUM
// STATUS UAT-043: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/ai-pipeline-claim-guards.test.ts) | E2E BELUM
// STATUS BL-025: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/ai-pipeline-claim-guards.test.ts) | E2E BELUM
/**
 * REQ-071 G1 di jalur backend: jawaban "Mengapa tertarik" kartu persetujuan (generateAnswer lewat FormAutofillService) dan surat
 * lamaran (generateCoverLetter). Tanpa jaringan: axios.post diganti naskah. Data: baris production pengguna uji.
 */
process.env.GEMINI_API_KEY = 'gem-test-not-real'  // kunci Gemini palsu supaya pipeline mau jalan
delete process.env.ANTHROPIC_API_KEY  // matikan penyedia lain agar yang dipakai hanya jalur Gemini
for (const k of ['NUMES_API_KEY', 'NUMES_API_KEY_2', 'NUMES_API_KEY_3', 'NUMES_API_KEY_4', 'NUMES_API_KEY_5', 'NUMES_API_KEYS']) delete process.env[k]
delete process.env.OPENROUTER_API_KEY
delete process.env.GROQ_API_KEY
delete process.env.FREE_MODELS
delete process.env.PRO_MODELS

const HERE = path.dirname(fileURLToPath(import.meta.url))  // folder tes ini
const fx = JSON.parse(readFileSync(path.join(HERE, 'fixtures', 'g1-honesty-rows.json'), 'utf8'))  // fixture baris production (skill, pendidikan, penghargaan) pengguna uji
const teamOnline = JSON.parse(readFileSync(path.join(HERE, 'fixtures', 'uat062-team-online-answers.json'), 'utf8'))  // jawaban nyata Team Online

const { aiPipelineService } = await import('../services/ai-pipeline.service.ts')  // impor dinamis SETELAH env diatur (service membaca env saat dimuat)
const { tracingService } = await import('../services/tracing.service.ts')  // tracing dipalsukan agar tidak memanggil layanan luar
const { FormAutofillService } = await import('../services/form-autofill.service.ts')  // layanan isian formulir asli
const { prepareApprovalAnswers } = await import('../services/approval-answers.service.ts')  // penyusun jawaban kartu persetujuan
const { buildClaimFacts, educationPromptLines } = await import('../services/claim-guards.ts')  // pembuat fakta klaim dari profil
;(tracingService as any).traceAIGeneration = async () => ({ traceId: 't', generationId: 'g' })  // tracing diganti tiruan

type Call = { model: string; prompt: string }  // rekaman satu panggilan model: nama model dan prompt
let calls: Call[]  // daftar panggilan selama satu tes
let script: Record<string, string>  // naskah balasan: nama model ke teks balasan
const MODEL = 'gemini-3.5-flash-lite'  // model pertama di rantai
;(axios as any).get = async () => ({ status: 500, data: {} })  // GET dibuat gagal (tidak dipakai)
;(axios as any).post = async (_url: string, body: any) => {  // POST palsu: catat model dan prompt, balas dari naskah
  calls.push({ model: body.model, prompt: String(body.messages?.[0]?.content ?? '') })  // catat panggilan
  return { status: 200, data: { choices: [{ message: { content: script[body.model] ?? '' } }] } }  // bentuk respons gaya OpenAI: choices[0].message.content
}
beforeEach(() => {  // sebelum tiap tes
  calls = []  // kosongkan rekaman
  script = {}  // kosongkan naskah
  ;(aiPipelineService as any).tierClient = undefined  // reset klien tier agar memakai env tes
})

const claimFacts = buildClaimFacts({ skills: fx.skills, education: fx.education, achievements: fx.achievements })  // fakta klaim dari fixture
const educationLines = educationPromptLines(fx.education)  // baris pendidikan untuk prompt
const WHY = 'Why are you interested in this role?'  // pertanyaan uji
const answer = (questionType: string, userProfile: Record<string, unknown>) =>  // pembantu: jawab pertanyaan WHY dengan tipe tertentu
  aiPipelineService.generateAnswer({ question: WHY, questionType: questionType as any, jobDescription: 'QA role at Team Online.', userProfile })
const profile = (extra: Record<string, unknown> = {}) => ({ name: 'Budi Uji', experience: '3', skills: ['TypeScript'], summary: '', claimFacts, educationLines, ...extra })  // profil uji: bisa ditambah klaim dan baris pendidikan

// Kasus: jawaban 'Mengapa tertarik' yang mengklaim fluent English ditulis ulang sesuai tingkat bahasa profil (English 3 = working proficiency).
test('UAT-060: jawaban "Mengapa tertarik" dengan klaim fluent English ditulis ulang sesuai tingkat profil', async () => {
  script[MODEL] = 'I like testing. I am fluent in English and Indonesian, which helps in communicating with colleagues.'  // model berkata fluent English
  const out = await answer('textarea', profile())  // jalankan
  assert.equal(out, 'I like testing. I am fluent in Indonesian and comfortable working in English, which helps in communicating with colleagues.')  // hasil: klaim fluent English diganti 'comfortable working in English'
})

// Kasus: prompt memuat tingkat bahasa, pendidikan dengan IPK, dan aturan klaim; fakta penjaga tidak ikut bocor ke JSON Candidate Info.
test('UAT-060: prompt memuat tingkat bahasa, pendidikan dengan IPK, dan aturan klaim; fakta penjaga tidak masuk JSON Candidate Info', async () => {
  script[MODEL] = 'Saya tertarik pada peran ini.'  // jawaban polos
  await answer('textarea', profile())  // jalankan
  const prompt = calls[0].prompt  // prompt yang dikirim ke model
  assert.match(prompt, /- English: 3 \(working proficiency \(intermediate\)\)/)  // tingkat English dari profil
  assert.match(prompt, /- Indonesian: 5 \(native or fluent\)/)  // tingkat Indonesian
  assert.match(prompt, /Education:\n- B\.Sc\. in Information Systems, Universitas Kristen Duta Wacana \(UKDW\), 2023 to present, currently studying, GPA 3\.79\/4\.00/)  // pendidikan beserta IPK
  assert.match(prompt, /Claim rules \(strict\):/)  // aturan klaim ketat
  assert.match(prompt, /only for level 4-5/)  // aturan: fluent hanya untuk level 4-5
  assert.match(prompt, /design tokens, UX review/, 'UAT-043: aturan kegiatan pemakaian AI')  // aturan kegiatan pemakaian AI
  const info = prompt.split('Candidate Info: ')[1].split('\n\n')[0]  // blok Candidate Info
  assert.doesNotMatch(info, /claimFacts|educationLines|"level"/)  // blok itu tidak memuat fakta internal
})

// Kasus: pertanyaan pilihan, radio, dan kotak centang tidak mendapat daftar bahasa maupun aturan klaim (jawabannya hanya memilih opsi).
test('UAT-060: pilihan, radio, dan kotak centang tidak mendapat daftar bahasa maupun aturan klaim', async () => {
  script[MODEL] = 'Yes'
  for (const type of ['radio', 'select', 'checkbox']) {  // untuk tiga tipe
    calls = []  // kosongkan rekaman
    await aiPipelineService.generateAnswer({ question: 'Do you speak English?', questionType: type as any, options: ['Yes', 'No'], jobDescription: 'd', userProfile: profile() })  // tanya dengan opsi Yes/No
    assert.doesNotMatch(calls[0].prompt, /Languages and proficiency|Claim rules|Education:/, type)  // prompt bebas dari bagian klaim
  }
})

// Kasus: jawaban dengan IPK atau tahun penghargaan yang salah ditolak (rantai model gagal); yang benar lolos.
test('UAT-025 dan BL-025: jawaban dengan IPK atau tahun penghargaan yang salah ditolak (rantai model gagal), yang benar lolos', async () => {
  script[MODEL] = 'I am a final-year student with a GPA of 3.25.'  // IPK 3.25 padahal 3.79
  await assert.rejects(() => answer('textarea', profile()))  // ditolak
  script[MODEL] = 'My paper at ICIC-APTIKOM, 2025, describes an autonomous AI agent.'  // tahun 2025 padahal 2026
  await assert.rejects(() => answer('textarea', profile()))  // ditolak
  script[MODEL] = 'I am a final-year student with a GPA of 3.79 and a paper at ICIC-APTIKOM, 2026.'  // IPK dan tahun benar
  assert.match(await answer('textarea', profile()), /GPA of 3\.79/)  // lolos
})

// Kasus: tanpa fakta penjaga (pemanggil lama): perilaku lama, klaim tidak diperiksa dan prompt tidak berubah.
test('tanpa fakta penjaga (pemanggil lama): perilaku lama, klaim tidak diperiksa dan prompt tidak berubah', async () => {
  script[MODEL] = 'I am fluent in English and Indonesian.'
  const legacy = { name: 'Budi Uji', experience: '3', skills: ['TypeScript'], summary: '' }  // profil lama tanpa claimFacts
  assert.equal(await answer('textarea', legacy), 'I am fluent in English and Indonesian.')  // jawaban dipakai apa adanya
  assert.doesNotMatch(calls[0].prompt, /Languages and proficiency|Claim rules|Education:/)  // prompt tidak memuat bagian klaim
})

// Kasus: FormAutofillService meneruskan fakta penjaga dan baris pendidikan ke generateAnswer hanya bila ada di profil.
test('FormAutofillService meneruskan fakta penjaga dan baris pendidikan ke generateAnswer hanya bila ada', async () => {
  const seen: any[] = []  // rekaman argumen generateAnswer
  const original = (aiPipelineService as any).generateAnswer  // simpan fungsi asli
  ;(aiPipelineService as any).generateAnswer = async (p: any) => {  // ganti dengan perekam
    seen.push(p)  // catat argumen
    return 'Jawaban'
  }
  try {
    const svc = new FormAutofillService()  // layanan isian formulir
    const settings = { first_name: 'Budi', last_name: 'Uji', years_of_experience: '3', use_ai: true }  // pengaturan pengguna
    const field = { type: 'textarea' as const, label: WHY }  // kolom formulir tipe textarea
    const ctx = (userProfile: any) => ({ jobTitle: 'QA', company: 'C', jobDescription: 'd', userSettings: settings, userProfile })  // konteks pemanggilan
    await svc.fillField(field, ctx({ skills: ['SQL'], claimFacts, educationLines }))  // profil dengan fakta penjaga
    await svc.fillField(field, ctx({ skills: ['SQL'] }))  // profil tanpa fakta penjaga
    assert.deepEqual(seen[0].userProfile.claimFacts, claimFacts)  // fakta diteruskan
    assert.deepEqual(seen[0].userProfile.educationLines, educationLines)  // baris pendidikan diteruskan
    assert.deepEqual(Object.keys(seen[1].userProfile), ['name', 'experience', 'skills', 'summary'], 'bentuk lama tidak berubah')  // bentuk lama tidak berubah
  } finally {
    ;(aiPipelineService as any).generateAnswer = original  // pulihkan fungsi asli
  }
})

// Kasus: kartu persetujuan: prepareApprovalAnswers membaca tingkat bahasa, IPK, dan tahun penghargaan dari DB, dan kartu 'Mengapa tertarik' memakainya.
test('kartu persetujuan: prepareApprovalAnswers membaca tingkat bahasa, IPK, dan tahun penghargaan, dan kartu "Mengapa tertarik" memakainya', async () => {
  // Jawaban model asli Team Online, dengan klaim berlebih "I am fluent in English and Indonesian".
  const original = teamOnline.answers.at(-1).answer as string  // jawaban model nyata dengan klaim berlebih
  script[MODEL] = original  // model akan menjawab itu
  const db = new FakeDb({  // DB palsu berisi pengaturan, skill, pendidikan, penghargaan
    user_automation_settings: [{ user_id: 'u1', first_name: 'Budi', last_name: 'Uji', years_of_experience: '3', use_ai: true }],
    user_skills: fx.skills.map((s: any) => ({ user_id: 'u1', ...s })),
    education: fx.education.map((e: any) => ({ user_id: 'u1', ...e })),
    achievements: fx.achievements.map((a: any) => ({ user_id: 'u1', is_featured: false, created_at: '2026-01-01T00:00:00Z', ...a })),
  })
  const rows = await prepareApprovalAnswers(db as any, { userId: 'u1', email: 'budi.uji@contoh.test', jobTitle: 'IT Tester', company: 'Team Online' })  // siapkan jawaban kartu
  const card = rows.find((r) => r.question.startsWith('Mengapa tertarik'))  // kartu Mengapa tertarik
  assert.ok(card, 'kartu Mengapa tertarik ada')  // kartu ada
  assert.equal(card?.source, 'ai')  // sumber jawaban: AI
  assert.ok(card?.answer.includes('I am fluent in Indonesian and comfortable working in English, which helps'), card?.answer)  // klaim sudah ditulis ulang
  assert.ok(!/fluent in English/i.test(card?.answer ?? ''))  // klaim fluent English hilang
  const prompt = calls[0].prompt  // prompt ke model
  assert.match(prompt, /- English: 3 /)  // memuat tingkat English
  assert.match(prompt, /GPA 3\.79\/4\.00/)  // memuat IPK
  assert.match(prompt, /ICIC-APTIKOM, 2026\)/, 'BL-025: tahun dari deskripsi, bukan tanggal isian 2025')  // tahun diambil dari deskripsi (2026), bukan tanggal isian
  assert.doesNotMatch(prompt, /ICIC-APTIKOM, 2025/)  // tahun salah tidak ada
})

// ───────────────────────────────────────────────────────────── surat lamaran (backend)

// Pembuat badan surat lamaran uji (sapaan, isi, penutup) dengan kalimat tambahan.
const letterBody = (extra: string) =>
  `Dear Hiring Team,\n\nI am writing to apply for the IT Tester position at Team Online. I have worked on full-stack projects and I enjoy testing software carefully before release. ${extra}\n\nMy work with TypeScript and SQL taught me to build reliable systems. I would welcome the chance to discuss how I can contribute to your team and to learn from your engineers.\n\nSincerely,\nBudi Uji`
// Pembuat parameter surat lamaran uji.
const letterParams = (userProfile: Record<string, unknown> = {}) => ({
  jobTitle: 'IT Tester',
  company: 'Team Online',
  jobDescription: 'Test web applications and report defects clearly. English is the working language of the team.',
  userProfile: { firstName: 'Budi', lastName: 'Uji', yearsOfExperience: '3', skills: ['TypeScript', 'SQL'], summary: 'Full-stack developer.', ...userProfile },
  language: 'en',
})

// Kasus surat: bahasa dan pendidikan masuk prompt; klaim fluent ditulis ulang; tahun penghargaan dikoreksi dari deskripsi.
test('surat lamaran: bahasa dan pendidikan masuk prompt, klaim fluent ditulis ulang, tahun penghargaan dikoreksi dari deskripsi', async () => {
  script[MODEL] = letterBody('I am fluent in English and Indonesian.')  // model menulis klaim fluent
  const doc = await aiPipelineService.generateCoverLetter(letterParams({ claimFacts, educationLines, achievements: fx.achievements }))  // buat surat dengan fakta penjaga
  assert.ok(doc.text.includes('I am fluent in Indonesian and comfortable working in English.'), doc.text)  // klaim ditulis ulang
  const prompt = calls[0].prompt  // prompt yang dikirim
  assert.match(prompt, /- Languages and proficiency/)  // memuat bagian bahasa
  assert.match(prompt, /- Education:\n  - B\.Sc\. in Information Systems/)  // memuat pendidikan
  assert.match(prompt, /Language ability: describe each language exactly at the level listed above/)  // aturan kemampuan bahasa
  assert.match(prompt, /Applicant-Centered Autonomous AI Agent for Job Vacancy Application \(Publikasi, ICIC-APTIKOM, 2026\)/)  // judul dan tahun penghargaan dari deskripsi
})

// Kasus surat: surat dengan ICIC-APTIKOM 2025 atau IPK salah ditolak; yang benar lolos.
test('surat lamaran: surat dengan "ICIC-APTIKOM 2025" atau IPK salah ditolak', async () => {
  script[MODEL] = letterBody('I have co-authored publications with IEEE and ICIC-APTIKOM in 2025.')  // tahun salah
  await assert.rejects(() => aiPipelineService.generateCoverLetter(letterParams({ claimFacts, educationLines, achievements: fx.achievements })))  // ditolak
  script[MODEL] = letterBody('My GPA is 3.25.')  // IPK salah
  await assert.rejects(() => aiPipelineService.generateCoverLetter(letterParams({ claimFacts, educationLines })))  // ditolak
  script[MODEL] = letterBody('I have papers at IEEE (2025) and ICIC-APTIKOM (2026), and my GPA is 3.79.')  // tahun dan IPK benar
  assert.match((await aiPipelineService.generateCoverLetter(letterParams({ claimFacts, educationLines, achievements: fx.achievements }))).text, /ICIC-APTIKOM \(2026\)/)  // lolos dan memuat 2026
})

// Kasus surat tanpa fakta penjaga: prompt tidak berubah dan klaim tidak diperiksa (pemanggil lama POST /api/ai/cover-letter).
test('surat lamaran tanpa fakta penjaga: prompt tidak berubah dan klaim tidak diperiksa (pemanggil lama POST /api/ai/cover-letter)', async () => {
  script[MODEL] = letterBody('I am fluent in English and Indonesian.')  // model menulis fluent English
  const doc = await aiPipelineService.generateCoverLetter(letterParams())  // buat surat tanpa fakta penjaga
  assert.ok(doc.text.includes('I am fluent in English and Indonesian.'))  // klaim tidak diubah
  assert.doesNotMatch(calls[0].prompt, /Languages and proficiency|Language ability|Education:/)  // prompt tanpa bagian klaim
})
