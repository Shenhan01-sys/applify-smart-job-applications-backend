// Tes unit untuk services/linkedin-pdf.ts (findSparsePages), pdf-ocr.ts (ocrPdfSelectedPages), dan linkedin-import.service.ts: PDF hibrida (sebagian halaman teks, sebagian gambar).
// Jenis: unit dengan OCR, fetch, dan LLM palsu; teks SINTETIS, tanpa jaringan. Jalankan: npx tsx --test tests/pdf-hybrid-ocr.test.ts
// Latar: OCR hanya untuk halaman tanpa teks, bukan semua-atau-tidak-sama-sekali. Padanan Laravel: tes pipeline dokumen dengan Http::fake() untuk API OCR.
import { test } from 'node:test'
import assert from 'node:assert/strict'  // strict assertions
import { NOW } from './helpers/linkedinFixture.ts'  // NOW: tanggal tetap
import { ocrPdfSelectedPages } from '../services/pdf-ocr.ts'  // OCR halaman terpilih
import { findSparsePages } from '../services/linkedin-pdf.ts'  // pendeteksi halaman jarang teks (tipis/kosong)
import { LinkedInImportService } from '../services/linkedin-import.service.ts'  // layanan impor PDF

/**
 * PDF hibrida: sebagian halaman punya lapisan teks, sebagian berupa gambar. OCR hanya untuk halaman tanpa teks,
 * bukan semua-atau-tidak-sama-sekali. Teks SINTETIS, tanpa jaringan: fetch, OCR, dan model AI dipalsukan.
 */

const HEAD_PAGE = ['Dewi Lestari Sintetis', 'Analis Data', 'dewi.sintetis@contoh.test', 'Bandung, Indonesia', 'Ringkasan: analis data dengan minat pada pelaporan.'].join('\n')  // halaman kepala (identitas)
const BODY_PAGE = ['PENGALAMAN KERJA', 'Studio Fiktif Cahaya', 'Analis Data', 'Januari 2022 - Sekarang', 'RIWAYAT PENDIDIKAN', 'Universitas Fiktif Nusantara', 'S1 Sistem Informasi', '2018 s/d 2022'].join('\n')  // halaman isi (pengalaman)
const TAIL_PAGE = 'KEAHLIAN: Python, SQL, pelaporan dan visualisasi data'  // halaman ekor (keahlian)

// Tipe OCR palsu: terima halaman yang diminta, kembalikan peta nomor halaman ke teks (atau null bila tidak tersedia).
type OcrSelected = (b: Buffer, pageNumbers: number[]) => Promise<Map<number, string> | null>
// Penampung hasil yang dilihat tes: prompt LLM dan baris log.
interface Seen {
  user?: string
  log?: any
}

// Pembuat layanan impor palsu: halaman, OCR halaman, dan penampung dilihat dari luar.
function hybridService(pages: string[], ocrSelectedPages?: OcrSelected, seen: Seen = {}) {
  return new LinkedInImportService({
    now: () => NOW,
    log: (line) => {  // log JSON ditangkap untuk diperiksa
      seen.log = JSON.parse(line.slice(line.indexOf('{')))
    },
    extractPages: async () => pages,  // pembaca teks palsu: mengembalikan daftar halaman
    ocrPages: async () => {  // OCR seluruh berkas dilarang untuk PDF hibrida
      throw new Error('OCR seluruh berkas tidak boleh dipanggil untuk PDF hibrida')
    },
    ocrSelectedPages,
    llm: async (p) => {  // LLM palsu: simpan prompt lalu jawab tetap
      seen.user = p.user
      return {
        text: JSON.stringify({
          full_name: 'Dewi Lestari Sintetis',
          experiences: [{ company: 'Studio Fiktif Cahaya', title: 'Analis Data', date_range: 'Januari 2022 - Sekarang' }],
          education: [{ school: 'Universitas Fiktif Nusantara', degree: 'S1', field: 'Sistem Informasi', years: '2018 s/d 2022' }],
          skills: ['Python'],
        }),
        model: 'tiruan',
      }
    },
  })
}

// Pembantu: ubah peta hasil OCR menjadi daftar pasangan agar mudah dibandingkan.
const entries = (m: Map<number, string> | null) => (m ? [...m] : null)

// Perilaku: hanya PDF hibrida (ada halaman bertulisan dan ada yang kosong atau pendek) yang memunculkan halaman jarang.
test('findSparsePages: hanya PDF hibrida (ada halaman bertulisan dan ada yang kosong atau pendek) yang menghasilkan daftar', () => {
  assert.deepEqual(findSparsePages([HEAD_PAGE, '', TAIL_PAGE]), [2])  // halaman 2 kosong
  assert.deepEqual(findSparsePages([HEAD_PAGE, '  \n 3 ', '', TAIL_PAGE]), [2, 3]) // nomor halaman saja = tanpa lapisan teks
  assert.deepEqual(findSparsePages([HEAD_PAGE, BODY_PAGE]), [])  // semua halaman berisi: tidak ada
  assert.deepEqual(findSparsePages(['', '']), []) // semua kosong: urusan PDF_MIN_TEXT_CHARS, bukan hibrida
  assert.deepEqual(findSparsePages(['abc', 'def']), []) // semua tipis: perilaku lama
  assert.deepEqual(findSparsePages([]), [])  // daftar kosong
})

// Perilaku: hanya halaman tanpa teks yang di-OCR; hasil disisipkan sesuai urutan halaman dan pengguna diberi peringatan.
test('hibrida: hanya halaman tanpa teks yang di-OCR, hasilnya disisipkan pada urutan halaman dan diberi peringatan', async () => {
  const seen: Seen = {}  // penampung hasil
  let asked: number[] = []  // halaman yang diminta ke OCR
  const preview = await hybridService(  // impor dengan tiga halaman, halaman 2 kosong
    [HEAD_PAGE, '', TAIL_PAGE],
    async (_b, n) => {  // OCR palsu
      asked = n  // catat halaman yang diminta
      return new Map([[2, BODY_PAGE]])  // balas teks halaman 2
    },
    seen,
  ).importFromPdf(Buffer.from('%PDF-tiruan'), { userId: 'u1' })  // jalankan impor PDF tiruan
  assert.deepEqual(asked, [2])  // OCR hanya diminta halaman 2
  // teks halaman 1 dan 3 (lapisan teks) dan halaman 2 (OCR) sama-sama sampai ke model, berurutan
  const u = seen.user ?? ''  // prompt LLM
  assert.ok(u.indexOf('Ringkasan: analis data') >= 0 && u.indexOf('Ringkasan: analis data') < u.indexOf('Studio Fiktif Cahaya'))  // urutan teks: halaman 1, lalu hasil OCR halaman 2
  assert.ok(u.indexOf('Studio Fiktif Cahaya') < u.indexOf('KEAHLIAN: Python'))  // hasil OCR sebelum halaman ekor
  // pengalaman hanya ada di halaman OCR; lolos pemeriksaan teks sumber karena teks OCR ikut menjadi sumber
  assert.equal(preview.experiences.length, 1)  // pengalaman dari halaman hasil OCR terbaca
  assert.equal(preview.education[0]?.institution, 'Universitas Fiktif Nusantara')  // pendidikan terbaca
  assert.ok(preview.warnings.some((w) => /Halaman 2 PDF berupa gambar.*OCR/.test(w)), preview.warnings.join(' | '))  // peringatan halaman gambar dan OCR
  assert.deepEqual([seen.log.sparsePages, seen.log.ocrPages], [[2], [2]])  // log mencatat halaman jarang dan halaman ter-OCR
})

// Perilaku: OCR tidak tersedia; teks yang ada dipakai apa adanya dan peringatan menyebut halaman tanpa teks.
test('hibrida: OCR tidak tersedia -> teks yang ada dipakai apa adanya, peringatan menyebut halaman tanpa teks', async () => {
  const seen: Seen = {}
  const preview = await hybridService([HEAD_PAGE, BODY_PAGE, '', '4', TAIL_PAGE], async () => null, seen).importFromPdf(Buffer.from('%PDF-tiruan'), { userId: 'u1' })  // OCR mengembalikan null
  assert.equal(preview.experiences.length, 1) // dari halaman 2 yang punya lapisan teks
  assert.ok(preview.warnings.some((w) => /Halaman 3 dan 4 PDF tidak punya teks.*OCR sedang tidak tersedia/.test(w)), preview.warnings.join(' | '))  // peringatan menyebut halaman 3 dan 4
  assert.ok(!preview.warnings.some((w) => /dibaca dengan OCR/.test(w)))  // tidak ada klaim sudah dibaca OCR
  assert.deepEqual([seen.log.sparsePages, seen.log.ocrPages], [[3, 4], []])  // log: dua halaman jarang, tidak ada yang ter-OCR
})

// Perilaku: OCR hanya menemukan sebagian halaman; halaman yang tetap kosong dilaporkan.
test('hibrida: OCR hanya menemukan sebagian halaman -> halaman yang tetap kosong dilaporkan', async () => {
  const preview = await hybridService([HEAD_PAGE, '', '', ''], async () => new Map([[2, BODY_PAGE], [4, '']])).importFromPdf(Buffer.from('%PDF-tiruan'), { userId: 'u1' })  // OCR hanya mengembalikan halaman 2 (halaman 4 kosong)
  assert.ok(preview.warnings.some((w) => /Halaman 2 PDF berupa gambar/.test(w)), preview.warnings.join(' | '))  // halaman 2 dilaporkan terbaca lewat OCR
  assert.ok(preview.warnings.some((w) => /Halaman 3 dan 4 PDF tidak punya teks.*bahkan setelah OCR/.test(w)), preview.warnings.join(' | '))  // halaman 3 dan 4 dilaporkan tetap kosong
})

// Perilaku: hasil OCR yang tidak lebih panjang dari lapisan teks tidak menggantikannya.
test('hibrida: hasil OCR yang tidak lebih panjang dari lapisan teks tidak menggantikannya', async () => {
  const seen: Seen = {}  // penampung hasil
  const preview = await hybridService([HEAD_PAGE, 'Hal 2 dari tiga', TAIL_PAGE], async () => new Map([[2, 'x']]), seen).importFromPdf(Buffer.from('%PDF-tiruan'), {})  // OCR mengembalikan teks lebih pendek
  assert.ok((seen.user ?? '').includes('Hal 2 dari tiga'))  // teks asli tetap dipakai
  assert.ok(preview.warnings.some((w) => /Halaman 2 PDF tidak punya teks.*bahkan setelah OCR/.test(w)), preview.warnings.join(' | '))  // peringatan halaman tetap kosong
})

// Perilaku: PDF yang semua halamannya punya teks tidak memanggil OCR halaman.
test('hibrida: PDF yang semua halamannya punya teks tidak memanggil OCR halaman', async () => {
  let calls = 0  // penghitung panggilan
  await hybridService([HEAD_PAGE, BODY_PAGE, TAIL_PAGE], async () => {  // impor tiga halaman berisi
    calls++
    return new Map<number, string>()
  }).importFromPdf(Buffer.from('%PDF-tiruan'), {})
  assert.equal(calls, 0)  // OCR tidak dipanggil
})

// Perilaku: OCR halaman yang melempar galat tidak menggagalkan impor; dianggap OCR tidak tersedia.
test('hibrida: OCR halaman yang melempar tidak menggagalkan impor, diperlakukan sebagai OCR tidak tersedia', async () => {
  const preview = await hybridService([HEAD_PAGE, '', TAIL_PAGE], async () => {  // OCR melempar galat jaringan
    throw new Error('jaringan putus')
  }).importFromPdf(Buffer.from('%PDF-tiruan'), {})
  assert.ok(preview.warnings.some((w) => /Halaman 2 PDF tidak punya teks.*tidak tersedia/.test(w)), preview.warnings.join(' | '))  // peringatan OCR tidak tersedia
})

// Pembantu: fetch palsu yang membalas respons Gemini berisi satu teks.
const gemini = (text: string) => (async () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }), { status: 200 })) as unknown as typeof fetch

// Perilaku: prompt menyebut halaman yang diminta; hasil dipasangkan lewat penanda ---PAGE n---.
test('ocrPdfSelectedPages: prompt menyebut halaman yang diminta; hasil dipasangkan lewat penanda ---PAGE n---', async () => {
  let sent: any = null  // tempat menyimpan isi permintaan
  const fetchImpl = (async (_u: string, init: any) => {  // fetch palsu yang merekam isi permintaan
    sent = JSON.parse(init.body)  // simpan isi permintaan
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '---PAGE 2---\nIsi dua\nbaris dua\n---PAGE 5---\nIsi lima\n---PAGE 9---\nBukan diminta' }] } }] }), { status: 200 })  // balas dua halaman berpenanda
  }) as unknown as typeof fetch  // casting tipe untuk TypeScript
  const r = await ocrPdfSelectedPages(Buffer.from('%PDF-x'), [5, 2, 2], { apiKey: 'k', fetchImpl })  // minta halaman 5, 2, 2 (duplikat dibuang dan diurutkan)
  assert.deepEqual(entries(r), [[2, 'Isi dua\nbaris dua'], [5, 'Isi lima']])  // peta hasil terurut
  const prompt: string = sent.contents[0].parts[1].text  // teks prompt
  assert.match(prompt, /ONLY page\(s\) 2, 5 of this PDF/)  // prompt hanya meminta halaman 2 dan 5
  assert.equal(sent.contents[0].parts[0].inline_data.mime_type, 'application/pdf')  // PDF dikirim sebagai inline_data
})

// Perilaku: halaman tanpa isi tidak masuk peta; tanpa penanda dipasangkan hanya bila urutannya pasti.
test('ocrPdfSelectedPages: halaman tanpa isi tidak ada di peta; tanpa penanda dipasangkan hanya bila urutannya pasti', async () => {
  const k = { apiKey: 'k' }  // opsi dasar: kunci
  assert.deepEqual(entries(await ocrPdfSelectedPages(Buffer.from('%PDF'), [2, 3], { ...k, fetchImpl: gemini('---PAGE 2---\nIsi dua\n---PAGE 3---') })), [[2, 'Isi dua']])  // dua halaman diminta
  assert.deepEqual(entries(await ocrPdfSelectedPages(Buffer.from('%PDF'), [4], { ...k, fetchImpl: gemini('Teks tanpa penanda') })), [[4, 'Teks tanpa penanda']])  // satu halaman diminta tanpa penanda
  assert.deepEqual(entries(await ocrPdfSelectedPages(Buffer.from('%PDF'), [2, 3], { ...k, fetchImpl: gemini('A\n---PAGE---\nB') })), [[2, 'A'], [3, 'B']])  // dua halaman tanpa penanda: ambigu
  assert.deepEqual(entries(await ocrPdfSelectedPages(Buffer.from('%PDF'), [2, 3], { ...k, fetchImpl: gemini('Satu blok tanpa penanda') })), [])  // penanda tidak sesuai
  assert.deepEqual(entries(await ocrPdfSelectedPages(Buffer.from('%PDF'), [2], { ...k, fetchImpl: gemini('') })), [])  // teks kosong
})

// Perilaku: tanpa kunci, HTTP gagal, atau galat jaringan hasilnya null; daftar halaman kosong tidak memanggil jaringan.
test('ocrPdfSelectedPages: tanpa kunci, HTTP gagal, atau galat jaringan -> null; daftar halaman kosong tidak memanggil jaringan', async () => {
  let called = 0  // penghitung panggilan fetch
  const spy = (async () => {  // fetch pengintai
    called++  // naikkan penghitung
    return new Response('{}')  // respons kosong
  }) as unknown as typeof fetch
  assert.equal(await ocrPdfSelectedPages(Buffer.from('%PDF'), [2], { apiKey: '', fetchImpl: spy }), null)  // tanpa kunci: null
  assert.equal((await ocrPdfSelectedPages(Buffer.from('%PDF'), [], { apiKey: 'k', fetchImpl: spy }))?.size, 0)  // tanpa halaman: peta kosong
  assert.equal(called, 0)  // tidak ada panggilan jaringan
  assert.equal(await ocrPdfSelectedPages(Buffer.from('%PDF'), [2], { apiKey: 'k', fetchImpl: (async () => new Response('x', { status: 500 })) as unknown as typeof fetch }), null)  // HTTP gagal: null
  assert.equal(  // galat jaringan: null
    await ocrPdfSelectedPages(Buffer.from('%PDF'), [2], {  // minta halaman 2 dengan fetch yang melempar galat
      apiKey: 'k',  // kunci API palsu
      fetchImpl: (async () => {  // fetch yang melempar TypeError
        throw new TypeError('fetch failed')
      }) as unknown as typeof fetch,
    }),
    null,
  )
})
