// Tes unit untuk pemilihan bahasa dan struktur surat lamaran di services/ai-pipeline.service.ts dan services/letter-rules.ts.
// Yang dijamin: jawaban formulir untuk lowongan berbahasa Indonesia diminta dalam Bahasa Indonesia, surat lamaran wajib menyebut posisi
// dan perusahaan serta minimal tiga paragraf, dan salinan aturan di Edge Function identik dengan backend.
// Jenis tes: unit dengan LLM tiruan (`axios.post` diganti naskah) dan satu tes yang membaca source sebagai teks.
// Jalankan: `npx tsx --test tests/letter-language.test.ts`. Padanan Laravel: `Http::fake()` untuk API model AI lalu cek isi prompt.
import { test, beforeEach } from 'node:test'  // Runner tes dan hook beforeEach
import assert from 'node:assert/strict'  // Assertion strict
import fs from 'node:fs'  // Membaca berkas fixture dan source
import path from 'node:path'  // Membentuk path berkas
import { fileURLToPath } from 'node:url'  // Mengubah URL modul menjadi path berkas
import axios from 'axios'  // Klien HTTP yang dipalsukan agar tidak ada panggilan nyata ke penyedia AI

/**
 * Uji klik produksi 21 November 2026, temuan 28: surat lamaran satu paragraf tanpa nama posisi, dan jawaban formulir
 * "Mengapa tertarik pada posisi ini" berbahasa Inggris untuk lowongan berbahasa Indonesia. Tanpa jaringan:
 * axios.post diganti naskah, kunci palsu.
 */
process.env.GEMINI_API_KEY = 'gem-test-not-real'  // Kunci Gemini palsu agar layanan mengaktifkan penyedia itu
delete process.env.ANTHROPIC_API_KEY  // Matikan kunci Anthropic supaya hanya jalur Gemini yang dipakai
for (const k of ['NUMES_API_KEY', 'NUMES_API_KEY_2', 'NUMES_API_KEY_3', 'NUMES_API_KEY_4', 'NUMES_API_KEY_5', 'NUMES_API_KEYS']) delete process.env[k]  // Hapus semua kunci Numes agar tidak ada penyedia lain
delete process.env.OPENROUTER_API_KEY  // Hapus kunci OpenRouter
delete process.env.GROQ_API_KEY  // Hapus kunci Groq
delete process.env.FREE_MODELS  // Hapus daftar model gratis agar memakai bawaan
delete process.env.PRO_MODELS  // Hapus daftar model pro agar memakai bawaan

const HERE = path.dirname(fileURLToPath(import.meta.url))  // Folder file tes ini
const LETTER = fs.readFileSync(path.resolve(HERE, 'fixtures', 'uat', 'letter-indonesian-greeting-user018.txt'), 'utf8')  // Fixture surat lamaran berbahasa Indonesia (tidak diubah)
const { aiPipelineService } = await import('../services/ai-pipeline.service.ts')  // Impor layanan sesudah env diatur (impor dinamis)
const { tracingService } = await import('../services/tracing.service.ts')  // Layanan tracing, dipalsukan agar tidak menulis ke Langfuse
const { LETTER_MIN_PARAGRAPHS, letterStructureRules } = await import('../services/letter-rules.ts')  // Konstanta dan fungsi aturan surat
;(tracingService as any).traceAIGeneration = async () => ({ traceId: 't', generationId: 'g' })  // Tracing diganti fungsi kosong

type Call = { model: string; prompt: string }  // Tipe catatan panggilan: model dan isi prompt
let calls: Call[]  // Daftar panggilan ke LLM palsu
;(axios as any).get = async () => ({ status: 500, data: {} })  // GET (cek ketersediaan model) dipalsukan gagal
;(axios as any).post = async (_url: string, body: any) => {  // POST ke penyedia AI dipalsukan
  calls.push({ model: body.model, prompt: String(body.messages?.[0]?.content ?? '') })  // Catat model dan prompt
  const prompt = String(body.messages?.[0]?.content ?? '')  // Ambil prompt untuk menentukan jawaban
  return { status: 200, data: { choices: [{ message: { content: prompt.startsWith('Write a compelling cover letter') ? LETTER : 'Jawaban uji.' } }] } }  // Jawaban tiruan: surat bila prompt surat, selain itu teks pendek
}
// Sebelum tiap tes: kosongkan catatan dan buang klien tier yang di-cache.
beforeEach(() => {
  calls = []  // Kosongkan catatan panggilan
  ;(aiPipelineService as any).tierClient = undefined  // Paksa klien dibuat ulang
})

const ID_JOB =  // Lowongan berbahasa Indonesia
  'Kami mencari staf merchandiser yang teliti untuk mengelola stok toko dan bekerja sama dengan tim penjualan. Pengalaman di bidang ritel menjadi nilai tambah.'
const EN_JOB =  // Lowongan berbahasa Inggris
  'We are looking for a detail oriented merchandiser to manage store inventory and work with the sales team. Experience in retail is a plus and you will report to the store manager.'

// Pembantu: memanggil `generateAnswer` dengan pertanyaan berbahasa Inggris dan jenis isian tertentu.
const answer = (questionType: string, jobDescription: string, extra: Record<string, unknown> = {}) =>
  aiPipelineService.generateAnswer({
    question: 'Why are you interested in this role?',
    questionType: questionType as any,
    options: questionType === 'radio' ? ['Yes', 'No'] : undefined,
    jobDescription,
    userProfile: { name: 'Budi Uji', skills: ['Excel'] },
    ...extra,
  })

// Perilaku: jawaban teks untuk lowongan berbahasa Indonesia diminta dalam Bahasa Indonesia walau label pertanyaan berbahasa Inggris.
// Kenapa penting: dulu jawaban "Mengapa tertarik" keluar dalam Inggris untuk lowongan Indonesia sehingga tampak tidak cocok.
test('temuan 28: jawaban teks untuk lowongan berbahasa Indonesia diminta dalam Bahasa Indonesia, walau label pertanyaannya Inggris', async () => {
  for (const type of ['textarea', 'text']) {  // Dua jenis isian teks
    calls = []  // Kosongkan catatan
    await answer(type, ID_JOB)  // Panggil generateAnswer
    assert.match(calls[0].prompt, /Language: Tulis seluruh keluaran dalam Bahasa Indonesia/, `tipe ${type}`)  // Prompt memuat instruksi bahasa Indonesia
    assert.doesNotMatch(calls[0].prompt, /Write the entire output in English/)  // Tidak ada instruksi Inggris
  }
})

// Perilaku: lowongan kosong atau sangat pendek tetap memakai Bahasa Indonesia sebagai bawaan.
test('temuan 28: lowongan kosong atau pendek tetap Bahasa Indonesia (bawaan)', async () => {
  await answer('textarea', '')  // Lowongan kosong
  assert.match(calls[0].prompt, /Bahasa Indonesia/)  // Instruksi Bahasa Indonesia
  calls = []
  await answer('textarea', 'Bangun API.')  // Lowongan terlalu pendek untuk dideteksi
  assert.match(calls[0].prompt, /Bahasa Indonesia/)  // Tetap Bahasa Indonesia
})

// Perilaku: lowongan yang jelas berbahasa Inggris, atau permintaan eksplisit, memakai Inggris; permintaan eksplisit `id` mengalahkan deteksi.
test('temuan 28: lowongan yang jelas berbahasa Inggris, atau permintaan eksplisit, memakai English', async () => {
  await answer('textarea', EN_JOB)  // Lowongan Inggris
  assert.match(calls[0].prompt, /Language: Write the entire output in English/)  // Instruksi English
  calls = []
  await answer('textarea', ID_JOB, { language: 'en' })  // Permintaan eksplisit en untuk lowongan Indonesia
  assert.match(calls[0].prompt, /Language: Write the entire output in English/)  // Instruksi English
  calls = []
  await answer('textarea', EN_JOB, { language: 'id' })  // Permintaan eksplisit id untuk lowongan Inggris
  assert.match(calls[0].prompt, /Language: Tulis seluruh keluaran dalam Bahasa Indonesia/)  // Instruksi Bahasa Indonesia
})

// Perilaku: radio, select, dan checkbox tidak diberi instruksi bahasa karena jawabannya salah satu opsi apa adanya.
test('temuan 28: pilihan, radio, dan kotak centang tidak diberi instruksi bahasa (jawabannya salah satu opsi apa adanya)', async () => {
  for (const type of ['radio', 'select', 'checkbox']) {  // Tiga jenis pilihan
    calls = []
    await answer(type, ID_JOB)  // Panggil generateAnswer
    assert.doesNotMatch(calls[0].prompt, /Language:/, `tipe ${type}`)  // Prompt tidak memuat baris Language
  }
})

// Perilaku: prompt surat lamaran mewajibkan nama posisi, nama perusahaan, dan minimal tiga paragraf pendek.
// Kenapa penting: dulu surat bisa berupa satu blok tanpa nama posisi sehingga terkesan massal.
test('temuan 28: prompt surat lamaran mewajibkan nama posisi, nama perusahaan, dan paling sedikit tiga paragraf pendek', async () => {
  await aiPipelineService.generateCoverLetter({  // Buat surat dengan data uji
    jobTitle: 'Staf Merchandiser - Fullstack Developer',
    company: 'FIN HOMEMART',
    jobDescription: ID_JOB,
    userProfile: { firstName: 'Budi', lastName: 'Uji', yearsOfExperience: '2', skills: ['Excel'], summary: 'Staf toko.' },
    language: 'id',
  } as any)
  const prompt = calls[0].prompt  // Prompt yang dikirim ke LLM palsu
  assert.equal(LETTER_MIN_PARAGRAPHS, 3)  // Minimal tiga paragraf
  assert.match(prompt, /Name the exact position "Staf Merchandiser - Fullstack Developer" and the company "FIN HOMEMART" in the first paragraph/)  // Prompt menyebut posisi dan perusahaan persis
  assert.match(prompt, /melamar posisi Staf Merchandiser - Fullstack Developer di FIN HOMEMART/)  // Pembuka dalam bahasa Indonesia memuat posisi dan perusahaan
  assert.match(prompt, /at least 3 short paragraphs separated by one blank line/)  // Wajib tiga paragraf pendek
  assert.match(prompt, /Never output the letter as one block of text/)  // Dilarang satu blok teks
  // aturan itu ada di daftar Instructions, sebelum aturan grounding
  assert.ok(prompt.indexOf('Instructions:') < prompt.indexOf('Name the exact position'))  // Aturan muncul setelah Instructions
  assert.ok(prompt.indexOf('Name the exact position') < prompt.indexOf('Grounding rules (strict)'))  // Aturan muncul sebelum aturan grounding (agar tidak dianggap tambahan)
  assert.match(prompt, /Language: Tulis seluruh keluaran dalam Bahasa Indonesia/)  // Instruksi bahasa Indonesia ada
})

// Perilaku: `letterStructureRules` menjadikan judul dan perusahaan satu baris tanpa kutip ganda, dengan cadangan bila kosong.
// Kenapa penting: judul berisi baris baru atau kutip bisa merusak struktur prompt (injeksi prompt).
test('temuan 28: letterStructureRules memuat judul dan perusahaan sebagai satu baris, tanpa kutip ganda, dengan cadangan bila kosong', () => {
  const [naming] = letterStructureRules('Staf\n"Senior"\tAnalis', '  PT   Contoh  ')  // Judul berisi baris baru, kutip, dan tab; perusahaan berspasi ganda
  assert.ok(naming.includes('"Staf \'Senior\' Analis"'))  // Kutip ganda diganti kutip tunggal, spasi dirapikan
  assert.ok(naming.includes('"PT Contoh"'))  // Spasi perusahaan dirapikan
  assert.ok(!/\n/.test(naming))  // Tidak ada baris baru
  const fallback = letterStructureRules(undefined, 42)  // Nilai kosong dan bukan string
  assert.ok(fallback[0].includes('"the position"') && fallback[0].includes('"the company"'))  // Memakai cadangan "the position" dan "the company"
  assert.equal(letterStructureRules('x'.repeat(500), 'y')[0].includes('x'.repeat(121)), false)  // Judul panjang dipotong 120 karakter
})

// Perilaku: salinan aturan surat di Edge Function identik dengan backend dan terpasang di prompt Edge Function (tes paritas lintas repo).
// Kenapa penting: dua tempat menghasilkan surat; bila aturannya beda, hasilnya tergantung jalur yang dipakai.
test('temuan 28: salinan aturan surat di Edge Function identik dengan backend, dan Edge Function memasangnya di prompt', (t) => {
  const edge = path.resolve(HERE, '..', '..', 'applify-smart-job-applications', 'supabase', 'functions', '_shared', 'letter-rules.ts')  // Path salinan di repo frontend
  const fn = path.resolve(HERE, '..', '..', 'applify-smart-job-applications', 'supabase', 'functions', 'generate-application', 'index.ts')  // Path Edge Function generate-application
  if (!fs.existsSync(edge) || !fs.existsSync(fn)) return t.skip('repositori frontend tidak ada di samping backend')  // Dilewati bila repo frontend tidak ada di samping backend
  assert.equal(fs.readFileSync(edge, 'utf8'), fs.readFileSync(path.resolve(HERE, '..', 'services', 'letter-rules.ts'), 'utf8'), 'salinan Edge Function berbeda')  // Isi kedua berkas harus sama persis
  const src = fs.readFileSync(fn, 'utf8')  // Baca source Edge Function sebagai teks
  assert.match(src, /import \{ letterStructureRules \} from "\.\.\/_shared\/letter-rules\.ts";/)  // Impor aturan terpasang
  assert.match(src, /LETTER STRUCTURE \(strict\):\n\$\{letterStructureRules\(job\.title, job\.company\)/)  // Aturan dipasang di prompt Edge Function
  assert.match(src, /in at least 3 short paragraphs separated by \\\\n\\\\n, naming the position title and the company/)  // Instruksi tiga paragraf ada di prompt Edge Function
})
