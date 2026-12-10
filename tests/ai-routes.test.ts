// FILE TES: tests/ai-routes.test.ts. Menguji rute HTTP api/routes/ai.ts (/api/ai/cv, /cv/evaluate, /cover-letter, /fill-form, /extract-skills, /analyze-match) dengan pipeline AI diganti tiruan.
// Jenis: tes integrasi Fastify (app.inject = panggil rute tanpa port), tidak ada model dipanggil. Cara menjalankan: `npx tsx --test tests/ai-routes.test.ts`.
// Yang dicek: apa yang diterima UI (peringatan, bahasa, galat eksplisit 502 output_rejected dan 422 invalid_cv, validasi 400). Login dan kuota diuji di ai-guard.test.ts; di sini penjaga yang meloloskan semua.
// Padanan Laravel: feature test ($this->postJson('/api/ai/cv', [...])->assertStatus(502)) dengan service di-mock.
import { test, beforeEach, afterEach } from 'node:test'  // test, beforeEach, afterEach bawaan node:test
import assert from 'node:assert/strict'  // assert strict
import Fastify, { type FastifyInstance } from 'fastify'  // Fastify: server uji
import { aiPipelineService, InvalidCvError, OutputRejectedError } from '../services/ai-pipeline.service.ts'  // pipeline AI (dipalsukan) dan kelas galat penjaga mutu
import { formAutofillService } from '../services/form-autofill.service.ts'  // layanan isian formulir (dipalsukan)
import { aiRoutes, FILL_FORM_CONCURRENCY, MAX_FILL_FORM_FIELDS } from '../api/routes/ai.ts'  // rute AI asli dan konstanta batas fill-form

/**
 * HTTP-level check of /api/ai/cv, /api/ai/cv/evaluate and /api/ai/cover-letter with the pipeline replaced:
 * no model is called. Verifies what the UI receives: warnings, language, and explicit errors.
 * Login and the quota/rate-limit guard are covered in ai-guard.test.ts; here a signed-in user and a guard
 * that lets everything through stand in for them.
 */
let app: FastifyInstance  // app uji
const original = {  // fungsi pipeline asli, disimpan untuk dipulihkan
  generateCV: aiPipelineService.generateCV,
  generateCoverLetter: aiPipelineService.generateCoverLetter,
  evaluateCV: aiPipelineService.evaluateCV,
  extractSkills: aiPipelineService.extractSkills,
  analyzeJobMatch: aiPipelineService.analyzeJobMatch,
}
const originalFillField = formAutofillService.fillField  // fillField asli

beforeEach(async () => {  // sebelum tiap tes
  app = Fastify()  // app baru
  app.addHook('preHandler', async (req) => {  // hook auth palsu
    ;(req as any).user = { id: 'u1' }  // pengguna login u1
  })
  const guard = { check: async () => ({ quota: { quota: 10, used: 0, remaining: 10, allowed: true } }), recordDraft: async () => {} }  // penjaga yang meloloskan semuanya dan tidak mencatat apa pun
  await app.register(aiRoutes, { prefix: '/api/ai', guard })  // pasang rute AI asli
})
afterEach(async () => {  // sesudah tiap tes
  Object.assign(aiPipelineService, original)  // pulihkan pipeline asli
  formAutofillService.fillField = originalFillField  // pulihkan fillField
  await app.close()  // tutup app
})

const post = (url: string, payload: any) => app.inject({ method: 'POST', url, payload })  // pembantu POST ke rute
const warning = { kind: 'unsupported_percentage', values: ['30%'], count: 1, message: 'Angka persen ini tidak ada di profilmu: 30%.' }  // contoh peringatan dasar fakta

// Kasus: POST /cv mengembalikan teks CV, bahasa, model, dan peringatan dasar fakta; parameter language diteruskan ke pipeline.
test('POST /cv mengembalikan teks CV, bahasa, model, dan peringatan dasar fakta; language diteruskan ke pipeline', async () => {
  let seen: any  // penampung argumen pipeline
  ;(aiPipelineService as any).generateCV = async (p: any) => {  // ganti pipeline CV dengan tiruan
    seen = p  // simpan argumen
    return { text: 'CV bersih', warnings: [warning], language: 'id', model: 'openrouter:m2' }  // hasil tiruan
  }
  const res = await post('/api/ai/cv', { jobTitle: 'Dev', company: 'PT X', jobDescription: 'd', userProfile: { firstName: 'A' }, language: 'en' })  // panggil rute dengan language en
  assert.equal(res.statusCode, 200)  // 200 OK
  assert.deepEqual(res.json(), { success: true, cv: 'CV bersih', model: 'openrouter:m2', language: 'id', warnings: [warning] })  // badan respons persis
  assert.equal(seen.language, 'en')  // language diteruskan apa adanya
})

// Kasus: POST /cover-letter mengembalikan surat, bahasa, dan peringatan; language diteruskan.
test('POST /cover-letter mengembalikan surat, bahasa, dan peringatan; language diteruskan', async () => {
  let seen: any  // penampung argumen
  ;(aiPipelineService as any).generateCoverLetter = async (p: any) => {  // ganti pipeline surat
    seen = p  // simpan argumen
    return { text: 'Surat bersih', warnings: [], language: 'id', model: 'groq:openai/gpt-oss-120b' }  // hasil tiruan
  }
  const res = await post('/api/ai/cover-letter', { jobTitle: 'Dev', company: 'PT X', jobDescription: 'd', userProfile: {}, language: 'auto' })  // panggil rute dengan language auto
  assert.equal(res.statusCode, 200)  // 200 OK
  const body = res.json()
  assert.equal(body.coverLetter, 'Surat bersih')  // surat
  assert.equal(body.language, 'id')  // bahasa
  assert.deepEqual(body.warnings, [])  // tanpa peringatan
  assert.equal(seen.language, 'auto')  // language diteruskan
})

// Kasus: semua model ditolak penjaga mutu = 502 output_rejected dengan alasan, bukan 500 dan bukan teks sampah.
test('POST /cv: semua model ditolak penjaga mutu = 502 output_rejected dengan alasan, bukan 500 dan bukan teks sampah', async () => {
  ;(aiPipelineService as any).generateCV = async () => {  // pipeline CV melempar galat penjaga
    throw new OutputRejectedError(['empty', 'missing_sections'], 3)
  }
  const res = await post('/api/ai/cv', { jobTitle: 'Dev', company: 'PT X', jobDescription: 'd', userProfile: {} })  // panggil rute
  assert.equal(res.statusCode, 502)  // 502
  const body = res.json()
  assert.equal(body.success, false)  // success false
  assert.equal(body.code, 'output_rejected')  // kode output_rejected
  assert.deepEqual(body.reasons, ['empty', 'missing_sections'])  // alasan ikut dikirim
  assert.equal('cv' in body, false)  // tidak ada teks CV di badan
})

// Kasus: POST /cv/evaluate: CV tidak valid = 422 invalid_cv tanpa evaluasi; CV sah = evaluasi; requireEducation diteruskan.
test('POST /cv/evaluate: CV tidak valid = 422 invalid_cv, tanpa evaluasi; CV sah = evaluasi', async () => {
  ;(aiPipelineService as any).evaluateCV = async () => {  // pipeline menolak CV
    throw new InvalidCvError(['empty'], ['keluaran kosong setelah dibersihkan'])
  }
  const bad = await post('/api/ai/cv/evaluate', { cvText: '<think>...', jobTitle: 'Dev', company: 'PT X', jobDescription: 'd' })  // CV rantai pikir
  assert.equal(bad.statusCode, 422)  // 422
  assert.equal(bad.json().code, 'invalid_cv')  // kode invalid_cv
  assert.equal('evaluation' in bad.json(), false)  // tanpa evaluasi

  let seen: any  // penampung argumen
  ;(aiPipelineService as any).evaluateCV = async (p: any) => {  // pipeline menerima
    seen = p  // simpan argumen
    return { overallScore: 80 }  // skor tiruan
  }
  const ok = await post('/api/ai/cv/evaluate', { cvText: 'CV', jobTitle: 'Dev', company: 'PT X', jobDescription: 'd', requireEducation: false })  // CV sah dengan requireEducation false
  assert.equal(ok.statusCode, 200)  // 200
  assert.equal(ok.json().evaluation.overallScore, 80)  // skor di badan
  assert.equal(seen.requireEducation, false)  // opsi diteruskan
})

// Kasus: galat biasa tetap 500 dengan pesan galatnya.
test('galat biasa tetap 500 dengan pesan', async () => {
  ;(aiPipelineService as any).generateCoverLetter = async () => {  // pipeline melempar galat umum
    throw new Error('AI generation failed after 8 OpenRouter + Groq model attempts')
  }
  const res = await post('/api/ai/cover-letter', { jobTitle: 'Dev', company: 'PT X', jobDescription: 'd', userProfile: {} })  // panggil rute
  assert.equal(res.statusCode, 500)  // 500
  assert.match(res.json().error, /AI generation failed/)  // pesan galat ikut
})

// Kasus: POST /fill-form menolak fields bukan array, jumlah kolom melebihi batas, context kosong, dan tipe atau label tidak valid (400).
test('BS-02 POST /fill-form menolak fields bukan array, jumlah kolom > batas, context kosong, dan tipe/label tidak valid (400)', async () => {
  let called = 0  // penghitung panggilan fillField
  formAutofillService.fillField = (async () => {  // fillField tiruan
    called++  // hitung
    return { field: { type: 'text', label: 'x' }, value: 'v', confidence: 0.9, source: 'rule', needsReview: false }
  }) as any

  const notArray = await post('/api/ai/fill-form', { fields: 'not-an-array', context: {} })  // fields bukan array
  assert.equal(notArray.statusCode, 400)  // 400
  assert.equal(notArray.json().code, 'invalid_fields')  // kode invalid_fields

  const tooMany = await post('/api/ai/fill-form', {  // terlalu banyak kolom
    fields: Array.from({ length: MAX_FILL_FORM_FIELDS + 1 }, (_, i) => ({ type: 'text', label: `Q${i}` })),
    context: { userSettings: {} },
  })
  assert.equal(tooMany.statusCode, 400)  // 400
  assert.equal(tooMany.json().code, 'too_many_fields')  // kode too_many_fields

  const noContext = await post('/api/ai/fill-form', { fields: [{ type: 'text', label: 'Nama' }] })  // tanpa context
  assert.equal(noContext.statusCode, 400)  // 400
  assert.equal(noContext.json().code, 'invalid_context')  // kode invalid_context

  const badType = await post('/api/ai/fill-form', {  // tipe kolom tidak sah
    fields: [{ type: 'script', label: 'Nama' }],
    context: {},
  })
  assert.equal(badType.statusCode, 400)  // 400
  assert.equal(badType.json().code, 'invalid_field')  // kode invalid_field

  const emptyLabel = await post('/api/ai/fill-form', {  // label hanya spasi
    fields: [{ type: 'text', label: '   ' }],
    context: {},
  })
  assert.equal(emptyLabel.statusCode, 400)  // 400
  assert.equal(emptyLabel.json().code, 'invalid_field')  // kode invalid_field

  assert.equal(called, 0, 'tidak satu pun panggilan autofill/LLM boleh dijalankan untuk input tak valid')  // tidak ada panggilan autofill atau LLM untuk input tak valid
})

// Kasus: POST /fill-form membatasi konkurensi pemrosesan dan mengembalikan urutan hasil yang konsisten.
test('BS-02 POST /fill-form membatasi konkurensi pemrosesan dan mengembalikan urutan hasil yang konsisten', async () => {
  let active = 0  // jumlah yang sedang berjalan
  let maxActive = 0  // puncak
  formAutofillService.fillField = (async (field: any) => {  // fillField tiruan lambat 10 ms
    active++  // naik
    if (active > maxActive) maxActive = active  // catat puncak
    await new Promise((r) => setTimeout(r, 10))  // tunggu
    active--  // turun
    return { field, value: `ans:${field.label}`, confidence: 0.9, source: 'rule', needsReview: false }  // hasil berisi label
  }) as any

  const fields = Array.from({ length: 12 }, (_, i) => ({ type: 'text', label: `Field-${i}` }))  // 12 kolom
  const res = await post('/api/ai/fill-form', { fields, context: {} })  // panggil rute
  assert.equal(res.statusCode, 200)  // 200
  assert.equal(res.json().results.length, 12)  // 12 hasil
  assert.deepEqual(  // urutan hasil sama dengan urutan kolom
    res.json().results.map((r: any) => r.value),
    fields.map((f) => `ans:${f.label}`),
  )
  assert.ok(maxActive <= FILL_FORM_CONCURRENCY, `konkurensi ${maxActive} melebihi batas ${FILL_FORM_CONCURRENCY}`)  // konkurensi tidak melebihi batas
})

// Kasus: POST /extract-skills dan /analyze-match menolak jobDescription kosong (400) dan meneruskan OutputRejectedError sebagai 502.
test('BS-02 POST /extract-skills dan /analyze-match menolak jobDescription kosong (400) dan meneruskan OutputRejectedError sebagai 502', async () => {
  assert.equal((await post('/api/ai/extract-skills', { jobDescription: '  ' })).statusCode, 400)  // deskripsi spasi: 400
  assert.equal((await post('/api/ai/analyze-match', { jobDescription: '' })).statusCode, 400)  // deskripsi kosong: 400

  ;(aiPipelineService as any).analyzeJobMatch = async () => {  // pipeline analisis menolak
    throw new OutputRejectedError(['missing_match_score'], 2)
  }
  const rej = await post('/api/ai/analyze-match', { jobDescription: 'Backend Engineer', userSkills: ['Node.js'] })  // panggil rute
  assert.equal(rej.statusCode, 502)  // 502
  assert.equal(rej.json().code, 'output_rejected')  // kode output_rejected
})
