// FILE TES: tests/ai-pipeline-deadline.test.ts. Menguji anggaran waktu (deadlineAt) dan perilaku penyedia yang pasti gagal pada rantai model sungguhan: services/ai-pipeline.service.ts (completeJson, AiBudgetExhaustedError,
// generateCoverLetter, regenerateCoverLetter, generateAnswer, generateCV, evaluateCV, extractSkills, analyzeJobMatch). Jenis: tes integrasi tanpa jaringan; axios.post diganti naskah per model, jam diajukan lewat Date.now.
// Cara menjalankan: `npx tsx --test tests/ai-pipeline-deadline.test.ts`. Konsep: rantai model = urutan model cadangan (OpenRouter, Groq, Gemini, Anthropic); deadline = batas total waktu agar pengguna tidak menunggu 90 detik lebih.
// Padanan Laravel: Http::fake([...]) per URL plus Carbon::setTestNow untuk memajukan waktu, pada service yang punya retry dan timeout.
import { test, beforeEach } from 'node:test'  // test dan beforeEach bawaan node:test
import assert from 'node:assert/strict'  // assert strict
import fs from 'node:fs'  // fs: baca fixture
import path from 'node:path'  // path
import { fileURLToPath } from 'node:url'  // fileURLToPath: path file ini
import axios from 'axios'  // axios: HTTP client; post diganti naskah
import { FakeDb } from './helpers/fakeDb.ts'  // DB palsu untuk klien tier

/**
 * Anggaran waktu (deadlineAt) dan penyedia yang pasti gagal pada rantai model yang SUNGGUHAN
 * (aiPipelineService.completeJson), tanpa jaringan: axios.post diganti naskah per model dan jam diajukan
 * lewat Date.now. Dipakai impor PDF LinkedIn supaya pengguna tidak menunggu 90 detik lebih sebelum parser aturan.
 */
// Tes ini memeriksa rantai campuran (OpenRouter dan Groq); mode Claude saja bawaan sejak 30 Nov 2026.  // catatan: mode campuran dipakai agar rantai OpenRouter dan Groq ikut diuji
process.env.AI_PROVIDER_MODE = 'mixed'  // mode rantai campuran
process.env.OPENROUTER_API_KEY = 'test-key-not-real'  // kunci OpenRouter palsu
process.env.OPENROUTER_MODEL = 'm1'  // model pertama
process.env.OPENROUTER_FALLBACK_MODELS = 'm1,m2,m3,m4,m5,m6'  // enam model cadangan OpenRouter
process.env.GROQ_FALLBACK_MODELS = 'g1,g2'  // dua model cadangan Groq
delete process.env.AI_OPENROUTER_TIMEOUT_MS  // hapus override batas waktu
delete process.env.AI_GROQ_TIMEOUT_MS
delete process.env.AI_CHAIN_BUDGET_MS
delete process.env.GROQ_API_KEY  // hapus kunci Groq (dipasang per tes bila perlu)
delete process.env.GEMINI_API_KEY  // hapus kunci Gemini
delete process.env.ANTHROPIC_API_KEY  // hapus kunci Anthropic
for (const k of ['NUMES_API_KEY', 'NUMES_API_KEY_2', 'NUMES_API_KEY_3', 'NUMES_API_KEY_4', 'NUMES_API_KEY_5', 'NUMES_API_KEYS']) delete process.env[k]  // hapus kunci Numes
delete process.env.FREE_MODELS  // hapus daftar model gratis

const { aiPipelineService, AiBudgetExhaustedError } = await import('../services/ai-pipeline.service.ts')  // impor dinamis SETELAH env diatur
const { tracingService } = await import('../services/tracing.service.ts')  // tracing diganti tiruan
;(tracingService as any).traceAIGeneration = async () => ({ traceId: 't', generationId: 'g' })  // tidak memanggil layanan luar

const HERE = path.dirname(fileURLToPath(import.meta.url))  // folder tes ini
const fx = (name: string) => fs.readFileSync(path.join(HERE, 'fixtures', 'uat', name), 'utf8')  // pembaca fixture teks
const VALID_CV = fx('cv-valid-user001.txt')  // CV valid
const ID_LETTER = fx('letter-indonesian-greeting-user018.txt')  // surat Indonesia sah

const EVAL_OK = `OVERALL_SCORE: 85
ATS_COMPATIBILITY_SCORE: 85
KEYWORD_MATCH_SCORE: 70
CONTENT_QUALITY_SCORE: 75
FORMATTING_SCORE: 80

STRENGTHS:
- Jelas

WEAKNESSES:
- Singkat

MISSING_KEYWORDS:
- Kubernetes

RECOMMENDATIONS:
- Tambah proyek

LENGTH_ASSESSMENT: Satu halaman.

SUMMARY: Cukup baik untuk posisi ini.`

type Call = { url: string; model: string; timeout: number | undefined; signal: AbortSignal | undefined }  // rekaman satu panggilan: URL, model, timeout, sinyal batal
type Reply = { status: number; content?: string } | Error  // balasan naskah: status dan isi, atau galat
let calls: Call[]  // rekaman panggilan tes ini
let script: Record<string, Reply>  // naskah balasan per model
let skew = 0 // ms yang "berlalu" menurut Date.now, ditambah oleh panggilan tiruan
let costMs = 0  // ms yang ditambahkan tiap panggilan tiruan

const realNow = Date.now.bind(Date)  // simpan Date.now asli
Date.now = () => realNow() + skew  // jam tiruan = asli + skew

const GOOD = JSON.stringify({ full_name: 'Tokoh Sintetis', skills: ['Python'] })  // jawaban JSON sah bawaan

;(axios as any).get = async () => ({ status: 500, data: {} }) // daftar model tidak tersedia: rantai dipakai apa adanya
;(axios as any).post = async (url: string, body: any, cfg: any) => {  // POST palsu
  calls.push({ url, model: body.model, timeout: cfg?.timeout, signal: cfg?.signal })  // catat model, timeout, dan signal
  skew += costMs  // majukan jam
  const reply = script[body.model] ?? { status: 200, content: GOOD }  // balasan dari naskah, bawaan GOOD
  if (reply instanceof Error) throw reply  // galat dilempar
  return { status: reply.status, data: reply.status === 200 ? { choices: [{ message: { content: reply.content ?? GOOD } }] } : { error: 'x' } }  // bentuk respons gaya OpenAI
}

beforeEach(() => {
  calls = []  // kosongkan rekaman
  script = {}  // kosongkan naskah
  skew = 0  // reset jam
  costMs = 0  // reset biaya
  ;(aiPipelineService as any).tierClient = new FakeDb({ subscriptions: [] })  // klien tier palsu
  ;(aiPipelineService as any).lastModelUsed = null  // reset model terakhir
})

// Pembantu: pasang env sementara lalu pulihkan (padanan config()->set sementara di Laravel).
async function withEnv<T>(env: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {}  // nilai lama
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  try {  // jalankan
    return await fn()
  } finally {  // pulihkan
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

// Pembantu: menjalankan completeJson dengan deadline opsional.
const run = (deadlineAt?: number) => aiPipelineService.completeJson({ system: 's', user: 'u', deadlineAt })

// ───────────────────────────────────────────────────────────── deadline

// Kasus: tanpa deadline: perilaku lama, batas waktu OpenRouter tetap 40 detik dan membawa AbortSignal.
test('tanpa deadline: perilaku lama, batas waktu OpenRouter tetap 40 detik dan membawa AbortSignal', async () => {
  const out = await run()  // jalankan
  assert.equal(out.model, 'openrouter:m1')  // model pertama OpenRouter
  assert.equal(calls[0].timeout, 40_000)  // timeout 40 detik
  assert.ok(calls[0].signal instanceof AbortSignal)  // ada sinyal batal
})

// Kasus: dengan deadline, batas waktu tiap panggilan dipendekkan ke sisa waktu, tidak pernah lebih dari batas dasar.
test('deadline: batas waktu tiap panggilan dipendekkan ke sisa waktu, tidak pernah lebih dari batas dasar', async () => {
  await run(Date.now() + 10_000)  // sisa 10 detik
  assert.ok(calls[0].timeout! <= 10_000 && calls[0].timeout! >= 9_000, `timeout=${calls[0].timeout}`)  // timeout di bawah atau sama sisa waktu
  assert.ok(calls[0].signal instanceof AbortSignal)  // ada sinyal batal
  calls = []
  await run(Date.now() + 120_000)  // sisa 120 detik
  assert.equal(calls[0].timeout, 40_000, 'sisa waktu panjang: batas dasar yang berlaku')  // batas dasar 40 detik berlaku
})

// Kasus: sisa waktu terlalu pendek = tidak ada panggilan sama sekali; galat AiBudgetExhausted.
test('deadline: sisa waktu terlalu pendek = tidak ada panggilan sama sekali, galat AiBudgetExhausted', async () => {
  await assert.rejects(run(Date.now() + 500), (e: any) => e instanceof AiBudgetExhaustedError && e.name === 'AiBudgetExhausted')  // sisa 0,5 detik
  await assert.rejects(run(Date.now() - 1), (e: any) => e.name === 'AiBudgetExhausted')  // sudah lewat
  assert.equal(calls.length, 0)  // tidak ada panggilan
})

// Kasus: rantai berhenti memulai model baru begitu anggaran habis; panggilan terakhir hanya diberi sisa waktu.
test('deadline: rantai berhenti memulai model baru begitu anggaran habis, dan panggilan terakhir hanya diberi sisa waktu', async () => {
  costMs = 15_000 // tiap panggilan gagal sesudah 15 detik
  for (const m of ['m1', 'm2', 'm3', 'm4', 'm5', 'm6']) script[m] = new Error('boom')  // semua model OpenRouter galat
  await assert.rejects(run(Date.now() + 40_000), (e: any) => e.name === 'AiBudgetExhausted')  // anggaran 40 detik habis
  assert.deepEqual(calls.map((c) => c.model), ['m1', 'm2', 'm3'])  // hanya tiga model sempat dicoba
  const t = calls.map((c) => c.timeout!)  // timeout tiap panggilan
  assert.ok(t[0] > 39_000 && t[0] <= 40_000, `t0=${t[0]}`)  // panggilan 1: hampir 40 detik
  assert.ok(t[1] > 24_000 && t[1] <= 25_000, `t1=${t[1]}`)  // panggilan 2: sisa 25 detik
  assert.ok(t[2] > 9_000 && t[2] <= 10_000, `t2=${t[2]}`)  // panggilan 3: sisa 10 detik
})

// Kasus: Groq selalu memakai timeout dan AbortSignal, dengan deadline maupun tanpa deadline.
test('deadline: Groq juga selalu memakai batas waktu + AbortSignal baik dengan deadline maupun tanpa deadline', async () => {
  await withEnv({ GROQ_API_KEY: 'groq-test-key' }, async () => {  // aktifkan kunci Groq
    for (const m of ['m1', 'm2', 'm3', 'm4', 'm5', 'm6']) script[m] = { status: 500 }  // OpenRouter gagal semua
    const out = await run(Date.now() + 60_000)  // jalankan dengan deadline
    assert.equal(out.model, 'groq:g1')  // jatuh ke Groq
    const groq = calls.find((c) => c.model === 'g1')!  // panggilan Groq
    assert.ok(groq.timeout! <= 25_000 && groq.timeout! >= 2_000, `groq timeout=${groq.timeout}`)  // timeout wajar
    assert.ok(groq.signal instanceof AbortSignal)  // ada sinyal batal

    calls = []  // reset rekaman
    const noDeadline = await run()  // tanpa deadline
    assert.equal(noDeadline.model, 'groq:g1')  // tetap Groq
    const groqNoDeadline = calls.find((c) => c.model === 'g1')!  // panggilan Groq
    assert.equal(groqNoDeadline.timeout, 25_000, 'tanpa deadline Groq tetap memakai batas waktu bawaan yang aman')  // timeout bawaan 25 detik
    assert.ok(groqNoDeadline.signal instanceof AbortSignal, 'tanpa deadline Groq tetap membawa AbortSignal.timeout')  // tetap ada sinyal batal
    assert.ok(calls.every((c) => c.signal instanceof AbortSignal))  // semua panggilan membawa sinyal
  })
})

// ───────────────────────────────────────────────────────────── penyedia yang pasti gagal

const PREMIUM_ENV = { GEMINI_API_KEY: 'gk', ANTHROPIC_API_KEY: 'ak', FREE_MODELS: 'gemini:ga,gemini:gb,anthropic:ca' }  // konfigurasi premium: Gemini dan Anthropic
// Anthropic paling akhir: rantai OpenRouter (m1..m6) jalan lebih dulu, jadi di sini semuanya dibuat gagal.
const OPENROUTER_DOWN: Record<string, Reply> = Object.fromEntries(['m1', 'm2', 'm3', 'm4', 'm5', 'm6'].map((m) => [m, { status: 503 }]))  // OpenRouter mati total
const OPENROUTER_CALLS = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6']  // urutan model OpenRouter

// Kasus: kunci Gemini ditolak (401) = model Gemini berikutnya dilewati, OpenRouter dicoba, lalu Anthropic paling akhir.
test('penyedia: kunci Gemini ditolak (401) = model Gemini berikutnya dilewati, OpenRouter dicoba, lalu Anthropic paling akhir', async () => {
  await withEnv(PREMIUM_ENV, async () => {  // env premium
    script = { ...OPENROUTER_DOWN, ga: { status: 401 }, ca: { status: 200, content: GOOD } }  // naskah: Gemini 401, OpenRouter mati, Anthropic baik
    const out = await run()  // jalankan
    assert.deepEqual(calls.map((c) => c.model), ['ga', ...OPENROUTER_CALLS, 'ca'])  // urutan model
    assert.equal(out.model, 'anthropic:ca')  // Anthropic menjawab
    assert.ok(calls.every((c) => c.signal instanceof AbortSignal && typeof c.timeout === 'number' && c.timeout > 0))  // semua panggilan punya sinyal dan timeout
  })
})

// Kasus: server tidak terjangkau (ENOTFOUND) = model berikutnya di penyedia sama dilewati.
test('penyedia: server tidak terjangkau (ENOTFOUND) = model berikutnya di penyedia sama dilewati', async () => {
  await withEnv(PREMIUM_ENV, async () => {
    script = {  // naskah dengan galat DNS pada Gemini
      ...OPENROUTER_DOWN,
      ga: Object.assign(new Error('getaddrinfo ENOTFOUND generativelanguage.googleapis.com'), { code: 'ENOTFOUND' }),
      ca: { status: 200, content: GOOD },
    }
    const out = await run()  // jalankan
    assert.deepEqual(calls.map((c) => c.model), ['ga', ...OPENROUTER_CALLS, 'ca'])  // urutan model
    assert.equal(out.model, 'anthropic:ca')  // Anthropic menjawab
  })
})

// Kasus: Anthropic tidak disentuh selama OpenRouter menjawab.
test('penyedia: Anthropic tidak disentuh selama OpenRouter menjawab', async () => {
  await withEnv(PREMIUM_ENV, async () => {
    script = { ga: { status: 401 }, ca: { status: 200, content: GOOD } }  // Gemini 401, OpenRouter normal
    const out = await run()  // jalankan
    assert.deepEqual(calls.map((c) => c.model), ['ga', 'm1'])  // hanya Gemini lalu OpenRouter m1
    assert.equal(out.model, 'openrouter:m1')  // OpenRouter menjawab
  })
})

// Kasus: batas waktu satu model (ECONNABORTED) tidak menghentikan model lain di penyedia yang sama.
test('penyedia: batas waktu satu model (ECONNABORTED) TIDAK menghentikan model lain di penyedia sama (perilaku lama)', async () => {
  await withEnv(PREMIUM_ENV, async () => {
    script = { ga: Object.assign(new Error('timeout of 25000ms exceeded'), { code: 'ECONNABORTED' }), gb: { status: 200, content: GOOD } }  // ga timeout, gb baik
    const out = await run()  // jalankan
    assert.deepEqual(calls.map((c) => c.model), ['ga', 'gb'])  // ga lalu gb
    assert.equal(out.model, 'gemini:gb')  // gb menjawab
  })
})

// Kasus: OpenRouter menolak kunci (401) = sisa rantai OpenRouter dilewati, Groq langsung dipakai.
test('penyedia: OpenRouter menolak kunci (401) = sisa rantai OpenRouter dilewati, Groq langsung dipakai', async () => {
  await withEnv({ GROQ_API_KEY: 'groq-test-key' }, async () => {  // kunci Groq aktif
    script = { m1: { status: 401 }, g1: { status: 200, content: GOOD } }  // m1 401, g1 baik
    const out = await run()  // jalankan
    assert.deepEqual(calls.map((c) => c.model), ['m1', 'g1'])  // hanya m1 lalu g1
    assert.equal(out.model, 'groq:g1')  // Groq menjawab
  })
})

// Kasus: OpenRouter tidak terjangkau = rantainya dilewati; tanpa Groq galatnya jelas, bukan menunggu enam model.
test('penyedia: OpenRouter tidak terjangkau = rantainya dilewati; tanpa Groq galatnya jelas, bukan menunggu enam model', async () => {
  script = { m1: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) }  // koneksi ditolak
  await assert.rejects(run(), /AI generation failed/)  // galat AI generation failed
  assert.deepEqual(calls.map((c) => c.model), ['m1'])  // hanya satu percobaan
})

// Kasus: kegagalan biasa (500) tetap mencoba model berikutnya seperti sebelumnya.
test('penyedia: kegagalan biasa (500) tetap mencoba model berikutnya seperti sebelumnya', async () => {
  script = { m1: { status: 500 }, m2: { status: 200, content: GOOD } }  // m1 500, m2 baik
  const out = await run()  // jalankan
  assert.deepEqual(calls.map((c) => c.model), ['m1', 'm2'])  // m1 lalu m2
  assert.equal(out.model, 'openrouter:m2')  // m2 menjawab
})

// ───────────────────────────────────────────────────────────── penerusan deadlineAt di seluruh entry point

const cvProfile = {  // profil CV uji
  firstName: 'Siti',
  lastName: 'Yoga',
  currentTitle: 'Frontend Engineer',
  yearsOfExperience: '11',
  skills: ['React', 'TypeScript', 'Tailwind'],
  summary: '11 tahun sebagai Frontend Engineer di Bogor',
  workExperiences: [{ role_title: 'Frontend Engineer', company_name: 'Perusahaan Teknologi A', start_date: '2016-03-01' }],
  education: [{ degree: 'Ilmu Komputer', field_of_study: 'Ilmu Komputer', institution: 'Universitas Padjadjaran', start_year: 2012, end_year: 2016 }],
}
const coverLetterInput = {  // input surat lamaran uji
  jobTitle: 'Akuntan',
  company: 'Deloitte Indonesia',
  jobDescription: 'Menyusun laporan keuangan dan audit internal untuk klien.',
  userProfile: { firstName: 'Eko', lastName: 'Dimas', yearsOfExperience: '11', skills: ['Akuntansi'], summary: 'Akuntan di Bandung' },
}

// Kasus: semua entry point (surat, regenerasi, jawaban, CV, evaluasi, skill, kecocokan) meneruskan deadlineAt; sisa waktu habis = AiBudgetExhausted tanpa panggilan model.
test('entry point meneruskan deadlineAt: sisa waktu habis = AiBudgetExhausted tanpa panggilan model', async () => {
  const expired = () => Date.now() + 500  // deadline yang hampir habis
  await assert.rejects(aiPipelineService.generateCoverLetter({ ...coverLetterInput, deadlineAt: expired() }), AiBudgetExhaustedError)  // surat lamaran
  await assert.rejects(  // regenerasi surat
    aiPipelineService.regenerateCoverLetter({
      original: ID_LETTER,
      instructions: 'ringkas',
      jobTitle: 'Akuntan',
      company: 'Deloitte Indonesia',
      jobDescription: 'Audit',
      deadlineAt: expired(),
    }),
    AiBudgetExhaustedError
  )
  await assert.rejects(
    aiPipelineService.generateAnswer({ question: 'Mengapa tertarik?', questionType: 'textarea', jobDescription: 'Audit', userProfile: {}, deadlineAt: expired() }),  // jawaban pertanyaan
    AiBudgetExhaustedError
  )
  await assert.rejects(  // CV
    aiPipelineService.generateCV({ userProfile: cvProfile, jobTitle: 'Backend Engineer', company: 'GoTo Group', jobDescription: 'Microservices', deadlineAt: expired() }),
    AiBudgetExhaustedError
  )
  await assert.rejects(  // evaluasi CV
    aiPipelineService.evaluateCV({ cvText: VALID_CV, jobTitle: 'Backend Engineer', company: 'GoTo Group', jobDescription: 'Microservices', deadlineAt: expired() }),
    AiBudgetExhaustedError
  )
  await assert.rejects(aiPipelineService.extractSkills('Microservices Go', undefined, expired()), AiBudgetExhaustedError)  // ekstraksi skill
  await assert.rejects(aiPipelineService.analyzeJobMatch('Microservices Go', ['Go'], undefined, expired()), AiBudgetExhaustedError)  // analisis kecocokan
  assert.equal(calls.length, 0)  // tidak ada panggilan model
})

// Kasus: setiap entry point membatasi timeout panggilan dan memasang AbortSignal sesuai deadlineAt.
test('entry point membatasi timeout panggilan + memasang AbortSignal sesuai deadlineAt', async () => {
  const checkCall = async (fn: (deadlineAt: number) => Promise<unknown>) => {  // pembantu: jalankan satu entry point dan cek panggilannya
    calls = []  // reset rekaman
    await fn(Date.now() + 9_500)  // deadline 9,5 detik
    assert.equal(calls.length, 1)  // tepat satu panggilan
    assert.ok(calls[0].timeout! <= 9_500 && calls[0].timeout! >= 2_000, `timeout=${calls[0].timeout}`)  // timeout sesuai sisa waktu
    assert.ok(calls[0].signal instanceof AbortSignal)  // ada sinyal batal
  }

  script = { m1: { status: 200, content: ID_LETTER } }  // balasan surat
  await checkCall((deadlineAt) => aiPipelineService.generateCoverLetter({ ...coverLetterInput, deadlineAt }))  // surat lamaran
  await checkCall((deadlineAt) =>  // regenerasi
    aiPipelineService.regenerateCoverLetter({
      original: ID_LETTER,
      instructions: 'singkat',
      jobTitle: 'Akuntan',
      company: 'Deloitte Indonesia',
      jobDescription: 'Audit',
      deadlineAt,
    })
  )

  script = { m1: { status: 200, content: 'Tertarik pada peran audit dan pelaporan keuangan.' } }  // balasan jawaban
  await checkCall((deadlineAt) =>  // jawaban
    aiPipelineService.generateAnswer({ question: 'Why role?', questionType: 'textarea', jobDescription: 'Audit', userProfile: {}, deadlineAt })
  )

  script = { m1: { status: 200, content: VALID_CV } }  // balasan CV
  await checkCall((deadlineAt) =>  // CV
    aiPipelineService.generateCV({ userProfile: cvProfile, jobTitle: 'Backend Engineer', company: 'GoTo Group', jobDescription: 'Microservices', deadlineAt })
  )

  script = { m1: { status: 200, content: EVAL_OK } }  // balasan evaluasi
  await checkCall((deadlineAt) =>  // evaluasi
    aiPipelineService.evaluateCV({ cvText: VALID_CV, jobTitle: 'Backend Engineer', company: 'GoTo Group', jobDescription: 'Microservices', deadlineAt })
  )

  script = { m1: { status: 200, content: 'TypeScript, Node.js' } }  // balasan skill
  await checkCall((deadlineAt) => aiPipelineService.extractSkills('TypeScript Node', undefined, deadlineAt))  // ekstraksi skill

  script = { m1: { status: 200, content: 'MATCH_SCORE: 80\nSKILL_GAPS: Go\nMISSING_SKILLS: Go\nRECOMMENDATION: Ok' } }  // balasan kecocokan
  await checkCall((deadlineAt) => aiPipelineService.analyzeJobMatch('TypeScript Node', ['TypeScript'], undefined, deadlineAt))  // analisis kecocokan
})

// Kasus: tanpa deadlineAt tetap memakai anggaran bawaan rantai (90 detik) dan timeout Groq.
test('entry point tanpa deadlineAt tetap memakai anggaran bawaan rantai dan timeout Groq', async () => {
  await withEnv({ GROQ_API_KEY: 'groq-test-key' }, async () => {  // aktifkan Groq
    costMs = 45_000  // tiap panggilan lambat 45 detik
    for (const m of ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'g1', 'g2']) script[m] = new Error('slow')  // semua model galat
    await assert.rejects(aiPipelineService.generateCoverLetter(coverLetterInput), AiBudgetExhaustedError)  // anggaran habis
    // Anggaran bawaan 90 detik habis sesudah 2 percobaan x 45 detik (tidak menunggu seluruh 8 model).
    assert.deepEqual(calls.map((c) => c.model), ['m1', 'm2'])  // hanya dua percobaan (2 x 45 detik)
    assert.ok(calls.every((c) => c.signal instanceof AbortSignal))  // semua membawa sinyal
  })
})
