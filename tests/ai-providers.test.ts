// FILE TES: tests/ai-providers.test.ts. Menguji rantai penyedia AI berbayar: services/ai-providers.ts (resolvePremiumModel, premiumChain, premiumChainParts, parseModelList, claudeOnlyMode), services/numes-keys.ts (kolam kunci bergilir),
// dan pemakaiannya lewat aiPipelineService.generateCoverLetter/completeJson. Jenis: tes integrasi tanpa jaringan; axios.post diganti naskah per model dan per kunci; jam tiruan lewat Date.now; nilai kunci palsu.
// Cara menjalankan: `npx tsx --test tests/ai-providers.test.ts`. Konsep: fallback chain = urutan penyedia (Numes, Gemini, OpenRouter, Groq, Anthropic terakhir); 429 mendinginkan kunci, timeout mendinginkan model.
// Padanan Laravel: Http::fake([...]) per model dengan Carbon::setTestNow; kolam kunci = round-robin API key.
import { test, beforeEach, afterEach } from 'node:test'  // test, beforeEach, afterEach bawaan node:test
import assert from 'node:assert/strict'  // assert strict
import fs from 'node:fs'  // fs: baca fixture
import path from 'node:path'  // path
import { fileURLToPath } from 'node:url'  // fileURLToPath: path file ini
import axios from 'axios'  // axios: HTTP client; post/get diganti naskah

/**
 * Rantai Numes/Gemini di depan OpenRouter dan Groq, dan Anthropic paling akhir, tanpa jaringan: axios.post diganti
 * naskah per model (dan per kunci Numes). Nilai kunci di sini palsu.
 */
process.env.OPENROUTER_API_KEY = 'or-test-not-real'  // kunci OpenRouter palsu
process.env.OPENROUTER_MODEL = 'm1'  // model pertama OpenRouter
process.env.OPENROUTER_FALLBACK_MODELS = 'm1,m2'  // dua model OpenRouter
process.env.GROQ_FALLBACK_MODELS = 'g1'  // satu model Groq
process.env.GEMINI_API_KEY = 'gem-test-not-real'  // kunci Gemini palsu
process.env.ANTHROPIC_API_KEY = 'ant-test-not-real'  // kunci Anthropic palsu
// Tes pipeline di berkas ini memeriksa rantai campuran; mode Claude saja punya tes sendiri di bawah.
process.env.AI_PROVIDER_MODE = 'mixed'  // mode rantai campuran (bawaan produksi: hanya Claude)
delete process.env.GROQ_API_KEY  // matikan Groq (dihidupkan per tes)
delete process.env.FREE_MODELS  // matikan override model gratis
delete process.env.PRO_MODELS  // matikan override model pro
for (const k of ['NUMES_API_KEY', 'NUMES_API_KEY_2', 'NUMES_API_KEY_3', 'NUMES_API_KEY_4', 'NUMES_API_KEY_5', 'NUMES_API_KEYS']) delete process.env[k]  // matikan semua kunci Numes

const { DEFAULT_FREE_MODELS, DEFAULT_PRO_MODELS, parseModelList, premiumChain, premiumChainParts, resolvePremiumModel } = await import('../services/ai-providers.ts')  // impor dinamis SETELAH env diatur: fungsi rantai dan model bawaan
// Rantai campuran (Numes/Gemini dulu, Anthropic terakhir); mode Claude saja menjadi bawaan sejak 30 Nov 2026.
const MIXED = { AI_PROVIDER_MODE: 'mixed' }  // env tiruan untuk memaksa mode campuran pada fungsi murni
const { aiPipelineService } = await import('../services/ai-pipeline.service.ts')  // pipeline asli
const { tracingService } = await import('../services/tracing.service.ts')  // tracing tiruan
const { resetNumesPools, NUMES_COOLDOWN_RATE_MS, NUMES_MODEL_COOLDOWN_MS } = await import('../services/numes-keys.ts')  // pembantu kolam kunci dan konstanta masa dingin
;(tracingService as any).traceAIGeneration = async () => ({ traceId: 't', generationId: 'g' })  // tracing diganti tiruan

const LETTER = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'uat', 'letter-indonesian-greeting-user018.txt'), 'utf8')  // fixture surat Indonesia sah sebagai jawaban model

const NK1 = 'nk-one-not-real'  // kunci Numes palsu 1
const NK2 = 'nk-two-not-real'  // kunci Numes palsu 2
const NK3 = 'nk-three-not-real'  // kunci Numes palsu 3
const GLM = 'z-ai/glm-5.3-flash:free'  // model Numes pertama (GLM)
const DSK = 'deepseek/deepseek-v4.1-flash:free'  // model Numes kedua (DeepSeek)

type Reply = string | number | Error | { status: number; headers?: Record<string, string>; data?: any }  // balasan naskah: teks, status, galat, atau objek lengkap
type Script = Reply | ((authorization: string) => Reply)  // naskah bisa fungsi dari header Authorization
type Call = { url: string; model: string; headers: any; timeout: any; temperature?: number; max_tokens?: number; auth: string }  // rekaman satu panggilan
let calls: Call[]  // rekaman panggilan tes ini
let script: Record<string, Script>  // naskah balasan per nama model

;(axios as any).get = async () => ({ status: 500, data: {} })  // daftar model tidak tersedia
;(axios as any).post = async (url: string, body: any, cfg: any) => {  // POST palsu
  const auth = String(cfg?.headers?.Authorization ?? '')  // kunci yang dipakai di panggilan ini
  calls.push({ url, model: body.model, headers: cfg?.headers, timeout: cfg?.timeout, temperature: body.temperature, max_tokens: body.max_tokens, auth })  // catat panggilan
  let reply: Reply | undefined = typeof script[body.model] === 'function' ? (script[body.model] as (a: string) => Reply)(auth) : (script[body.model] as Reply | undefined)  // ambil balasan naskah (fungsi atau nilai)
  // Batas waktu axios (ECONNABORTED): server menggantung sampai batas waktunya habis, jadi waktu tiruan maju sebanyak itu.
  if (reply instanceof Error && (reply as any).code === 'ECONNABORTED') skew += Number((reply as any).elapsedMs ?? cfg?.timeout ?? 0)  // timeout axios: jam tiruan maju sebanyak waktu yang digantung
  if (reply instanceof Error) throw reply  // galat dilempar
  if (typeof reply === 'number') return { status: reply, data: { error: 'x' }, headers: {} }  // balasan berupa status saja
  if (reply !== undefined && typeof reply === 'object') return { status: reply.status, data: reply.data ?? { error: 'x' }, headers: reply.headers ?? {} }  // balasan objek status
  return { status: 200, data: { choices: [{ message: { content: reply ?? '' } }] }, headers: {} }  // balasan teks: bentuk gaya OpenAI
}

const realNow = Date.now.bind(Date)  // simpan Date.now asli
let skew = 0  // ms yang dimajukan
Date.now = () => realNow() + skew  // jam tiruan

const captured: string[] = []  // log yang ditangkap
const realWarn = console.warn  // simpan console.warn asli
const realLog = console.log  // simpan console.log asli
const realError = console.error  // simpan console.error asli
const capture = (...a: unknown[]) => void captured.push(a.map(String).join(' '))  // penangkap log

beforeEach(() => {  // sebelum tiap tes
  calls = []  // reset rekaman
  script = {}  // reset naskah
  skew = 0  // reset jam
  captured.length = 0  // kosongkan log
  console.warn = capture  // tangkap warn
  console.log = capture  // tangkap log
  console.error = capture  // tangkap error
  delete process.env.FREE_MODELS  // matikan override model gratis
  delete process.env.PRO_MODELS  // matikan override model pro
  delete process.env.GROQ_API_KEY  // matikan Groq
  for (const k of ['NUMES_API_KEY', 'NUMES_API_KEY_2', 'NUMES_API_KEY_3', 'NUMES_API_KEY_4', 'NUMES_API_KEY_5', 'NUMES_API_KEYS']) delete process.env[k]  // matikan kunci Numes
  resetNumesPools()  // reset kolam kunci Numes
  ;(aiPipelineService as any).tierClient = undefined  // reset klien tier
})

afterEach(() => {  // pulihkan console
  console.warn = realWarn
  console.log = realLog
  console.error = realError
})

// Pembantu: pasang kunci Numes pada variabel env bernomor.
const setNumesKeys = (...keys: string[]) => {
  const names = ['NUMES_API_KEY', 'NUMES_API_KEY_2', 'NUMES_API_KEY_3']
  keys.forEach((k, i) => (process.env[names[i]] = k))
}
// Pembantu: klien tier palsu yang menjawab paket pro.
const setPro = () => {
  ;(aiPipelineService as any).tierClient = {
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { ai_model_tier: 'pro' } }) }) }) }),
  }
}

// Parameter surat lamaran uji (userId opsional untuk menentukan paket).
const params = (userId?: string) => ({
  jobTitle: 'Frontend Developer',
  company: 'PT Contoh',
  jobDescription: 'Bangun antarmuka dengan React dan TypeScript. Kami butuh orang yang teliti dan mau belajar.',
  userProfile: { firstName: 'Budi', lastName: 'Uji', yearsOfExperience: '2', skills: ['React', 'TypeScript'], summary: 'Frontend developer.' },
  language: 'id',
  userId,
})

// ───────────────────────────────────────────────────────────── resolusi dan urutan bawaan

// Kasus: resolvePremiumModel mengarahkan numes, gemini, anthropic ke endpoint kompatibel OpenAI; tanpa kunci atau entri OpenRouter: null.
test('resolvePremiumModel: numes, gemini, dan anthropic ke endpoint kompatibel OpenAI; tanpa kunci atau entri OpenRouter: null', () => {
  const keys = { gemini: 'g', anthropic: 'a', numes: [NK1] }  // kunci uji
  const n = resolvePremiumModel(`numes:${GLM}`, keys)!  // entri Numes
  assert.equal(n.provider, 'numes')  // penyedia numes
  assert.equal(n.url, 'https://api.numes.ai/api/v1/chat/completions')  // endpoint Numes
  assert.equal(n.model, GLM, 'nama model Numes memuat / dan :')  // nama model memuat garis miring dan titik dua
  assert.equal(n.headers.Authorization, undefined, 'kunci Numes dipasang per percobaan oleh kolam kunci')  // kunci Numes dipasang per percobaan oleh kolam
  assert.ok(n.pool && n.pool.size === 1)  // kolam berukuran 1
  const g = resolvePremiumModel('gemini:gemini-3.5-flash-lite', keys)!  // entri Gemini
  assert.equal(g.url, 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions')  // endpoint Gemini
  assert.equal(g.model, 'gemini-3.5-flash-lite')  // nama model
  assert.equal(g.headers.Authorization, 'Bearer g')  // header Authorization Gemini
  const a = resolvePremiumModel('anthropic:claude-haiku-5-5', keys)!  // entri Anthropic
  assert.equal(a.url, 'https://api.anthropic.com/v1/chat/completions')  // endpoint Anthropic
  assert.equal(a.model, 'claude-haiku-5-5')  // nama model
  assert.equal(resolvePremiumModel('gemini:x', { anthropic: 'a' }), null)  // tanpa kunci Gemini: null
  assert.equal(resolvePremiumModel(`numes:${GLM}`, { gemini: 'g' }), null, 'tanpa kunci Numes: dilewati')  // tanpa kunci Numes: dilewati
  assert.equal(resolvePremiumModel(`numes:${GLM}`, { numes: [] }), null)  // kolam kosong: null
  assert.equal(resolvePremiumModel('openrouter/free', keys), null)  // entri OpenRouter bukan premium: null
  assert.equal(resolvePremiumModel('google/gemma-4-31b-it:free', keys), null)  // model gratis OpenRouter: null
})

// Kasus: urutan bawaan: Numes dulu, lalu Gemini, Anthropic hanya di ujung; kedua paket konsisten.
test('bawaan: Numes dulu, lalu Gemini, Anthropic hanya di ujung; kedua paket sama urutannya', () => {
  assert.equal(
    DEFAULT_FREE_MODELS,
    `numes:${GLM},numes:${DSK},gemini:gemini-3.5-flash-lite,anthropic:claude-haiku-5-5`
  )
  assert.equal(
    DEFAULT_PRO_MODELS,
    `numes:${GLM},numes:${DSK},gemini:gemini-4-hydrogen,gemini:gemini-4-argon,anthropic:claude-sonnet-5-5,anthropic:claude-haiku-5-5`
  )
  for (const list of [DEFAULT_FREE_MODELS, DEFAULT_PRO_MODELS].map((l) => parseModelList(undefined, l))) {  // untuk paket free dan pro
    const providers = list.map((e) => e.split(':')[0])  // nama penyedia tiap entri
    assert.equal(providers[0], 'numes')  // Numes di depan
    const firstClaude = providers.indexOf('anthropic')  // posisi Anthropic pertama
    assert.ok(providers.slice(firstClaude).every((p) => p === 'anthropic'), 'Anthropic hanya di ujung rantai')  // setelah itu semuanya Anthropic
    assert.ok(!DEFAULT_PRO_MODELS.includes('deepseek/deepseek-v4-pro'))  // model pro lama tidak dipakai
  }
})

// Kasus: premiumChain dengan semua kunci: Numes dan Gemini dulu, Anthropic di belakang; tanpa kunci Numes dilewati.
test('premiumChain: dengan semua kunci Numes dan Gemini dulu, Anthropic di belakang; tanpa kunci Numes dilewati', () => {
  const keys = { gemini: 'g', anthropic: 'a', numes: [NK1, NK2] }  // semua kunci
  assert.deepEqual(premiumChain('free', keys, MIXED).map((r) => r.entry), [`numes:${GLM}`, `numes:${DSK}`, 'gemini:gemini-3.5-flash-lite', 'anthropic:claude-haiku-5-5'])  // rantai free
  assert.deepEqual(premiumChain('pro', keys, MIXED).map((r) => r.entry), [  // rantai pro
    `numes:${GLM}`, `numes:${DSK}`, 'gemini:gemini-4-hydrogen', 'gemini:gemini-4-argon', 'anthropic:claude-sonnet-5-5', 'anthropic:claude-haiku-5-5',
  ])
  // tanpa kunci Numes: persis rantai lama tanpa Numes
  assert.deepEqual(premiumChain('free', { gemini: 'g', anthropic: 'a' }, MIXED).map((r) => r.entry), ['gemini:gemini-3.5-flash-lite', 'anthropic:claude-haiku-5-5'])  // tanpa kunci Numes
  assert.deepEqual(premiumChain('pro', { anthropic: 'a' }, MIXED).map((r) => r.entry), ['anthropic:claude-sonnet-5-5', 'anthropic:claude-haiku-5-5'])  // pro hanya Anthropic
  assert.deepEqual(premiumChain('free', {}, MIXED), [])  // tanpa kunci: kosong
  // dua kolam Numes dari kunci yang sama adalah kolam yang sama (putaran bertahan)
  const [a, b] = premiumChain('free', keys, MIXED)  // dua entri Numes memakai kolam yang sama
  assert.equal(a.pool, b.pool)  // kolam sama (putaran bertahan)
})

// Kasus: FREE_MODELS dan PRO_MODELS menimpa bawaan, dan Anthropic tetap dipindah ke belakang.
test('FREE_MODELS / PRO_MODELS menimpa bawaan, dan Anthropic tetap dipindah ke belakang', () => {
  const keys = { gemini: 'g', anthropic: 'a', numes: [NK1] }  // kunci
  assert.deepEqual(premiumChain('pro', keys, { ...MIXED, PRO_MODELS: 'anthropic:claude-haiku-5-5' }).map((r) => r.entry), ['anthropic:claude-haiku-5-5'])  // pro dengan daftar sendiri
  const parts = premiumChainParts('free', keys, { ...MIXED, FREE_MODELS: 'anthropic:ca,gemini:g1,numes:a/b,anthropic:cb,numes:c/d:free' })  // daftar acak urutannya
  assert.deepEqual(parts.first.map((r) => r.entry), ['gemini:g1', 'numes:a/b', 'numes:c/d:free'])  // yang bukan Anthropic di depan
  assert.deepEqual(parts.last.map((r) => r.entry), ['anthropic:ca', 'anthropic:cb'])  // Anthropic dipindah ke belakang
  assert.deepEqual(premiumChain('free', keys, { ...MIXED, FREE_MODELS: 'anthropic:ca,gemini:g1' }).map((r) => r.entry), ['gemini:g1', 'anthropic:ca'])  // rantai gabungan
  assert.deepEqual(parseModelList(' ', 'a,b'), ['a', 'b'])  // daftar spasi memakai bawaan
})

// ───────────────────────────────────────────────────────────── rantai sungguhan lewat aiPipelineService

// Kasus pipeline: paket Free tanpa kunci Numes (perilaku lama): Gemini menjawab, OpenRouter tidak dipanggil.
test('paket Free tanpa kunci Numes (perilaku lama): Gemini menjawab, OpenRouter tidak dipanggil', async () => {
  script['gemini-3.5-flash-lite'] = LETTER  // Gemini menjawab surat
  const doc = await aiPipelineService.generateCoverLetter(params())  // buat surat
  assert.equal(doc.model, 'gemini:gemini-3.5-flash-lite')  // model Gemini
  assert.deepEqual(calls.map((c) => c.model), ['gemini-3.5-flash-lite'])  // hanya Gemini dipanggil
  assert.match(calls[0].url, /generativelanguage\.googleapis\.com/)  // endpoint Gemini
  assert.equal(calls[0].timeout, 25_000, 'batas waktu per panggilan')  // batas waktu 25 detik
})

// Kasus: dengan kunci Numes: Numes GLM menjawab lebih dulu; Gemini dan Anthropic tidak disentuh.
test('paket Free dengan kunci Numes: Numes GLM menjawab lebih dulu, Gemini dan Anthropic tidak disentuh', async () => {
  setNumesKeys(NK1, NK2, NK3)  // tiga kunci
  script[GLM] = LETTER  // GLM menjawab
  const doc = await aiPipelineService.generateCoverLetter(params())  // buat surat
  assert.equal(doc.model, `numes:${GLM}`)  // model Numes
  assert.deepEqual(calls.map((c) => c.model), [GLM])  // hanya GLM
  assert.equal(calls[0].url, 'https://api.numes.ai/api/v1/chat/completions')  // endpoint Numes
  assert.equal(calls[0].auth, `Bearer ${NK1}`)  // kunci 1 dipakai
  assert.equal(calls[0].headers['Content-Type'], 'application/json')  // header JSON
  assert.equal(typeof calls[0].temperature, 'number', 'Numes menerima temperature')  // temperature dikirim
  assert.equal(calls[0].max_tokens, 1500)  // batas token keluaran
  assert.equal(calls[0].timeout, 12_000, 'Numes: batas waktu 12 detik per percobaan, bukan 25 detik Gemini')  // batas waktu Numes 12 detik
})

// Kasus: kunci Numes berputar tiap panggilan (round-robin): 1, 2, 3, lalu 1 lagi.
test('kunci Numes berputar tiap panggilan (round-robin): kunci 1, 2, 3, lalu 1 lagi', async () => {
  setNumesKeys(NK1, NK2, NK3)  // tiga kunci
  script[GLM] = LETTER  // GLM menjawab
  for (let i = 0; i < 4; i++) await aiPipelineService.generateCoverLetter(params())  // empat panggilan
  assert.deepEqual(calls.map((c) => c.auth), [NK1, NK2, NK3, NK1].map((k) => `Bearer ${k}`))  // urutan kunci
})

for (const [name, reply] of [
  ['429', 429],
  ['402', { status: 402, data: { error: { code: 402, message: 'insufficient credits', metadata: { error_type: 'insufficient_credits' } } } }],
  ['401', { status: 401, data: { error: { code: 401, message: 'invalid credentials', metadata: { error_type: 'invalid_credentials' } } } }],
  ['403', { status: 403, data: { error: { code: 403, message: 'x', metadata: { error_type: 'verified_email_required' } } } }],
] as Array<[string, Reply]>) {
  test(`Numes: ${name} pada kunci 1 = model yang sama dicoba lagi dengan kunci 2, Gemini tidak disentuh`, async () => {  // nama kasus per status galat
    setNumesKeys(NK1, NK2, NK3)  // tiga kunci
    script[GLM] = (auth) => (auth === `Bearer ${NK1}` ? reply : LETTER)  // kunci 1 gagal, kunci lain sukses
    const doc = await aiPipelineService.generateCoverLetter(params())  // buat surat
    assert.equal(doc.model, `numes:${GLM}`)  // model sama tetap dipakai
    assert.deepEqual(calls.map((c) => [c.model, c.auth]), [[GLM, `Bearer ${NK1}`], [GLM, `Bearer ${NK2}`]])  // dicoba ulang dengan kunci 2
  })
}

/** Batas waktu axios. Tanpa `elapsedMs` server menggantung sampai batas waktunya habis (waktu tiruan maju sebanyak itu). */
// Pembuat galat timeout axios (ECONNABORTED), bisa dengan waktu tertentu.
const TIMEOUT = (elapsedMs?: number) => Object.assign(new Error('timeout of 12000ms exceeded'), { code: 'ECONNABORTED', elapsedMs })
const JSON_OK = JSON.stringify({ full_name: 'Tokoh Sintetis', skills: ['Python'] })  // jawaban JSON sah untuk completeJson

// Kasus: 503 (galat server) pada kunci 1 melepas model itu; kunci 2 tidak dicoba; model berikutnya dipakai.
test('Numes: 503 (galat server) pada kunci 1 melepas model itu, kunci 2 tidak dicoba, model berikutnya dipakai', async () => {
  setNumesKeys(NK1, NK2, NK3)  // tiga kunci
  script[GLM] = 503  // GLM 503
  script[DSK] = LETTER  // DeepSeek menjawab
  const doc = await aiPipelineService.generateCoverLetter(params())  // buat surat
  assert.equal(doc.model, `numes:${DSK}`)  // DeepSeek menang
  assert.deepEqual(calls.map((c) => [c.model, c.auth]), [[GLM, `Bearer ${NK1}`], [DSK, `Bearer ${NK2}`]])  // GLM kunci 1, DeepSeek kunci 2
})

// Kasus: batas waktu pada kunci 1 = kunci 2 TIDAK dicoba (modelnya yang lambat); model Numes berikutnya dipakai.
test('Numes: batas waktu pada kunci 1 = kunci 2 TIDAK dicoba (modelnya yang lambat), model Numes berikutnya dipakai', async () => {
  setNumesKeys(NK1, NK2, NK3)  // tiga kunci
  script[GLM] = TIMEOUT(1_000) // sambungan putus cepat: jatah Numes masih ada untuk model berikutnya
  script[DSK] = LETTER  // DeepSeek menjawab
  const doc = await aiPipelineService.generateCoverLetter(params())  // buat surat
  assert.equal(doc.model, `numes:${DSK}`)  // DeepSeek menang
  assert.deepEqual(calls.map((c) => [c.model, c.auth, c.timeout]), [[GLM, `Bearer ${NK1}`, 12_000], [DSK, `Bearer ${NK2}`, 12_000]])  // dua panggilan dengan batas 12 detik
  assert.match(captured.join('\n'), /key 1\/3 -> timeout, giving up on this model/)  // log: menyerah pada model ini
  assert.doesNotMatch(captured.join('\n'), /trying next key/)  // tidak mencoba kunci berikut
})

// Kasus: model yang timeout didinginkan 5 menit; permintaan berikutnya melewatinya, lalu dicoba lagi sesudah masa dingin.
test('Numes: model yang kena batas waktu didinginkan 5 menit; permintaan berikutnya melewatinya tanpa menunggu, lalu dicoba lagi', async () => {
  setNumesKeys(NK1, NK2)  // dua kunci
  script[GLM] = TIMEOUT(1_000)  // GLM timeout
  script[DSK] = LETTER  // DeepSeek menjawab
  await aiPipelineService.generateCoverLetter(params())  // permintaan pertama
  assert.deepEqual(calls.map((c) => c.model), [GLM, DSK])  // GLM lalu DeepSeek
  calls.length = 0  // reset rekaman
  skew += 60_000  // maju 60 detik
  await aiPipelineService.generateCoverLetter(params())  // permintaan kedua
  assert.deepEqual(calls.map((c) => c.model), [DSK], 'GLM dilewati tanpa panggilan')  // GLM dilewati tanpa panggilan
  assert.match(captured.join('\n'), /numes:z-ai\/glm-5\.3-flash:free: model was too slow, cooling down/)  // log: model terlalu lambat
  calls.length = 0  // reset rekaman
  skew += NUMES_MODEL_COOLDOWN_MS  // maju sebesar masa dingin
  await aiPipelineService.generateCoverLetter(params())  // permintaan ketiga
  assert.equal(calls[0].model, GLM, 'sesudah 5 menit GLM dicoba lagi')  // GLM dicoba lagi
})

// Kasus: Numes lambat di semua entri: jatah Numes 15 detik habis, Gemini tetap dipanggil dengan batas waktu penuh.
test('Numes lambat di SEMUA entri: jatah Numes (15 detik) habis, Gemini tetap dipanggil dengan batas waktu penuh', async () => {
  setNumesKeys(NK1, NK2, NK3)  // tiga kunci
  script[GLM] = TIMEOUT()  // GLM timeout
  script[DSK] = TIMEOUT()  // DeepSeek timeout
  script['gemini-3.5-flash-lite'] = LETTER  // Gemini menjawab
  const doc = await aiPipelineService.generateCoverLetter(params())  // buat surat
  assert.equal(doc.model, 'gemini:gemini-3.5-flash-lite')  // Gemini menang
  // GLM: 12 detik lalu dilepas; sisa jatah 3 detik < 4 detik, jadi DeepSeek dilewati tanpa panggilan; Gemini menjawab
  assert.deepEqual(calls.map((c) => c.model), [GLM, 'gemini-3.5-flash-lite'])  // GLM lalu Gemini (DeepSeek dilewati karena jatah habis)
  assert.equal(calls[1].timeout, 25_000)  // batas waktu Gemini penuh
  assert.equal(skew, 12_000, 'Numes hanya memakai 12 detik')  // Numes hanya memakai 12 detik
})

// Kasus: dengan deadline 34 detik, Numes paling banyak 40 persen, Gemini mendapat sisa waktunya.
test('Numes lambat di semua entri dengan deadline 34 detik: Numes paling banyak 40% (13,6 detik), Gemini mendapat sisa waktunya', async () => {
  setNumesKeys(NK1, NK2)  // dua kunci
  script[GLM] = TIMEOUT()  // GLM timeout
  script[DSK] = TIMEOUT()  // DeepSeek timeout
  script['gemini-3.5-flash-lite'] = JSON_OK  // Gemini JSON
  const out = await aiPipelineService.completeJson({ system: 's', user: 'u', deadlineAt: Date.now() + 34_000 })  // completeJson dengan deadline
  assert.equal(out.model, 'gemini:gemini-3.5-flash-lite')  // Gemini menang
  assert.deepEqual(calls.map((c) => c.model), [GLM, 'gemini-3.5-flash-lite'])  // GLM lalu Gemini
  assert.equal(calls[0].timeout, 12_000)  // batas Numes 12 detik
  assert.ok(calls[1].timeout! >= 20_000 && calls[1].timeout! <= 22_000, `Gemini timeout=${calls[1].timeout}`)  // Gemini mendapat sisa waktu
})

// Kasus: deadline pendek memangkas batas waktu Numes ke 40 persen; jatah di bawah 4 detik = Numes dilewati, Gemini langsung.
test('Numes: deadline pendek memangkas batas waktu percobaan Numes ke jatahnya (40%); jatah di bawah 4 detik = Numes dilewati, Gemini langsung', async () => {
  setNumesKeys(NK1)  // satu kunci
  script[GLM] = JSON_OK  // GLM JSON
  await aiPipelineService.completeJson({ system: 's', user: 'u', deadlineAt: Date.now() + 12_000 })  // deadline 12 detik
  assert.equal(calls[0].model, GLM)  // GLM dipanggil
  // 40% dari sisa waktu saat panggilan: beberapa milidetik bisa lewat sebelum dihitung saat mesin sibuk.
  assert.ok(calls[0].timeout <= 4_800 && calls[0].timeout >= 4_600, `40% dari 12 detik (dapat ${calls[0].timeout})`)  // batas sekitar 4,8 detik
  calls.length = 0  // reset rekaman
  script['gemini-3.5-flash-lite'] = JSON_OK  // Gemini JSON
  const out = await aiPipelineService.completeJson({ system: 's', user: 'u', deadlineAt: Date.now() + 8_000 })  // deadline 8 detik
  assert.equal(out.model, 'gemini:gemini-3.5-flash-lite')  // Gemini menang
  assert.deepEqual(calls.map((c) => c.model), ['gemini-3.5-flash-lite'], 'jatah Numes 3,2 detik terlalu pendek: tidak dipanggil')  // Numes tidak dipanggil
})

// Kasus: kunci yang kena 429 didinginkan; panggilan berikutnya melewatinya sampai 60 detik berlalu.
test('Numes: kunci yang kena 429 didinginkan; panggilan berikutnya melewatinya sampai 60 detik berlalu', async () => {
  setNumesKeys(NK1, NK2, NK3)  // tiga kunci
  script[GLM] = (auth) => (auth === `Bearer ${NK3}` ? LETTER : 429)  // hanya kunci 3 yang sukses
  await aiPipelineService.generateCoverLetter(params()) // K1 429, K2 429, K3 ok
  assert.deepEqual(calls.map((c) => c.auth), [NK1, NK2, NK3].map((k) => `Bearer ${k}`))  // urutan kunci
  calls.length = 0  // reset rekaman
  await aiPipelineService.generateCoverLetter(params())  // panggilan 2
  assert.deepEqual(calls.map((c) => c.auth), [`Bearer ${NK3}`], 'K1 dan K2 dilewati, tidak dicoba lagi')  // hanya K3
  calls.length = 0  // reset rekaman
  skew += NUMES_COOLDOWN_RATE_MS + 1  // maju melewati masa dingin
  await aiPipelineService.generateCoverLetter(params())  // panggilan 3
  assert.equal(calls[0].auth, `Bearer ${NK1}`, 'sesudah masa dingin K1 dipakai lagi')  // K1 dipakai lagi
})

// Kasus: semua kunci gagal pada GLM; DeepSeek dilewati karena semua kunci dingin; lanjut ke Gemini.
test('Numes: semua kunci gagal pada GLM = DeepSeek dicoba (dengan kunci bergilir), lalu Gemini', async () => {
  setNumesKeys(NK1, NK2)  // dua kunci
  script[GLM] = 429  // GLM 429
  script[DSK] = 503  // DeepSeek 503
  script['gemini-3.5-flash-lite'] = LETTER  // Gemini menjawab
  const doc = await aiPipelineService.generateCoverLetter(params())  // buat surat
  assert.equal(doc.model, 'gemini:gemini-3.5-flash-lite')  // Gemini menang
  // GLM: K1 lalu K2 (keduanya 429, didinginkan). DeepSeek: semua kunci dingin, jadi Numes dilewati tanpa panggilan.
  assert.deepEqual(calls.map((c) => c.model), [GLM, GLM, 'gemini-3.5-flash-lite'])  // GLM dua kali lalu Gemini
})

// Kasus: 5xx tidak mendinginkan kunci maupun model; model berikutnya mulai dari kunci yang bergilir (kunci 2).
test('Numes: 5xx tidak mendinginkan kunci maupun model; model berikutnya mulai dari kunci yang bergilir (kunci 2)', async () => {
  setNumesKeys(NK1, NK2)  // dua kunci
  script[GLM] = 503  // GLM 503
  script[DSK] = (auth) => (auth === `Bearer ${NK2}` ? LETTER : 503)  // DeepSeek: kunci 2 sukses
  const doc = await aiPipelineService.generateCoverLetter(params())  // buat surat
  assert.equal(doc.model, `numes:${DSK}`)  // DeepSeek menang
  assert.deepEqual(calls.map((c) => [c.model, c.auth]), [[GLM, `Bearer ${NK1}`], [DSK, `Bearer ${NK2}`]])  // urutan model dan kunci
  calls.length = 0  // reset rekaman
  script[GLM] = LETTER  // GLM sehat
  await aiPipelineService.generateCoverLetter(params())  // panggilan berikut
  assert.equal(calls[0].model, GLM, 'GLM tidak didinginkan oleh 503')  // GLM tidak didinginkan oleh 503
})

// Kasus: Anthropic hanya sesudah Numes, Gemini, OpenRouter, dan Groq gagal semuanya.
test('Anthropic hanya sesudah Numes, Gemini, OpenRouter, dan Groq gagal semuanya', async () => {
  process.env.GROQ_API_KEY = 'groq-test-not-real'  // aktifkan Groq
  setNumesKeys(NK1)  // satu kunci Numes
  script[GLM] = 503  // semua penyedia lain gagal
  script[DSK] = 503
  script['gemini-3.5-flash-lite'] = 429
  script['m1'] = 503
  script['m2'] = ''
  script['g1'] = ''
  script['claude-haiku-5-5'] = LETTER  // Claude menjawab
  const doc = await aiPipelineService.generateCoverLetter(params())  // buat surat
  assert.equal(doc.model, 'anthropic:claude-haiku-5-5')  // Claude menang
  assert.deepEqual(calls.map((c) => c.model), [GLM, DSK, 'gemini-3.5-flash-lite', 'm1', 'm2', 'g1', 'claude-haiku-5-5'])  // urutan lengkap penyedia
  assert.equal(calls.at(-1)!.temperature, undefined, 'Claude menolak temperature (400), jadi tidak dikirim')  // Claude menolak temperature, jadi tidak dikirim
  assert.ok((calls.at(-1)!.max_tokens ?? 0) >= 1600, 'Claude diberi ruang untuk penalaran tersembunyi')  // ruang token untuk penalaran
})

// Kasus: Anthropic tidak dipanggil sama sekali selama penyedia lain menjawab (OpenRouter).
test('Anthropic tidak dipanggil sama sekali selama salah satu penyedia lain menjawab (OpenRouter menjawab)', async () => {
  setNumesKeys(NK1)  // satu kunci
  script[GLM] = 503  // Numes gagal
  script[DSK] = 503
  script['gemini-3.5-flash-lite'] = Object.assign(new Error('timeout of 25000ms exceeded'), { code: 'ECONNABORTED' })  // Gemini timeout
  script['m1'] = LETTER  // OpenRouter menjawab
  const doc = await aiPipelineService.generateCoverLetter(params())  // buat surat
  assert.equal(doc.model, 'openrouter:m1')  // OpenRouter menang
  assert.ok(!calls.some((c) => /anthropic/.test(c.url)), 'api.anthropic.com tidak disentuh')  // api.anthropic.com tidak disentuh
})

// Kasus: Anthropic tidak dipanggil bila Groq menjawab.
test('Anthropic tidak dipanggil bila Groq menjawab', async () => {
  process.env.GROQ_API_KEY = 'groq-test-not-real'  // aktifkan Groq
  script['gemini-3.5-flash-lite'] = 429  // Gemini 429
  script['m1'] = 503  // OpenRouter gagal
  script['m2'] = 503
  script['g1'] = LETTER  // Groq menjawab
  const doc = await aiPipelineService.generateCoverLetter(params())  // buat surat
  assert.equal(doc.model, 'groq:g1')  // Groq menang
  assert.ok(!calls.some((c) => /anthropic/.test(c.url)))  // Anthropic tidak disentuh
})

// Kasus: urutan Anthropic tetap di ujung walau FREE_MODELS menaruhnya di depan.
test('urutan Anthropic tetap di ujung walau FREE_MODELS menaruhnya di depan', async () => {
  process.env.FREE_MODELS = 'anthropic:claude-haiku-5-5,gemini:gemini-3.5-flash-lite'  // override urutan
  script['gemini-3.5-flash-lite'] = 429  // Gemini gagal
  script['m1'] = LETTER  // OpenRouter menjawab
  const doc = await aiPipelineService.generateCoverLetter(params())  // buat surat
  assert.equal(doc.model, 'openrouter:m1')  // OpenRouter menang
  assert.deepEqual(calls.map((c) => c.model), ['gemini-3.5-flash-lite', 'm1'])  // Anthropic tidak dipanggil
})

// Kasus: bila semua penyedia gagal, galat jelas dan tidak ada yang disimpan.
test('Free: Gemini dan Claude gagal (timeout, jawaban kosong) setelah rantai OpenRouter dan Groq juga gagal = galat jelas, tidak ada yang disimpan', async () => {
  script['gemini-3.5-flash-lite'] = Object.assign(new Error('timeout of 25000ms exceeded'), { code: 'ECONNABORTED' })  // Gemini timeout
  script['claude-haiku-5-5'] = ''  // Claude kosong
  script['m1'] = 503  // OpenRouter gagal
  script['m2'] = 503
  await assert.rejects(() => aiPipelineService.generateCoverLetter(params()), /AI generation failed/)  // galat AI generation failed
  assert.deepEqual(calls.map((c) => c.model), ['gemini-3.5-flash-lite', 'm1', 'm2', 'claude-haiku-5-5'])  // urutan: Gemini, OpenRouter, Claude di akhir
})

// Kasus: paket Pro: Numes, Gemini 4, OpenRouter, lalu Claude Sonnet paling akhir.
test('paket Pro (subscriptions.ai_model_tier = pro): Numes, Gemini 4, OpenRouter, lalu Claude Sonnet paling akhir', async () => {
  setPro()  // klien tier menjawab pro
  setNumesKeys(NK1)  // satu kunci
  script[GLM] = 503  // semua gagal kecuali Claude Sonnet
  script[DSK] = 429
  script['gemini-4-hydrogen'] = 503
  script['gemini-4-argon'] = 429
  script['m1'] = 503
  script['m2'] = 503
  script['claude-sonnet-5-5'] = LETTER  // Sonnet menjawab
  const doc = await aiPipelineService.generateCoverLetter(params('u-pro'))  // buat surat untuk pengguna pro
  assert.equal(doc.model, 'anthropic:claude-sonnet-5-5')  // Sonnet menang
  assert.deepEqual(calls.map((c) => c.model), [GLM, DSK, 'gemini-4-hydrogen', 'gemini-4-argon', 'm1', 'm2', 'claude-sonnet-5-5'])  // urutan lengkap paket Pro
  assert.ok(calls.every((c) => !/deepseek-v4-pro/i.test(c.model)))  // model deepseek pro tidak dipakai
})

// Kasus: tanpa kunci Numes tidak ada panggilan ke api.numes.ai dan tidak ada galat.
test('tanpa kunci Numes tidak ada panggilan ke api.numes.ai dan tidak ada galat', async () => {
  script['gemini-3.5-flash-lite'] = LETTER  // Gemini menjawab
  await aiPipelineService.generateCoverLetter(params())  // buat surat
  assert.ok(!calls.some((c) => /numes\.ai/.test(c.url)))  // Numes tidak disentuh
})

// Kasus: log tidak pernah memuat nilai kunci, hanya nomor kunci.
test('log tidak pernah memuat nilai kunci Numes, hanya nomor kunci', async () => {
  setNumesKeys(NK1, NK2, NK3)  // tiga kunci
  script[GLM] = 429  // GLM 429
  script[DSK] = 503  // DeepSeek 503
  script['gemini-3.5-flash-lite'] = LETTER  // Gemini menjawab
  await aiPipelineService.generateCoverLetter(params())  // buat surat
  const all = captured.join('\n')  // gabungan log
  for (const key of [NK1, NK2, NK3, 'gem-test-not-real', 'or-test-not-real']) assert.ok(!all.includes(key), `log memuat nilai kunci: ${key}`)  // tidak ada kunci yang bocor
  assert.match(all, /key 1\/3/)  // nomor kunci 1
  assert.match(all, /key 2\/3/)  // nomor kunci 2
})

// Kasus: tierFor: tanpa userId, tanpa data, atau galat database: paket free (gagal aman ke paket termurah).
test('tierFor: tanpa userId, tanpa data, atau galat database: free', async () => {
  assert.equal(await aiPipelineService.tierFor(undefined), 'free')  // tanpa userId
  ;(aiPipelineService as any).tierClient = { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null }) }) }) }) }  // tanpa data
  assert.equal(await aiPipelineService.tierFor('u'), 'free')  // free
  ;(aiPipelineService as any).tierClient = { from: () => { throw new Error('db down') } }  // DB galat
  assert.equal(await aiPipelineService.tierFor('u'), 'free')  // free
})

// Kasus: mode Claude saja: bawaan aktif, Sonnet dulu lalu Haiku, tanpa Numes dan Gemini; CLAUDE_MODELS menimpa.
test('Mode Claude saja: bawaan aktif, Sonnet dulu lalu Haiku, tanpa Numes dan Gemini', async () => {
  const { claudeOnlyMode, claudeModelEntries } = await import('../services/ai-providers.ts')  // impor dinamis
  assert.equal(claudeOnlyMode({}), true)  // bawaan aktif
  assert.equal(claudeOnlyMode({ AI_PROVIDER_MODE: ' Mixed ' }), false)  // mode mixed menonaktifkan
  assert.deepEqual(claudeModelEntries({}), ['anthropic:claude-sonnet-5-5', 'anthropic:claude-haiku-5-5'])  // urutan Claude bawaan
  const keys = { gemini: 'g', anthropic: 'a', numes: [NK1] }  // semua kunci tersedia
  for (const tier of ['free', 'pro'] as const) {  // untuk dua paket
    const parts = premiumChainParts(tier, keys, {})  // bagian rantai
    assert.deepEqual(parts.first.map((r) => r.entry), ['anthropic:claude-sonnet-5-5', 'anthropic:claude-haiku-5-5'])  // hanya Claude
    assert.deepEqual(parts.last, [])  // bagian belakang kosong
  }
  assert.deepEqual(
    premiumChain('free', keys, { CLAUDE_MODELS: 'claude-haiku-5-5, anthropic:claude-sonnet-5-5' }).map((r) => r.entry),  // override CLAUDE_MODELS
    ['anthropic:claude-haiku-5-5', 'anthropic:claude-sonnet-5-5']
  )
})

// Kasus: mode Claude saja tanpa kunci Anthropic: kembali ke rantai campuran.
test('Mode Claude saja tanpa kunci Anthropic: kembali ke rantai campuran', () => {
  const parts = premiumChainParts('free', { gemini: 'g' }, {})  // hanya kunci Gemini
  assert.deepEqual(parts.first.map((r) => r.entry), ['gemini:gemini-3.5-flash-lite'])  // Gemini dipakai
})

// Kasus: mode Claude saja di pipeline: Sonnet gagal, Haiku menjawab; Numes, Gemini, OpenRouter, Groq tidak disentuh.
test('Mode Claude saja di pipeline: Sonnet gagal, Haiku menjawab; Numes, Gemini, OpenRouter, Groq tidak disentuh', async () => {
  process.env.AI_PROVIDER_MODE = 'claude'  // aktifkan mode Claude
  process.env.GROQ_API_KEY = 'groq-test-not-real'  // Groq ada tapi tidak dipakai
  try {  // try/finally untuk memulihkan mode
    setNumesKeys(NK1)  // kunci Numes ada tapi tidak dipakai
    script['claude-sonnet-5-5'] = 529  // Sonnet 529 (kelebihan beban)
    script['claude-haiku-5-5'] = LETTER  // Haiku menjawab
    script['m1'] = LETTER  // OpenRouter ada tetapi tidak dipakai
    const doc = await aiPipelineService.generateCoverLetter(params())  // buat surat
    assert.equal(doc.model, 'anthropic:claude-haiku-5-5')  // Haiku menang
    assert.deepEqual(calls.map((c) => c.model), ['claude-sonnet-5-5', 'claude-haiku-5-5'])  // hanya dua panggilan Claude
    assert.ok(calls.every((c) => /api\.anthropic\.com/.test(c.url)))  // semuanya ke api.anthropic.com
  } finally {
    process.env.AI_PROVIDER_MODE = 'mixed'  // pulihkan mode campuran
  }
})
