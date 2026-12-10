// Tes unit untuk services/pdf-ocr.ts (ocrPdfPages) dan services/linkedin-import.service.ts (importFromPdf): impor CV dari PDF berupa gambar lewat OCR.
// Jenis: unit dengan fetch, OCR, dan LLM palsu; teks SINTETIS, tanpa jaringan. Jalankan: npx tsx --test tests/pdf-ocr.test.ts
// OCR = membaca teks dari gambar. Padanan Laravel: tes service dengan Http::fake() untuk API OCR dan model LLM di-fake.
import { test } from 'node:test'
import assert from 'node:assert/strict'  // strict assertions
import { NOW } from './helpers/linkedinFixture.ts'  // tanggal tetap
import { ocrPdfPages } from '../services/pdf-ocr.ts'  // fungsi OCR yang memanggil API Gemini
import { LinkedInImportError, PDF_NO_TEXT_MESSAGE } from '../services/linkedin-pdf.ts'  // galat impor khusus dan pesan bila PDF tanpa teks
import { LinkedInImportService } from '../services/linkedin-import.service.ts'  // layanan impor PDF

/**
 * OCR untuk PDF berupa gambar (CV Canva yang diratakan). Teks SINTETIS, tanpa jaringan: fetch dan OCR dipalsukan.
 */

// Teks CV palsu (hasil OCR) yang dipakai bersama beberapa test.
const CV_TEXT = [
  'Dewi Lestari Sintetis', 'Analis Data',
  'PENGALAMAN KERJA', 'Studio Fiktif Cahaya', 'Analis Data', 'Januari 2022 - Sekarang',
  'RIWAYAT PENDIDIKAN', 'Universitas Fiktif Nusantara', 'S1 Sistem Informasi, IPK 3,75/4,00', '2018 s/d 2022',
  'KEAHLIAN', 'Python',
].join('\n')

// Pembaca teks palsu: selalu melempar galat "pdf tanpa teks" (meniru PDF gambar).
const noText = async (): Promise<string[]> => {
  throw new LinkedInImportError(422, 'pdf_no_text', 'tanpa teks')
}

// Pembuat layanan impor palsu: pembaca teks gagal, OCR dari parameter, dan LLM mengembalikan JSON tetap.
const svc = (ocrPages: (b: Buffer) => Promise<string[] | null>) =>
  new LinkedInImportService({  // layanan impor dengan semua dependensi palsu
    now: () => NOW,  // waktu tetap
    log: () => {},
    extractPages: noText,  // pembaca teks yang gagal
    ocrPages,  // OCR dari parameter test
    llm: async () => ({  // LLM palsu
      text: JSON.stringify({
        full_name: 'Dewi Lestari Sintetis',
        experiences: [{ company: 'Studio Fiktif Cahaya', title: 'Analis Data', date_range: 'Januari 2022 - Sekarang' }],
        education: [{ school: 'Universitas Fiktif Nusantara', degree: 'S1', field: 'Sistem Informasi', years: '2018 s/d 2022' }],
        skills: ['Python'],
      }),
      model: 'tiruan',
    }),
  })

// Perilaku: PDF tanpa teks dibaca lewat OCR, dengan peringatan agar hasilnya diperiksa.
test('impor: PDF tanpa teks dibaca lewat OCR, dengan peringatan untuk diperiksa', async () => {
  let ocrCalls = 0  // penghitung panggilan OCR
  const preview = await svc(async () => {  // impor dengan OCR palsu yang mengembalikan CV
    ocrCalls++
    return [CV_TEXT]
  }).importFromPdf(Buffer.from('%PDF-tiruan'), { userId: 'u1' })  // impor dari PDF tiruan untuk pengguna u1
  assert.equal(ocrCalls, 1)  // OCR dipanggil sekali
  assert.equal(preview.experiences.length, 1)  // satu pengalaman terbaca
  assert.equal(preview.education[0]?.institution, 'Universitas Fiktif Nusantara')  // pendidikan terbaca
  assert.ok(preview.warnings.some((w) => /OCR/.test(w)), preview.warnings.join(' | '))  // ada peringatan menyebut OCR
})

// Perilaku: bila OCR tidak tersedia, dibalas 503 ocr_unavailable (bukan saran unduh ulang).
test('impor: OCR tidak tersedia -> 503 ocr_unavailable, bukan saran unduh ulang', async () => {
  await assert.rejects(svc(async () => null).importFromPdf(Buffer.from('%PDF-tiruan'), { userId: 'u1' }), (e: any) => {  // OCR mengembalikan null
    assert.equal(e.code, 'ocr_unavailable')  // kode ocr_unavailable
    assert.equal(e.statusCode, 503)  // status 503
    assert.match(e.message, /Coba lagi/)  // pesan menyuruh coba lagi
    return true
  })
})

// Perilaku: OCR berjalan tetapi teksnya kosong atau terlalu pendek: 422 pdf_no_text dengan pesan khusus.
test('impor: OCR berjalan tetapi teksnya kosong atau terlalu pendek -> 422 pdf_no_text dengan pesan Canva', async () => {
  for (const ocr of [async () => [], async () => ['ab']]) {  // dua kasus: tanpa halaman dan teks sangat pendek
    await assert.rejects(svc(ocr).importFromPdf(Buffer.from('%PDF-tiruan'), { userId: 'u1' }), (e: any) => {
      assert.equal(e.code, 'pdf_no_text')  // kode pdf_no_text
      assert.equal(e.message, PDF_NO_TEXT_MESSAGE)  // pesan sama dengan konstanta
      assert.match(e.message, /Canva/)  // pesan menyebut Canva
      return true
    })
  }
})

// Perilaku: PDF yang punya teks tidak memanggil OCR.
test('impor: PDF yang punya teks tidak memanggil OCR', async () => {
  let ocrCalls = 0
  const s = new LinkedInImportService({  // layanan dengan pembaca teks yang berhasil
    now: () => NOW,
    log: () => {},
    extractPages: async () => [CV_TEXT],  // pembaca teks berhasil
    ocrPages: async () => {  // OCR tidak boleh dipanggil
      ocrCalls++
      return null
    },
    llm: async () => ({ text: JSON.stringify({ experiences: [], education: [], skills: ['Python'] }), model: 'tiruan' }),
  })
  const preview = await s.importFromPdf(Buffer.from('%PDF-tiruan'), { userId: 'u1' })  // impor PDF
  assert.equal(ocrCalls, 0)  // OCR tidak dipanggil
  assert.ok(!preview.warnings.some((w) => /OCR/.test(w)))  // tidak ada peringatan OCR
})

// Perilaku: galat PDF lain (rusak) tidak memicu OCR.
test('impor: galat PDF lain (rusak) tidak memicu OCR', async () => {
  let ocrCalls = 0
  const s = new LinkedInImportService({  // layanan dengan pembaca teks yang melempar galat "pdf_unreadable"
    log: () => {},
    extractPages: async () => {
      throw new LinkedInImportError(422, 'pdf_unreadable', 'rusak')  // PDF rusak
    },
    ocrPages: async () => {  // OCR tidak boleh dipakai untuk PDF rusak
      ocrCalls++
      return [CV_TEXT]
    },
  })
  await assert.rejects(s.importFromPdf(Buffer.from('%PDF-tiruan'), {}), (e: any) => e.code === 'pdf_unreadable')  // impor ditolak dengan kode itu
  assert.equal(ocrCalls, 0)  // OCR tidak dipanggil
})

// Perilaku: tanpa kunci API OCR langsung null tanpa memanggil jaringan.
test('ocrPdfPages: tanpa kunci API -> null tanpa memanggil jaringan', async () => {
  let called = false  // penanda: fetch dipanggil atau tidak
  const r = await ocrPdfPages(Buffer.from('%PDF'), { apiKey: '', fetchImpl: (async () => { called = true; return new Response('{}') }) as typeof fetch })  // kunci kosong
  assert.equal(r, null)  // hasil null
  assert.equal(called, false)  // fetch tidak dipanggil
})

// Perilaku: PDF dikirim sebagai inline_data dan hasil dipecah per halaman pada penanda ---PAGE---.
test('ocrPdfPages: mengirim PDF sebagai inline_data dan memecah halaman pada ---PAGE---', async () => {
  let sent: any = null
  let url = ''
  let headers: any = null
  const fetchImpl = (async (u: string, init: any) => {  // fetch palsu yang merekam alamat, header, dan isi permintaan
    url = u  // simpan alamat
    headers = init.headers  // simpan header
    sent = JSON.parse(init.body)  // simpan isi permintaan
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Halaman satu\n---PAGE---\nHalaman dua' }] } }] }), { status: 200 })
  }) as unknown as typeof fetch
  const r = await ocrPdfPages(Buffer.from('%PDF-x'), { apiKey: 'kunci-tiruan', model: 'model-tiruan', fetchImpl })  // jalankan OCR dengan fetch palsu
  assert.deepEqual(r, ['Halaman satu', 'Halaman dua'])  // dua halaman terpecah
  assert.match(url, /models\/model-tiruan:generateContent$/)  // alamat memakai model yang diminta
  assert.equal(headers['x-goog-api-key'], 'kunci-tiruan')  // kunci API dikirim lewat header
  const part = sent.contents[0].parts[0].inline_data
  assert.equal(part.mime_type, 'application/pdf')  // tipe berkas PDF
  assert.equal(Buffer.from(part.data, 'base64').toString(), '%PDF-x')  // isi PDF dikirim base64
  assert.equal(sent.generationConfig.temperature, 0)  // suhu model 0 agar hasil stabil
})

// Perilaku: HTTP gagal atau galat jaringan menghasilkan null; respons tanpa teks menghasilkan daftar kosong.
test('ocrPdfPages: HTTP gagal atau galat jaringan -> null; respons tanpa teks -> []', async () => {
  const mk = (fn: () => Promise<Response>) => fn as unknown as typeof fetch  // pembantu: bungkus fungsi menjadi fetch palsu
  assert.equal(await ocrPdfPages(Buffer.from('%PDF'), { apiKey: 'k', fetchImpl: mk(async () => new Response('x', { status: 429 })) }), null)  // HTTP gagal: null
  assert.deepEqual(await ocrPdfPages(Buffer.from('%PDF'), { apiKey: 'k', fetchImpl: mk(async () => new Response(JSON.stringify({ candidates: [] }))) }), [])  // respons tanpa teks: []
  assert.equal(await ocrPdfPages(Buffer.from('%PDF'), { apiKey: 'k', fetchImpl: mk(async () => { throw new TypeError('fetch failed') }) }), null)  // galat jaringan: null
})
