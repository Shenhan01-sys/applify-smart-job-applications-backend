// Tes unit untuk services/pdf-ocr.ts (ocrPdfPages, ocrPdfSelectedPages) dan linkedin-import.service.ts: hasil OCR yang terpotong batas keluaran model harus ditandai.
// Jenis: unit dengan fetch, OCR, dan model AI palsu; teks SINTETIS, tanpa jaringan. Jalankan: npx tsx --test tests/pdf-ocr-truncated.test.ts
// Latar: finishReason MAX_TOKENS berarti keluaran model terpotong; dulu diterima diam-diam, kini pengguna diberi peringatan. Padanan Laravel: tes service dengan Http::fake() yang membalas respons terpotong.
import { test } from 'node:test'
import assert from 'node:assert/strict'  // strict assertions
import { NOW } from './helpers/linkedinFixture.ts'  // NOW: tanggal tetap
import { ocrPdfPages, ocrPdfSelectedPages, type OcrOptions } from '../services/pdf-ocr.ts'  // OCR seluruh berkas, OCR halaman terpilih, dan tipe opsi OCR
import { LinkedInImportError } from '../services/linkedin-pdf.ts'  // galat impor khusus
import { LinkedInImportService, OCR_TRUNCATED_WARNING } from '../services/linkedin-import.service.ts'  // layanan impor dan teks peringatan OCR terpotong

/**
 * Audit 47.1 P1-4: hasil OCR yang terpotong batas keluaran (finishReason MAX_TOKENS) dulu diterima diam-diam.
 * Teks SINTETIS, tanpa jaringan: fetch, OCR, dan model AI dipalsukan.
 */

// Teks CV palsu hasil OCR.
const CV_TEXT = [
  'Dewi Lestari Sintetis', 'Analis Data',  // baris identitas
  'PENGALAMAN KERJA', 'Studio Fiktif Cahaya', 'Analis Data', 'Januari 2022 - Sekarang',  // bagian pengalaman kerja
  'RIWAYAT PENDIDIKAN', 'Universitas Fiktif Nusantara', 'S1 Sistem Informasi, IPK 3,75/4,00', '2018 s/d 2022',  // bagian pendidikan
  'KEAHLIAN', 'Python',  // bagian keahlian
].join('\n')

// Halaman kepala palsu (ada teks) dan halaman ekor palsu untuk PDF hibrida.
const HEAD_PAGE = ['Dewi Lestari Sintetis', 'Analis Data', 'dewi.sintetis@contoh.test', 'Bandung, Indonesia', 'Ringkasan: analis data dengan minat pada pelaporan.'].join('\n')
const TAIL_PAGE = 'KEAHLIAN: Python, SQL, pelaporan dan visualisasi data'  // halaman terakhir: hanya keahlian

// Pembantu: fetch palsu yang membalas respons Gemini berisi satu teks dengan finishReason tertentu.
const gemini = (text: string, finishReason?: string) =>
  (async () =>  // mengembalikan fetch palsu
    new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] }, ...(finishReason ? { finishReason } : {}) }] }), {
      status: 200,
    })) as unknown as typeof fetch

// LLM palsu: mengembalikan satu pengalaman dan satu pendidikan tetap.
const llm = async () => ({
  text: JSON.stringify({  // keluaran LLM palsu dalam bentuk JSON
    full_name: 'Dewi Lestari Sintetis',
    experiences: [{ company: 'Studio Fiktif Cahaya', title: 'Analis Data', date_range: 'Januari 2022 - Sekarang' }],  // satu pengalaman
    education: [{ school: 'Universitas Fiktif Nusantara', degree: 'S1', field: 'Sistem Informasi', years: '2018 s/d 2022' }],  // satu pendidikan
    skills: ['Python'],  // satu skill
  }),
  model: 'tiruan',  // nama model palsu
})

// Perilaku: finishReason MAX_TOKENS memanggil onTruncated, teksnya tetap dikembalikan.
test('ocrPdfPages: finishReason MAX_TOKENS memanggil onTruncated dan teksnya tetap dikembalikan', async () => {
  let truncated = 0  // penghitung panggilan onTruncated
  const r = await ocrPdfPages(Buffer.from('%PDF'), {  // OCR dengan respons terpotong
    apiKey: 'k',  // kunci API palsu
    fetchImpl: gemini('Halaman satu\n---PAGE---\nHalaman dua yang terpotong di teng', 'MAX_TOKENS'),  // respons ber-MAX_TOKENS
    onTruncated: () => { truncated++ },  // callback penanda terpotong
  })
  assert.equal(truncated, 1)  // callback dipanggil sekali
  assert.deepEqual(r, ['Halaman satu', 'Halaman dua yang terpotong di teng'])  // teks terpotong tetap dikembalikan per halaman
})

// Perilaku: finishReason STOP atau tanpa finishReason tidak memanggil onTruncated.
test('ocrPdfPages: finishReason STOP atau tanpa finishReason tidak memanggil onTruncated', async () => {
  let truncated = 0
  const onTruncated = () => { truncated++ }  // callback yang menaikkan penghitung
  assert.deepEqual(await ocrPdfPages(Buffer.from('%PDF'), { apiKey: 'k', fetchImpl: gemini('Satu', 'STOP'), onTruncated }), ['Satu'])  // STOP
  assert.deepEqual(await ocrPdfPages(Buffer.from('%PDF'), { apiKey: 'k', fetchImpl: gemini('Satu'), onTruncated }), ['Satu'])  // tanpa finishReason
  assert.equal(truncated, 0)  // tidak pernah dipanggil
})

// Perilaku: onTruncated yang melempar galat tidak membuat OCR gagal.
test('ocrPdfPages: onTruncated yang melempar tidak membuat OCR gagal', async () => {
  const r = await ocrPdfPages(Buffer.from('%PDF'), {  // OCR dengan callback yang melempar
    apiKey: 'k',  // kunci API palsu
    fetchImpl: gemini('Satu', 'MAX_TOKENS'),  // respons terpotong
    onTruncated: () => { throw new Error('galat pemanggil') },  // callback melempar galat
  })
  assert.deepEqual(r, ['Satu'])  // teks tetap dikembalikan
})

// Perilaku: pada OCR halaman terpilih, MAX_TOKENS memanggil onTruncated dan halaman yang sempat terbaca tetap dipakai.
test('ocrPdfSelectedPages: finishReason MAX_TOKENS memanggil onTruncated dan halaman yang sempat terbaca tetap ada', async () => {
  let truncated = 0
  const r = await ocrPdfSelectedPages(Buffer.from('%PDF'), [2, 3], {  // OCR untuk halaman 2 dan 3
    apiKey: 'k',
    fetchImpl: gemini('---PAGE 2---\nIsi dua\n---PAGE 3---\nIsi tiga yang terpot', 'MAX_TOKENS'),  // respons terpotong di halaman 3
    onTruncated: () => { truncated++ },
  })
  assert.equal(truncated, 1)  // callback sekali
  assert.deepEqual([...(r ?? [])], [[2, 'Isi dua'], [3, 'Isi tiga yang terpot']])  // kedua halaman tetap dikembalikan
  let normal = 0
  await ocrPdfSelectedPages(Buffer.from('%PDF'), [2], { apiKey: 'k', fetchImpl: gemini('---PAGE 2---\nIsi dua', 'STOP'), onTruncated: () => { normal++ } })  // respons normal
  assert.equal(normal, 0)  // tidak ada panggilan
})

// Perilaku: impor PDF gambar dengan OCR terpotong: teks dipakai, pratinjau diberi peringatan "mungkin tidak lengkap".
test('impor (PDF gambar): OCR terpotong -> teks dipakai, pratinjau diberi peringatan mungkin tidak lengkap', async () => {
  const svc = new LinkedInImportService({  // layanan dengan OCR terpotong
    now: () => NOW,  // waktu tetap
    log: () => {},  // log dibuang
    extractPages: async () => {  // pembaca teks langsung gagal (PDF gambar)
      throw new LinkedInImportError(422, 'pdf_no_text', 'tanpa teks')
    },
    // OCR sungguhan (Gemini dipalsukan) supaya sambungan opts.onTruncated dari layanan ikut teruji.
    ocrPages: (b, o?: OcrOptions) => ocrPdfPages(b, { ...o, apiKey: 'k', fetchImpl: gemini(CV_TEXT, 'MAX_TOKENS') }),  // OCR memakai fetch palsu ber-MAX_TOKENS
    llm,  // LLM palsu bersama
  })
  const preview = await svc.importFromPdf(Buffer.from('%PDF-tiruan'), { userId: 'u1' })  // impor PDF tiruan
  assert.equal(preview.experiences.length, 1)  // pengalaman tetap terbaca
  assert.ok(preview.warnings.includes(OCR_TRUNCATED_WARNING), preview.warnings.join(' | '))  // peringatan terpotong ada
  assert.match(OCR_TRUNCATED_WARNING, /OCR mungkin tidak lengkap/)  // teks peringatan menyebut OCR mungkin tidak lengkap
})

// Perilaku: OCR selesai normal: tidak ada peringatan terpotong.
test('impor (PDF gambar): OCR selesai normal -> tidak ada peringatan terpotong', async () => {
  const svc = new LinkedInImportService({  // layanan dengan OCR normal
    now: () => NOW,  // waktu tetap
    log: () => {},  // log dibuang
    extractPages: async () => {  // pembaca teks gagal (PDF gambar)
      throw new LinkedInImportError(422, 'pdf_no_text', 'tanpa teks')
    },
    ocrPages: (b, o?: OcrOptions) => ocrPdfPages(b, { ...o, apiKey: 'k', fetchImpl: gemini(CV_TEXT, 'STOP') }),  // OCR dengan finishReason STOP
    llm,
  })
  const preview = await svc.importFromPdf(Buffer.from('%PDF-tiruan'), { userId: 'u1' })  // impor PDF tiruan
  assert.ok(preview.warnings.some((w) => /OCR/.test(w)))  // tetap ada peringatan OCR biasa
  assert.ok(!preview.warnings.includes(OCR_TRUNCATED_WARNING), preview.warnings.join(' | '))  // tanpa peringatan terpotong
})

// Perilaku: PDF hibrida (halaman 2 berupa gambar): OCR halaman terpotong menambah peringatan.
test('impor (PDF hibrida): OCR halaman terpotong -> peringatan mungkin tidak lengkap ditambahkan', async () => {
  const svc = new LinkedInImportService({  // layanan PDF hibrida
    now: () => NOW,  // waktu tetap
    log: () => {},  // log dibuang
    extractPages: async () => [HEAD_PAGE, '', TAIL_PAGE],  // tiga halaman, halaman kedua kosong
    ocrPages: async () => {  // OCR seluruh berkas tidak boleh dipakai
      throw new Error('OCR seluruh berkas tidak boleh dipanggil untuk PDF hibrida')
    },
    ocrSelectedPages: (b, n, o?: OcrOptions) =>  // OCR hanya halaman terpilih, terpotong
      ocrPdfSelectedPages(b, n, { ...o, apiKey: 'k', fetchImpl: gemini('---PAGE 2---\nPENGALAMAN KERJA\nStudio Fiktif Cahaya\nAnalis Data\nJanuari 2022 - Sekarang\nRIWAYAT PENDIDIKAN', 'MAX_TOKENS') }),
    llm,
  })
  const preview = await svc.importFromPdf(Buffer.from('%PDF-tiruan'), { userId: 'u1' })  // impor PDF tiruan
  assert.ok(preview.warnings.includes(OCR_TRUNCATED_WARNING), preview.warnings.join(' | '))  // peringatan terpotong ada
  assert.ok(preview.warnings.some((w) => /Halaman 2 PDF berupa gambar/.test(w)), preview.warnings.join(' | '))  // peringatan halaman gambar ada
})

// Perilaku: OCR halaman normal: tidak ada peringatan terpotong.
test('impor (PDF hibrida): OCR halaman normal -> tidak ada peringatan terpotong', async () => {
  const svc = new LinkedInImportService({  // layanan PDF hibrida
    now: () => NOW,  // waktu tetap
    log: () => {},  // log dibuang
    extractPages: async () => [HEAD_PAGE, '', TAIL_PAGE],  // tiga halaman, halaman kedua kosong
    ocrPages: async () => null,  // OCR penuh tidak dipakai
    ocrSelectedPages: (b, n, o?: OcrOptions) =>
      ocrPdfSelectedPages(b, n, { ...o, apiKey: 'k', fetchImpl: gemini('---PAGE 2---\nPENGALAMAN KERJA\nStudio Fiktif Cahaya\nAnalis Data\nJanuari 2022 - Sekarang\nRIWAYAT PENDIDIKAN', 'STOP') }),  // OCR halaman normal
    llm,
  })
  const preview = await svc.importFromPdf(Buffer.from('%PDF-tiruan'), { userId: 'u1' })  // impor
  assert.ok(!preview.warnings.includes(OCR_TRUNCATED_WARNING), preview.warnings.join(' | '))  // tanpa peringatan terpotong
})

// Perilaku: PDF dengan teks lengkap tidak memicu peringatan terpotong.
test('impor: PDF yang punya teks tanpa halaman kosong tidak memicu peringatan terpotong', async () => {
  const svc = new LinkedInImportService({  // layanan tanpa OCR
    now: () => NOW,
    log: () => {},
    extractPages: async () => [CV_TEXT],  // satu halaman berisi teks
    llm,
  })
  const preview = await svc.importFromPdf(Buffer.from('%PDF-tiruan'), { userId: 'u1' })  // impor
  assert.ok(!preview.warnings.includes(OCR_TRUNCATED_WARNING))  // tanpa peringatan
})
