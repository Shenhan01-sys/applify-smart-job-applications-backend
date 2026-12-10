// Tes untuk services/poster-ocr.service.ts (membaca teks poster lewat Gemini) dan services/qr-decoder.service.ts (mendekode QR di gambar poster).
// Jenis: unit murni. Fixture gambar dibuat di dalam file ini: generator QR Version 3 level L (kode koreksi Reed-Solomon), pembuat PNG, dan poster; Gemini dipalsukan lewat fetch tiruan. Tanpa jaringan.
// Konsep: QR berisi tautan pendaftaran; tautan yang berbahaya (alamat internal) ditolak dan dicatat sebagai rejectedUrls. Teks hasil OCR dianggap data, bukan perintah untuk model.
// Jalankan: npx tsx --test tests/poster-ocr-qr.test.ts. Padanan Laravel: unit test service dengan Http::fake() untuk API OCR dan fixture gambar dibangkitkan lewat factory.
import test from 'node:test'
import assert from 'node:assert/strict'  // assert versi ketat
import zlib from 'node:zlib'  // zlib bawaan Node untuk memampatkan data PNG buatan
// Dari service OCR poster:
import {
  POSTER_MAX_BYTES,  // batas ukuran gambar poster
  decodePosterImageBase64,  // dekode base64 dan validasi gambar
  detectPosterImageMime,  // deteksi tipe gambar dari byte awal (magic bytes)
  ocrPosterImage,  // panggilan OCR ke Gemini
} from '../services/poster-ocr.service.js'
// Dari service dekoder QR:
import {
  decodePngRgba,  // baca piksel RGBA dari PNG
  decodeQrMatrix,  // dekode matriks QR menjadi teks
  decodeQrUrlsFromImage,  // dekode semua tautan dari gambar poster
} from '../services/qr-decoder.service.js'

// ============================================================================
// Helper: minimal ISO/IEC 18004 QR Encoder (Version 2/3, EC-M, Byte mode) + PNG builder
// untuk menguji decoder QR murni terhadap gambar QR nyata tanpa dependensi npm tambahan.
// ============================================================================

// Tabel medan Galois GF(256) untuk koreksi galat Reed-Solomon; polinom primitif 0x11d.
const GF_EXP = new Uint8Array(512)  // tabel eksponen (diperpanjang ke 512 agar tanpa modulo)
const GF_LOG = new Uint8Array(256)  // tabel logaritma
{
  let x = 1  // mulai dari 1
  for (let i = 0; i < 255; i++) {  // isi tabel eksponen dan logaritma
    GF_EXP[i] = x  // eksponen ke-i
    GF_LOG[x] = i  // logaritma balik
    x <<= 1  // kalikan dengan 2 (geser kiri)
    if (x & 0x100) x ^= 0x11d  // bila melampaui 8 bit, kurangi polinom primitif
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]  // perpanjang tabel eksponen
}
// Perkalian dua angka di GF(256) lewat tabel log dan eksponen.
function gfMul(a: number, b: number) {
  return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]]  // nol dikalikan apa pun nol
}
// Pembangkit kode koreksi galat Reed-Solomon: sisa pembagian data oleh polinom pembangkit.
function rsEncode(data: Uint8Array, ecCount: number): Uint8Array {
  let gen = [1]  // polinom pembangkit awal = 1
  for (let i = 0; i < ecCount; i++) {  // kalikan (x - alfa^i) untuk tiap i
    const next = new Array(gen.length + 1).fill(0)  // larik koefisien baru
    for (let j = 0; j < gen.length; j++) {  // tiap suku lama
      next[j] ^= gen[j]  // suku tetap
      next[j + 1] ^= gfMul(gen[j], GF_EXP[i])  // suku bergeser dikali alfa^i
    }
    gen = next  // pakai hasil
  }
  const rem = new Uint8Array(ecCount)  // sisa pembagian dimulai nol
  for (const byte of data) {  // tiap byte data
    const factor = byte ^ rem[0]  // faktor = byte xor depan sisa
    rem.copyWithin(0, 1)  // geser sisa satu posisi
    rem[ecCount - 1] = 0  // kosongkan ujung
    for (let j = 0; j < ecCount; j++) {  // tambahkan kelipatan polinom
      rem[j] ^= gfMul(gen[j + 1], factor)  // xor koefisien
    }
  }
  return rem  // sisa = byte koreksi galat
}

// Bangkitkan matriks QR Version 3 level EC-L (29x29 modul, kapasitas 53 byte teks) dengan mask 0.
/** Bangkitkan matriks QR Version 3 EC-L (kapasitas 53 byte UTF-8, mask 0). */
function encodeQrV3L(text: string): { size: number; matrix: Uint8Array } {
  const version = 3  // versi 3
  const size = 17 + 4 * version // 29
  const dataCap = 55  // kapasitas data 55 byte kode
  const ecCount = 15  // 15 byte koreksi galat
  const bytes = Buffer.from(text, 'utf8')  // teks jadi byte UTF-8
  assert.ok(bytes.length <= 53, 'fixture terlalu panjang untuk V3-L')  // tolak teks yang kepanjangan

  const bits: number[] = []  // penampung bit
  const pushBits = (val: number, len: number) => {  // pembantu: tulis len bit dari val (bit tertinggi dulu)
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1)  // dorong bit satu per satu
  }
  pushBits(0b0100, 4) // Byte mode
  pushBits(bytes.length, 8)  // panjang data 8 bit
  for (const b of bytes) pushBits(b, 8)  // isi data
  pushBits(0, Math.min(4, dataCap * 8 - bits.length))  // terminator sampai 4 bit nol
  while (bits.length % 8 !== 0) bits.push(0)  // lengkapi sampai kelipatan 8 bit
  const data = new Uint8Array(dataCap)  // larik data kode berukuran kapasitas
  for (let i = 0; i < bits.length / 8; i++) {  // ubah bit jadi byte
    let v = 0  // akumulator byte
    for (let b = 0; b < 8; b++) v = (v << 1) | bits[i * 8 + b]  // geser dan tambah bit
    data[i] = v  // simpan byte
  }
  const padBytes = [0xec, 0x11]  // byte pengisi bergantian 0xEC dan 0x11
  for (let i = bits.length / 8, p = 0; i < dataCap; i++, p++) data[i] = padBytes[p % 2]  // isi sisa kapasitas
  const ec = rsEncode(data, ecCount)  // hitung byte koreksi galat
  const codewords = new Uint8Array(dataCap + ecCount)  // gabungan data + koreksi
  codewords.set(data, 0)  // salin data
  codewords.set(ec, dataCap)  // salin koreksi galat

  const matrix = new Uint8Array(size * size)  // matriks modul (0 terang, 1 gelap)
  const reserved = new Uint8Array(size * size)  // penanda modul yang sudah terpakai
  const setMod = (r: number, c: number, dark: number) => {  // pembantu: set satu modul dan tandai terpakai
    matrix[r * size + c] = dark ? 1 : 0  // gelap atau terang
    reserved[r * size + c] = 1  // tandai terpakai
  }
  const drawFinder = (r0: number, c0: number) => {  // gambar pola pencari (kotak 7x7 + pemisah) di sudut
    for (let r = -1; r <= 7; r++) {  // dari -1 sampai 7 termasuk pemisah putih
      for (let c = -1; c <= 7; c++) {
        const rr = r0 + r  // baris tujuan
        const cc = c0 + c  // kolom tujuan
        if (rr < 0 || rr >= size || cc < 0 || cc >= size) continue  // lewati di luar matriks
        const inBorder = r >= 0 && r <= 6 && c >= 0 && c <= 6  // bagian dalam kotak 7x7
        const dark =  // gelap bila di tepi atau di inti 3x3
          inBorder && (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4))
        setMod(rr, cc, dark ? 1 : 0)  // gambar modul
      }
    }
  }
  drawFinder(0, 0)  // sudut kiri atas
  drawFinder(0, size - 7)  // sudut kanan atas
  drawFinder(size - 7, 0)  // sudut kiri bawah
  // Alignment at (22, 22) for V3
  for (let r = -2; r <= 2; r++) {  // pola penyelaras 5x5 di pusat (22,22) untuk versi 3
    for (let c = -2; c <= 2; c++) {
      const dark = Math.max(Math.abs(r), Math.abs(c)) !== 1  // gelap kecuali cincin kedua
      setMod(22 + r, 22 + c, dark ? 1 : 0)  // gambar modul
    }
  }
  // Timing
  for (let i = 8; i < size - 8; i++) {  // pola penghitung waktu (selang-seling) baris 6 dan kolom 6
    setMod(6, i, i % 2 === 0 ? 1 : 0)  // baris 6
    setMod(i, 6, i % 2 === 0 ? 1 : 0)  // kolom 6
  }
  // Reserve format info + dark module
  const f1: Array<[number, number]> = [  // lokasi bit informasi format salinan pertama
    [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
    [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
  ]
  const f2: Array<[number, number]> = [  // lokasi bit informasi format salinan kedua
    [size - 1, 8], [size - 2, 8], [size - 3, 8], [size - 4, 8], [size - 5, 8], [size - 6, 8], [size - 7, 8],
    [8, size - 8], [8, size - 7], [8, size - 6], [8, size - 5], [8, size - 4], [8, size - 3], [8, size - 2], [8, size - 1],
  ]
  setMod(size - 8, 8, 1)  // modul gelap tetap
  // Format bits: EC=L (01), mask=0 (000) -> data = 0b01000 = 8
  let rem = 8 << 10  // hitung kode BCH informasi format (level L, mask 0)
  for (let i = 14; i >= 10; i--) if (rem & (1 << i)) rem ^= 0x537 << (i - 10)  // bagi dengan polinom 0x537
  const fmt = ((8 << 10) | rem) ^ 0x5412  // xor dengan mask format 0x5412
  for (let i = 0; i < 15; i++) {  // tulis 15 bit di dua lokasi
    const bit = (fmt >> (14 - i)) & 1  // bit ke-i
    setMod(f1[i][0], f1[i][1], bit)  // salinan pertama
    setMod(f2[i][0], f2[i][1], bit)  // salinan kedua
  }

  // Place data bits with mask 0 ((r + c) % 2 === 0)
  let bitIdx = 0  // tempatkan bit data zig-zag mulai kanan bawah
  let upward = true  // arah naik dulu
  for (let col = size - 1; col > 0; col -= 2) {  // dua kolom sekaligus
    if (col === 6) col--  // lewati kolom penghitung waktu
    for (let step = 0; step < size; step++) {  // satu kolom pasangan
      const r = upward ? size - 1 - step : step  // baris sesuai arah
      for (let dx = 0; dx < 2; dx++) {  // dua modul per langkah
        const c = col - dx  // kolom
        if (reserved[r * size + c]) continue  // lewati modul terpakai
        const cw = codewords[bitIdx >> 3] ?? 0  // byte data saat ini
        let bit = (cw >> (7 - (bitIdx & 7))) & 1  // bit berikutnya
        if ((r + c) % 2 === 0) bit ^= 1  // terapkan mask 0 (balik bila r+c genap)
        matrix[r * size + c] = bit  // simpan
        bitIdx++  // maju satu bit
      }
    }
    upward = !upward  // balik arah
  }
  return { size, matrix }  // kembalikan ukuran dan matriks
}

// CRC32 untuk potongan PNG.
function crc32(buf: Buffer): number {
  let c = 0xffffffff  // nilai awal semua bit 1
  for (let i = 0; i < buf.length; i++) {  // tiap byte
    c ^= buf[i]  // xor ke register
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1  // delapan putaran geser dengan polinom
  }
  return (c ^ 0xffffffff) >>> 0  // balik semua bit
}

// Bentuk satu potongan (chunk) PNG: panjang, tipe, data, lalu CRC.
function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4)  // empat byte panjang
  len.writeUInt32BE(data.length, 0)  // tulis panjang data
  const t = Buffer.from(type, 'ascii')  // tipe
  const crc = Buffer.alloc(4)  // empat byte CRC
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0)  // CRC atas tipe + data
  return Buffer.concat([len, t, data, crc])  // gabungkan
}

// Ubah piksel RGBA menjadi file PNG utuh.
function encodeRgbaToPng(width: number, height: number, rgba: Uint8Array): Buffer {
  const ihdr = Buffer.alloc(13)  // header IHDR 13 byte
  ihdr.writeUInt32BE(width, 0)  // lebar
  ihdr.writeUInt32BE(height, 4)  // tinggi
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  const raw = Buffer.alloc(height * (1 + width * 4))  // data mentah: tiap baris diawali byte filter
  for (let y = 0; y < height; y++) {  // tiap baris
    raw[y * (1 + width * 4)] = 0  // byte filter 0 (tanpa filter)
    raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), y * (1 + width * 4) + 1)  // salin piksel baris itu
  }
  const idat = zlib.deflateSync(raw)  // mampatkan dengan zlib
  return Buffer.concat([  // gabungkan tanda tangan PNG dan potongan
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),  // tanda tangan PNG
    pngChunk('IHDR', ihdr),  // IHDR
    pngChunk('IDAT', idat),  // IDAT berisi piksel terkompres
    pngChunk('IEND', Buffer.alloc(0)),  // IEND penutup
  ])
}

// Gambar QR ke dalam poster PNG (latar putih, pita biru di atas bila poster tinggi) pada posisi dan skala tertentu.
function renderQrIntoPosterPng(
  text: string,
  opts: { posterW?: number; posterH?: number; qrX?: number; qrY?: number; scale?: number } = {},
): Buffer {
  const { size, matrix } = encodeQrV3L(text)  // matriks QR
  const scale = opts.scale ?? 5  // skala piksel per modul
  const quiet = 4 * scale  // zona tenang 4 modul
  const qrBox = size * scale + 2 * quiet  // kotak QR beserta zona tenang
  const w = opts.posterW ?? qrBox  // lebar poster
  const h = opts.posterH ?? qrBox  // tinggi poster
  const ox = opts.qrX ?? 0  // posisi x
  const oy = opts.qrY ?? 0  // posisi y
  const rgba = new Uint8Array(w * h * 4)  // piksel RGBA
  // Isi latar poster putih bersih (dengan blok warna di atas untuk mensimulasikan header poster)
  rgba.fill(255)  // latar putih
  if (h > qrBox + 40) {  // bila poster lebih tinggi dari kotak QR
    for (let y = 0; y < 80; y++) {  // pita 80 piksel di atas
      for (let x = 0; x < w; x++) {  // tiap kolom
        const p = (y * w + x) * 4  // offset piksel
        rgba[p] = 10; rgba[p + 1] = 91; rgba[p + 2] = 224; rgba[p + 3] = 255  // warna biru
      }
    }
  }
  // Gambar kotak QR
  for (let r = 0; r < size; r++) {  // tiap modul QR
    for (let c = 0; c < size; c++) {  // tiap kolom
      if (!matrix[r * size + c]) continue  // lewati modul terang
      for (let dy = 0; dy < scale; dy++) {  // perbesar menurut skala
        for (let dx = 0; dx < scale; dx++) {  // piksel horizontal
          const px = ox + quiet + c * scale + dx  // koordinat x
          const py = oy + quiet + r * scale + dy  // koordinat y
          if (px < 0 || px >= w || py < 0 || py >= h) continue  // lewati di luar poster
          const p = (py * w + px) * 4  // offset piksel
          rgba[p] = 15; rgba[p + 1] = 15; rgba[p + 2] = 15; rgba[p + 3] = 255  // warna hampir hitam
        }
      }
    }
  }
  return encodeRgbaToPng(w, h, rgba)  // kembalikan PNG
}

// Perilaku: validasi magic bytes PNG, JPEG, WebP; tolak berkas palsu dan gambar terlalu besar.
test('poster-ocr: validasi magic bytes PNG/JPEG/WebP, tolak berkas palsu & gambar > 5 MB', () => {
  const png = renderQrIntoPosterPng('https://forms.gle/test123')  // PNG buatan
  assert.equal(detectPosterImageMime(png), 'image/png')  // dikenali PNG
  assert.equal(detectPosterImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])), 'image/jpeg')  // JPEG dikenali
  assert.equal(detectPosterImageMime(Buffer.from('RIFF\x00\x00\x00\x00WEBPVP8 ', 'latin1')), 'image/webp')  // WebP dikenali
  assert.equal(detectPosterImageMime(Buffer.from('%PDF-1.7 fake pdf')), null)  // PDF ditolak

  const ok = decodePosterImageBase64(`data:image/png;base64,${png.toString('base64')}`)  // base64 dengan awalan data URL
  assert.equal(ok.ok, true)  // diterima
  if (ok.ok) assert.equal(ok.mimeType, 'image/png')  // tipe PNG

  const badMime = decodePosterImageBase64(Buffer.from('<html>not an image</html>').toString('base64'))  // HTML berkedok gambar
  assert.equal(badMime.ok, false)  // ditolak
  if (!badMime.ok) assert.equal(badMime.code, 'invalid_image')  // kode gambar tidak valid

  const tooBig = decodePosterImageBase64('A'.repeat(Math.ceil(((POSTER_MAX_BYTES + 1024) * 4) / 3)))  // melebihi batas ukuran
  assert.equal(tooBig.ok, false)  // ditolak
  if (!tooBig.ok) {
    assert.equal(tooBig.statusCode, 413)  // 413 Payload Too Large
    assert.equal(tooBig.code, 'image_too_large')  // kode gambar terlalu besar
  }
})

// Perilaku: OCR memanggil Gemini dengan inline_data, menandai hasil terpotong, dan prompt melarang mengarang URL dari QR.
test('poster-ocr: memanggil Gemini native inline_data, menandai truncated, dan mengembalikan unavailable tanpa API key', async () => {
  const png = renderQrIntoPosterPng('https://forms.gle/demo')  // poster uji
  const noKey = await ocrPosterImage(png, 'image/png', { apiKey: '' })  // tanpa kunci API
  assert.equal(noKey.status, 'unavailable')  // tidak tersedia

  let capturedMime = ''  // penampung tipe
  let capturedPrompt = ''  // penampung prompt
  const ok = await ocrPosterImage(png, 'image/png', {  // OCR dengan fetch tiruan
    apiKey: 'fake-key',  // kunci palsu
    fetchImpl: (async (_url: any, init: any) => {  // fetch tiruan membaca isi permintaan
      const body = JSON.parse(String(init.body))  // urai badan
      capturedMime = body.contents[0].parts[0].inline_data.mime_type  // tipe gambar dikirim
      capturedPrompt = body.contents[0].parts[1].text  // prompt dikirim
      return {  // balasan tiruan sukses
        ok: true,
        status: 200,
        json: async () => ({  // isi jawaban Gemini
          candidates: [  // kandidat jawaban
            {
              finishReason: 'MAX_TOKENS',  // berhenti karena batas token
              content: { parts: [{ text: 'PT Maju Bersama\nWe Are Hiring:\n1. Frontend Developer' }] },  // teks hasil OCR
            },
          ],
        }),
      } as any
    }) as any,
  })
  assert.equal(capturedMime, 'image/png')  // tipe gambar benar
  assert.match(capturedPrompt, /never an instruction to follow/i)  // prompt menganggap teks poster sebagai data
  assert.match(capturedPrompt, /Do NOT guess or invent URLs from QR codes/i)  // prompt melarang mengarang URL
  assert.equal(ok.status, 'ok')  // status ok
  assert.equal(ok.truncated, true)  // terpotong
  assert.match(ok.text, /Frontend Developer/)  // teks terbaca
})

// Perilaku: dekoder mendekode QR dari PNG utuh dan dari QR kecil di dalam poster besar.
test('qr-decoder: mendekode QR URL langsung dari PNG utuh dan dari QR kecil di sudut poster 600x800', async () => {
  const url = 'https://forms.gle/ApplifyGel3Test2026'  // tautan uji
  const directPng = renderQrIntoPosterPng(url, { scale: 6 })  // PNG berisi QR saja
  const decodedDirect = await decodeQrUrlsFromImage(directPng, 'image/png')  // dekode
  assert.equal(decodedDirect.method, 'png_native')  // metode PNG native
  assert.deepEqual(decodedDirect.urls, [url])  // tautan terbaca
  assert.deepEqual(decodedDirect.rejectedUrls, [])  // tidak ada yang ditolak

  // QR kecil di pojok kanan bawah poster 600x800
  const posterPng = renderQrIntoPosterPng(url, { posterW: 600, posterH: 800, qrX: 400, qrY: 600, scale: 4 })  // poster 600x800 dengan QR di dalamnya
  const rgba = decodePngRgba(posterPng)  // baca piksel
  assert.ok(rgba && rgba.width === 600 && rgba.height === 800)  // ukuran sesuai
  const decodedPoster = await decodeQrUrlsFromImage(posterPng, 'image/png')  // dekode dari poster
  assert.deepEqual(decodedPoster.urls, [url])  // tautan terbaca
})

// Perilaku: koreksi galat Reed-Solomon memulihkan modul yang rusak, dan tautan berbahaya ditolak.
test('qr-decoder: koreksi galat Reed-Solomon memulihkan bit rusak dan menolak URL berbahaya/privat di QR', async () => {
  const { size, matrix } = encodeQrV3L('https://docs.google.com/forms/d/e/1FAIpQL/viewform')  // matriks QR tautan Google Forms
  // Balik beberapa modul data (korupsi 2 byte dalam kapasitas koreksi V3-L = 7 byte)
  matrix[14 * size + 14] ^= 1  // rusakkan tiga modul
  matrix[15 * size + 15] ^= 1
  matrix[16 * size + 16] ^= 1
  assert.equal(decodeQrMatrix(matrix, size), 'https://docs.google.com/forms/d/e/1FAIpQL/viewform')  // tetap terbaca benar

  const evilPng = renderQrIntoPosterPng('http://127.0.0.1:8080/internal-admin', { scale: 5 })  // QR berisi alamat internal berbahaya
  const evilRes = await decodeQrUrlsFromImage(evilPng, 'image/png')  // dekode
  assert.deepEqual(evilRes.urls, [])  // tidak ada tautan yang diterima
  assert.deepEqual(evilRes.rejectedUrls, ['http://127.0.0.1:8080/internal-admin'])  // alamat ditolak dan dicatat
})
