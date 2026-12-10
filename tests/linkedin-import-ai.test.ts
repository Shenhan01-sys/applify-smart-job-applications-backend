// Tes integrasi untuk jalur AI impor profil LinkedIn: rantai model SUNGGUHAN (`aiPipelineService.completeJson`) tanpa jaringan,
// karena `axios.post` diganti naskah per model. Membuktikan jawaban bukan JSON ditolak lalu model berikutnya dicoba,
// pesan sistem dan pengguna terkirim, email tidak ikut ke model, dan semua model gagal berarti pratinjau dari parser aturan.
// Sumber: services/ai-pipeline.service.ts dan services/linkedin-import.service.ts. Jalankan: `npx tsx --test tests/linkedin-import-ai.test.ts`.
// Padanan Laravel: `Http::fake([...urutan jawaban...])` pada klien API model.
import { test, beforeEach } from 'node:test'  // Runner tes dan hook beforeEach
import assert from 'node:assert/strict'  // Assertion strict
import axios from 'axios'  // Klien HTTP yang akan dipalsukan
import { FakeDb } from './helpers/fakeDb.ts'  // Database tiruan untuk langganan
import { NOW, fixturePdf } from './helpers/linkedinFixture.ts'  // Tanggal acuan dan PDF fixture sintetis

/**
 * Jalur AI impor profil lewat rantai model yang SUNGGUHAN (aiPipelineService.completeJson), tanpa jaringan:
 * axios.post diganti naskah per model. Membuktikan bahwa jawaban yang bukan JSON ditolak dan model berikutnya
 * dicoba, bahwa pesan sistem dan pengguna terkirim, dan bahwa impor tidak memakai tracing maupun kuota.
 */
process.env.OPENROUTER_API_KEY = 'test-key-not-real'  // Kunci OpenRouter palsu agar penyedia ini aktif
process.env.OPENROUTER_MODEL = 'm1'  // Model utama m1
process.env.OPENROUTER_FALLBACK_MODELS = 'm1,m2,m3'  // Rantai cadangan m1, m2, m3 untuk menguji pindah model
delete process.env.GROQ_API_KEY  // Matikan Groq
delete process.env.GEMINI_API_KEY  // Matikan Gemini
delete process.env.ANTHROPIC_API_KEY  // Matikan Anthropic
for (const k of ['NUMES_API_KEY', 'NUMES_API_KEY_2', 'NUMES_API_KEY_3', 'NUMES_API_KEY_4', 'NUMES_API_KEY_5', 'NUMES_API_KEYS']) delete process.env[k]  // Matikan semua kunci Numes

const { aiPipelineService } = await import('../services/ai-pipeline.service.ts')  // Impor layanan setelah env diatur (impor dinamis)
const { LinkedInImportService } = await import('../services/linkedin-import.service.ts')  // Impor layanan impor profil

type Call = { model: string; messages: Array<{ role: string; content: string }>; max_tokens: number }  // Catatan panggilan: model, pesan, batas token
let calls: Call[]  // Daftar panggilan yang terjadi
let script: Record<string, string | Error>  // Naskah jawaban per model (teks atau galat)

;(axios as any).get = async () => ({ status: 500, data: {} }) // daftar model tidak tersedia: rantai dipakai apa adanya
;(axios as any).post = async (_url: string, body: any) => {  // POST ke penyedia AI dipalsukan sesuai naskah
  calls.push({ model: body.model, messages: body.messages, max_tokens: body.max_tokens })  // Catat model dan pesan
  const reply = script[body.model]  // Ambil jawaban naskah untuk model ini
  if (reply instanceof Error) throw reply  // Galat dilempar seperti kegagalan jaringan
  return { status: 200, data: { choices: [{ message: { content: reply ?? '' } }] } }  // Jawaban sukses tiruan
}

// Sebelum tiap tes: kosongkan catatan dan naskah, dan pasang pengguna dengan tier gratis.
beforeEach(() => {
  calls = []  // Kosongkan catatan
  script = {}  // Kosongkan naskah
  ;(aiPipelineService as any).tierClient = new FakeDb({ subscriptions: [{ user_id: 'u1', ai_model_tier: 'free' }] })  // Database tiruan berisi langganan tier free
})

const GOOD = JSON.stringify({  // Jawaban JSON yang baik: nama, satu pengalaman, satu skill
  full_name: 'Rina Kusuma Wardhani',
  experiences: [{ company: 'Biru Langit Labs', title: 'Senior Data Analyst', date_range: 'January 2022 - Present (2 years 11 months)' }],
  skills: ['Python'],
})

// Perilaku: jawaban pertama bukan JSON ditolak, model kedua dipakai; pesan sistem dan pengguna terkirim apa adanya.
// Kenapa penting: model sering menolak atau membungkus JSON; rantai cadangan menjaga impor tetap jalan.
test('completeJson: jawaban pertama bukan JSON ditolak, model kedua dipakai; pesan sistem dan pengguna terkirim', async () => {
  script = { m1: 'Maaf, saya tidak bisa membantu.', m2: '```json\n' + GOOD + '\n```' }  // Model 1 menolak, model 2 menjawab JSON dalam blok kode
  const out = await aiPipelineService.completeJson({ system: 'SISTEM', user: 'PENGGUNA', userId: 'u1' })  // Panggil completeJson
  assert.deepEqual(calls.map((c) => c.model), ['m1', 'm2'])  // Dua model dicoba berurutan
  assert.equal(out.model, 'openrouter:m2')  // Model yang dipakai tercatat
  assert.deepEqual(JSON.parse(out.text).skills, ['Python'])  // Skill terbaca dari JSON
  assert.deepEqual(calls[0].messages, [{ role: 'system', content: 'SISTEM' }, { role: 'user', content: 'PENGGUNA' }])  // Pesan sistem lalu pengguna terkirim
  assert.equal(calls[0].max_tokens, 4000)  // Batas token keluaran 4000
})

// Perilaku: bila semua model gagal, hasilnya galat, bukan teks sampah.
test('completeJson: semua model gagal = galat (bukan teks sampah)', async () => {
  script = { m1: '<think>', m2: 'bukan json', m3: new Error('timeout') }  // Model 1 mengirim tag think, model 2 bukan JSON, model 3 timeout
  await assert.rejects(aiPipelineService.completeJson({ system: 's', user: 'u' }), (e: any) => e.code === 'output_rejected' || /AI generation failed/.test(e.message))  // Harus melempar galat penolakan keluaran atau gagal generasi
})

// Perilaku: impor ujung ke ujung lewat rantai model tiruan menghasilkan pratinjau metode `ai` dan model tercatat.
test('impor end-to-end lewat rantai model tiruan: PDF sintetis -> pratinjau metode ai, model tercatat', async () => {
  script = { m1: 'bukan json', m2: GOOD }  // Model 1 salah, model 2 benar
  const svc = new LinkedInImportService({ now: () => NOW })  // Layanan impor dengan jam tetap
  const preview = await svc.importFromPdf(fixturePdf(), { userId: 'u1' })  // Impor PDF sintetis
  assert.equal(preview.meta.method, 'ai')  // Metode ai
  assert.equal(preview.meta.model, 'openrouter:m2')  // Model yang dipakai tercatat
  assert.equal(preview.experiences[0].company_name, 'Biru Langit Labs')  // Pengalaman terbaca dari jawaban model
  const user = calls[0].messages[1].content  // Pesan pengguna yang dikirim ke model
  assert.ok(user.includes('<profile_text>') && user.includes('Biru Langit Labs'))  // Teks profil dibungkus tag dan memuat isi CV
  assert.ok(!user.includes('rina.sintetis@example.com'), 'email tidak ikut terkirim ke model')  // Email pribadi tidak ikut dikirim ke model
})

// Perilaku: semua model gagal berarti pratinjau dari parser aturan, bukan galat ke pengguna.
test('impor: semua model gagal = pratinjau dari parser aturan, bukan galat', async () => {
  script = { m1: new Error('boom1'), m2: new Error('boom2'), m3: new Error('boom3') }  // Ketiga model melempar galat
  const preview = await new LinkedInImportService({ now: () => NOW }).importFromPdf(fixturePdf(), { userId: 'u1' })  // Impor PDF sintetis
  assert.equal(preview.meta.method, 'rules')  // Metode rules
  assert.equal(preview.experiences.length, 4)  // Empat pengalaman terbaca dari parser aturan
})
